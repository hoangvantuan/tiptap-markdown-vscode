#!/usr/bin/env node
/**
 * VS Code floor check — does this extension actually run on the oldest
 * VS Code it claims to support?
 *
 * `engines.vscode` in package.json is a promise to users on older editors,
 * and a green `npm run lint` against a pinned `@types/vscode` only proves
 * that no API *above* the floor is referenced. It cannot prove that the
 * extension host at that floor (an older Node) loads the bundle, that the
 * custom editor registers, or that the webview bundle parses in that
 * Chromium. This script proves those, by downloading the floor build and
 * driving it:
 *
 *   1. Downloads (and caches) the exact VS Code version named by
 *      `engines.vscode`, or by `--version`.
 *   2. Launches it as an Extension Development Host over a throwaway
 *      user-data dir, with `--extensionTestsPath` pointing at the compiled
 *      ./extension-tests.ts — those checks run inside the extension host.
 *   3. Attaches to the same window over the DevTools protocol and inspects
 *      the live webview DOM: the editor mounted, the document rendered,
 *      diagrams rendered, and no CSP violation in the console.
 *
 * Usage:
 *   npm run verify:vscode-floor                 # the floor from engines.vscode
 *   npm run verify:vscode-floor -- --version 1.95.0
 *   npm run verify:vscode-floor -- --keep       # keep the temp dirs
 *
 * Exit code 0 when every check passed, 1 otherwise. Requires a display:
 * VS Code opens a real window (it is closed again automatically). PDF readback
 * requires pypdf in PDF_TEST_PYTHON (default python3); see harness/README.md.
 *
 * Two runs may go at once: every directory this script writes is private to
 * the run (`perRunBase`) and every write into the shared download cache is
 * staged then renamed (`ensureVsCode`). That was not true before #110, and
 * the failure looked like flakiness under load rather than a collision.
 * A passing run deletes its directory; a failing one keeps it.
 *
 * One thing is still shared and is NOT private to the run: `npm run
 * verify:vscode-floor` builds into the repo's own `out/`, and VS Code loads
 * the extension from the repo path, so concurrent runs overwrite each other's
 * bundles while their webviews are about to fetch them. A truncated artifact
 * surfaces as `errors=1`, not as the `errors=0 stuck=1` of #112, so it is not
 * that bug, but "two runs may go at once" is only true because the builds
 * happen to produce identical bytes from one checkout.
 */
import { spawn, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const SAMPLE = path.join(HERE, "sample.md");
const TESTS_ENTRY = path.join(REPO, "out", "harness", "vscode-floor-tests.js");
/** How long to wait for the webview to mount before giving up. */
const MOUNT_TIMEOUT_MS = 40000;
/**
 * How long the lazily-fetched mermaid artifact gets, counted FROM THE MOUNT
 * rather than from the start of the probe (#112). The number is unchanged;
 * what changed is that the diagram no longer pays for the mount out of its
 * own budget. Measured on this machine (12-core darwin, VS Code 1.85.0),
 * time from mount to `rendered>=1 && stuck===0`, probe granularity 1.5s:
 *
 *   1 run                        1507ms   (mount 1530ms)
 *   3 concurrent                 1506ms   (mount 3170ms)
 *   6 concurrent                 1510ms   (mount 5172ms)
 *   3 concurrent, 12 busy cores  1523ms   (mount 3875ms, load average 24)
 *
 * Contention moves the MOUNT and leaves the diagram flat, so this budget is
 * roughly 25x the worst measurement. #112 reported three concurrent runs all
 * exhausting the old budget with `stuckPlaceholders=1 errors=0`; none of the
 * rows above reproduces that, so the budget is not why it failed and raising
 * it would have been a guess dressed as a fix. See the issue for the table.
 */
const MERMAID_TIMEOUT_MS = 40000;
/**
 * What the driving phase types into the document. Both processes need it, so
 * it travels to the extension host in the environment rather than being
 * spelled twice.
 */
const EDIT_SENTINEL = "FLOORPROBE";
/**
 * The character typed and immediately removed by the transient-keystroke
 * phase (#111). One character, so a single Backspace undoes it exactly.
 */
const TRANSIENT_CHAR = "Z";

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const versionArg = valueOf("--version");

function valueOf(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function floorVersion() {
  if (versionArg) return versionArg;
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  const range = pkg.engines?.vscode ?? "";
  const match = range.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`cannot read a version out of engines.vscode: ${range}`);
  return `${match[1]}.${match[2]}.${match[3]}`;
}

/**
 * A short base directory PREFIX. VS Code puts an IPC socket inside the
 * user-data dir and macOS caps socket paths at 103 characters, so a long
 * temp path silently breaks the launch.
 */
function shortTempBase() {
  const preferred = path.join(os.tmpdir(), "tuimd-floor");
  // macOS puts os.tmpdir() under a long /var/folders/... path; /tmp is the
  // short escape hatch there. Windows has no /tmp, so it keeps os.tmpdir().
  if (preferred.length <= 40 || process.platform === "win32") return preferred;
  return "/tmp/tuimd-floor";
}

/**
 * A base directory private to THIS run (#110).
 *
 * Every per-run directory used to hang off the constant `shortTempBase()`,
 * so two concurrent runs shared `ws/sample.md` (each one's `copyFileSync`
 * rewrote the file the other was asserting was unmodified), shared the
 * user-data dir (VS Code keeps its IPC socket and its single-instance lock
 * there, so the second launch could forward to the first and every DevTools
 * check then inspected the wrong window), and — worst — the second run's
 * startup `rmSync(base)` deleted the first run's whole tree underneath it.
 * `mkdtemp` costs six characters, well inside the socket-path cap.
 */
function perRunBase() {
  reapStaleBases();
  return fs.mkdtempSync(shortTempBase() + "-");
}

/**
 * Delete abandoned per-run directories older than a day.
 *
 * A failing run keeps its directory on purpose, and a run killed with Ctrl-C
 * keeps it by accident; before #110 the next run's `rmSync` of the one fixed
 * base swept both away. Nothing does now, and a kept directory carries a
 * whole VS Code user-data dir. A run lasts about 90 seconds, so a day-old
 * directory cannot belong to a run still going, and anyone inspecting a
 * failure does it long before that.
 */
function reapStaleBases() {
  const prefix = path.basename(shortTempBase()) + "-";
  const parent = path.dirname(shortTempBase());
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let entries;
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const full = path.join(parent, entry.name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
    } catch {
      /* someone else's, or already gone */
    }
  }
}

/**
 * The environment for the floor VS Code, with the launching editor's own
 * variables removed.
 *
 * When this script is started from inside VS Code (its integrated terminal,
 * or an extension host), `process.env` carries `ELECTRON_RUN_AS_NODE`, which
 * makes any Electron binary run as plain Node. The floor build then rejects
 * every VS Code flag with `bad option: --extensionDevelopmentPath=...` and
 * exits 1 without a window, so the run reports a webview that never mounted
 * rather than a launch that never happened. `VSCODE_IPC_HOOK` is just as
 * damaging in the other direction: it forwards the launch to the editor that
 * is already running, so the checks would inspect the wrong instance.
 */
function childEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("ELECTRON_") || key.startsWith("VSCODE_")) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function platformSlug() {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  if (process.platform === "darwin") return `darwin-${arch}`;
  if (process.platform === "win32") return arch === "arm64" ? "win32-arm64-archive" : "win32-x64-archive";
  return `linux-${arch}`;
}

function executableIn(dir) {
  if (process.platform === "darwin") {
    const app = fs
      .readdirSync(dir)
      .map((entry) => path.join(dir, entry))
      .find((entry) => entry.endsWith(".app"));
    if (!app) return null;
    // The binary inside Contents/MacOS is named "Electron" in older builds
    // and "Code" in newer ones, so read it rather than assuming either.
    const macOs = path.join(app, "Contents", "MacOS");
    if (!fs.existsSync(macOs)) return null;
    const [binary] = fs.readdirSync(macOs);
    return binary ? path.join(macOs, binary) : null;
  }
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === "code" || entry.name === "Code.exe" || entry.name === "code.exe") return full;
    }
  }
  return null;
}

function run(command, commandArgs, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { stdio: "inherit", ...options });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`))));
  });
}

/**
 * The cached floor build, downloaded on first use.
 *
 * The cache is shared between runs on purpose — it is 120 MB and read-only
 * once populated — so every write into it goes to a pid-private path and is
 * then moved into place. Two concurrent COLD runs used to `curl` into one
 * `vscode.zip` (interleaved writes, corrupt archive) and `unzip -o` into one
 * `app/`, which also made `app/` exist while still half-written, so a third
 * run could take the `existsSync` branch and find no executable. Rename is
 * atomic within a filesystem, so `app/` now appears only complete. This is
 * the second half of #110: the per-run base fixes warm-cache collisions,
 * this fixes cold-cache ones.
 */
async function ensureVsCode(version) {
  const cacheRoot = path.join(os.homedir(), ".cache", "tui-markdown-vscode-floor", version);
  const unpacked = path.join(cacheRoot, "app");
  if (fs.existsSync(unpacked)) {
    const existing = executableIn(unpacked);
    const holds = existing ? versionIn(existing) : null;
    if (existing && holds === version) return existing;
    // The cache is not read-only to everything else on the machine. On macOS
    // the floor build shares the bundle id com.microsoft.VSCode with the
    // user's own VS Code, and Squirrel's ShipIt log shows two installs into
    // THIS tree, with `--disable-updates` already passed below; the tree read
    // 1.138.0 where the floor is 1.85.0. What triggered those installs is not
    // established.
    // The archive is untouched, so unpack it again rather than run a floor
    // check on a build that is not the floor.
    console.log(`cached VS Code under ${unpacked} is ${holds ?? "unreadable"}, not ${version}: unpacking again`);
    fs.rmSync(unpacked, { recursive: true, force: true });
  }
  fs.mkdirSync(cacheRoot, { recursive: true });
  const url = `https://update.code.visualstudio.com/${version}/${platformSlug()}/stable`;
  const archive = path.join(cacheRoot, "vscode.zip");
  if (!fs.existsSync(archive)) {
    console.log(`downloading VS Code ${version} (${platformSlug()})…`);
    const partial = `${archive}.${process.pid}`;
    await run("curl", ["-sSL", "-o", partial, url]);
    fs.renameSync(partial, archive);
  }
  const staging = `${unpacked}.${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  console.log("unpacking…");
  // The linux-* build is a .tar.gz served under the same URL shape; the cache
  // file keeps its historical name, so pick the unpacker by platform.
  if (process.platform === "linux") await run("tar", ["-xzf", archive, "-C", staging]);
  else await run("unzip", ["-q", "-o", archive, "-d", staging]);
  try {
    fs.renameSync(staging, unpacked);
  } catch {
    // Another run finished first. Its tree is as good as ours; drop ours.
    fs.rmSync(staging, { recursive: true, force: true });
  }
  const executable = executableIn(unpacked);
  if (!executable) throw new Error(`no VS Code executable found under ${unpacked}`);
  const holds = versionIn(executable);
  if (holds !== version) throw new Error(`${archive} unpacks to VS Code ${holds}, not ${version}`);
  return executable;
}

/**
 * The version a VS Code tree says it is, from its own product.json: the file
 * `vscode.version` reports at runtime. `null` when it cannot be read.
 */
function versionIn(executable) {
  const product =
    process.platform === "darwin"
      ? path.join(path.dirname(path.dirname(executable)), "Resources", "app", "product.json")
      : path.join(path.dirname(executable), "resources", "app", "product.json");
  try {
    return JSON.parse(fs.readFileSync(product, "utf8")).version ?? null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A free localhost port, so two runs (or a stray VS Code) do not collide.
 *
 * Bind-then-close is a time-of-check race in principle: two runs started in
 * the same instant can be handed the same port. Left as is — the kernel
 * rotates ephemeral ports, so the window is tiny, and unlike the shared
 * user-data dir of #110 a collision here fails loudly (the DevTools attach
 * finds no target) instead of silently inspecting the wrong window.
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** How long one DevTools command may go unanswered before the run gives up. */
const SEND_TIMEOUT_MS = 30000;

/** Minimal DevTools-protocol client over one WebSocket. */
class DevToolsSession {
  constructor(url) {
    this.nextId = 0;
    this.pending = new Map();
    this.contexts = [];
    this.consoleEntries = [];
    this.socket = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.socket.onopen = resolve;
      this.socket.onerror = reject;
    });
    // A pending `send` is settled ONLY by a reply carrying its id, so without
    // this every in-flight command hangs forever the moment the socket goes
    // away, and a hung await is invisible: node empties its event loop and
    // exits 0, printing nothing, so a run that verified NOTHING reports
    // success. That is how this was found.
    this.socket.onclose = () => {
      const closed = new Error("devtools socket closed with the command still in flight");
      for (const { reject } of this.pending.values()) reject(closed);
      this.pending.clear();
      this.isClosed = true;
    };
    this.socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
        return;
      }
      if (message.method === "Runtime.executionContextCreated") {
        this.contexts.push(message.params.context);
      }
      if (message.method === "Runtime.executionContextsCleared") {
        this.contexts = [];
      }
      if (message.method === "Log.entryAdded") {
        this.consoleEntries.push(`${message.params.entry.level}: ${message.params.entry.text}`);
      }
      if (message.method === "Runtime.consoleAPICalled") {
        const text = (message.params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
        this.consoleEntries.push(`${message.params.type}: ${text}`);
      }
    };
  }

  send(method, params = {}) {
    if (this.isClosed) return Promise.reject(new Error(`devtools socket already closed: ${method}`));
    const id = ++this.nextId;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      // Named, bounded failure beats a silent stall. A command that never gets
      // an answer used to wedge the whole run; now it says which one it was.
      // The budget is deliberately far above any real command here: the
      // slowest, an export click, answers in well under a second.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`devtools command timed out after ${SEND_TIMEOUT_MS}ms: ${method}`));
      }, SEND_TIMEOUT_MS);
      const settle = (fn) => (value) => { clearTimeout(timer); fn(value); };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {
      /* already gone */
    }
  }
}

/** The webview's DOM state, or null while it has not mounted yet. */
async function probeWebview(session) {
  const expression = `JSON.stringify({
    href: location.href.slice(0, 40),
    editorMounted: !!document.querySelector('.tiptap'),
    heading: document.querySelector('.tiptap h1')?.textContent ?? null,
    boldText: !!document.querySelector('.tiptap strong'),
    tableRows: document.querySelectorAll('.tiptap table tr').length,
    taskItems: document.querySelectorAll('.tiptap ul[data-type="taskList"] > li').length,
    taskCheckboxes: document.querySelectorAll('.tiptap input[type="checkbox"]').length,
    alerts: document.querySelectorAll('.tiptap [data-type="alert"], .tiptap .alert').length,
    codeBlocks: document.querySelectorAll('.tiptap pre').length,
    mermaidRendered: document.querySelectorAll('.mermaid-preview[data-rendered="true"]').length,
    mermaidErrors: document.querySelectorAll('.mermaid-err-msg').length,
    mermaidStuck: document.querySelectorAll('.mermaid-loading').length,
    // Did the plugin ever get as far as SCHEDULING a render? It sets
    // data-mermaid-src inside a requestAnimationFrame callback, and Chromium
    // does not run rAF for a window it considers not visible. Scheduled but
    // not rendered means slow; not even scheduled means the callback never
    // ran, which no timeout can fix (#112).
    mermaidScheduled: document.querySelectorAll('.mermaid-preview[data-mermaid-src]').length,
    // --- 3.0 lazy artifacts and rendering (#85). KaTeX has the same failure
    // surface as mermaid: a nonce-bearing <script>, plus a stylesheet whose
    // font URLs are relative, so it can fail in ways jsdom cannot see. The
    // math NODES existing while katexRendered is 0 separates "the parser
    // worked and the renderer did not" from "neither ran".
    katexRendered: document.querySelectorAll('.tiptap .katex').length,
    mathNodes: document.querySelectorAll('.tiptap .inline-math, .tiptap .block-math').length,
    kbdMarks: document.querySelectorAll('.tiptap kbd').length,
    detailsNodes: document.querySelectorAll('.tiptap details').length,
    hidden: document.hidden,
    visibility: document.visibilityState,
    metadataPanel: !!document.querySelector('#metadata-panel'),
    toolbar: !!document.querySelector('.editor-toolbar, #toolbar'),
    bodyClass: document.body.className.slice(0, 80),
    // --- 2.17 surfaces. Structure only; the drive phase below operates them.
    // An image with a width is an Image NODE since #120, not a raw-HTML badge,
    // so an img[width] selector finding it is the whole claim of that issue.
    // A raw-html-block counting it instead would be the regression.
    images: document.querySelectorAll('.tiptap img').length,
    sizedImages: document.querySelectorAll('.tiptap img[width]').length,
    rawHtmlBadges: document.querySelectorAll('.tiptap .raw-html-block').length,
    wordCountText: document.getElementById('word-count')?.textContent ?? null,
    searchReplaceToggle: !!document.getElementById('search-toggle-replace'),
    lightboxOverlay: !!document.getElementById('lightbox-overlay')
  })`;
  for (const context of session.contexts) {
    try {
      const result = await session.send("Runtime.evaluate", {
        expression,
        contextId: context.id,
        returnByValue: true,
      });
      const value = JSON.parse(result.result.value);
      if (value.editorMounted) return { ...value, contextId: context.id };
    } catch {
      /* context went away, or belongs to another frame */
    }
  }
  return null;
}

/**
 * Type one character and remove it again inside a single debounce window,
 * then leave the document alone (#111).
 *
 * What this pins: a round trip through the editor that ends where it started
 * must not reach the file. The webview posts `editor.getMarkdown()`, not the
 * text it was given, and `sample.md` is deliberately not a fixed point under
 * that serializer, so ANY transaction arriving after the load guard drops
 * rewrites the user's file with normalizations they never asked for. #111 is
 * that, fired by something during load; this is the same defect driven on
 * purpose, which makes it deterministic instead of a coin flip.
 *
 * Both keystrokes must land inside one 300 ms debounce window, so that one
 * `edit` is posted and its content is the round-tripped document. If they
 * drift apart the first post has already gone and the check fails on
 * unpatched code AND patched code: a false red, never a false green, and the
 * measured gap is in the detail so the next reader can see that is what
 * happened.
 *
 * It proves the guard exists. It does NOT prove the load-time transaction
 * that #111 actually observed is covered; nothing here fires that.
 */
async function driveTransientKeystroke(base, session, contextId) {
  const marker = path.join(base, "phase-transient");
  const donePath = path.join(base, "phase-transient-done");
  const finish = (detail) => {
    try {
      fs.writeFileSync(donePath, detail, "utf8");
    } catch {
      /* the base is gone; the run is over anyway */
    }
    return detail;
  };

  if (!session || contextId == null) return finish("FAIL no webview context to drive");

  const deadline = Date.now() + 45000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await sleep(500);
  if (!fs.existsSync(marker)) return "FAIL extension host never signalled phase-transient";

  const evaluate = async (expression) => {
    const result = await session.send("Runtime.evaluate", {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "evaluate threw");
    return result.result.value;
  };

  try {
    // Caret at the end of the first paragraph, the same placement the
    // FLOORPROBE phase uses.
    const before = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      if (!root) return null;
      const target = root.querySelector('p');
      if (!target) return null;
      root.focus();
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return target.textContent;
    })()`);
    if (before === null) return finish("FAIL could not place the caret");

    const started = Date.now();
    await session.send("Input.insertText", { text: TRANSIENT_CHAR });
    // A real Backspace, not a DOM mutation: ProseMirror's own key handling and
    // its DOM observer are part of what is being exercised.
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type,
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
    }
    const gap = Date.now() - started;

    await sleep(1200); // 300ms debounce, the host's WorkspaceEdit, and slack
    // The TARGET PARAGRAPH's text, not the whole `.tiptap`: that also carries
    // the text inside the rendered mermaid SVG and the code-block language
    // badge, which the plugins rebuild whenever the document is replaced. On
    // unpatched code this phase provokes exactly such a replacement, the very
    // bug being measured, so comparing the whole subtree would report the
    // symptom as a broken probe. Re-queried rather than held: a `setContent`
    // discards the old element.
    const after = await evaluate(
      `document.querySelector('.tiptap')?.querySelector('p')?.textContent ?? null`,
    );
    if (after !== before) {
      let at = 0;
      while (at < before.length && at < after.length && before[at] === after[at]) at++;
      return finish(
        `FAIL the editor did not return to its starting text (gap ${gap}ms); ` +
          `len ${before.length}->${String(after).length}, first difference at ${at}: ` +
          `${JSON.stringify(before.slice(Math.max(0, at - 20), at + 20))} -> ` +
          `${JSON.stringify(String(after).slice(Math.max(0, at - 20), at + 20))}`,
      );
    }
    return finish(`typed and removed ${JSON.stringify(TRANSIENT_CHAR)} ${gap}ms apart, debounce 300ms`);
  } catch (err) {
    return finish(`FAIL threw: ${err.message}`);
  }
}

/**
 * Type, then press the save keystroke before the 300 ms debounce has fired
 * (#167). The host decides the rounds and reads the answer (the file on disk
 * and `document.isDirty`); this side only types and presses keys.
 *
 * The save is a REAL key event, never `workbench.action.files.save`: the path
 * under test is the user's, where the keydown leaves the webview through VS
 * Code's own forwarding and the workbench resolves it to the save command.
 * Calling the command would skip exactly the ordering #167 is about.
 *
 * Rounds rendezvous one at a time on `phase-saveflush-<i>`, whose content is
 * the mode: `slow` waits past the debounce before pressing (the control, which
 * proves the keystroke reaches the save command on this build at all, so a
 * red fast round cannot be a keybinding that never fired), `fast` presses at
 * once. `phase-saveflush-end` ends the loop. Each round types its own token,
 * so a round can only be satisfied by its own text.
 */
async function driveSaveFlush(base, session, contextId) {
  const roundMarker = (i) => path.join(base, `phase-saveflush-${i}`);
  const endMarker = path.join(base, "phase-saveflush-end");
  const write = (file, value) => {
    try {
      fs.writeFileSync(file, JSON.stringify(value), "utf8");
    } catch {
      /* the base is gone; the run is over anyway */
    }
  };
  // Ctrl on linux and windows, Cmd on darwin: CDP modifier bits 2 and 4.
  const isMac = process.platform === "darwin";
  const modifiers = isMac ? 4 : 2;
  const modKey = isMac
    ? { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, nativeVirtualKeyCode: 91 }
    : { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17 };

  const evaluate = async (expression) => {
    const result = await session.send("Runtime.evaluate", {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "evaluate threw");
    return result.result.value;
  };

  for (let i = 0; ; i++) {
    const deadline = Date.now() + 45000;
    while (!fs.existsSync(roundMarker(i)) && !fs.existsSync(endMarker) && Date.now() < deadline) {
      await sleep(100);
    }
    if (!fs.existsSync(roundMarker(i))) return;
    const doneFile = path.join(base, `phase-saveflush-${i}-done`);
    if (!session || contextId == null) {
      write(doneFile, { error: "no webview context to drive" });
      continue;
    }
    const mode = fs.readFileSync(roundMarker(i), "utf8").trim();
    const token = `SAVEFLUSH${i}X`;
    try {
      // Caret at the end of the first paragraph, re-placed every round: the
      // save between rounds can reach the webview as an update.
      const placed = await evaluate("(() => {" +
        "const root = document.querySelector('.tiptap');" +
        "if (!root) return 'no .tiptap';" +
        "const target = root.querySelector('p');" +
        "if (!target) return 'no paragraph';" +
        "root.focus();" +
        "const range = document.createRange();" +
        "range.selectNodeContents(target);" +
        "range.collapse(false);" +
        "const sel = window.getSelection();" +
        "sel.removeAllRanges();" +
        "sel.addRange(range);" +
        "return 'ok';" +
      "})()");
      if (placed !== "ok") throw new Error(`caret: ${placed}`);

      const started = Date.now();
      await session.send("Input.insertText", { text: token });
      if (mode === "slow") await sleep(1200);
      const pressedAt = Date.now();
      await session.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers, ...modKey });
      await session.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        modifiers,
        key: "s",
        code: "KeyS",
        windowsVirtualKeyCode: 83,
        nativeVirtualKeyCode: 83,
      });
      await session.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        modifiers,
        key: "s",
        code: "KeyS",
        windowsVirtualKeyCode: 83,
        nativeVirtualKeyCode: 83,
      });
      await session.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 0, ...modKey });
      const gap = pressedAt - started;
      // The debounce, the host's WorkspaceEdit, the save, and a late edit
      // marking the document dirty again: all of it inside this wait.
      await sleep(1500);
      const inEditor = await evaluate(
        "(document.querySelector('.tiptap')?.textContent ?? '').includes(" + JSON.stringify(token) + ")",
      );
      write(doneFile, { token, mode, gapMs: gap, inEditor });
    } catch (err) {
      write(doneFile, { token, mode, error: `threw: ${err.message}` });
    }
  }
}

/**
 * Operate each 2.17 editing surface in the live webview and report one result
 * per surface (#84).
 *
 * These exist because the wave that built those surfaces could add none of
 * them: four branches editing this file at once is the collision the wave was
 * organised to avoid, so the coordinator took the checks. Until they landed,
 * nothing automated touched the slash menu, the bubble menu, the link popover,
 * the lightbox's focus handling or the table menu's keyboard path, and the
 * acceptance for all of them read "verify by hand", which nobody had done.
 *
 * Every probe here drives the REAL element, through a real event, and asserts
 * on what the page then looks like. None of them reaches into module state:
 * the webview deliberately does not publish its internals on `window`, and
 * adding a hook to the shipped bundle to make testing easier would put test
 * scaffolding in production.
 *
 * The document is a per-run temp copy, so these are free to modify it. They
 * run AFTER the read-only phase has recorded its checks, for the same reason
 * the typing probe does.
 */
/**
 * Put the pointer on a plain paragraph and report where the drag handle ended
 * up, re-measuring before EVERY move.
 *
 * Measuring once and then hovering in a loop is what made this probe report
 * working code as broken: earlier probes leave the caret near the end of the
 * document, ProseMirror scrolls the caret back into view on its next
 * transaction, and the coordinates captured before that scroll then land on
 * whatever block slid under them. A mermaid preview is the usual winner, and
 * the handle does not attach to one, so the probe compared a handle beside a
 * paragraph against a diagram nobody was pointing at.
 *
 * The loop therefore re-measures each attempt and only accepts a reading
 * where the pointer is genuinely over a `.tiptap > p`. What the caller asserts
 * is unchanged: the handle must line up with the block under the pointer.
 *
 * Every position here is asked of the page with elementFromPoint, the same
 * coordinates the pointer uses, and never read from a rect inside `.tiptap`.
 * While the editor was zoomed with CSS zoom those rects were real/zoom under
 * VS Code's legacy zoom (AGENTS.md, the zoom bullet), and comparing them with
 * the handle, which sits outside the zoom, is how the zoom check agreed with
 * a misplaced handle. The zoom is a transform now and the rects are honest,
 * but a probe that asks the page what is under the pointer cannot be fooled
 * by the next thing that makes them lie.
 *
 * `selector` and `tag` pick another top-level block instead of a paragraph; the heading
 * gutter check hovers the `h1`, and gets the same re-measuring for free.
 */
async function hoverParagraphForHandle(
  evaluate, session, sleepShort, beat = () => {},
  { selector = ".tiptap > p", tag = "P", attempts = 14 } = {},
) {
  let spot = null;
  let handle = { present: false, inContainer: false };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // The host measures patience against the heartbeat, and a retry loop this
    // long is exactly where a probe goes quiet for minutes when the window is
    // covered and every evaluate is throttled. Beat per attempt, not per check.
    beat();
    spot = await evaluate(`(() => {
      // Direct children of .tiptap only. A nested <p> can sit inside a mermaid
      // preview or an alert, and hovering its centre then lands on the wrapper
      // rather than on the paragraph.
      const blocks = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      if (blocks.length === 0) return null;
      const container = document.getElementById('editor-container');
      const cr = container.getBoundingClientRect();
      // Found by asking what is UNDER the pointer, never from a rect read
      // inside .tiptap (see the doc comment above). The column is centred in
      // the container, so a vertical line through the container's middle
      // crosses every block.
      const x = Math.round(cr.left + cr.width / 2);
      const scan = () => {
        const rows = new Map();
        const y0 = Math.max(0, Math.ceil(cr.top) + 2);
        const y1 = Math.min(window.innerHeight || 0, Math.floor(cr.bottom) - 2);
        for (let y = y0; y <= y1; y += 2) {
          const hit = document.elementFromPoint(x, y);
          const b = hit && hit.closest ? hit.closest('.tiptap > *') : null;
          if (!b) continue;
          const row = rows.get(b);
          if (!row) rows.set(b, { top: y, bottom: y, clippedTop: y === y0 });
          else if (row.bottom >= y - 2) row.bottom = y;
        }
        return rows;
      };
      const visible = (rows) => blocks.find((b) => {
        const row = rows.get(b);
        return row && !row.clippedTop && row.bottom < Math.floor(cr.bottom) - 4 && row.bottom - row.top >= 6;
      });
      let rows = scan();
      let target = visible(rows);
      const scrolled = !target;
      if (!target) {
        blocks[0].scrollIntoView({ block: 'center' });
        rows = scan();
        target = visible(rows);
      }
      if (!target) return { x: -1, y: -1 };
      const row = rows.get(target);
      return {
        x,
        y: Math.round((row.top + row.bottom) / 2),
        blockTop: row.top,
        blockHeight: row.bottom - row.top,
        label: ${JSON.stringify(tag + ":")} + (target.textContent || '').trim().slice(0, 18),
        scrollTop: container ? Math.round(container.scrollTop) : 0,
        scrolled,
      };
    })()`);
    if (!spot) throw new Error(`no ${selector} to hover`);
    if (spot.y < 0 || spot.x < 0) throw new Error(`paragraph off screen at ${spot.x},${spot.y}`);
    // Upstream listens to `mousemove` through handleDOMEvents, and one event at
    // a standstill is not a move, so the pointer crosses the block.
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: spot.x - 12, y: spot.y, button: "none", clickCount: 0,
    });
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: spot.x, y: spot.y, button: "none", clickCount: 0,
    });
    await sleepShort();
    handle = await evaluate(`(() => {
      const POINTER_X = ${spot.x};
      const POINTER_Y = ${spot.y};
      const el = document.querySelector('.drag-handle');
      const container = document.getElementById('editor-container');
      if (!el) return { present: false, inContainer: false, top: null };
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const describe = (b) => b ? b.tagName + ':' + (b.textContent || '').trim().slice(0, 18) : null;
      const hit = document.elementFromPoint(POINTER_X, POINTER_Y);
      // The block the handle stands beside, asked of the page at a point to
      // its right, in the same coordinates the pointer uses. This used to be
      // the block whose rect centre was nearest the handle's, which compared
      // the handle (outside the zoom) against rects inside it and so, under
      // the CSS zoom the editor used to have, agreed with a misplaced handle
      // at every zoom but 1.0.
      const mid = r.top + r.height / 2;
      const beside = document.elementFromPoint(r.right + 40, mid);
      const best = beside && beside.closest ? beside.closest('.tiptap > *') : null;
      let gapToBlock = null;
      for (let gx = Math.ceil(r.right); gx <= r.right + 120; gx += 1) {
        const at = document.elementFromPoint(gx, mid);
        if (at && at.closest && at.closest('.tiptap > *')) { gapToBlock = Math.round(gx - r.right); break; }
      }
      return {
        present: true,
        top: Math.round(r.top),
        left: Math.round(r.left),
        zoom: (document.getElementById('btn-zoom-reset') || {}).textContent || null,
        gapToBlock,
        // Upstream coalesces its mousemove handler into requestAnimationFrame
        // AND latches the id until that frame runs, so a window nothing is
        // painting leaves the handle frozen wherever it last stood, and no
        // number of retries can move it. Reported, not asserted: the run is
        // then measuring the window manager, and this is what says so.
        visibility: document.visibilityState,
        handlePosition: cs.position,
        handleStyleTop: cs.top,
        // floating-ui writes a TRANSFORM by default and leaves the top style at
        // 0, so waiting for that to change waits forever. This is what says the
        // handle has actually been placed. (No backticks in here: they end the
        // template literal, which AGENTS.md warns about.)
        placed: cs.top !== "auto" && cs.top !== "0px",
        containerScrollTop: container ? Math.round(container.scrollTop) : null,
        offsetParent: el.offsetParent ? (el.offsetParent.id || el.offsetParent.tagName) : null,
        underPointer: describe(hit && hit.closest ? hit.closest('.tiptap > *') : null),
        handleRow: describe(best),
        // Outside the zoomed .tiptap, so the handle is not scaled twice.
        inContainer: !!el.closest('#editor-container') && !el.closest('.tiptap'),
      };
    })()`);
    // Accept only a reading taken with the pointer genuinely on a paragraph AND
    // with the view still where it was when the pointer moved. The handle is
    // placed once, in an animation frame after the move; if the editor scrolls
    // in between (ProseMirror pulling the caret back into view is the usual
    // cause) the handle is left beside whatever block has moved into its old
    // row, and the reading measures the scroll, not the handle.
    const onParagraph = typeof handle.underPointer === "string" && handle.underPointer.startsWith(`${tag}:`);
    const stillSteady = handle.containerScrollTop === spot.scrollTop;
    // The handle is placed in an animation frame AFTER the move, so a reading
    // taken the instant the pointer is right can still show it at its previous
    // block. Waiting for the pointer alone accepted exactly that and the check
    // then failed on a handle that was merely one frame behind. Keep hovering
    // until it lines up; a handle that never does exhausts the attempts and the
    // caller reports the last reading, which is the red that matters.
    const linesUp = handle.underPointer != null && handle.underPointer === handle.handleRow;
    if (handle.present && handle.placed && onParagraph && stillSteady && linesUp) break;
    // A window that lost the front mid-run gets no animation frames, the
    // placement never runs and no number of retries can fix it: the gate at the
    // top of driveSurfaces measures once and something took the front after it.
    // Raise it again here rather than spending the remaining attempts measuring
    // the window manager.
    if (handle.visibility && handle.visibility !== "visible") {
      await raiseWindow(floorPid);
      await sleep(600);
    }
  }
  return { spot, handle };
}

/**
 * Put the caret in a visible top-level paragraph with a REAL press and release.
 *
 * The #173 and #174 checks both INSERT AT THE CARET, and by the time they run
 * the caret is whatever the last probe left behind. A caret parked in a code
 * block, a table cell or a mermaid preview takes the insertion somewhere the
 * host reading cannot see, and the check then reports a working feature as
 * broken. A scripted DOM range is not an alternative (AGENTS.md: it does not
 * reach ProseMirror), so this presses the mouse over a paragraph row found by
 * asking the page what is UNDER the pointer, and then CONFIRMS the selection
 * really moved by reading the block that holds the DOM selection anchor.
 *
 * The retry loop waits for the thing it asserts: the caret landing in a
 * paragraph, not merely for a paragraph being on screen.
 *
 * `target` is what `findWebviewByHeading` returns, which carries the session
 * the input has to go through: `Input.*` is per-target, and the wave-11
 * coordinator is handed a list of sessions rather than the one the webview
 * happens to live in.
 */
async function clickTopLevelParagraph(target, beat = () => {}, attempts = 8) {
  const session = target.session;
  let last = { ok: false, why: "never attempted" };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    beat();
    const spot = await target.evaluate(
      "(() => {" +
      "const container = document.getElementById('editor-container');" +
      "if (!container) return null;" +
      "const cr = container.getBoundingClientRect();" +
      "const x = Math.round(cr.left + cr.width / 2);" +
      "const y0 = Math.max(0, Math.ceil(cr.top) + 2);" +
      "const y1 = Math.min(window.innerHeight || 0, Math.floor(cr.bottom) - 2);" +
      "for (let y = y0; y <= y1; y += 4) {" +
      "  const el = document.elementFromPoint(x, y);" +
      "  const p = el && el.closest ? el.closest('.tiptap > p') : null;" +
      "  if (p) return { x, y, label: 'P:' + (p.textContent || '').trim().slice(0, 18) };" +
      "}" +
      "const first = document.querySelector('.tiptap > p');" +
      "if (first) first.scrollIntoView({ block: 'center' });" +
      "return null;" +
      "})()",
    );
    if (spot && spot.y >= 0) {
      const common = { x: spot.x, y: spot.y, button: "left", clickCount: 1 };
      await session.send("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...common });
      await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...common });
      await sleep(200);
      const caret = await target.evaluate(
        "(() => {" +
        "const sel = window.getSelection();" +
        "const a = sel && sel.rangeCount ? sel.anchorNode : null;" +
        "const el = a ? (a.nodeType === 1 ? a : a.parentElement) : null;" +
        "const b = el && el.closest ? el.closest('.tiptap > *') : null;" +
        "return b ? b.tagName + ':' + (b.textContent || '').trim().slice(0, 60) : null;" +
        "})()",
      );
      last = { ok: false, spot, caret };
      if (typeof caret === "string" && caret.startsWith("P:")) {
        return { ok: true, spot, caret };
      }
    } else {
      last = { ok: false, why: "no visible .tiptap > p on screen", spot };
      await sleep(300);
    }
  }
  return last;
}

async function driveSurfaces(evaluate, session, sessions, beat = () => {}) {
  const results = [];
  // Every recorded check is also a heartbeat. The host waits on THIS, not on a
  // fixed clock, so adding probes here can never again push the drive past the
  // other side's patience and lose every check after the tipping point.
  const add = (name, ok, detail) => {
    results.push({ name, ok, detail });
    beat();
  };

  const sleepShort = () => sleep(400);

  // --- A code block header button must leave the editor responsive ----------
  // The handlers used to write CSS classes onto the <pre>, DOM ProseMirror owns.
  // The observer saw the write, re-rendered, the widget was rebuilt, its restore
  // step wrote again: the renderer spun forever and the editor was dead until
  // the tab was closed. A liveness read after a REAL press/release is the only
  // thing that catches it; a JS .click() does not reproduce it.
  const pressAt = async (x, y) => {
    await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", clickCount: 0 });
    await session.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  };
  const aliveIn = async () => {
    const t0 = Date.now();
    await evaluate("(() => 'alive')()");
    return Date.now() - t0;
  };
  try {
    // Control first: the same events on ordinary content. Without it a hang
    // here could be blamed on the dispatch rather than on the button.
    const p = await evaluate("(() => {" +
      "const el = document.querySelector('.tiptap > p');" +
      "if (!el) return null;" +
      "el.scrollIntoView({ block: 'center' });" +
      "const r = el.getBoundingClientRect();" +
      "return { x: Math.round(r.left + 8), y: Math.round(r.top + r.height / 2) };" +
    "})()");
    if (!p) throw new Error("no paragraph for the control");
    await pressAt(p.x, p.y);
    const controlMs = await aliveIn();

    const notes = [`control=${controlMs}ms`];
    let allAlive = true;
    for (const sel of [".code-wrap-btn", ".code-lines-btn"]) {
      const target = await evaluate("(() => {" +
        "const pre = document.querySelector('.tiptap pre');" +
        "if (!pre) return null;" +
        "pre.scrollIntoView({ block: 'center' });" +
        "const b = pre.querySelector('" + sel + "');" +
        "if (!b) return null;" +
        "const r = b.getBoundingClientRect();" +
        "return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };" +
      "})()");
      if (!target) { notes.push(`${sel}=not found`); allAlive = false; break; }
      try {
        await pressAt(target.x, target.y);
        notes.push(`${sel}=alive after ${await aliveIn()}ms`);
      } catch (err) {
        notes.push(`${sel}=HUNG (${err.message})`);
        allAlive = false;
        break;
      }
    }
    // What the click was for, read only if the editor survived to be asked.
    let applied = "not read";
    if (allAlive) {
      try {
        applied = await evaluate("(() => {" +
          "const pre = document.querySelector('.tiptap pre');" +
          "return JSON.stringify({ preClass: pre.className, gutters: document.querySelectorAll('.code-line-numbers').length });" +
        "})()");
      } catch (err) { applied = `err:${err.message.slice(0, 40)}`; }
    }
    add(
      "a code block header button click leaves the renderer responsive",
      allAlive,
      notes.join(" | ") + " | " + applied,
    );
    if (!allAlive) return results;
  } catch (err) {
    add("a code block header button click leaves the renderer responsive", false, `threw: ${err.message}`);
    return results;
  }

  // --- The window is actually on screen -------------------------------------
  // Chromium runs no animation frames for a window it considers not visible,
  // and half these surfaces are positioned from inside one. A covered window
  // therefore does not produce a few odd readings, it produces a dozen reds
  // that all look like product defects and none of which are: that is exactly
  // what a run with another window on top printed while this check was being
  // written. The window is raised at launch, but anything can take the front
  // in the minutes since, so this raises it again and, either way, SAYS what
  // it found before the first surface is touched.
  try {
    let visibility = await evaluate(`document.visibilityState`);
    let reraise = "not needed";
    if (visibility !== "visible") {
      reraise = await raiseWindow(floorPid);
      await sleep(1000);
      visibility = await evaluate(`document.visibilityState`);
    }
    add(
      "the VS Code window is on screen when the surfaces start",
      visibility === "visible",
      `visibility=${visibility} reraise=${reraise}; measured ONCE, here: the front ` +
        `can be taken again later, which is why each drag-handle check reports its own ` +
        `visibility. Red here means every position-dependent check below is measuring ` +
        `the window manager rather than the editor`,
    );
  } catch (err) {
    add("the VS Code window is on screen when the surfaces start", false, `threw: ${err.message}`);
  }

  // --- Table context menu, keyboard path (#118) -----------------------------
  // Runs FIRST among the surfaces, because it is the only one that needs the
  // editor to still hold real focus: the plugin bails unless the ProseMirror
  // SELECTION is in a table, and ProseMirror only syncs its selection from the
  // DOM while its view has focus. Every later probe moves focus somewhere else.
  //
  // Three earlier versions of this probe failed for three different reasons and
  // all three reported a working menu as broken. Scripted range without a
  // selectionchange: never synced. A DevTools click at the cell's coordinates:
  // those are the webview IFRAME's viewport coordinates, and Input events are
  // dispatched in the top-level page's, so the click landed elsewhere. And
  // reading `defaultPrevented` as proof the plugin ran: the VS Code webview
  // cancels contextmenu itself, so that bit is true either way. Hence the
  // explicit `selectionInCell` precondition below; if it is false the detail
  // says so instead of blaming the menu.
  try {
    // A DOM range plus a synthetic `selectionchange` puts the BROWSER selection
    // in the cell but leaves ProseMirror's own selection wherever it was, and
    // the alignment command reads ProseMirror's. That is why an earlier version
    // of this probe saw the menu open, the focus rove and Enter do nothing, and
    // nearly reported a working command as broken for the second time.
    //
    // A synthetic mousedown/mouseup carrying the cell's centre coordinates does
    // reach ProseMirror: its handler reads `posAtCoords` off the event, and a
    // DOM event's clientX/clientY are relative to THIS frame, unlike a
    // DevTools Input event, which is dispatched in the top-level page's
    // coordinates and lands somewhere else entirely.
    const placed = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      const cell = root?.querySelector('table td, table th');
      if (!cell) return 'no table cell';
      root.focus();
      const r = cell.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, view: window, button: 0,
                   clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      cell.dispatchEvent(new MouseEvent('mousedown', at));
      cell.dispatchEvent(new MouseEvent('mouseup', at));
      cell.dispatchEvent(new MouseEvent('click', at));
      const range = document.createRange();
      range.selectNodeContents(cell);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      return 'ok';
    })()`);
    if (placed !== "ok") throw new Error(placed);
    await sleep(600);

    const fired = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      const cell = root?.querySelector('table td, table th');
      const sel = window.getSelection();
      const anchor = sel?.anchorNode;
      const anchorEl = anchor?.nodeType === 1 ? anchor : anchor?.parentElement;
      const selectionInCell = !!anchorEl?.closest?.('td, th');
      const rect = cell.getBoundingClientRect();
      cell.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true,
        clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
      }));
      return {
        selectionInCell,
        focusInEditor: !!document.activeElement?.closest?.('.tiptap'),
        // Read in the same turn: showContextMenu appends synchronously.
        openedImmediately: !!document.querySelector('.table-context-menu'),
      };
    })()`);
    await sleep(300);

    const menu = await evaluate(`(() => {
      const el = document.querySelector('.table-context-menu');
      if (!el) return { open: false };
      const items = el.querySelectorAll('button.table-ctx-item');
      return {
        open: true,
        items: items.length,
        alignEntries: Array.from(items).filter((b) => /align/i.test(b.textContent ?? '')).length,
        focusInside: !!(document.activeElement && el.contains(document.activeElement)),
        focusLabel: document.activeElement?.textContent?.trim()?.slice(0, 24) ?? null,
      };
    })()`);
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40,
      });
    }
    await sleep(300);
    const moved = await evaluate(
      `document.activeElement?.textContent?.trim()?.slice(0, 24) ?? null`,
    );
    // Walk to an alignment entry and press Enter. This is the DEFECT #118
    // fixed: items were bound to `mousedown`, so a focused item did nothing on
    // Enter. Focus moving and Escape closing were true before the fix too, so
    // without this the check does not cover the thing the issue was about.
    let steps = 0;
    let focusLabel = moved;
    while (steps < 14 && !/align/i.test(String(focusLabel ?? ""))) {
      for (const type of ["keyDown", "keyUp"]) {
        await session.send("Input.dispatchKeyEvent", {
          type, key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40,
        });
      }
      await sleep(120);
      focusLabel = await evaluate(`document.activeElement?.textContent?.trim()?.slice(0, 24) ?? null`);
      steps += 1;
    }
    const reachedAlign = /align/i.test(String(focusLabel ?? ""));
    const alignBefore = await evaluate(
      `document.querySelector('.tiptap table td, .tiptap table th')?.style.textAlign || '(none)'`,
    );
    if (reachedAlign) {
      for (const type of ["keyDown", "keyUp"]) {
        await session.send("Input.dispatchKeyEvent", {
          type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
        });
      }
      await sleep(600);
    }
    const alignAfter = await evaluate(
      `document.querySelector('.tiptap table td, .tiptap table th')?.style.textAlign || '(none)'`,
    );
    // REPORTED, NOT ASSERTED, and the difference is the point.
    //
    // Enter reaching a focused item is the defect #118 fixed (items used to be
    // bound to `mousedown`), so it is the one thing here worth proving, and
    // this harness cannot prove it. The alignment command reads ProseMirror's
    // selection, ProseMirror syncs its selection from the DOM only while its
    // view holds focus, and in this window `root.focus()` does not take:
    // `focusInEditor` is false in every run. A synthetic mousedown carrying the
    // cell's own coordinates does not fix it either; that was tried.
    //
    // So `enterChangedAlign=false` here means the SELECTION never got into the
    // table, not that Enter did nothing. Asserting on it would fail a working
    // feature, which is the mistake three earlier versions of this probe made.
    // The line stays in `docs/manual-checks.md`, and the number is printed so a
    // future run that does manage it is visible immediately.
    const enterActivated = reachedAlign && alignAfter !== alignBefore;

    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
    }
    await sleep(400);
    const closed = await evaluate(`!document.querySelector('.table-context-menu')`);
    add(
      "table context menu is operable from the keyboard and offers alignment",
      fired.selectionInCell && menu.open && menu.alignEntries >= 3 && menu.focusInside &&
        moved !== menu.focusLabel && closed,
      `selectionInCell=${fired.selectionInCell} focusInEditor=${fired.focusInEditor} ` +
        `openedImmediately=${fired.openedImmediately} open=${menu.open} items=${menu.items ?? 0} ` +
        `alignEntries=${menu.alignEntries ?? 0} focusInside=${menu.focusInside} ` +
        `focus=${JSON.stringify(menu.focusLabel ?? null)} afterArrowDown=${JSON.stringify(moved)} ` +
        `reachedAlignIn=${steps}steps(${JSON.stringify(focusLabel ?? null)}) ` +
        `enterChangedAlign=${enterActivated} (${alignBefore}->${alignAfter}; reported, not asserted: focusInEditor=false means the ProseMirror selection never reached the table) closedOnEscape=${closed}`,
    );
  } catch (err) {
    add("table context menu is operable from the keyboard and offers alignment", false, `threw: ${err.message}`);
  }

  // --- Block keys: Alt+ArrowDown / Alt+ArrowUp / Mod+Enter (#178) -----------
  // Unit and seam tests call the command functions directly on a headless
  // Editor. Only a live workbench can prove:
  //   1. Alt+ArrowDown / Alt+ArrowUp reach ProseMirror inside the webview
  //      iframe without VS Code's own `editor.action.moveLinesDownAction`
  //      intercepting them or touching the frontmatter textarea;
  //   2. Mod+Enter runs `BlockKeysExtension` ahead of StarterKit's `HardBreak`
  //      (which binds the same chord and would insert a `<br>` inside the
  //      paragraph instead of a new sibling paragraph below it).
  // Restores the block order and removes the inserted empty paragraph before
  // returning so every later probe sees the document it expects.
  try {
    const isMac = process.platform === "darwin";
    const modMask = isMac ? 4 : 2;
    const modKey = isMac
      ? { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, nativeVirtualKeyCode: 91 }
      : { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17 };
    const altKey = { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18 };

    const target = await evaluate("(() => {" +
      "const p = document.querySelector('.tiptap > p');" +
      "if (!p) return null;" +
      "p.scrollIntoView({ block: 'center' });" +
      "const r = p.getBoundingClientRect();" +
      "return { x: Math.round(r.left + 8), y: Math.round(r.top + r.height / 2) };" +
    "})()");
    if (!target) throw new Error("no top-level paragraph for #178");
    await pressAt(target.x, target.y);
    await sleepShort();

    const readBlocks = "(() => {" +
      "const root = document.querySelector('.tiptap');" +
      "if (!root) return null;" +
      "const describe = (b) => {" +
        "if (!b) return null;" +
        "if ((b.matches && b.matches('.mermaid-preview')) || (b.querySelector && b.querySelector('.mermaid-preview'))) return b.tagName + ':MERMAID';" +
        "return b.tagName + ':' + (b.textContent || '').trim().slice(0, 14);" +
      "};" +
      "const children = Array.from(root.querySelectorAll(':scope > *'));" +
      "const blocks = children.map(describe);" +
      "const sel = window.getSelection();" +
      "const anchor = sel && sel.rangeCount ? sel.anchorNode : null;" +
      "const anchorEl = anchor ? (anchor.nodeType === 1 ? anchor : anchor.parentElement) : null;" +
      "const caretBlockEl = anchorEl && anchorEl.closest ? anchorEl.closest('.tiptap > *') : null;" +
      "const firstP = root.querySelector(':scope > p');" +
      "return {" +
        "blocks," +
        "order: blocks.join('|')," +
        "count: blocks.length," +
        "caretIndex: caretBlockEl ? children.indexOf(caretBlockEl) : -1," +
        "caretTag: describe(caretBlockEl)," +
        "brInFirstP: firstP ? firstP.querySelectorAll('br').length : -1," +
        "frontmatter: (document.getElementById('metadata-textarea') || {}).value || ''," +
      "};" +
    "})()";

    const placed = await evaluate("(() => {" +
      "const root = document.querySelector('.tiptap');" +
      "const p = root ? root.querySelector(':scope > p') : null;" +
      "if (!root || !p) return 'no paragraph';" +
      "root.focus();" +
      "const range = document.createRange();" +
      "range.selectNodeContents(p);" +
      "range.collapse(false);" +
      "const sel = window.getSelection();" +
      "sel.removeAllRanges();" +
      "sel.addRange(range);" +
      "return 'ok';" +
    "})()");
    if (placed !== "ok") throw new Error("caret: " + placed);
    await sleepShort();

    const before = await evaluate(readBlocks);
    if (!before || before.caretIndex < 0) throw new Error("could not read initial block state");
    const sourceTag = before.blocks[before.caretIndex];
    const neighbourTag = before.blocks[before.caretIndex + 1] ?? null;

    // 1. Alt+ArrowDown moves the paragraph past its next sibling block.
    await session.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 1, ...altKey });
    await session.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown", modifiers: 1, key: "ArrowDown", code: "ArrowDown",
      windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40,
    });
    await session.send("Input.dispatchKeyEvent", {
      type: "keyUp", modifiers: 1, key: "ArrowDown", code: "ArrowDown",
      windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40,
    });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 0, ...altKey });
    await sleepShort();
    const afterDown = await evaluate(readBlocks);

    // 2. Alt+ArrowUp moves the paragraph back to its original index.
    await session.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 1, ...altKey });
    await session.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown", modifiers: 1, key: "ArrowUp", code: "ArrowUp",
      windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38,
    });
    await session.send("Input.dispatchKeyEvent", {
      type: "keyUp", modifiers: 1, key: "ArrowUp", code: "ArrowUp",
      windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38,
    });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 0, ...altKey });
    await sleepShort();
    const afterUp = await evaluate(readBlocks);

    // 3. Mod+Enter inserts an empty paragraph below without inserting a <br>.
    await session.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: modMask, ...modKey });
    await session.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown", modifiers: modMask, key: "Enter", code: "Enter",
      windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    });
    await session.send("Input.dispatchKeyEvent", {
      type: "keyUp", modifiers: modMask, key: "Enter", code: "Enter",
      windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 0, ...modKey });
    await sleepShort();
    const afterInsert = await evaluate(readBlocks);

    // 4. Backspace removes the empty paragraph (or, when broken, the <br>) so
    //    the document returns to its pre-probe shape for the probes below.
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Backspace", code: "Backspace",
        windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
      });
    }
    await sleepShort();
    const afterRestore = await evaluate(readBlocks);

    const movedDown =
      afterDown.blocks.indexOf(sourceTag) === before.caretIndex + 1 &&
      afterDown.blocks[before.caretIndex] === neighbourTag &&
      afterDown.caretIndex === before.caretIndex + 1;
    const movedUp =
      afterUp.order === before.order &&
      afterUp.caretIndex === before.caretIndex;
    const insertedBelow =
      afterInsert.count === before.count + 1 &&
      afterInsert.blocks[before.caretIndex + 1] === "P:" &&
      afterInsert.caretIndex === before.caretIndex + 1 &&
      afterInsert.brInFirstP === 0;
    const restored =
      afterRestore.order === before.order &&
      afterRestore.count === before.count &&
      afterRestore.frontmatter === before.frontmatter;

    add(
      "block keys move the current block and insert a paragraph below without leaving the editor (#178)",
      movedDown && movedUp && insertedBelow && restored,
      `index=${before.caretIndex}->${afterDown.blocks.indexOf(sourceTag)}->${afterUp.caretIndex} ` +
        `swappedWith=${JSON.stringify(afterDown.blocks[before.caretIndex])} ` +
        `caretAfterDown=${afterDown.caretIndex} ` +
        `count=${before.count}->${afterInsert.count}->${afterRestore.count} ` +
        `inserted=${JSON.stringify(afterInsert.blocks[before.caretIndex + 1] ?? null)} ` +
        `caretInInserted=${afterInsert.caretIndex === before.caretIndex + 1} ` +
        `brInFirstP=${afterInsert.brInFirstP} restored=${restored} ` +
        `frontmatterIntact=${afterRestore.frontmatter === before.frontmatter}`,
    );
  } catch (err) {
    add(
      "block keys move the current block and insert a paragraph below without leaving the editor (#178)",
      false,
      `threw: ${err.message}`,
    );
  }

  // --- Slash command (#114) -------------------------------------------------
  // Typed into a NEW empty paragraph at the end, because the plugin only fires
  // at the start of an empty one. `Input.insertText` rather than a DOM write:
  // the suggestion plugin watches ProseMirror transactions, not the DOM.
  //
  // The caret goes into the last TOP-LEVEL PARAGRAPH, not the last element.
  // A DOM range reaches ProseMirror only through its selectionchange handler,
  // and only inside content it can map; a range in the footnote definition
  // was dropped, the caret stayed in the table cell the previous probe left
  // it in, and the `/` landed as "/Column B". Which block ends the document
  // depends on the drag probes, which act by coordinates, so a CSS change to
  // code block height turned this red. `caretIn` reports where it landed.
  try {
    const placed = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      if (!root) return 'no .tiptap';
      const paras = root.querySelectorAll(':scope > p');
      const last = paras[paras.length - 1];
      if (!last) return 'no top-level paragraph';
      root.focus();
      const range = document.createRange();
      range.selectNodeContents(last);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return 'ok';
    })()`);
    if (placed !== "ok") throw new Error(`caret: ${placed}`);
    // selectionchange is dispatched asynchronously; let ProseMirror read it
    // before the Enter, or the key goes to the old selection
    await sleepShort();
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
    }
    await sleepShort();
    await session.send("Input.insertText", { text: "/" });
    await sleepShort();
    const menu = await evaluate(`(() => {
      const sel = window.getSelection();
      const n = sel && sel.anchorNode;
      const el = n ? (n.nodeType === 1 ? n : n.parentElement) : null;
      const block = el && el.closest('.tiptap > *');
      const caretIn = block ? block.tagName.toLowerCase() + ':' + JSON.stringify((el.textContent || '').slice(0, 24)) : 'nowhere';
      const popup = document.querySelector('.slash-command-popup');
      if (!popup) return { open: false, items: 0, inContainer: false, caretIn };
      return {
        caretIn,
        open: true,
        items: popup.querySelectorAll('.slash-command-item').length,
        // AGENTS.md: popups attach to #editor-container, never .tiptap, so the
        // editor's zoom does not scale them a second time.
        inContainer: !!popup.closest('#editor-container') && !popup.closest('.tiptap'),
      };
    })()`);
    add(
      "slash command opens a filtered block menu",
      menu.open && menu.items >= 10 && menu.inContainer,
      `open=${menu.open} items=${menu.items} attachedToEditorContainer=${menu.inContainer} caretIn=${menu.caretIn}`,
    );
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
    }
    await sleepShort();
  } catch (err) {
    add("slash command opens a filtered block menu", false, `threw: ${err.message}`);
  }

  // --- Emoji picker (#133) --------------------------------------------------
  // Same shape as the slash probe, and the same reason for Input.insertText:
  // the suggestion plugin watches ProseMirror transactions, not the DOM. This
  // is also the only automated proof the emoji ARTIFACT loads, because the
  // dataset is fetched on the first ':' and nothing else in this run triggers
  // it.
  try {
    const placed = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      if (!root) return 'no .tiptap';
      const last = root.lastElementChild;
      if (!last) return 'empty doc';
      root.focus();
      const range = document.createRange();
      range.selectNodeContents(last);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return 'ok';
    })()`);
    if (placed !== "ok") throw new Error(`caret: ${placed}`);
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
    }
    await sleepShort();
    await session.send("Input.insertText", { text: ":smi" });
    // The dataset is a 529 KB lazy artifact, so the popup cannot appear on the
    // same tick the way the slash menu does. Poll instead of guessing a delay.
    let menu = { open: false, items: 0, inContainer: false };
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleepShort();
      menu = await evaluate(`(() => {
        const popup = document.querySelector('.emoji-popup');
        if (!popup) return { open: false, items: 0, inContainer: false };
        return {
          open: true,
          items: popup.querySelectorAll('.suggestion-item, .emoji-item').length,
          inContainer: !!popup.closest('#editor-container') && !popup.closest('.tiptap'),
        };
      })()`);
      if (menu.open && menu.items > 0) break;
    }
    add(
      "emoji picker loads its lazy dataset and lists matches",
      menu.open && menu.items >= 1 && menu.inContainer,
      `open=${menu.open} items=${menu.items} attachedToEditorContainer=${menu.inContainer}`,
    );
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
    }
    await sleepShort();
  } catch (err) {
    add("emoji picker loads its lazy dataset and lists matches", false, `threw: ${err.message}`);
  }

  // --- Drag handle (#133) ---------------------------------------------------
  // A hover overlay needs a `mousemove` with coordinates INSIDE the target's
  // rect; a `mouseover` dispatched at the element does not move the pointer and
  // the handle never appears. That mistake cost this harness a false red once
  // already, which is why the coordinates come from the rect, and why they are
  // re-read before every move (see hoverParagraphForHandle).
  try {
    const { spot, handle } = await hoverParagraphForHandle(evaluate, session, sleepShort, beat);
    // Position is asserted, not just presence. A handle that exists but sits a
    // thousand pixels from its block is not a drag handle, and the
    // existence-only version of this check could not tell the difference.
    const dyHandle = handle.present && handle.top != null ? Math.abs(handle.top - spot.blockTop) : null;
    // The claim is "the handle follows the block you are pointing at", so the
    // comparison is against the block UNDER THE POINTER, not against the one
    // this probe picked out of the DOM. Those differ the moment anything
    // overlays the pick, and that difference is a probe bug, not a product bug.
    const followsPointer =
      handle.underPointer != null && handle.handleRow != null && handle.underPointer === handle.handleRow;
    add(
      "drag handle loads lazily and follows the block under the pointer",
      handle.present && handle.inContainer && followsPointer,
      `present=${handle.present} attachedToEditorContainer=${handle.inContainer} ` +
        `hoveredAt=${spot.x},${spot.y} handleTop=${handle.top ?? null} dy(vs hovered block)=${dyHandle} ` +
        `scrolledIntoView=${spot.scrolled} placed=${handle.placed} ` +
        `styleTop=${handle.handleStyleTop} position=${handle.handlePosition} ` +
        `offsetParent=${handle.offsetParent} containerScrollTop=${handle.containerScrollTop} ` +
        `visibility=${handle.visibility} underPointer=${JSON.stringify(handle.underPointer)} ` +
        `handleLinesUpWith=${JSON.stringify(handle.handleRow)}`,
    );
  } catch (err) {
    add("drag handle loads lazily and follows the block under the pointer", false, `threw: ${err.message}`);
  }


  // --- Bubble menu (#116) ---------------------------------------------------
  try {
    const selected = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      const strong = root?.querySelector('strong');
      if (!strong) return 'no bold text to select';
      root.focus();
      const range = document.createRange();
      range.selectNodeContents(strong);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      return 'ok';
    })()`);
    if (selected !== "ok") throw new Error(selected);
    await sleep(900);
    const bubble = await evaluate(`(() => {
      const menu = document.querySelector('.bubble-menu');
      if (!menu) return { present: false };
      const style = getComputedStyle(menu);
      return {
        present: true,
        visible: style.display !== 'none' && style.visibility !== 'hidden',
        buttons: menu.querySelectorAll('.bubble-menu-btn').length,
        commands: Array.from(menu.querySelectorAll('.bubble-menu-btn')).map((b) => b.dataset.command).join(','),
        inContainer: !!menu.closest('#editor-container') && !menu.closest('.tiptap'),
      };
    })()`);
    add(
      "bubble menu appears on a text selection",
      bubble.present && bubble.visible && bubble.buttons === 5 && bubble.inContainer,
      `present=${bubble.present} visible=${bubble.visible} buttons=${bubble.buttons} [${bubble.commands ?? ""}] attachedToEditorContainer=${bubble.inContainer}`,
    );
  } catch (err) {
    add("bubble menu appears on a text selection", false, `threw: ${err.message}`);
  }

  // --- Inline link popover (#117) ------------------------------------------
  // Opened from the TOOLBAR button, not the bubble menu one, so this probe
  // does not fail merely because the bubble menu did.
  try {
    const opened = await evaluate(`(() => {
      const btn = document.querySelector('.toolbar-btn[data-command="link"]');
      if (!btn) return 'no toolbar link button';
      btn.click();
      return 'ok';
    })()`);
    if (opened !== "ok") throw new Error(opened);
    await sleep(600);
    const popover = await evaluate(`(() => {
      const el = document.getElementById('link-popover');
      if (!el) return { present: false };
      return {
        present: true,
        open: !el.classList.contains('hidden'),
        hasInput: !!document.getElementById('link-url-input'),
        focusInside: !!(document.activeElement && el.contains(document.activeElement)),
      };
    })()`);
    add(
      "link editor opens as a popover at the caret",
      popover.present && popover.open && popover.hasInput,
      `present=${popover.present} open=${popover.open} input=${popover.hasInput} focusInside=${popover.focusInside}`,
    );
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
    }
    await sleepShort();
  } catch (err) {
    add("link editor opens as a popover at the caret", false, `threw: ${err.message}`);
  }

  // --- Image is an Image node, not a raw-HTML badge (#120) ------------------
  // The one combination no single worker ever saw: the resize NodeView was
  // built while MarkdownImage was `inline: false`, and the link editor flipped
  // it to `inline: true` on another branch. They met only at the merge.
  try {
    // The NodeView writes the width as a CSS width on the element, not as an
    // `width=` attribute, so that is what this reads. The first version of this
    // probe looked for `img[width]`, found nothing and reported a passing
    // feature as broken.
    const img = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      const imgs = Array.from(root?.querySelectorAll('img') ?? []);
      const sized = imgs.find((el) => el.style.width);
      return {
        total: imgs.length,
        // Each entry is parentTag:file, because a bare count of img elements
        // cannot tell a second image from a second element rendered for the
        // same image. Backticks are banned in here: this whole expression is a
        // template literal, and one in a comment ends it. That has now cost two
        // syntax errors.
        srcs: imgs.map((el) => (el.parentElement?.tagName?.toLowerCase() ?? '?') + ':' + ((el.getAttribute('src') || '(empty)').split('/').pop())).join(' '),
        // prosemirror-view puts its own srcless img.ProseMirror-separator next
        // to a leaf node in a real browser, so the raw count is twice the number
        // of images. That is upstream behaviour, not a duplicate node (#125);
        // what must stay true is that the document renders exactly one real
        // element per image and that nothing walks the separators.
        classes: imgs.map((el) => el.className || '(none)').join(' '),
        real: imgs.filter((el) => !el.classList.contains('ProseMirror-separator')).length,
        sizedWidth: sized?.style.width ?? null,
        // An inline image sits inside a paragraph. A direct child of .tiptap
        // would be the invalid document that stopped the editor mounting.
        sizedParent: sized?.parentElement?.tagName?.toLowerCase() ?? null,
        handles: document.querySelectorAll('.image-resize-handle').length,
        badges: root?.querySelectorAll('.raw-html-block').length ?? 0,
      };
    })()`);
    add(
      "an image with a width is an image node, not a raw-HTML badge",
      img.sizedWidth === "96px" &&
        img.badges === 0 &&
        img.sizedParent === "p" &&
        img.handles >= 1 &&
        img.real === 2 &&
        img.real === img.handles,
      `sizedImgCssWidth=${img.sizedWidth ?? "-"} parent=<${img.sizedParent ?? "-"}> imgs=${img.total} real=${img.real} [${img.srcs}] classes=[${img.classes}] rawHtmlBadges=${img.badges} resizeHandles=${img.handles}`,
    );
  } catch (err) {
    add("an image with a width is an image node, not a raw-HTML badge", false, `threw: ${err.message}`);
  }

  // --- Lightbox focus trap and restore (#119) -------------------------------
  try {
    // The expand button reads a module-level `currentHoveredImg`, which the
    // hover overlay sets. Clicking the button without the overlay having become
    // visible clicks a button that has no image to show, which is what the
    // first version of this probe did.
    // The overlay is driven by a `mousemove` on the EDITOR element whose
    // clientX/clientY fall inside an image's bounding rect, not by a mouseover
    // on the image. A synthetic event with no coordinates lands at 0,0 and
    // matches nothing, which is what the first version of this probe sent.
    // Re-dispatch and re-read rather than hovering once and judging: earlier
    // probes scroll and relayout the document, the overlay is shown from a
    // handler that runs after the move, and a single shot 500ms later reported
    // "hover overlay never became visible" on a release run for no other
    // reason. The rect is re-measured every attempt for the same reason the
    // drag-handle helper does it.
    let hovered = "no image";
    let opened = "hover overlay never became visible";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      hovered = await evaluate(`(() => {
        const editorEl = document.querySelector('.tiptap');
        const img = editorEl?.querySelector('img:not(.ProseMirror-separator)');
        if (!img) return 'no image';
        const r = img.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return 'image has no layout box';
        const at = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
        editorEl.dispatchEvent(new MouseEvent('mousemove', at));
        return 'ok';
      })()`);
      if (hovered !== "ok") throw new Error(hovered);
      await sleep(400);
      opened = await evaluate(`(() => {
        const overlay = document.querySelector('.image-edit-overlay');
        if (!overlay) return 'no hover overlay';
        if (!overlay.classList.contains('visible')) return 'hover overlay never became visible';
        const btn = overlay.querySelector('.image-expand-btn');
        if (!btn) return 'no expand button in the overlay';
        btn.click();
        return 'ok';
      })()`);
      if (opened === "ok") break;
      beat();
    }
    if (opened !== "ok") throw new Error(opened);
    // Poll rather than read once at a fixed delay. The focus is scheduled by
    // whichever of an animation frame and a 50ms timer arrives first, and a
    // covered window gets no frame, so a single read at 700ms measures the
    // scheduler as much as the focus trap.
    const inside = await evaluate(`(async () => {
      const overlay = document.getElementById('lightbox-overlay');
      if (!overlay) return { open: false };
      const started = Date.now();
      let waited = 0;
      while (Date.now() - started < 2500) {
        if (document.activeElement && overlay.contains(document.activeElement)) break;
        await new Promise((r) => setTimeout(r, 100));
        waited = Date.now() - started;
      }
      return {
        waited,
        open: overlay.classList.contains('active'),
        focusInside: !!(document.activeElement && overlay.contains(document.activeElement)),
        focusTag: document.activeElement?.tagName ?? null,
        focusClass: document.activeElement?.className ?? null,
        role: overlay.getAttribute('role'),
        // A covered window gets no animation frame. The focus call used to be
        // scheduled ONLY from requestAnimationFrame, so this check could fail
        // for a reason that had nothing to do with the focus trap (#112's
        // mechanism, second occurrence). Reported so the two never read alike.
        visibility: document.visibilityState,
      };
    })()`);
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
    }
    await sleep(600);
    const after = await evaluate(`(() => {
      const overlay = document.getElementById('lightbox-overlay');
      return {
        closed: !overlay?.classList.contains('active'),
        focusLeftOverlay: !(document.activeElement && overlay?.contains(document.activeElement)),
        focusTag: document.activeElement?.tagName ?? null,
      };
    })()`);
    add(
      "lightbox takes focus on open and gives it back on Escape",
      inside.open && inside.focusInside && after.closed && after.focusLeftOverlay,
      `opened=${inside.open} focusInside=${inside.focusInside} (${inside.focusTag ?? "-"}` +
        `${inside.focusClass ? "." + String(inside.focusClass).split(" ")[0] : ""}) ` +
        `role=${inside.role ?? "-"} visibility=${inside.visibility ?? "-"} waitedForFocus=${inside.waited ?? "-"}ms; ` +
        `afterEscape closed=${after.closed} focusLeftOverlay=${after.focusLeftOverlay} (${after.focusTag ?? "-"})`,
    );
  } catch (err) {
    add("lightbox takes focus on open and gives it back on Escape", false, `threw: ${err.message}`);
  }

  // --- Bubble menu at a zoom level other than 100% (#116) -------------------
  // #116 asked for this to be checked by hand at a non-100% zoom, and nobody
  // did. The numbers are all in the detail line because the interesting
  // failure is a menu that drifts, not one that vanishes.
  //
  // The first version compared the menu's rect with the selection's range
  // rect, and passed on a menu that stood off its selection: the editor was
  // zoomed with CSS zoom, under VS Code's legacy zoom a rect inside .tiptap
  // was real/zoom, the menu is outside the zoom, and the two agreed because
  // both were off by the same factor (AGENTS.md, the zoom bullet). The
  // assertion asks the page what is just below the menu, in pointer
  // coordinates: the selected text must be there. It went red on the CSS zoom
  // and green on the transform that replaced it. dx/dy stay in the detail for
  // comparison with older logs.
  try {
    await evaluate(`(() => {
      const btn = document.getElementById('btn-zoom-in');
      btn?.click(); btn?.click();
      return 'ok';
    })()`);
    await sleep(500);
    const selected = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      const strong = root?.querySelector('strong');
      if (!strong) return 'no bold text to select';
      // Scroll the anchor into view FIRST. The first version of this probe did
      // not, measured a selection 834px above the viewport, and read
      // floating-ui flipping the menu to the other side as the menu drifting.
      // A comparison against an off-screen anchor measures nothing.
      strong.scrollIntoView({ block: 'center' });
      root.focus();
      const range = document.createRange();
      range.selectNodeContents(strong);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      return 'ok';
    })()`);
    if (selected !== "ok") throw new Error(selected);
    await sleep(900);
    const z = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      const menu = document.querySelector('.bubble-menu');
      const sel = window.getSelection();
      const r = sel && sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
      const m = menu ? menu.getBoundingClientRect() : null;
      const round = (n) => (n == null ? null : Math.round(n));
      const strong = root ? root.querySelector('strong') : null;
      let textBelowMenuAt = null;
      if (m && strong) {
        const cx = m.left + m.width / 2;
        for (let d = 0; d <= 60; d += 1) {
          const at = document.elementFromPoint(cx, m.bottom + d);
          if (at && strong.contains(at)) { textBelowMenuAt = d; break; }
        }
      }
      return {
        zoom: (document.getElementById('btn-zoom-reset') || {}).textContent || null,
        textBelowMenuAt,
        present: !!menu,
        visible: menu ? getComputedStyle(menu).display !== 'none' : false,
        selCenterX: round(r ? r.left + r.width / 2 : null),
        selTop: round(r ? r.top : null),
        menuCenterX: round(m ? m.left + m.width / 2 : null),
        menuTop: round(m ? m.top : null),
        // The whole point of attaching to #editor-container: a menu inside
        // .tiptap would itself be scaled by the zoom.
        inContainer: menu ? (!!menu.closest('#editor-container') && !menu.closest('.tiptap')) : false,
      };
    })()`);
    const dx = z.selCenterX != null && z.menuCenterX != null ? Math.abs(z.selCenterX - z.menuCenterX) : null;
    const dy = z.selTop != null && z.menuTop != null ? Math.abs(z.selTop - z.menuTop) : null;
    add(
      "bubble menu still tracks the selection at a non-100% zoom",
      z.present && z.visible && z.inContainer && z.textBelowMenuAt != null && z.textBelowMenuAt <= 24,
      `zoom=${z.zoom} present=${z.present} visible=${z.visible} attachedToEditorContainer=${z.inContainer} ` +
        `selectedTextBelowMenuAt=${z.textBelowMenuAt} ` +
        `selCenterX=${z.selCenterX} menuCenterX=${z.menuCenterX} dx=${dx} ` +
        `selTop=${z.selTop} menuTop=${z.menuTop} dy=${dy}`,
    );
    await evaluate(`(() => { document.getElementById('btn-zoom-reset')?.click(); return 'ok'; })()`);
    await sleep(400);
  } catch (err) {
    add("bubble menu still tracks the selection at a non-100% zoom", false, `threw: ${err.message}`);
  }

  // --- @ mention and [[ wiki link popups (#88 hand-test debt) ---------------
  // Same shape as the slash probe: both are @tiptap/suggestion consumers over
  // the shared SuggestionPopup, and both need a real transaction, so the
  // trigger goes in with Input.insertText rather than a DOM write.
  for (const [label, trigger, popupSel, itemSel] of [
    ["@ mention", "@", ".file-mention-popup", ".file-mention-item"],
    ["[[ wiki link", "[[", ".wiki-link-popup", ".wiki-link-item"],
  ]) {
    const name = `${label} popup lists workspace files`;
    try {
      const placed = await evaluate(`(() => {
        const root = document.querySelector('.tiptap');
        const last = root?.lastElementChild;
        if (!last) return 'empty doc';
        root.focus();
        const range = document.createRange();
        range.selectNodeContents(last);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return 'ok';
      })()`);
      if (placed !== "ok") throw new Error(`caret: ${placed}`);
      for (const type of ["keyDown", "keyUp"]) {
        await session.send("Input.dispatchKeyEvent", {
          type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
        });
      }
      await sleepShort();
      await session.send("Input.insertText", { text: trigger });
      // The host answers this one over a message round trip, unlike the slash
      // menu, so it needs longer than sleepShort.
      await sleep(1200);
      const popup = await evaluate(`(() => {
        const el = document.querySelector('${popupSel}');
        if (!el) return {
          open: false,
          anyPopup: document.querySelectorAll('.file-mention-popup, .wiki-link-popup, .slash-command-popup').length,
          tail: (document.querySelector('.tiptap')?.lastElementChild?.textContent ?? '').slice(-12),
        };
        const items = el.querySelectorAll('${itemSel}');
        return {
          open: true,
          items: items.length,
          first: items[0]?.textContent?.trim()?.slice(0, 40) ?? null,
          inContainer: !!el.closest('#editor-container') && !el.closest('.tiptap'),
        };
      })()`);
      add(
        name,
        popup.open && popup.items >= 1 && popup.inContainer,
        `open=${popup.open} items=${popup.items ?? 0} first=${JSON.stringify(popup.first ?? null)} ` +
          `attachedToEditorContainer=${popup.inContainer ?? false}` +
          (popup.open ? "" : ` otherPopups=${popup.anyPopup} tail=${JSON.stringify(popup.tail ?? null)}`),
      );
      for (const type of ["keyDown", "keyUp"]) {
        await session.send("Input.dispatchKeyEvent", {
          type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
        });
      }
      await sleepShort();
    } catch (err) {
      add(name, false, `threw: ${err.message}`);
    }
  }


  // --- Theme screenshots (#86 hand-test debt) -------------------------------
  // Not a check: #86 moved 2,356 lines of CSS out of the provider and claimed
  // it changed no declaration, and no assertion can judge that. This captures
  // every theme so a human (or a model that can read images) looks once instead
  // of clicking through twelve of them. Off by default because it writes files
  // and costs about ten seconds; set TUI_FLOOR_SHOTS to a directory.
  const shotDir = process.env.TUI_FLOOR_SHOTS;
  if (shotDir) {
    try {
      fs.mkdirSync(shotDir, { recursive: true });
      // Reset the view first. This runs LAST among the surfaces on purpose,
      // because moving it to the front made `Page.captureScreenshot` hang
      // after the first shot and took the whole run down with it. Running last
      // means the lightbox probe has left a fullscreen diagram open and the
      // document scrolled, so undo both before shooting.
      await evaluate(`(() => {
        document.getElementById('lightbox-overlay')?.classList.remove('active');
        const c = document.getElementById('editor-container');
        if (c) c.scrollTop = 0;
        return 'ok';
      })()`);
      await sleep(500);
      const themes = await evaluate(`(() => {
        const sel = document.getElementById('theme-select');
        if (!sel) return [];
        return Array.from(sel.options).map((o) => o.value);
      })()`);
      let taken = 0;
      for (const theme of themes) {
        await evaluate(`(() => {
          const sel = document.getElementById('theme-select');
          if (!sel) return 'no select';
          sel.value = '${theme}';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return 'ok';
        })()`);
        await sleep(600);
        // Page.captureScreenshot refuses an iframe target ("Command can only be
        // executed on top-level targets"), and the webview IS one. Shoot from a
        // top-level session instead, which also captures the VS Code chrome
        // around the editor, which is what a human judging a theme looks at.
        //
        // Every `send` here is raced against a timeout, and that is not
        // belt-and-braces. A DevTools session whose target is gone never
        // settles its promise, and with no pending handles left Node then
        // exits 0 with an empty stdout: the run reported nothing at all, took
        // three minutes, and the only evidence it had run was the host's own
        // `runner drove the webview = false`. Cost an hour to find.
        let shot = null;
        for (const candidate of sessions.values()) {
          try {
            shot = await Promise.race([
              candidate.send("Page.captureScreenshot", { format: "png" }),
              sleep(5000).then(() => null),
            ]);
            if (shot?.data) break;
          } catch {
            shot = null;
          }
        }
        if (shot?.data) {
          fs.writeFileSync(path.join(shotDir, `${String(taken).padStart(2, "0")}-${theme}.png`),
            Buffer.from(shot.data, "base64"));
          taken += 1;
        }
      }
      // REPORTED, not asserted. `Page.captureScreenshot` waits for a surface
      // frame, and a window Chromium considers covered produces none, so this
      // captures however many it manages before the window loses the front:
      // measured 12/12 once and 1/12 four times in a row, same code. It is a
      // convenience for looking at themes, not evidence about them. #86's own
      // claim was checked another way and does not need this: see the theme
      // section of `docs/manual-checks.md`.
      add(
        "theme screenshots captured",
        taken > 0,
        `${taken}/${themes.length} themes written to ${shotDir}` +
          (taken < themes.length
            ? "; the rest timed out, which means the window lost the front (reported, not asserted)"
            : ""),
      );
    } catch (err) {
      add("theme screenshots captured", false, `threw: ${err.message}`);
    }
  }



  // --- Drag handle at a zoom other than 1.0 (#133) ---------------------------
  // The handle is positioned by script and lives outside the zoomed .tiptap. If
  // the plugin ever read a coordinate from inside the zoomed subtree the handle
  // would drift from its block BY A FACTOR, so the error is invisible at zoom
  // 1.0. Same shape as the bubble-menu zoom check, and the same reason it
  // exists.
  //
  // This check was green for months on a handle that WAS off its block: it
  // compared the handle's rect with block rects read inside .tiptap, and under
  // the CSS zoom the editor then used those were real/zoom, so both sides were
  // wrong by the same factor. Every position is now asked of the page in
  // pointer coordinates (see hoverParagraphForHandle), and the reading went
  // red on the CSS zoom before the transform made it green. The pointer
  // first leaves the editor, as it does when a person clicks the zoom button,
  // because upstream re-places the handle only when the pointer reaches a
  // different block.
  try {
    await evaluate(`(() => {
      const btn = document.getElementById('btn-zoom-in');
      btn?.click(); btn?.click();
      return 'ok';
    })()`);
    await sleep(500);
    const outside = await evaluate(`(() => {
      const r = document.getElementById('editor-container').getBoundingClientRect();
      return { x: Math.round(r.left + 2), y: Math.round(r.top + 2) };
    })()`);
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: outside.x, y: outside.y, button: "none", clickCount: 0,
    });
    await sleepShort();
    const { spot, handle } = await hoverParagraphForHandle(evaluate, session, sleepShort, beat);
    const followsAtZoom =
      handle.underPointer != null && handle.handleRow != null && handle.underPointer === handle.handleRow;
    // Beside the block, not over its text and not stranded out in the margin.
    const besideIt = handle.gapToBlock != null && handle.gapToBlock >= 2 && handle.gapToBlock <= 40;
    add(
      "drag handle still tracks its block at a non-100% zoom",
      handle.present && handle.inContainer && followsAtZoom && besideIt,
      `zoom=${handle.zoom} present=${handle.present} attachedToEditorContainer=${handle.inContainer} ` +
        `blockTop=${spot.blockTop} handleTop=${handle.top ?? null} gapToBlock=${handle.gapToBlock} ` +
        `blockHeight=${spot.blockHeight} placed=${handle.placed} styleTop=${handle.handleStyleTop} ` +
        `visibility=${handle.visibility} underPointer=${JSON.stringify(handle.underPointer)} ` +
        `handleLinesUpWith=${JSON.stringify(handle.handleRow)}`,
    );
    await evaluate(`(() => { document.getElementById('btn-zoom-reset')?.click(); return 'ok'; })()`);
    await sleep(400);
  } catch (err) {
    add("drag handle still tracks its block at a non-100% zoom", false, `threw: ${err.message}`);
  }


  // --- A heading's collapse arrow is not under the drag handle ---------------
  // The collapse arrow sits in the 15px strip left of a heading. The handle
  // used to be placed flush against the block, in that same strip, and its
  // wrapper's z-index 10 beat the arrow's 2: it covered the arrow, and a press
  // on it went to the handle, so once the handle had loaded no heading could
  // be collapsed with the mouse. Asserted three ways:
  // the rects do not meet, the element under the arrow's centre IS the arrow,
  // and a real press/release there collapses the heading (and a second one
  // opens it again, because the H1 is the only heading and its section is the
  // whole document). A hidden handle cannot overlap anything, so the reading
  // also requires it visible beside the H1.
  //
  // Read at 100% and again at 150%. The first version also read at 150% and
  // went red on that alone, the arrow's centre hitting DIV.tiptap: the editor
  // was zoomed with CSS zoom, and under VS Code's legacy zoom a rect inside
  // .tiptap was real/zoom while elementFromPoint and CDP input are real. Since
  // the zoom became a transform (scaleEditor in main.ts) every rect is on-screen
  // pixels, so the same reading holds at both, and the 150% one is what shows
  // the handle's gutter scaling with the arrow it has to clear.
  //
  // Both are also centred on the heading's FIRST line, and on each other.
  // The arrow used to sit at a fixed top: 3px and the handle top-aligned with
  // the block, so beside an H1 neither was level with the text, nor with each
  // other once the arrow was centred. `lineMid` is the heading's top plus half
  // its computed line-height, scaled by the zoom; all three must agree to 1px.
  const readHeadingGutter = () => evaluate("(() => {" +
    "const h = document.querySelector('.tiptap > h1');" +
    "const handle = document.querySelector('.drag-handle');" +
    "const arrow = h && h.querySelector('.heading-collapse-toggle');" +
    "if (!h || !handle || !arrow) return { found: false, heading: !!h, handle: !!handle, arrow: !!arrow };" +
    "const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; };" +
    "const meets = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;" +
    "const name = (el) => !el ? null : el.closest('.drag-handle') ? 'drag-handle' : el.tagName + (typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : '');" +
    "const hr = box(handle); const ar = box(arrow);" +
    "const cx = (ar.l + ar.r) / 2; const cy = (ar.t + ar.b) / 2;" +
    "const hit = document.elementFromPoint(cx, cy);" +
    "const ed = document.querySelector('.tiptap');" +
    "const z = ed.offsetWidth ? ed.getBoundingClientRect().width / ed.offsetWidth : 1;" +
    "const lineMid = h.getBoundingClientRect().top + parseFloat(getComputedStyle(h).lineHeight) * z / 2;" +
    "return {" +
      "found: true," +
      "handleVisible: getComputedStyle(handle).visibility !== 'hidden'," +
      "handleLeft: Math.round(hr.l), handleRight: Math.round(hr.r)," +
      "arrowLeft: Math.round(ar.l), headingLeft: Math.round(h.getBoundingClientRect().left)," +
      "overArrow: meets(hr, ar)," +
      "arrowMid: Math.round(cy * 10) / 10, handleMid: Math.round((hr.t + hr.b) / 2 * 10) / 10, lineMid: Math.round(lineMid * 10) / 10," +
      "hit: name(hit)," +
      "hitIsArrow: !!(hit && hit.classList && hit.classList.contains('heading-collapse-toggle'))," +
      "arrowAt: { x: Math.round(cx), y: Math.round(cy) }," +
      "zoom: (document.getElementById('btn-zoom-reset') || {}).textContent || null" +
    "};" +
  "})()");
  const collapsedNow = () =>
    evaluate("(() => !!document.querySelector('.tiptap > h1.heading-collapsed-indicator'))()");
  const describeGutter = (handle, g) =>
    `handleLinesUpWith=${JSON.stringify(handle.handleRow)} underPointer=${JSON.stringify(handle.underPointer)} ` +
    `visibility=${handle.visibility} ` +
    (g.found
      ? `zoom=${g.zoom} handleVisible=${g.handleVisible} handle=[${g.handleLeft},${g.handleRight}] ` +
        `arrowLeft=${g.arrowLeft} headingLeft=${g.headingLeft} ` +
        `overArrow=${g.overArrow} hitAtArrow=${g.hit} ` +
        `midY arrow=${g.arrowMid} handle=${g.handleMid} line=${g.lineMid}`
      : `missing: ${JSON.stringify(g)}`);
  const gutterClear = (handle, g) =>
    typeof handle.underPointer === "string" && handle.underPointer.startsWith("H1:") &&
    handle.underPointer === handle.handleRow &&
    g.found && g.handleVisible && !g.overArrow && g.hitIsArrow &&
    Math.abs(g.arrowMid - g.lineMid) <= 1 && Math.abs(g.handleMid - g.lineMid) <= 1;
  const H1 = { selector: ".tiptap > h1", tag: "H1" };
  // From 100%, `steps` clicks of zoom in (positive) or zoom out (negative);
  // 0 resets. Returns the label the toolbar shows, which is what a reading
  // should report as its zoom.
  const zoomBy = (steps) => evaluate(`(() => {
    document.getElementById('btn-zoom-reset')?.click();
    const btn = document.getElementById(${steps > 0 ? "'btn-zoom-in'" : "'btn-zoom-out'"});
    for (let i = 0; i < ${Math.abs(steps)}; i += 1) btn?.click();
    return (document.getElementById('btn-zoom-reset') || {}).textContent || null;
  })()`);
  for (const [name, steps] of [
    ["a heading's collapse arrow is clear of the drag handle and takes the click", 0],
    ["a heading's collapse arrow is clear of the drag handle and takes the click at 150% zoom", 5],
  ]) {
    try {
      if (steps !== 0) {
        await zoomBy(steps);
        await sleep(500);
        // Upstream re-places the handle only when the pointer reaches a
        // different block, so it leaves the editor first, as it does when a
        // person clicks the zoom button.
        const outside = await evaluate(`(() => {
          const r = document.getElementById('editor-container').getBoundingClientRect();
          return { x: Math.round(r.left + 2), y: Math.round(r.top + 2) };
        })()`);
        await session.send("Input.dispatchMouseEvent", {
          type: "mouseMoved", x: outside.x, y: outside.y, button: "none", clickCount: 0,
        });
        await sleepShort();
      }
      const { handle } = await hoverParagraphForHandle(evaluate, session, sleepShort, beat, H1);
      const g = await readHeadingGutter();
      let pressed = "not pressed";
      let collapsedByPress = false;
      let reopened = false;
      if (g.found) {
        await pressAt(g.arrowAt.x, g.arrowAt.y);
        await sleepShort();
        collapsedByPress = await collapsedNow();
        if (collapsedByPress) {
          await pressAt(g.arrowAt.x, g.arrowAt.y);
          await sleepShort();
          reopened = !(await collapsedNow());
        }
        pressed = `collapsedByPress=${collapsedByPress} reopenedBySecondPress=${reopened}`;
      }
      add(name, gutterClear(handle, g) && collapsedByPress && reopened, describeGutter(handle, g) + ` ${pressed}`);
    } catch (err) {
      add(name, false, `threw: ${err.message}`);
    }
    if (steps !== 0) {
      await zoomBy(0);
      await sleep(400);
    }
  }

  // --- The zoomed editor fits its container and scrolls to its own end ------
  // The zoom is a transform (scaleEditor in main.ts), and a transform moves no
  // layout: left alone, the column keeps its unscaled width and height. At
  // 150% that is a column wider than the container, cut off by its
  // overflow-x: hidden; at 50% it is a scroll range that runs on past the end
  // of the text into blank space. scaleEditor pays for both, with a width in
  // layout px and a bottom margin of height * (zoom - 1), and this reads the
  // result as a person sees it: the visible column inside the container and
  // centred, and the scroll range ending where the column ends plus the
  // container's bottom padding. The 100% reading is the control: nothing is
  // scaled there, so a red at 100% means this formula is wrong, not the zoom.
  // Measured in on-screen pixels, which a transform keeps in one space.
  for (const [label, steps] of [["100%", 0], ["50%", -5], ["150%", 5]]) {
    const name = `the editor fits its container and scrolls to its own end at ${label} zoom`;
    try {
      const shown = await zoomBy(steps);
      await sleep(500);
      const f = await evaluate(`(() => {
        const c = document.getElementById('editor-container');
        const t = document.querySelector('.tiptap');
        if (!c || !t) return null;
        const cs = getComputedStyle(c);
        const cr = c.getBoundingClientRect();
        const tr = t.getBoundingClientRect();
        const innerLeft = cr.left + c.clientLeft + parseFloat(cs.paddingLeft);
        const innerRight = cr.left + c.clientLeft + c.clientWidth - parseFloat(cs.paddingRight);
        // The column's bottom in scroll-content coordinates, so the reading
        // does not depend on where the view happens to be scrolled.
        const columnEnd = tr.bottom - (cr.top + c.clientTop) + c.scrollTop;
        return {
          leftGap: Math.round(tr.left - innerLeft),
          rightGap: Math.round(innerRight - tr.right),
          columnWidth: Math.round(tr.width),
          scrollHeight: c.scrollHeight,
          expectedScrollHeight: Math.round(Math.max(columnEnd + parseFloat(cs.paddingBottom), c.clientHeight)),
          clientHeight: c.clientHeight,
          visibility: document.visibilityState,
        };
      })()`);
      if (!f) throw new Error("no #editor-container or .tiptap");
      const fits = f.leftGap >= -1 && f.rightGap >= -1 && Math.abs(f.leftGap - f.rightGap) <= 2;
      const endsAtColumn = Math.abs(f.scrollHeight - f.expectedScrollHeight) <= 2;
      add(
        name,
        shown === label && fits && endsAtColumn,
        `zoom=${shown} leftGap=${f.leftGap} rightGap=${f.rightGap} columnWidth=${f.columnWidth} ` +
          `scrollHeight=${f.scrollHeight} expectedScrollHeight=${f.expectedScrollHeight} ` +
          `clientHeight=${f.clientHeight} visibility=${f.visibility}`,
      );
    } catch (err) {
      add(name, false, `threw: ${err.message}`);
    }
  }

  // --- A click at 150% puts the caret where the pointer is ------------------
  // Every other zoom probe measures an overlay. This one measures ProseMirror's
  // own hit test, which turns the pointer into a document position from
  // elementFromPoint and the caret APIs and checks the result against rects it
  // reads inside the editor: the one path the one-coordinate-space claim for
  // the transform covers without an overlay in between. The block is found by
  // asking the page what is under the pointer (hoverParagraphForHandle), the
  // press is a real CDP press and release, and the caret must land in that
  // block, inside its row, and not to the right of the pointer (a caret snaps
  // to the nearest character boundary or to the end of a shorter line, never
  // past the click).
  //
  // On the CSS zoom this went red on the row alone: the caret DID land in the
  // pointed block, because the native caret APIs were right, but its rect read
  // [225,244] against a row of [332,370], real/1.5. That rect is what
  // ProseMirror scrolls by and what an overlay at the caret is placed from.
  {
    const name = "a click at 150% zoom puts the caret in the block under the pointer";
    try {
      const shown = await zoomBy(5);
      await sleep(500);
      const { spot } = await hoverParagraphForHandle(evaluate, session, sleepShort, beat);
      await pressAt(spot.x, spot.y);
      await sleepShort();
      const c = await evaluate(`(() => {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return { caret: false };
        const node = sel.anchorNode;
        const el = node && (node.nodeType === 1 ? node : node.parentElement);
        const block = el && el.closest ? el.closest('.tiptap > *') : null;
        const range = sel.getRangeAt(0).cloneRange();
        range.collapse(true);
        const rects = range.getClientRects();
        const r = rects.length ? rects[0] : range.getBoundingClientRect();
        return {
          caret: true,
          collapsed: sel.isCollapsed,
          block: block ? block.tagName + ':' + (block.textContent || '').trim().slice(0, 18) : null,
          caretX: Math.round(r.left),
          caretTop: Math.round(r.top),
          caretBottom: Math.round(r.bottom),
        };
      })()`);
      const rowTop = spot.blockTop - 2;
      const rowBottom = spot.blockTop + spot.blockHeight + 2;
      const inRow = c.caretTop >= rowTop - 4 && c.caretBottom <= rowBottom + 4 && c.caretBottom > c.caretTop;
      add(
        name,
        shown === "150%" && c.caret && c.collapsed && c.block === spot.label && inRow && c.caretX <= spot.x + 12,
        `zoom=${shown} pointer=${spot.x},${spot.y} pointedAt=${JSON.stringify(spot.label)} ` +
          `caretIn=${JSON.stringify(c.block)} collapsed=${c.collapsed} caretX=${c.caretX} ` +
          `caret=[${c.caretTop},${c.caretBottom}] row=[${spot.blockTop},${spot.blockTop + spot.blockHeight}]`,
      );
    } catch (err) {
      add(name, false, `threw: ${err.message}`);
    }
  }
  await zoomBy(0);
  await sleep(400);


  // --- KaTeX fonts actually load (#131) -------------------------------------
  // The render check proves the artifact ran and produced .katex elements. It
  // cannot prove the GLYPHS drew: katex.min.css references its fonts by
  // relative URL, so a wrong asWebviewUri leaves the markup intact and the
  // formula rendered in a fallback face. document.fonts is the honest witness,
  // and a width comparison backs it up, because a font that failed to load
  // silently falls back and the two measurements then agree.
  try {
    const fonts = await evaluate(`(async () => {
      const family = 'KaTeX_Main';
      try { await document.fonts.load('16px "' + family + '"'); } catch (e) { /* ignore */ }
      const loaded = Array.from(document.fonts).filter((f) => f.family.indexOf('KaTeX') === 0);
      const measure = (css) => {
        const el = document.createElement('span');
        el.style.position = 'absolute';
        el.style.visibility = 'hidden';
        el.style.fontSize = '64px';
        el.style.whiteSpace = 'pre';
        el.style.fontFamily = css;
        el.textContent = 'xfgq0123';
        document.body.appendChild(el);
        const w = el.getBoundingClientRect().width;
        el.remove();
        return Math.round(w);
      };
      const katexWidth = measure('"' + family + '"');
      const fallbackWidth = measure('"TuiNoSuchFontFamily"');
      return {
        check: document.fonts.check('16px "' + family + '"'),
        status: document.fonts.status,
        faces: loaded.length,
        families: Array.from(new Set(loaded.map((f) => f.family))).slice(0, 4).join(','),
        anyLoaded: loaded.some((f) => f.status === 'loaded'),
        katexWidth,
        fallbackWidth,
      };
    })()`);
    add(
      "KaTeX fonts load and the glyphs are not a fallback face",
      fonts.check && fonts.anyLoaded && fonts.katexWidth !== fonts.fallbackWidth,
      `check=${fonts.check} anyLoaded=${fonts.anyLoaded} faces=${fonts.faces} ` +
        `families=${fonts.families} status=${fonts.status} ` +
        `width(KaTeX_Main)=${fonts.katexWidth} width(missing font)=${fonts.fallbackWidth}`,
    );
  } catch (err) {
    add("KaTeX fonts load and the glyphs are not a fallback face", false, `threw: ${err.message}`);
  }

  // --- <details> opens and closes on a click (#132) --------------------------
  // The structure check counts the element; this drives the disclosure, which
  // is the thing a reader of #85 actually asked for ("collapse in the editor as
  // it does on GitHub").
  try {
    const before = await evaluate(`(() => {
      const d = document.querySelector('.tiptap details');
      if (!d) return null;
      const s = d.querySelector('summary');
      if (!s) return null;
      const wasOpen = d.open;
      s.click();
      return { wasOpen, afterFirst: d.open };
    })()`);
    if (!before) throw new Error("no <details><summary> in the document");
    // Does the open state SURVIVE, or does ProseMirror redraw the node from a
    // state that still says closed? A disclosure that springs shut on its own
    // looks the same as one that never opened, one click later.
    await sleep(900);
    const settled = await evaluate(`(() => {
      const d = document.querySelector('.tiptap details');
      return { stillOpen: d.open, attr: d.hasAttribute('open') };
    })()`);
    await sleepShort();
    const after = await evaluate(`(() => {
      const d = document.querySelector('.tiptap details');
      const s = d.querySelector('summary');
      s.click();
      return { afterSecond: d.open, bodyText: (d.textContent || '').slice(0, 40) };
    })()`);
    add(
      "a click on <summary> opens and closes the disclosure",
      before.afterFirst !== before.wasOpen && after.afterSecond === before.wasOpen,
      `wasOpen=${before.wasOpen} afterFirstClick=${before.afterFirst} ` +
        `stillOpenAfter900ms=${settled.stillOpen} attr=${settled.attr} ` +
        `afterSecondClick=${after.afterSecond} text=${JSON.stringify(after.bodyText)}`,
    );
  } catch (err) {
    add("a click on <summary> opens and closes the disclosure", false, `threw: ${err.message}`);
  }

  // --- Footnote hover preview (#131) ----------------------------------------
  // The tooltip is bound to `mouseenter`, which does not bubble and is not
  // produced by dispatching an event AT the element: the pointer has to move
  // into its rect. That is the same mistake this harness made once with a
  // hover overlay, so the coordinates come from the rect.
  try {
    const spot = await evaluate(`(() => {
      const ref = document.querySelector('.tiptap .footnote-reference');
      if (!ref) return null;
      ref.scrollIntoView({ block: 'center' });
      const r = ref.getBoundingClientRect();
      if (r.width === 0 || r.top < 0) return null;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (!spot) throw new Error("no footnote reference on screen");
    // Move in from somewhere else first, so the pointer genuinely ENTERS.
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: 5, y: 5, button: "none", clickCount: 0,
    });
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: spot.x, y: spot.y, button: "none", clickCount: 0,
    });
    let tip = { present: false, text: "", visible: false };
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleepShort();
      tip = await evaluate(`(() => {
        const el = document.querySelector('.footnote-tooltip');
        if (!el) return { present: false, text: '', visible: false };
        const style = window.getComputedStyle(el);
        return {
          present: true,
          visible: style.display !== 'none' && style.visibility !== 'hidden',
          text: (el.textContent || '').trim().slice(0, 60),
        };
      })()`);
      if (tip.present && tip.text) break;
    }
    add(
      "hovering a footnote reference previews its definition",
      tip.present && tip.visible && tip.text.indexOf("hover preview must show") !== -1,
      `present=${tip.present} visible=${tip.visible} text=${JSON.stringify(tip.text)} ` +
        `hoveredAt=${spot.x},${spot.y}`,
    );
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: 5, y: 5, button: "none", clickCount: 0,
    });
    await sleepShort();
  } catch (err) {
    add("hovering a footnote reference previews its definition", false, `threw: ${err.message}`);
  }

  // --- Backlinks panel (#134) -----------------------------------------------
  // The panel's content arrives over a host message round trip, so this is the
  // only automated proof that the new message kind and its handler are wired.
  // The sample workspace holds no document linking to sample.md, so an EMPTY
  // panel is the correct result; what is asserted is that the panel opened and
  // the host answered, not a count.
  try {
    const opened = await evaluate(`(() => {
      const btn = document.getElementById('btn-backlinks');
      if (!btn) return 'no #btn-backlinks';
      btn.click();
      return 'ok';
    })()`);
    if (opened !== "ok") throw new Error(opened);
    let panel = { present: false, visible: false, answered: false };
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleepShort();
      panel = await evaluate(`(() => {
        const el = document.getElementById('backlinks-panel');
        if (!el) return { present: false, visible: false, answered: false };
        const style = window.getComputedStyle(el);
        return {
          present: true,
          visible: !el.classList.contains('hidden') &&
            style.display !== 'none' && style.visibility !== 'hidden',
          // Either a list of results or an explicit empty state counts as an
          // answer; a panel still showing its loading state does not.
          answered: !el.textContent.includes('Loading') && el.textContent.trim().length > 0,
        };
      })()`);
      if (panel.present && panel.answered) break;
    }
    // links-here.md is staged in the workspace pointing at sample.md, so the
    // panel must list exactly that, and clicking it must ask the host to open
    // it. The host asserts the open on its side; this side asserts the entry
    // existed and was clickable.
    // Where it sits is asserted, not eyeballed: the panel opens on the RIGHT of
    // the editor, the mirror of #toc-sidebar on the left. DOM order in the
    // #main-layout flex row is what decides it, so a future insertBefore that
    // put it back on the left would pass every other assertion here.
    const entry = await evaluate(`(() => {
      const el = document.getElementById('backlinks-panel');
      const editor = document.getElementById('editor-container');
      const toc = document.getElementById('toc-sidebar');
      const btn = document.getElementById('btn-backlinks');
      const panelRect = el ? el.getBoundingClientRect() : null;
      const editorRect = editor ? editor.getBoundingClientRect() : null;
      const side = {
        panelLeft: panelRect ? Math.round(panelRect.left) : null,
        editorRight: editorRect ? Math.round(editorRect.right) : null,
        rightOfEditor: !!(panelRect && editorRect) && panelRect.left >= editorRect.right - 1,
        borderLeftPx: el ? window.getComputedStyle(el).borderLeftWidth : null,
        borderRightPx: el ? window.getComputedStyle(el).borderRightWidth : null,
        toggleAfterPanel: !!(el && btn) &&
          (el.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        // The TOC is hidden here, so its rect is all zeros and any "is it still
        // on the left" comparison is vacuously true. Report which side it is on
        // when it is actually laid out, and assert nothing from it.
        tocSide: (() => {
          if (!toc || !editorRect) return "absent";
          const r = toc.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return "hidden";
          return r.left <= editorRect.left ? "left" : "right";
        })(),
      };
      const first = el ? el.querySelector('.backlink-entry') : null;
      if (!first) return Object.assign({ entries: 0, label: null, clicked: false }, side);
      const label = (first.textContent || '').trim().slice(0, 40);
      first.click();
      return Object.assign({
        entries: el.querySelectorAll('.backlink-entry').length,
        label,
        clicked: true,
      }, side);
    })()`);
    add(
      "backlinks panel lists the linking document and opens it on click",
      panel.present && panel.visible && panel.answered && entry.entries >= 1 && entry.clicked &&
        (entry.label || "").toLowerCase().indexOf("links-here") !== -1 &&
        entry.rightOfEditor,
      `present=${panel.present} visible=${panel.visible} hostAnswered=${panel.answered} ` +
        `entries=${entry.entries} first=${JSON.stringify(entry.label)} clicked=${entry.clicked} ` +
        `rightOfEditor=${entry.rightOfEditor} panelLeft=${entry.panelLeft} editorRight=${entry.editorRight} ` +
        `borderLeft=${entry.borderLeftPx} borderRight=${entry.borderRightPx} ` +
        `toggleAfterPanel=${entry.toggleAfterPanel} tocSide=${entry.tocSide}`,
    );
    await sleep(600);
    await evaluate(`(() => { document.getElementById('btn-backlinks')?.click(); return 'ok'; })()`);
    await sleepShort();
  } catch (err) {
    add("backlinks panel lists the linking document and opens it on click", false, `threw: ${err.message}`);
  }

  // --- Focus mode (#134) ----------------------------------------------------
  // Toggled last, and toggled back off, because it hides the chrome every
  // probe above depends on.
  try {
    const clicked = await evaluate(`(() => {
      const btn = document.getElementById('btn-focus');
      if (!btn) return 'no #btn-focus';
      btn.click();
      return 'ok';
    })()`);
    if (clicked !== "ok") throw new Error(clicked);
    await sleepShort();
    const on = await evaluate(`(() => {
      const hiddenNow = (id) => {
        const el = document.getElementById(id);
        if (!el) return 'absent';
        const style = window.getComputedStyle(el);
        return style.display === 'none' || style.visibility === 'hidden' ||
          parseFloat(style.opacity || '1') === 0 ? 'hidden' : style.display;
      };
      return {
        bodyClass: document.body.className,
        bodyFlag: document.body.classList.contains('focus-mode'),
        toolbar: hiddenNow('toolbar'),
        toolbarMatches: !!document.getElementById('toolbar')?.matches('body.focus-mode #toolbar'),
        ruleCount: (() => {
          let n = 0;
          for (const sheet of Array.from(document.styleSheets)) {
            try {
              for (const rule of Array.from(sheet.cssRules)) {
                if (rule.selectorText && rule.selectorText.indexOf('focus-mode #toolbar') !== -1) n += 1;
              }
            } catch (e) { /* cross-origin sheet */ }
          }
          return n;
        })(),
        toc: hiddenNow('toc-sidebar'),
        progress: hiddenNow('reading-progress'),
        exitButton: !!document.getElementById('btn-focus-exit'),
      };
    })()`);
    await evaluate(`(() => {
      const exit = document.getElementById('btn-focus-exit') || document.getElementById('btn-focus');
      exit?.click();
      return 'ok';
    })()`);
    await sleepShort();
    const off = await evaluate(`(() => {
      const toolbar = document.getElementById('toolbar');
      const style = toolbar ? window.getComputedStyle(toolbar) : null;
      return !!style && style.display !== 'none' && style.visibility !== 'hidden';
    })()`);
    add(
      "focus mode hides the chrome and gives it back",
      on.bodyFlag && on.toolbar === "hidden" && on.progress !== "block" && on.exitButton && off,
      `bodyFlag=${on.bodyFlag} toolbar=${on.toolbar} matchesRule=${on.toolbarMatches} sheetRules=${on.ruleCount} toc=${on.toc} progress=${on.progress} ` +
        `exitButton=${on.exitButton} restored=${off} bodyClass=${JSON.stringify(on.bodyClass.slice(0, 60))}`,
    );
  } catch (err) {
    add("focus mode hides the chrome and gives it back", false, `threw: ${err.message}`);
  }

  // --- A drag actually reorders a block (#133) -------------------------------
  // Runs LAST: it rewrites the document and leaves the pointer mid-gesture, and
  // an earlier position for it broke the footnote hover probe that followed.
  //
  // CDP mouse events do not start a native drag: Chromium needs
  // Input.dispatchDragEvent behind Input.setInterceptDrags for that. The
  // handle is a draggable element and ProseMirror reads the DataTransfer, so
  // the gesture is driven as DOM DragEvents instead, which is what both
  // upstream's onDragStart and ProseMirror's own drop handler listen for.
  try {
    // Put the handle on a known block first. This probe used to read whatever
    // position the previous one left behind, and a handle stranded by a covered
    // window then named a source block the drag never touched: `moved=true`
    // with `index 1->1`. The helper settles it, re-raising the window if that
    // is what is in the way.
    await evaluate(`(() => {
      const container = document.getElementById('editor-container');
      if (container) container.scrollTop = 0;
      return 'ok';
    })()`);
    await hoverParagraphForHandle(evaluate, session, sleepShort, beat);
    const result = await evaluate(`(() => {
      const blocks = Array.from(document.querySelectorAll('.tiptap > *'))
        .filter((b) => (b.textContent || '').trim().length > 0);
      if (blocks.length < 2) return { ok: false, why: 'fewer than two non-empty blocks' };
      const handle = document.querySelector('.drag-handle');
      if (!handle) return { ok: false, why: 'no drag handle' };
      const describe = () => blocks.length
        ? Array.from(document.querySelectorAll('.tiptap > *'))
            .map((b) => (b.textContent || '').trim().slice(0, 14)).join('|')
        : '';
      const before = describe();
      // The handle points at whatever block the pointer last visited, and that
      // is the block a drag will move. Reporting blocks[0] as the source named
      // the wrong one while the drag itself was working.
      const hr0 = handle.getBoundingClientRect();
      const mid = hr0.top + hr0.height / 2;
      let source = blocks[0]; let bestD = Infinity;
      for (const b of blocks) {
        const br = b.getBoundingClientRect();
        const d = Math.abs(br.top + br.height / 2 - mid);
        if (d < bestD) { bestD = d; source = b; }
      }
      // The FARTHEST block, not the first one that is not the source. The drop
      // lands at the target's bottom edge, so an adjacent target means dropping
      // the block exactly where it already sits: a correct no-op that reads as
      // a broken drag. That is what "moved=false index 1->1" was.
      const si = blocks.indexOf(source);
      let target = blocks[0]; let farthest = -1;
      for (let i = 0; i < blocks.length; i += 1) {
        const d = Math.abs(i - si);
        if (d > farthest) { farthest = d; target = blocks[i]; }
      }
      const tr = target.getBoundingClientRect();
      const dt = new DataTransfer();
      const at = (type, x, y, el) => el.dispatchEvent(new DragEvent(type, {
        bubbles: true, cancelable: true, composed: true, dataTransfer: dt,
        clientX: Math.round(x), clientY: Math.round(y),
      }));
      const hr = handle.getBoundingClientRect();
      at('dragstart', hr.left + hr.width / 2, hr.top + hr.height / 2, handle);
      at('dragover', tr.left + tr.width / 2, tr.bottom - 2, target);
      at('drop', tr.left + tr.width / 2, tr.bottom - 2, target);
      at('dragend', tr.left + tr.width / 2, tr.bottom - 2, handle);
      return {
        ok: true,
        before,
        sourceIndexBefore: blocks.indexOf(source),
        sourceText: (source.textContent || '').trim().slice(0, 14),
        targetText: (target.textContent || '').trim().slice(0, 14),
        transferTypes: Array.from(dt.types || []).join(','),
      };
    })()`);
    if (!result.ok) throw new Error(result.why);
    await sleep(700);
    const after = await evaluate(`(() => Array.from(document.querySelectorAll('.tiptap > *'))
      .map((b) => (b.textContent || '').trim().slice(0, 14)).join('|'))()`);
    // The dragged block must have CHANGED INDEX, not merely "something in the
    // document is different", which a stray edit would also satisfy.
    const beforeList = result.before.split("|");
    const afterList = String(after).split("|");
    const movedIndex =
      beforeList.indexOf(result.sourceText) !== afterList.indexOf(result.sourceText);
    add(
      "dragging the handle reorders the block",
      after !== result.before && movedIndex,
      `moved=${after !== result.before} draggedBlockChangedIndex=${movedIndex} ` +
        `index ${beforeList.indexOf(result.sourceText)}->${afterList.indexOf(result.sourceText)} ` +
        `source=${JSON.stringify(result.sourceText)} ` +
        `target=${JSON.stringify(result.targetText)} dataTransferTypes=${JSON.stringify(result.transferTypes)}` +
        `\n      before: ${result.before.slice(0, 150)}\n      after:  ${String(after).slice(0, 150)}`,
    );
  } catch (err) {
    add("dragging the handle reorders the block", false, `threw: ${err.message}`);
  }

  // --- Double-click image rename (#142, #149) -------------------------------
  // The host stubbed the image path input box before this phase, answering
  // `media/icon-renamed.png`. This side double-clicks the PLAIN markdown image
  // (the last `.tiptap img` for icon.png; the first is the `<img width>` one),
  // waits for its address to change, then waits past the webview's 300ms
  // debounce so the edit it posts has landed before the host reads the text.
  // The plugin's dblclick listener sits on the editor element with capture, so
  // a bubbling synthetic event on the img reaches it with the img as target.
  // What the document ends up holding is the host's to assert; this side only
  // proves the surface could be driven and reports what it saw.
  try {
    const findIcon =
      "var imgs = Array.prototype.slice.call(document.querySelectorAll('.tiptap img'));" +
      "var hits = imgs.filter(function (i) { return /icon\\.png/.test(i.getAttribute('src') || ''); });";
    const clicked = await evaluate(
      "(function () {" + findIcon +
        "if (!hits.length) return { found: 0, total: imgs.length };" +
        "var img = hits[hits.length - 1];" +
        "img.scrollIntoView({ block: 'center' });" +
        "var r = img.getBoundingClientRect();" +
        "img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window," +
        " clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));" +
        "return { found: hits.length, total: imgs.length, src: img.getAttribute('src') };" +
      "})()",
    );
    if (!clicked || !clicked.found) {
      add(
        "double-click image rename could be driven",
        false,
        "no .tiptap img for media/icon.png; total imgs=" + (clicked ? clicked.total : "?"),
      );
    } else {
      const started = Date.now();
      let renamedNodes = 0;
      while (Date.now() - started < 12000) {
        await sleep(250);
        beat();
        renamedNodes = await evaluate(
          "(function () { var imgs = Array.prototype.slice.call(document.querySelectorAll('.tiptap img'));" +
            "return imgs.filter(function (i) { return /icon-renamed/.test(i.getAttribute('src') || ''); }).length; })()",
        );
        if (renamedNodes > 0) break;
      }
      const waitedMs = Date.now() - started;
      // Past the 300ms debounce, with margin, so the posted edit has been applied.
      await sleep(1500);
      add(
        "double-click image rename could be driven",
        renamedNodes > 0,
        "picked the last of " + clicked.found + " icon.png img(s) of " + clicked.total +
          " total; src was " + String(clicked.src).slice(0, 60) + "...; nodes now on icon-renamed=" +
          renamedNodes + " after " + waitedMs + "ms (0 means the host never answered or the plugin " +
          "never updated the node; the host records what the file holds)",
      );
    }
  } catch (err) {
    add("double-click image rename could be driven", false, "threw: " + err.message);
  }

  // --- Export, both formats (#88 hand-test debt) ----------------------------
  // MOVED here deliberately, and it must stay last. PDF export launches a real
  // Chromium window, and ANY window covering the VS Code one stops its animation
  // frames: a VS Code left running by an earlier failed run does it just as well,
  // which is why "pkill the survivors" belongs in the routine. Upstream's
  // drag-handle `mousemove` handler coalesces into requestAnimationFrame AND
  // latches its rafId until that frame runs, so a probe driven while the window
  // is covered finds the handle frozen in place for good, whatever it retries.
  // That is one of the two things that made "drag handle still tracks its block
  // at a non-100% zoom" fail on one run and pass on the next at the same SHA;
  // the other was measuring the block once and hovering in a loop. Neither is a
  // shipped defect: a user cannot hover a window they have covered. Both probes
  // now report `visibility` so a future red says which of the two it was. Same
  // rAF mechanism AGENTS.md records for #112, #128 and #121, reaching the
  // harness instead of the product.
  // Two of the six #88 criteria read "needs a save dialog", which is why nobody
  // ran them. The host stubs `showSaveDialog` and the "Open the file?"
  // notification before this phase starts; all this side does is drive the real
  // button, which is the half that was never exercised. The host then checks the
  // bytes. PDF launches a real Chromium, hence the longer wait.
  //
  // Runs LAST among the surfaces: it opens the appearance panel over the editor
  // and it writes files.
  try {
    await evaluate(`(() => { document.getElementById('btn-appearance')?.click(); return 'ok'; })()`);
    await sleep(500);
    for (const [format, waitMs] of [["docx", 9000], ["pdf", 30000]]) {
      const clicked = await evaluate(`(() => {
        const sel = document.getElementById('export-format');
        const go = document.getElementById('btn-export-go');
        if (!sel || !go) return 'no export controls';
        sel.value = '${format}';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        go.click();
        return 'ok';
      })()`);
      if (clicked !== "ok") throw new Error(clicked);
      await sleep(waitMs);
    }
    add(
      "export button could be driven for both formats",
      true,
      "clicked #btn-export-go for docx and pdf; the host checks what they wrote",
    );
    await evaluate(`(() => { document.getElementById('btn-appearance')?.click(); return 'ok'; })()`);
    await sleepShort();
  } catch (err) {
    add("export button could be driven for both formats", false, `threw: ${err.message}`);
  }

  // --- Collapsible insert: the VIEW half of the invariant --------------------
  // `harness/slash-seam.ts` pins what reaches the file (<details>, never
  // <details open>). It cannot see the other half: the block has to LOOK open,
  // or the caret lands in a body the UA hides and the entry reads as broken.
  // Only a live view can answer that, so the assertion here is the pair:
  // DOM open, document attribute still false. Last on purpose, because it adds
  // a block to the document every other probe has already measured.
  //
  // It also types "more", not "collapsible". That is the word the feature was
  // reported missing under, so the filter matching it IS the fix.
  try {
    const placed = await evaluate("(() => {" +
      "const root = document.querySelector('.tiptap');" +
      "if (!root) return 'no .tiptap';" +
      "const last = root.lastElementChild;" +
      "if (!last) return 'empty doc';" +
      "root.focus();" +
      "const range = document.createRange();" +
      "range.selectNodeContents(last);" +
      "range.collapse(false);" +
      "const sel = window.getSelection();" +
      "sel.removeAllRanges();" +
      "sel.addRange(range);" +
      "return 'ok';" +
    "})()");
    if (placed !== "ok") throw new Error(`caret: ${placed}`);
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
    }
    await sleepShort();
    await session.send("Input.insertText", { text: "/more" });
    await sleepShort();
    const menu = await evaluate("(() => {" +
      "const popup = document.querySelector('.slash-command-popup');" +
      "if (!popup) return { open: false, items: 0, first: '' };" +
      "const items = popup.querySelectorAll('.slash-command-item');" +
      "return {" +
        "open: true," +
        "items: items.length," +
        "first: items.length ? (items[0].textContent || '').slice(0, 20) : ''," +
      "};" +
    "})()");
    for (const type of ["keyDown", "keyUp"]) {
      await session.send("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
    }
    await sleepShort();
    const inserted = await evaluate("(() => {" +
      "const all = document.querySelectorAll('.tiptap details');" +
      "const d = all[all.length - 1];" +
      "if (!d) return { found: false };" +
      "const desc = d.pmViewDesc;" +
      "const sel = window.getSelection();" +
      "const node = sel && sel.anchorNode;" +
      "const el = node && (node.nodeType === 1 ? node : node.parentElement);" +
      "return {" +
        "found: true," +
        "domOpen: d.open," +
        // The document must NOT say open: renderMarkdown writes that attribute
        // out, and the NodeView never dispatches a transaction to take it back.
        "docOpen: desc && desc.node ? !!desc.node.attrs.open : null," +
        "caretInSummary: !!(el && el.closest('summary') && d.contains(el))," +
        "count: all.length," +
      "};" +
    "})()");
    add(
      "the Collapsible entry is reachable by the word 'more' and opens what it inserts",
      // FIRST, not only: fuzzysort still matches other entries on "more". What
      // the report was about is that the word reaches this entry at the top,
      // where Enter takes it. Measured: 3 matches, Collapsible first.
      menu.open && /^Collapsible/.test(menu.first) && inserted.found &&
        inserted.domOpen === true && inserted.docOpen === false &&
        inserted.caretInSummary === true,
      `filtered=${menu.items} first=${JSON.stringify(menu.first)} ` +
        `detailsInDoc=${inserted.count} domOpen=${inserted.domOpen} ` +
        `documentSaysOpen=${inserted.docOpen} caretInSummary=${inserted.caretInSummary}`,
    );
  } catch (err) {
    add("the Collapsible entry is reachable by the word 'more' and opens what it inserts", false, `threw: ${err.message}`);
  }

  return results;
}

/**
 * Drive the webview through its own UI, so the extension host's message
 * dispatch is exercised end to end.
 *
 * The webview's `acquireVsCodeApi()` handle is a module-level const in
 * `main.ts` and is deliberately not published on `window`, so there is no way
 * to post a host message from here — and adding a hook to the shipped bundle
 * to make one would be test scaffolding in production. Driving the UI is the
 * stronger pin anyway: a typed character travels the real Tiptap `onUpdate`,
 * the real 300 ms debounce and the real host `edit` case, and a click on
 * `#btn-source` travels the real `viewSource` case.
 *
 * The two processes rendezvous on marker files inside the per-run base, the
 * one directory both of them already know (the host has it as the parent of
 * `TUI_FLOOR_RESULT`). The host writes `phase-interact` once its read-only
 * checks are done; this drives; this writes `phase-driven`; the host then
 * asserts. Putting this between the probe loop and the exit race matters:
 * the race SIGKILLs the host 60 s later, and the DOM checks above read a
 * snapshot taken during the probe loop, so modifying the document now cannot
 * corrupt them.
 */
async function driveInteractions(base, session, contextId, sessions) {
  const interactMarker = path.join(base, "phase-interact");
  const drivenMarker = path.join(base, "phase-driven");
  const steps = [];
  /** One entry per 2.17 surface; surfaced as its own check by main(). */
  const surfaces = [];

  // Release the host on every path out of here, including the two early ones.
  // Without it the host waits out its own 60 s timeout while the exit race is
  // also counting 60 s, and a run that merely failed to mount the webview
  // reports "no result file" instead of the reason.
  const release = () => {
    try {
      fs.writeFileSync(drivenMarker, "done", "utf8");
    } catch {
      /* the base is gone; the run is over anyway */
    }
  };

  if (!session || contextId == null) {
    release();
    return { ok: false, detail: "no webview context to drive; earlier checks say why", surfaces };
  }

  const evaluate = async (expression) => {
    const result = await session.send("Runtime.evaluate", {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "evaluate threw");
    return result.result.value;
  };

  const deadline = Date.now() + 45000;
  while (!fs.existsSync(interactMarker) && Date.now() < deadline) await sleep(500);
  if (!fs.existsSync(interactMarker)) {
    // Nothing to release here: the host never reached the rendezvous, so it is
    // not waiting on `phase-driven`.
    return { ok: false, detail: "extension host never signalled phase-interact", surfaces };
  }

  try {
    // 1. Type into the first paragraph. `Input.insertText` is what a real
    //    keystroke's text insertion looks like to the page, so ProseMirror
    //    handles it through its own beforeinput path.
    const focused = await evaluate(`(() => {
      const root = document.querySelector('.tiptap');
      if (!root) return 'no .tiptap';
      const target = root.querySelector('p');
      if (!target) return 'no paragraph';
      root.focus();
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return 'ok';
    })()`);
    if (focused !== "ok") return { ok: false, detail: `could not place the caret: ${focused}`, surfaces };

    await session.send("Input.insertText", { text: EDIT_SENTINEL });
    steps.push(`typed ${EDIT_SENTINEL}`);

    // The webview debounces the `edit` message by 300 ms and the host then
    // applies a WorkspaceEdit; 2 s is that with room to spare, and it is also
    // long enough for an edit LOOP to show itself in the host's version count.
    await sleep(2000);

    const typed = await evaluate(
      `document.querySelector('.tiptap')?.textContent?.includes(${JSON.stringify(EDIT_SENTINEL)}) ?? false`,
    );
    if (!typed) return { ok: false, detail: "the sentinel never appeared in the editor DOM", surfaces };
    steps.push("sentinel present in the editor DOM");

    // 2. Operate each 2.17 surface. These report as their own checks rather
    //    than folding into this one, so a broken lightbox does not read as a
    //    broken slash menu.
    const progressMarker = path.join(base, "phase-progress");
    const beat = () => {
      try {
        fs.writeFileSync(progressMarker, String(Date.now()), "utf8");
      } catch {
        /* the base is gone; the run is over anyway */
      }
    };
    beat();
    surfaces.push(...(await driveSurfaces(evaluate, session, sessions, beat)));

    // 3. Click the view-source button, the cheapest host dispatch there is.
    const clicked = await evaluate(`(() => {
      const button = document.getElementById('btn-source');
      if (!button) return 'no #btn-source';
      button.click();
      return 'ok';
    })()`);
    if (clicked !== "ok") return { ok: false, detail: `could not click view source: ${clicked}`, surfaces };
    steps.push("clicked #btn-source");
    await sleep(1500);
  } catch (err) {
    return { ok: false, detail: `${steps.join("; ")}${steps.length ? "; " : ""}threw: ${err.message}`, surfaces };
  } finally {
    // Always release the host, even on failure: without this it waits out its
    // own timeout and the run takes a minute longer to report the same thing.
    try {
      fs.writeFileSync(drivenMarker, steps.join("\n"), "utf8");
    } catch {
      release();
    }
  }

  return { ok: true, detail: steps.join("; "), surfaces };
}

/** Attach to every page/iframe target the browser endpoint reports. */

/**
 * Bring the floor window to the front, on macOS.
 *
 * Not cosmetic. Chromium treats a covered window as not visible: it stops
 * running animation frames there (#112, and again in the lightbox focus trap),
 * and focus and layout behave differently enough that position-sensitive probes
 * flip between runs. The harness used to measure a covered window whenever it
 * was started from a terminal that stayed on top, which is every run, and read
 * the resulting flakiness as machine load twice before.
 *
 * Best effort: a failure here is reported in the check detail as
 * `visibility=hidden`, not as a harness error.
 */
let floorPid = 0;

async function raiseWindow(pid) {
  if (process.env.TUI_FLOOR_NO_RAISE) return "skipped (TUI_FLOOR_NO_RAISE)";
  if (process.platform !== "darwin") return "skipped (not darwin)";
  try {
    await run("osascript", [
      "-e",
      `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`,
    ]);
    return "raised";
  } catch (err) {
    return `could not raise: ${err.message}`;
  }
}

async function attachAll(port, sessions) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await response.json();
  for (const target of targets) {
    if (!target.webSocketDebuggerUrl) continue;
    if (sessions.has(target.id)) continue;
    const session = new DevToolsSession(target.webSocketDebuggerUrl);
    sessions.set(target.id, session);
    try {
      await session.opened;
      await session.send("Runtime.enable");
      await session.send("Log.enable");
      await session.send("Page.enable");
    } catch {
      sessions.delete(target.id);
      session.close();
    }
  }
}

/**
 * Find the currently visible custom-editor webview whose `<h1>` includes
 * `headingText`, attaching to any newly opened DevTools targets along the way.
 */
async function findWebviewByHeading(port, sessions, headingText, beat = () => {}, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  const probeExpr =
    "JSON.stringify({" +
      "mounted: !!document.querySelector('.tiptap')," +
      "h1: document.querySelector('.tiptap h1')?.textContent ?? ''," +
      "width: Math.round(document.querySelector('.tiptap')?.getBoundingClientRect().width ?? 0)," +
    "})";
  while (Date.now() < deadline) {
    beat();
    try {
      await attachAll(port, sessions);
    } catch {
      /* endpoint momentarily busy */
    }
    for (const session of [...sessions.values()].reverse()) {
      if (session.isClosed) continue;
      for (const context of [...session.contexts].reverse()) {
        try {
          const res = await session.send("Runtime.evaluate", {
            expression: probeExpr,
            contextId: context.id,
            returnByValue: true,
          });
          const val = JSON.parse(res.result.value);
          if (val.mounted && val.h1.includes(headingText)) {
            const evalInContext = async (expression) => {
              const r = await session.send("Runtime.evaluate", {
                expression,
                contextId: context.id,
                returnByValue: true,
                awaitPromise: true,
              });
              if (r.exceptionDetails) {
                throw new Error(r.exceptionDetails.text ?? "evaluate threw");
              }
              return r.result.value;
            };
            if (val.width > 0) return { session, contextId: context.id, evaluate: evalInContext };
          }
        } catch {
          /* context gone or belongs to another frame */
        }
      }
    }
    await sleep(250);
  }
  return null;
}

/**
 * Post-drive checks (#171 cross-file fragment scroll, #172/#177 image naming,
 * #179 live macros and #168/#181 exported PDF bookmarks/math/fonts).
 *
 * Runs after `driveInteractions` and `runImageDeleteOnSaveCheck` have
 * completed on the host so neither the extra saved image nor opening a second
 * custom editor tab (`other.md`) perturbs any earlier check. Coordinated with
 * `runWave11FloorChecks` in `extension-tests.ts` over `phase-w11-cmd-<i>` /
 * `phase-w11-done-<i>` markers and `phase-w11-end`.
 */
async function driveWave11Checks(base, debugPort, sessions) {
  const cmdMarker = (i) => path.join(base, `phase-w11-cmd-${i}`);
  const doneMarker = (i) => path.join(base, `phase-w11-done-${i}`);
  const endMarker = path.join(base, "phase-w11-end");
  const progressMarker = path.join(base, "phase-progress");
  const beat = () => {
    try {
      fs.writeFileSync(progressMarker, String(Date.now()), "utf8");
    } catch {
      /* base already removed */
    }
  };
  const writeDone = (i, payload) => {
    beat();
    try {
      fs.writeFileSync(doneMarker(i), JSON.stringify(payload), "utf8");
    } catch {
      /* base already removed */
    }
  };

  for (let i = 0; ; i++) {
    const waitDeadline = Date.now() + 90000;
    while (!fs.existsSync(cmdMarker(i)) && !fs.existsSync(endMarker) && Date.now() < waitDeadline) {
      await sleep(150);
    }
    if (!fs.existsSync(cmdMarker(i))) return;

    let cmd;
    try {
      cmd = JSON.parse(fs.readFileSync(cmdMarker(i), "utf8"));
    } catch (err) {
      writeDone(i, { ok: false, error: `bad cmd json: ${err.message}` });
      continue;
    }

    try {
      if (cmd.op === "readMathMacro") {
        const target = await findWebviewByHeading(debugPort, sessions, "PDF Math Chapter", beat);
        if (!target) throw new Error("could not find pdf-math.md webview");
        const deadline = Date.now() + 10000;
        let state;
        do {
          beat();
          state = await target.evaluate(`(() => {
            const node = Array.from(document.querySelectorAll('.inline-math'))
              .find((el) => el.getAttribute('data-latex') === ${JSON.stringify("\\RR")});
            const math = node?.querySelector('.katex-mathml');
            const html = node?.querySelector('.katex-html');
            const red = math?.querySelector('[mathcolor="#cc0000"]');
            const expanded = math?.querySelector('mi[mathvariant="double-struck"]');
            return {
              undefinedMacro: !!red && red.textContent === ${JSON.stringify("\\RR")},
              expanded: !red && expanded?.textContent === 'R' && html?.textContent === 'R',
              visibleText: html?.textContent ?? null,
              mathml: math?.innerHTML ?? null,
            };
          })()`);
          if (cmd.defined ? state?.expanded : state?.undefinedMacro) break;
          await sleep(200);
        } while (Date.now() < deadline);
        writeDone(i, { ok: cmd.defined ? state?.expanded === true : state?.undefinedMacro === true, ...state });
      } else if (cmd.op === "exportMathPdf") {
        const target = await findWebviewByHeading(debugPort, sessions, "PDF Math Chapter", beat);
        if (!target) throw new Error("could not find pdf-math.md webview");
        const clicked = await target.evaluate(`(() => {
          document.getElementById('btn-appearance')?.click();
          const select = document.getElementById('export-format');
          const go = document.getElementById('btn-export-go');
          if (!select || !go) return false;
          select.value = 'pdf';
          select.dispatchEvent(new Event('change', { bubbles: true }));
          go.click();
          return true;
        })()`);
        assert.ok(clicked, "PDF export controls must exist");
        const pdfPath = path.join(base, "ws", "floor-export.pdf");
        const deadline = Date.now() + 30000;
        while (!fs.existsSync(pdfPath) && Date.now() < deadline) {
          beat();
          await sleep(250);
        }
        assert.ok(fs.existsSync(pdfPath), "PDF export must write a new file within 30s");
        assert.equal(fs.readFileSync(pdfPath).subarray(0, 5).toString(), "%PDF-");
        const pdf = JSON.parse(execFileSync(process.env.PDF_TEST_PYTHON || "python3",
          [path.join(HERE, "inspect-pdf.py"), pdfPath], { encoding: "utf8", timeout: 15000 }));
        assert.deepEqual(pdf.outline, [
          { depth: 0, title: "PDF Math Chapter", page: 0 },
          { depth: 1, title: "Section Two", page: 0 },
          { depth: 2, title: "Detail Three", page: 0 },
          { depth: 1, title: "Section Four", page: 0 },
        ], "PDF bookmarks must preserve H1-H3 hierarchy and sibling destinations");
        assert.doesNotMatch(pdf.text, /\$|\\frac|\\RR/, "math must not remain literal source");
        for (const glyph of ["a", "b", "c", "d", "R"]) {
          assert.equal((pdf.text.match(new RegExp("\\b" + glyph + "\\b", "g")) || []).length,
            1, "each fraction/macro glyph must print once (CSS must hide duplicate MathML): " + pdf.text);
        }
        for (const font of ["KaTeX_Math", "KaTeX_AMS"]) {
          assert.ok(pdf.embedded.some((name) => name.includes(font)), "missing embedded font program: " + font);
        }
        writeDone(i, { ok: true, ...pdf });
      } else if (cmd.op === "dropWebpImage") {
        const target = await findWebviewByHeading(debugPort, sessions, "Heading One", beat);
        if (!target) {
          writeDone(i, { ok: false, error: "could not find sample.md webview" });
          continue;
        }
        // Dispatch a real drop event on .tiptap with WebP magic bytes inside a
        // File named "x.png" (type "image/png"). `handleDrop` in main.ts reads
        // the File via FileReader and posts `{ type: "saveImage", data,
        // filename: "x.png", blobUrl }` to the extension host.
        const dropped = await target.evaluate(
          "(() => {" +
            "const root = document.querySelector('.tiptap');" +
            "const p = root ? root.querySelector(':scope > p') : null;" +
            "if (!root || !p) return { ok: false, why: 'no .tiptap > p' };" +
            "p.scrollIntoView({ block: 'center' });" +
            "const r = p.getBoundingClientRect();" +
            "const cx = Math.round(r.left + r.width / 2);" +
            "const cy = Math.round(r.top + r.height / 2);" +
            "const webp = new Uint8Array([0x52,0x49,0x46,0x46,0x24,0,0,0,0x57,0x45,0x42,0x50,0x56,0x50,0x38,0x20]);" +
            "const file = new File([webp], 'x.png', { type: 'image/png' });" +
            "const dt = new DataTransfer();" +
            "dt.items.add(file);" +
            "const ev = new DragEvent('drop', {" +
              "bubbles: true, cancelable: true, composed: true," +
              "dataTransfer: dt, clientX: cx, clientY: cy," +
            "});" +
            "root.dispatchEvent(ev);" +
            "return { ok: true };" +
          "})()",
        );
        if (!dropped?.ok) {
          writeDone(i, { ok: false, error: dropped?.why ?? "drop failed" });
          continue;
        }
        // Poll until `imageSaved` updates the inserted <img> src to the
        // webview resource URI (ending in /images/sample/x.webp when #177 is
        // intact, or /images/sample/x.png when broken).
        const pollStart = Date.now();
        let imgSrc = "";
        while (Date.now() - pollStart < 10000) {
          beat();
          await sleep(200);
          imgSrc = await target.evaluate(
            "(() => {" +
              "const imgs = Array.from(document.querySelectorAll('.tiptap img'));" +
              "const hit = imgs.find((im) => /images\\/sample\\/x\\.|\\/x\\.(?:webp|png)/.test(im.getAttribute('src') || ''));" +
              "return hit ? (hit.getAttribute('src') || '') : '';" +
            "})()",
          );
          if (imgSrc) break;
        }
        // Wait past the 300ms edit debounce so the updated markdown reaches the host.
        await sleep(1000);
        writeDone(i, {
          ok: true,
          imgSrc,
          matchedWebpNode: /images\/sample\/x\.webp/.test(imgSrc),
        });
      } else if (cmd.op === "resetOtherScroll") {
        const other = await findWebviewByHeading(debugPort, sessions, "Other Document", beat);
        if (!other) {
          writeDone(i, { ok: false, error: "could not find other.md webview" });
          continue;
        }
        const resetRes = await other.evaluate(
          "(() => {" +
            "window.dispatchEvent(new Event('wheel'));" +
            "const c = document.getElementById('editor-container');" +
            "const root = document.querySelector('.tiptap');" +
            "const h1 = root ? root.querySelector('h1') : null;" +
            "if (!c || !root || !h1) return { resetScrollTop: -1, resetCaret: null };" +
            "c.scrollTop = 0;" +
            "root.focus({ preventScroll: true });" +
            "const range = document.createRange();" +
            "range.selectNodeContents(h1);" +
            "range.collapse(true);" +
            "const sel = window.getSelection();" +
            "sel.removeAllRanges();" +
            "sel.addRange(range);" +
            "return {" +
              "resetScrollTop: Math.round(c.scrollTop)," +
              "resetCaret: h1.tagName + ':' + (h1.textContent || '').trim().slice(0, 20)," +
            "};" +
          "})()",
        );
        await sleep(100);
        writeDone(i, { ok: true, ...resetRes });
      } else if (cmd.op === "clickAndReadOther") {
        const sampleWv = await findWebviewByHeading(debugPort, sessions, "Heading One", beat);
        if (!sampleWv) {
          writeDone(i, { ok: false, error: "could not find sample.md webview" });
          continue;
        }
        const selectorJson = JSON.stringify(String(cmd.selector));
        let clicked = false;
        const clickDeadline = Date.now() + 8000;
        while (Date.now() < clickDeadline) {
          beat();
          clicked = await sampleWv.evaluate(
            "(() => {" +
              "const el = document.querySelector(" + selectorJson + ");" +
              "if (!el) return false;" +
              "el.scrollIntoView({ block: 'center' });" +
              "el.click();" +
              "return true;" +
            "})()",
          );
          if (clicked) break;
          await sleep(200);
        }
        if (!clicked) {
          writeDone(i, { ok: false, error: `selector not found: ${cmd.selector}` });
          continue;
        }

        const otherWv = await findWebviewByHeading(debugPort, sessions, "Other Document", beat);
        if (!otherWv) {
          writeDone(i, { ok: false, error: "other.md webview never mounted after click" });
          continue;
        }

        const readExpr =
          "(() => {" +
            "const c = document.getElementById('editor-container');" +
            "const h2s = Array.from(document.querySelectorAll('.tiptap h2'));" +
            "const h = h2s.find((el) => (el.textContent || '').includes('Some Heading'));" +
            "if (!c || !h) return null;" +
            "const cr = c.getBoundingClientRect();" +
            "const hr = h.getBoundingClientRect();" +
            "const sel = window.getSelection();" +
            "const anchor = sel && sel.rangeCount ? sel.anchorNode : null;" +
            "const anchorEl = anchor ? (anchor.nodeType === 1 ? anchor : anchor.parentElement) : null;" +
            "const blockEl = anchorEl && anchorEl.closest ? anchorEl.closest('.tiptap > *') : null;" +
            "const caretBlock = blockEl ? (blockEl.tagName + ':' + (blockEl.textContent || '').trim().slice(0, 20)) : null;" +
            "return {" +
              "scrollTop: Math.round(c.scrollTop)," +
              "headingOffset: Math.round(hr.top - cr.top)," +
              "caretBlock," +
            "};" +
          "})()";

        let reading = null;
        const pollMs = cmd.expectScroll ? 2500 : 1500;
        const pollStart = Date.now();
        while (Date.now() - pollStart < pollMs) {
          beat();
          reading = await otherWv.evaluate(readExpr);
          if (
            reading &&
            (cmd.expectScroll
              ? reading.scrollTop > 0 &&
                reading.headingOffset >= 0 &&
                reading.headingOffset <= 140 &&
                typeof reading.caretBlock === "string" &&
                reading.caretBlock.startsWith("H2:")
              : reading.scrollTop === 0 &&
                typeof reading.caretBlock === "string" &&
                reading.caretBlock.startsWith("H1:"))
          ) {
            break;
          }
          await sleep(150);
        }
        // Wait past the 300ms debounce window so an unguarded setTextSelection
        // would have posted its `edit` and dirtied `other.md` before the host
        // reads `otherDoc.isDirty`.
        await sleep(600);
        reading = (await otherWv.evaluate(readExpr)) ?? reading;
        if (!reading) {
          writeDone(i, { ok: false, error: "could not read other.md scroll metrics" });
          continue;
        }
        writeDone(i, { ok: true, ...reading });
      } else if (cmd.op === "pickImageFromFile") {
        // #173: the toolbar button, the dialog, the write and the insert are all
        // asynchronous, so this measures the DOM (the host cannot see it) and
        // the host asserts what landed on disk and in the document text.
        const wv = await findWebviewByHeading(debugPort, sessions, "Heading One", beat);
        if (!wv) {
          writeDone(i, { ok: false, error: "could not find sample.md webview" });
          continue;
        }
        const countPicked = "(() => {" +
          "return document.querySelectorAll('.tiptap img[alt=\"Picked Photo\"]').length;" +
          "})()";
        const before = await wv.evaluate(countPicked);
        const caretRes = await clickTopLevelParagraph(wv, beat);
        if (!caretRes.ok) {
          writeDone(i, {
            ok: false,
            error: "could not put the caret in a paragraph: " + JSON.stringify(caretRes),
          });
          continue;
        }
        const clicked = await wv.evaluate(
          "(() => {" +
          "const btn = document.querySelector('.toolbar-btn[data-command=\"imageFromFile\"]');" +
          "if (!btn) return 'no toolbar image-from-file button';" +
          "btn.scrollIntoView({ block: 'center' });" +
          "btn.click();" +
          "return 'ok';" +
          "})()",
        );
        if (clicked !== "ok") {
          writeDone(i, { ok: false, error: clicked, caret: caretRes.caret });
          continue;
        }
        // Poll for the THING this step asserts: the picked image node, not for
        // a click having happened.
        const pollStart = Date.now();
        let imgSrc = "";
        let after = before;
        while (Date.now() - pollStart < 12000) {
          beat();
          await sleep(250);
          const read = await wv.evaluate(
            "(() => {" +
            "const imgs = Array.from(document.querySelectorAll('.tiptap img[alt=\"Picked Photo\"]'));" +
            "const hit = imgs[imgs.length - 1];" +
            "return { count: imgs.length, src: hit ? (hit.getAttribute('src') || '') : '' };" +
            "})()",
          );
          after = read?.count ?? after;
          imgSrc = read?.src ?? "";
          if (imgSrc) break;
        }
        // A data: URL would mean the bytes came back through the webview, which
        // is the thing #173 exists to avoid; a relative path would mean the
        // display transform never ran.
        const isWebviewUri = /vscode-resource\.vscode-cdn\.net|vscode-webview/.test(imgSrc);
        writeDone(i, {
          ok: true,
          caret: caretRes.caret,
          before,
          after,
          imgSrc,
          isWebviewUri,
          notDataUri: !imgSrc.startsWith("data:"),
        });
      } else if (cmd.op === "pasteRemoteHtml") {
        // #174. A real ClipboardEvent carrying text/html is dispatched on the
        // editor DOM: `editorProps.handlePaste` reads `clipboardData`, reports
        // the https sources and then returns false, so ProseMirror's own paste
        // still runs and the image nodes exist for the host to answer about.
        const wv = await findWebviewByHeading(debugPort, sessions, "Heading One", beat);
        if (!wv) {
          writeDone(i, { ok: false, error: "could not find sample.md webview" });
          continue;
        }
        const caretRes = await clickTopLevelParagraph(wv, beat);
        if (!caretRes.ok) {
          writeDone(i, {
            ok: false,
            error: "could not put the caret in a paragraph: " + JSON.stringify(caretRes),
          });
          continue;
        }
        const htmlJson = JSON.stringify(String(cmd.html));
        const altJson = JSON.stringify(String(cmd.alt));
        const pasted = await wv.evaluate(
          "(() => {" +
          "const target = document.querySelector('.tiptap');" +
          "if (!target) return { ok: false, why: 'no .tiptap' };" +
          "const dt = new DataTransfer();" +
          "dt.setData('text/html', " + htmlJson + ");" +
          "dt.setData('text/plain', 'floor remote paste');" +
          "const ev = new ClipboardEvent('paste', {" +
          "  bubbles: true, cancelable: true, composed: true, clipboardData: dt," +
          "});" +
          "target.dispatchEvent(ev);" +
          "return { ok: true };" +
          "})()",
        );
        if (!pasted?.ok) {
          writeDone(i, { ok: false, error: pasted?.why ?? "paste dispatch failed", caret: caretRes.caret });
          continue;
        }
        // Poll for the pasted node with this alt, which is what proves the paste
        // reached the document at all. The host's answer arrives separately.
        const pollStart = Date.now();
        let src = "";
        let read = null;
        while (Date.now() - pollStart < 8000) {
          beat();
          await sleep(200);
          read = await wv.evaluate(
            "(() => {" +
            "const imgs = Array.from(document.querySelectorAll('.tiptap img'));" +
            "const hit = imgs.find((im) => (im.getAttribute('alt') || '') === " + altJson + ");" +
            "const httpsImgs = imgs.filter((im) => /^https:\\/\\//.test(im.getAttribute('src') || '')).length;" +
            "return { src: hit ? (hit.getAttribute('src') || '') : '', httpsImgs, imgCount: imgs.length };" +
            "})()",
          );
          src = read?.src ?? "";
          if (src) break;
        }
        writeDone(i, {
          ok: true,
          caret: caretRes.caret,
          present: Boolean(src),
          src,
          stillRemote: /^https:\/\//.test(src),
          imgCount: read?.imgCount ?? -1,
          httpsImgs: read?.httpsImgs ?? -1,
        });
      } else {
        writeDone(i, { ok: false, error: `unknown op: ${String(cmd.op)}` });
      }
    } catch (err) {
      writeDone(i, { ok: false, error: `threw: ${err.message}` });
    }
  }
}

function tick(ok) {
  return ok ? "PASS" : "FAIL";
}

async function main() {
  // A stalled await leaves node with an empty event loop, and node then exits
  // with whatever `process.exitCode` holds: 0 by default. Claiming success
  // while having checked nothing is the worst thing this harness could do, so
  // the default is failure and the value below is what earns a green.
  process.exitCode = 1;
  const version = floorVersion();
  console.log(`VS Code floor check — target version ${version}`);

  if (!fs.existsSync(TESTS_ENTRY)) {
    console.error(`missing ${path.relative(REPO, TESTS_ENTRY)} — run: npm run build:floor-tests`);
    return 1;
  }

  // Fail before launching a window when the independent PDF reader is missing.
  try {
    execFileSync(process.env.PDF_TEST_PYTHON || "python3", ["-c", "import pypdf"], { stdio: "pipe" });
  } catch (err) {
    throw new Error("PDF floor checks require Python with pypdf; set PDF_TEST_PYTHON to that interpreter. " + err.message);
  }
  const executable = await ensureVsCode(version);
  const debugPort = await freePort();
  // No rmSync here: mkdtemp hands back a directory that did not exist a
  // moment ago, and wiping a shared parent is what #110 was.
  const base = perRunBase();
  const workspace = path.join(base, "ws");
  const userData = path.join(base, "ud");
  const extensions = path.join(base, "ext");
  const resultFile = path.join(base, "result.json");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(extensions, { recursive: true });
  const sample = path.join(workspace, "sample.md");
  fs.copyFileSync(SAMPLE, sample);
  fs.copyFileSync(path.join(HERE, "pdf-math.md"), path.join(workspace, "pdf-math.md"));
  // sample.md references media/icon.png twice, once with a width and once
  // without, so the image checks have a file that actually resolves through
  // the webview's localResourceRoots rather than a broken <img>.
  fs.mkdirSync(path.join(workspace, "media"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "media", "icon.png"), path.join(workspace, "media", "icon.png"));
  // A document that LINKS to sample.md, so the backlinks panel has something
  // real to list and something real to open. Without it the panel is correct
  // when empty, and an empty panel cannot prove that clicking an entry works.
  fs.writeFileSync(
    path.join(workspace, "links-here.md"),
    "# Links here\n\nThis one points at [[sample]] and also mentions @sample.md.\n",
    "utf8",
  );

  const child = spawn(
    executable,
    [
      `--extensionDevelopmentPath=${REPO}`,
      `--extensionTestsPath=${TESTS_ENTRY}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensions}`,
      "--disable-workspace-trust",
      "--skip-release-notes",
      "--skip-welcome",
      "--disable-updates",
      `--remote-debugging-port=${debugPort}`,
      // An unpacked linux build's chrome-sandbox is not root-owned 4755, and
      // Electron aborts before any window rather than run unsandboxed.
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      workspace,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv({
        TUI_FLOOR_RESULT: resultFile,
        TUI_FLOOR_SAMPLE: sample,
        TUI_FLOOR_SENTINEL: EDIT_SENTINEL,
        TUI_FLOOR_EXPECT_VERSION: version,
      }),
    },
  );

  // Raise the window before anything is probed. See raiseWindow: a covered
  // window is not just harder to watch, it behaves differently.
  floorPid = child.pid;
  const raised = await (async () => {
    await sleep(4000);
    return raiseWindow(child.pid);
  })();

  const hostOutput = [];
  child.stdout.on("data", (data) => hostOutput.push(String(data)));
  child.stderr.on("data", (data) => hostOutput.push(String(data)));

  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 0)));

  // Keep probing after the editor mounts: the mermaid artifact is fetched
  // lazily and renders a few hundred ms later, so the first successful probe
  // would report a diagram that is merely still loading.
  const sessions = new Map();
  let webview = null;
  let webviewSession = null;
  const probeStart = Date.now();
  let mountedAt = null;
  let mermaidReadyAt = null;
  let katexReadyAt = null;
  // Two conditions, two budgets (#112). The mount is fast and MOUNT_TIMEOUT_MS
  // is generous for it; the mermaid artifact is a separate lazily-fetched
  // bundle carrying mermaid plus ELK, and its budget starts when the editor
  // mounts rather than sharing the mount's.
  let deadline = probeStart + MOUNT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(1500);
    try {
      await attachAll(debugPort, sessions);
      for (const session of sessions.values()) {
        const probe = await probeWebview(session);
        if (probe) {
          webview = probe;
          webviewSession = session;
          break;
        }
      }
    } catch {
      /* endpoint not up yet */
    }
    if (webview && mountedAt === null) {
      mountedAt = Date.now();
      deadline = mountedAt + MERMAID_TIMEOUT_MS;
    }
    if (webview && webview.mermaidRendered >= 1 && webview.mermaidStuck === 0) {
      if (mermaidReadyAt === null) mermaidReadyAt = Date.now();
    }
    // KaTeX is a second lazy artifact on the same budget. Waiting for BOTH
    // means a mermaid that finishes first cannot end the loop while the
    // formula is still loading and report a false red for KaTeX.
    if (webview && webview.katexRendered >= 1) {
      if (katexReadyAt === null) katexReadyAt = Date.now();
    }
    if (mermaidReadyAt !== null && katexReadyAt !== null) break;
  }

  // Captured here, not where the checks are built: by then `driveInteractions`
  // and the 60s exit race have run, and a "still loading after Xms" detail
  // would report their time as the diagram's.
  const probeEnd = Date.now();

  // Phase two: drive the live webview, then let the extension host assert
  // what the driving produced. Everything above only READS; from here on the
  // document is deliberately modified, which is why this runs after the
  // in-host `document still unmodified after the hold` check and never before.
  // Strictly before the FLOORPROBE phase: that one posts a real edit, after
  // which the document is dirty for a legitimate reason and this could not
  // tell the two apart.
  await driveTransientKeystroke(base, webviewSession, webview?.contextId);

  // #167: after the transient phase, so its clean-document assertion is
  // untouched, and before FLOORPROBE, which needs the document dirty for its
  // own reason. The host saves between rounds and leaves the document clean.
  await driveSaveFlush(base, webviewSession, webview?.contextId);

  const driven = await driveInteractions(base, webviewSession, webview?.contextId, sessions);

  await driveWave11Checks(base, debugPort, sessions);

  const consoleEntries = [...sessions.values()].flatMap((s) => s.consoleEntries);
  for (const session of sessions.values()) session.close();

  // 180s, not 60s: the drive phase now includes a PDF export that launches a
  // real Chromium, and this race is what decides whether the host is allowed to
  // finish writing its results or gets SIGKILLed mid-run.
  const exitCode = await Promise.race([exited, sleep(180000).then(() => null)]);
  if (exitCode === null) child.kill("SIGKILL");

  const checks = [];
  // Reported first, and separately: when the build never launches, every
  // later check fails for a reason that has nothing to do with the extension.
  checks.push({
    name: "floor VS Code build launched",
    ok: sessions.size > 0,
    detail:
      sessions.size > 0
        ? `${sessions.size} debug target(s); window ${raised}`
        : "no debug target ever appeared; see the host output below",
  });
  if (fs.existsSync(resultFile)) {
    checks.push(...JSON.parse(fs.readFileSync(resultFile, "utf8")));
  } else {
    checks.push({
      name: "extension host checks ran",
      ok: false,
      detail: "no result file; see the host output below",
    });
  }

  const violations = consoleEntries.filter((entry) =>
    /content security policy|refused to|csp/i.test(entry),
  );

  checks.push({
    name: "webview mounts the editor",
    ok: !!webview,
    detail: webview
      ? `${webview.href}, mounted ${mountedAt - probeStart}ms into the probe`
      : // "no .tiptap appeared" on its own says nothing about WHY, and a
        // failure that says nothing costs a wave the time it takes to guess.
        // The console is where an exception thrown while the editor is being
        // built ends up, so print it here rather than only for CSP.
        `no frame reported a .tiptap element within ${MOUNT_TIMEOUT_MS}ms; ` +
        (consoleEntries.length
          ? `console: ${consoleEntries.slice(-6).map((e) => e.slice(0, 220)).join(" | ")}`
          : "the console said nothing either"),
  });
  if (webview) {
    checks.push({
      name: "document content rendered in the webview",
      // The heading text carries the collapse arrow that
      // heading-collapse-plugin renders inside it.
      ok:
        (webview.heading ?? "").includes("Heading One") &&
        webview.tableRows >= 3 &&
        webview.boldText &&
        webview.taskItems >= 2 &&
        webview.codeBlocks >= 1,
      detail: `heading=${JSON.stringify(webview.heading)} tableRows=${webview.tableRows} bold=${webview.boldText} codeBlocks=${webview.codeBlocks} taskItems=${webview.taskItems} checkboxes=${webview.taskCheckboxes} alerts=${webview.alerts}`,
    });
    // `stuckPlaceholders>0 errors=0` means the diagram was STILL LOADING when
    // the budget ran out, which is a different failure from one that rendered
    // nothing or rendered an error. `scheduled=` then separates the two ways
    // of being still loading, and #112 turned out to be the second: a render
    // that was slow, versus a render that was NEVER SCHEDULED because the
    // window was hidden and got no animation frame. Only the first is about
    // the budget. Say which, and how long it took, since the budget below is
    // only defensible next to a measurement.
    const counts =
    `rendered=${webview.mermaidRendered} errors=${webview.mermaidErrors} ` +
    `stuckPlaceholders=${webview.mermaidStuck} scheduled=${webview.mermaidScheduled} ` +
    `visibility=${webview.visibility}`;
    const sinceMount = (mermaidReadyAt ?? probeEnd) - mountedAt;
    checks.push({
      name: "lazy mermaid artifact loads and renders",
      ok: webview.mermaidRendered >= 1 && webview.mermaidErrors === 0 && webview.mermaidStuck === 0,
      detail: mermaidReadyAt
        ? `${counts}; ${sinceMount}ms after mount, budget ${MERMAID_TIMEOUT_MS}ms`
        : webview.mermaidStuck > 0 && webview.mermaidErrors === 0
          ? `${counts}; STILL LOADING after ${sinceMount}ms, budget ${MERMAID_TIMEOUT_MS}ms exhausted; ` +
            (webview.mermaidScheduled === 0
              ? `nothing was ever scheduled, so this is not the budget (see #112: a hidden window gets no animation frame)`
              : `scheduled but unfinished, so this one really is about the budget`)
          : `${counts}; ${sinceMount}ms after mount, nothing left loading, so the artifact did not render`,
    });
    // --- 3.0 lazy artifacts (#85) ------------------------------------------
    // KaTeX renders synchronously once its artifact executes, so a formula
    // still unrendered at the budget means the artifact never arrived, not
    // that rendering is slow. mathNodes tells the two halves apart: nodes
    // present with katexRendered 0 is a renderer failure; no nodes at all is
    // a parser failure and the markdown side is what to look at.
    const sinceMountKatex = (katexReadyAt ?? probeEnd) - mountedAt;
    checks.push({
      name: "lazy KaTeX artifact loads and renders a formula",
      ok: webview.katexRendered >= 1 && webview.mathNodes >= 2,
      detail:
        `katexRendered=${webview.katexRendered} mathNodes=${webview.mathNodes} ` +
        `visibility=${webview.visibility}; ` +
        (katexReadyAt
          ? `${sinceMountKatex}ms after mount, budget ${MERMAID_TIMEOUT_MS}ms`
          : webview.mathNodes >= 2
            ? `NOT RENDERED after ${sinceMountKatex}ms though the math nodes parsed, so the artifact or its stylesheet is what failed`
            : `the math nodes never parsed, so this is the markdown side, not the artifact`),
    });
    // The HTML whitelist (#132) is not lazy, so this is a structure check
    // only: the tags must be real elements in the live document, not the
    // raw-HTML badges they were before 3.0.
    checks.push({
      name: "whitelisted HTML renders as real elements",
      ok: webview.kbdMarks >= 1 && webview.detailsNodes >= 1,
      detail: `kbd=${webview.kbdMarks} details=${webview.detailsNodes} rawHtmlBadges=${webview.rawHtmlBadges}`,
    });
    checks.push({
      name: "toolbar and metadata panel present",
      ok: webview.toolbar && webview.metadataPanel,
      detail: `toolbar=${webview.toolbar} metadataPanel=${webview.metadataPanel} bodyClass=${webview.bodyClass}`,
    });
  }
  checks.push({
    name: "webview interactions could be driven",
    ok: driven.ok,
    detail: driven.detail,
  });
  // One check per 2.17 surface. If the drive phase died before reaching them,
  // say so once rather than reporting seven silent passes.
  if (driven.surfaces?.length) {
    checks.push(...driven.surfaces);
  } else {
    checks.push({
      name: "2.17 editing surfaces were driven",
      ok: false,
      detail: "the drive phase never reached them; the check above says why",
    });
  }
  checks.push({
    name: "no CSP violation in the console",
    ok: violations.length === 0,
    detail: violations.length ? violations.slice(0, 3).join(" | ") : `${consoleEntries.length} console entries, none CSP`,
  });

  console.log("");
  for (const check of checks) {
    console.log(`${tick(check.ok).padEnd(5)} ${check.name}${check.detail ? ` — ${check.detail}` : ""}`);
  }

  const failed = checks.filter((c) => !c.ok);
  console.log("");
  console.log(`${checks.length} checks: ${checks.length - failed.length} passed, ${failed.length} failed`);

  if (failed.length > 0) {
    console.log("");
    console.log("--- VS Code output ---");
    console.log(hostOutput.join("").slice(-4000));
  }

  // A passing run leaves nothing behind; a failing one keeps its directory,
  // because `ws/sample.md`, `ud/logs/` and `result.json` are the evidence.
  if (keep || failed.length > 0) console.log(`kept: ${base}`);
  else fs.rmSync(base, { recursive: true, force: true });

  return failed.length > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
