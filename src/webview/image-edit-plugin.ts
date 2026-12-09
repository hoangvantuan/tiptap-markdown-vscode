import type { EditorView } from "@tiptap/pm/view";
import type { WebviewToHostMessage } from "../shared/messages";
import { IMAGE_NODE_TYPES, lookupOriginalPath, mutateImageMap } from "./image-path-translation";
import { sameResource } from "../utils/vscode-resource";
import { cleanImagePath } from "../utils/clean-image-path";
import { openLightbox } from "./image-lightbox-plugin";

/**
 * Floating overlay for editing image URLs.
 * Uses a separate overlay element to avoid interfering with editor's DOM.
 */

// Pencil SVG icon
const EDIT_ICON_SVG = `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`;

// Callback types
type EditCallback = (newUrl: string, originalPath: string) => void;
const pendingEdits = new Map<string, { callback: EditCallback; originalPath: string }>();

// Pending rename operations (rename file before updating editor)
interface PendingRename {
  nodePos: number;
  nodeAttrs: Record<string, unknown>;
  oldPath: string; // Track old path to remove from imageMap after rename
  originalSrc: string; // Snapshot of node src at time of rename request for identity check
}
const pendingRenames = new Map<string, PendingRename>();

/**
 * Callback registered so that the rename response is handled in one
 * place that can bump the translation version, update ALL image nodes (not just the
 * clicked one), and re-anchor `contentBaseline`. Without this, the plugin
 * mutates the map without bumping the version counter, and the stale
 * reverse-map cache in `transformForSave` leaks the webview URI into the file.
 *
 * Parameters: oldSrc (the webview URI nodes currently display), oldPath
 * (relative path being renamed away from), newPath (relative path being
 * renamed to), webviewUri (display address for the new file).
 */
type ImageRenamedCallback = (
  oldSrc: string,
  oldPath: string,
  newPath: string,
  webviewUri: string,
) => void;
let onImageRenamedCallback: ImageRenamedCallback | null = null;

export function setOnImageRenamed(cb: ImageRenamedCallback): void {
  onImageRenamedCallback = cb;
}

// Store references
let storedGetView: (() => EditorView | null) | null = null;
let storedPostMessage: ((msg: WebviewToHostMessage) => void) | null = null;

// Overlay elements
let overlayContainer: HTMLDivElement | null = null;
let currentHoveredImg: HTMLImageElement | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let storedEditorEl: HTMLElement | null = null;
let openTabBtn: HTMLButtonElement | null = null;

// Track mouse position for detecting hover on newly added images
let lastMouseX = 0;
let lastMouseY = 0;

// Image cache for optimized mousemove performance
let cachedImages: HTMLImageElement[] = [];
let imageCacheValid = false;

/**
 * Refresh image cache from DOM.
 *
 * `:not(.ProseMirror-separator)` is load-bearing. prosemirror-view inserts its
 * own srcless `<img class="ProseMirror-separator">` next to a leaf node in a
 * real browser, so the DOM carries twice as many `img` elements as the document
 * has images (#125). They are zero-size, so hover never actually matched one,
 * but every walk over this cache paid for them. jsdom takes a different branch
 * and emits `<br class="ProseMirror-trailingBreak">` instead, which is why no
 * harness seam can see this and the floor check's detail line is what found it.
 */
function refreshImageCache(editorEl: HTMLElement): void {
  cachedImages = Array.from(editorEl.querySelectorAll("img:not(.ProseMirror-separator)"));
  imageCacheValid = true;
}

/**
 * Check if a point is inside an element's bounding rect
 */
function isPointInElement(x: number, y: number, el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/** Check if an image src points to a local workspace file (vs base64 or remote URL) */
function isLocalImageSrc(src: string): boolean {
  return src.startsWith("vscode-webview://") || src.includes("vscode-resource.vscode-cdn.net");
}

/**
 * Create the floating overlay container
 * Appends to parent of editorEl (container) to survive editor recreation
 */
// Expand/fullscreen SVG icon
const EXPAND_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`;

// External-link icon (open in new tab)
const OPEN_TAB_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;

function createOverlay(editorEl: HTMLElement): HTMLDivElement {
  const overlay = document.createElement("div");
  overlay.className = "image-edit-overlay";
  overlay.style.display = "flex";
  overlay.style.gap = "4px";
  overlay.innerHTML = `<button class="image-edit-btn" title="Edit image path">${EDIT_ICON_SVG}</button><button class="image-expand-btn" title="View fullscreen">${EXPAND_ICON_SVG}</button><button class="image-open-tab-btn" title="Open in a new tab">${OPEN_TAB_ICON_SVG}</button>`;

  const btn = overlay.querySelector(".image-edit-btn") as HTMLButtonElement;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (currentHoveredImg) {
      triggerImageEdit(currentHoveredImg);
    }
  });

  const expandBtn = overlay.querySelector(".image-expand-btn") as HTMLButtonElement;
  expandBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (currentHoveredImg) {
      openLightbox(
        currentHoveredImg.getAttribute("src") || "",
        currentHoveredImg.getAttribute("alt") || "",
        currentHoveredImg as HTMLElement,
      );
    }
  });

  openTabBtn = overlay.querySelector(".image-open-tab-btn") as HTMLButtonElement;
  openTabBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (currentHoveredImg) {
      triggerOpenInTab(currentHoveredImg);
    }
  });

  // Append to parent (container) instead of editorEl to survive editor recreation
  const container = editorEl.parentElement;
  if (container) {
    container.appendChild(overlay);
  } else {
    editorEl.appendChild(overlay);
  }
  return overlay;
}

/**
 * Position overlay relative to image (accounts for scroll)
 * Uses left instead of right for consistent positioning across hover states
 */
function positionOverlay(img: HTMLImageElement): void {
  if (!overlayContainer || !storedEditorEl) return;

  // Get container (where overlay is appended) for positioning reference
  const container = overlayContainer.parentElement;
  if (!container) return;

  const imgRect = img.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();

  // Position at top-right of image, relative to container
  // Use left positioning (imgRect.right - button width offset) for consistency
  const top = imgRect.top - containerRect.top + container.scrollTop + 12;
  // Right-align overlay 12px inside the image's right edge. Measure actual width so
  // it adapts to button count (open-in-tab button is hidden for non-local images).
  const overlayWidth = overlayContainer.offsetWidth;
  const left = imgRect.right - containerRect.left - overlayWidth - 12;

  // Clear right property and set left for consistent positioning
  overlayContainer.style.right = "";
  overlayContainer.style.top = `${top}px`;
  overlayContainer.style.left = `${left}px`;
  overlayContainer.classList.add("visible");
}

/**
 * Show overlay for image, cancel any pending hide
 */
function showOverlay(img: HTMLImageElement): void {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  currentHoveredImg = img;
  if (openTabBtn) {
    // Only local files can be opened in a VSCode tab
    openTabBtn.style.display = isLocalImageSrc(img.getAttribute("src") || "") ? "flex" : "none";
  }
  positionOverlay(img);
}

/**
 * Hide overlay immediately (CSS handles fade animation)
 */
function hideOverlay(): void {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  if (overlayContainer) {
    overlayContainer.classList.remove("visible");
  }
  currentHoveredImg = null;
}

/**
 * Setup hover listeners for images
 */
export function setupImageEditOverlay(
  editorEl: HTMLElement,
  getView: () => EditorView | null,
  postMessage: (msg: WebviewToHostMessage) => void
): () => void {
  storedGetView = getView;
  storedPostMessage = postMessage;
  storedEditorEl = editorEl;
  overlayContainer = createOverlay(editorEl);

  // AbortController for centralized listener cleanup
  const ac = new AbortController();
  const signal = ac.signal;

  // Use mousemove with bounding rect check for reliable hover detection
  // Detects hover on image blocks as well as images directly
  // Uses cached image list for performance (refreshed on DOM mutations)
  editorEl.addEventListener("mousemove", (e) => {
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;

    // Refresh cache if invalidated
    if (!imageCacheValid) {
      refreshImageCache(editorEl);
    }

    let foundImg: HTMLImageElement | null = null;

    for (const img of cachedImages) {
      if (isPointInElement(e.clientX, e.clientY, img)) {
        foundImg = img;
        break;
      }
    }

    if (foundImg) {
      // Mouse is over an image block - show overlay
      if (currentHoveredImg !== foundImg) {
        showOverlay(foundImg);
      } else if (hideTimer) {
        // Cancel pending hide if still on same image
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    } else if (currentHoveredImg && !overlayContainer?.contains(e.target as Node)) {
      // Mouse left image area (and not on overlay) - schedule hide
      hideOverlay();
    }
  }, { signal });

  editorEl.addEventListener("mouseleave", (e) => {
    const relatedTarget = e.relatedTarget as HTMLElement | null;
    // Don't hide if moving to overlay
    if (relatedTarget && overlayContainer?.contains(relatedTarget)) return;
    hideOverlay();
  }, { signal });

  // Overlay hover: cancel hide timer, schedule hide on leave
  overlayContainer.addEventListener("mouseenter", () => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }, { signal });

  overlayContainer.addEventListener("mouseleave", () => {
    hideOverlay();
  }, { signal });

  // Double-click on image or its container triggers edit
  editorEl.addEventListener("dblclick", (e) => {
    const target = e.target as HTMLElement;
    let img: HTMLImageElement | null = null;

    // Skip prosemirror-view's separator `<img>` (see refreshImageCache). Since
    // prosemirror-view 1.44 it is also placed BEFORE an image at the start of a
    // paragraph, so a bare `querySelector("img")` on the container finds it first.
    if (target.tagName === "IMG" && !target.classList.contains("ProseMirror-separator")) {
      img = target as HTMLImageElement;
    } else {
      img = target.querySelector("img:not(.ProseMirror-separator)");
    }
    if (img) {
      e.preventDefault();
      e.stopPropagation();
      triggerImageEdit(img);
    }
  }, { capture: true, signal });

  // Watch for newly added/removed images and invalidate cache
  // Filters mutations to only image-related changes to avoid excessive querySelectorAll calls
  let mutationDebounce: ReturnType<typeof setTimeout> | null = null;
  const observer = new MutationObserver((mutations) => {
    const hasImageChange = mutations.some(m =>
      Array.from(m.addedNodes).some(n =>
        n.nodeName === "IMG" || (n instanceof Element && n.querySelector("img"))
      ) || Array.from(m.removedNodes).some(n =>
        n.nodeName === "IMG" || (n instanceof Element && n.querySelector("img"))
      )
    );

    if (!hasImageChange) return;

    imageCacheValid = false;

    // Debounce to batch rapid DOM changes (e.g., editor re-render)
    if (mutationDebounce) clearTimeout(mutationDebounce);
    mutationDebounce = setTimeout(() => {
      mutationDebounce = null;
      refreshImageCache(editorEl);

      for (const img of cachedImages) {
        if (isPointInElement(lastMouseX, lastMouseY, img)) {
          showOverlay(img);
          return;
        }
      }
    }, 150);
  });
  observer.observe(editorEl, { childList: true, subtree: true });

  // Return cleanup function: abort all listeners + disconnect observer
  return () => {
    ac.abort();
    observer.disconnect();
    if (mutationDebounce) clearTimeout(mutationDebounce);
    if (hideTimer) clearTimeout(hideTimer);
    overlayContainer?.remove();
    overlayContainer = null;
    currentHoveredImg = null;
    openTabBtn = null;
    cachedImages = [];
    imageCacheValid = false;
  };
}

/**
 * Trigger image URL edit
 */
function triggerImageEdit(imgEl: HTMLImageElement): void {
  if (!storedGetView || !storedPostMessage) return;

  const view = storedGetView();
  if (!view) return;

  const nodeInfo = findImageNode(view, imgEl);
  if (!nodeInfo) return;

  const { node, nodePos } = nodeInfo;
  const currentSrc = String(node.attrs.src || "");

  requestUrlEdit(currentSrc, storedPostMessage, (newUrl, originalPath) => {
    const pathToCompare = originalPath || currentSrc;
    if (newUrl && newUrl !== pathToCompare) {
      // Check if this is a local image rename (same folder, different filename)
      const isLocalRename = !newUrl.startsWith("http") && !newUrl.startsWith("data:")
        && originalPath && !originalPath.startsWith("http")
        && getFolder(originalPath) === getFolder(newUrl);

      if (isLocalRename && storedPostMessage) {
        // Request rename FIRST, then update editor after file is renamed
        const renameId = `rename-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        pendingRenames.set(renameId, { nodePos, nodeAttrs: { ...node.attrs }, oldPath: originalPath, originalSrc: currentSrc });

        storedPostMessage({
          type: "requestImageRename",
          renameId,
          oldPath: originalPath,
          newPath: newUrl,
        });

        // Timeout cleanup: Remove from pending after 60s to prevent memory leak
        setTimeout(() => {
          if (pendingRenames.has(renameId)) {
            console.warn("[ImageEdit] Rename timeout, cleaning up:", renameId);
            pendingRenames.delete(renameId);
          }
        }, 60000);
      } else {
        // Non-local or URL change: update editor immediately
        updateEditorNode(nodePos, node.attrs, newUrl);
      }
    }
  });
}

/**
 * Open the hovered local image file in a new VSCode editor tab.
 * Reverse-looks up the original relative path from the image map.
 */
function triggerOpenInTab(imgEl: HTMLImageElement): void {
  if (!storedPostMessage) return;
  const src = imgEl.getAttribute("src") || "";
  const originalPath = lookupOriginalPath(src);
  if (!originalPath) return; // local image not in map: nothing to open
  storedPostMessage({ type: "openImageInTab", path: originalPath });
}

/** Get folder part of path */
function getFolder(p: string): string {
  const lastSlash = p.lastIndexOf("/");
  return lastSlash > 0 ? p.substring(0, lastSlash) : "";
}

/** Update ProseMirror node with new src */
function updateEditorNode(nodePos: number, attrs: Record<string, unknown>, newSrc: string, expectedSrc?: string): void {
  const freshView = storedGetView?.();
  if (!freshView) return;

  const { state, dispatch } = freshView;

  // Guard against stale positions: verify node exists and is an image type
  const nodeAtPos = state.doc.nodeAt(nodePos);
  if (!nodeAtPos || !IMAGE_NODE_TYPES.includes(nodeAtPos.type.name)) {
    console.warn("[ImageEdit] Node moved or missing; skipping update");
    return;
  }

  // Verify node identity if expectedSrc provided: doc may have been edited during async rename
  if (expectedSrc && nodeAtPos.attrs.src !== expectedSrc) {
    console.warn("[ImageEdit] Node src changed during async operation; skipping");
    return;
  }

  // Use live node attrs to avoid overwriting user edits made during async rename
  const baseAttrs = (nodeAtPos.attrs ?? attrs) as Record<string, unknown>;

  try {
    const tr = state.tr.setNodeMarkup(nodePos, undefined, {
      ...baseAttrs,
      src: newSrc,
    });
    dispatch(tr);
  } catch (err) {
    console.warn("[ImageEdit] Failed to update node:", err);
  }
}

interface NodeInfo {
  node: { type: { name: string }; attrs: Record<string, unknown> };
  nodePos: number;
}

/**
 * Find image node from DOM element
 */
function findImageNode(view: EditorView, imgEl: Element): NodeInfo | null {
  try {
    const pos = view.posAtDOM(imgEl, 0);
    const { state } = view;

    for (let offset = 0; offset <= 10; offset++) {
      for (const tryPos of [pos - offset, pos + offset]) {
        if (tryPos < 0 || tryPos > state.doc.content.size) continue;

        const $pos = state.doc.resolve(tryPos);
        let node = $pos.nodeAfter;
        let nodePos = tryPos;

        if (!node || !IMAGE_NODE_TYPES.includes(node.type.name)) {
          if (IMAGE_NODE_TYPES.includes($pos.parent.type.name)) {
            node = $pos.parent;
            nodePos = $pos.before();
          }
        }

        if (node && IMAGE_NODE_TYPES.includes(node.type.name)) {
          return { node, nodePos };
        }
      }
    }
  } catch (err) {
    console.error("[ImageEdit] Failed to find node:", err);
  }
  return null;
}

/**
 * Ask the host for an image path when there is no image node yet.
 *
 * The slash menu's Image entry used to insert `setImage({ src: "" })`, and an
 * `<img>` with no src renders nothing at all: the menu looked like it had done
 * nothing, and whatever the user typed next landed as plain text next to an
 * invisible node. Reported by hand against 2.17. This reuses the same input box
 * that double-clicking an existing image opens, so there is one way to type an
 * image path, not two.
 */
export function promptForImageUrl(onPicked: (src: string) => void): void {
  if (!storedPostMessage) return;
  requestUrlEdit("", storedPostMessage, (newUrl) => {
    if (newUrl) onPicked(newUrl);
  });
}

/**
 * Request URL edit via VSCode extension
 */
function requestUrlEdit(
  currentUrl: string,
  postMessage: (msg: WebviewToHostMessage) => void,
  onResult: EditCallback
): void {
  const editId = `edit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const isBase64 = currentUrl.startsWith("data:");
  const isLocalImage = isLocalImageSrc(currentUrl);

  let displayUrl = currentUrl;
  if (isBase64) {
    displayUrl = "";
  } else if (isLocalImage) {
    displayUrl = lookupOriginalPath(currentUrl) ?? currentUrl;
  }

  pendingEdits.set(editId, { callback: onResult, originalPath: displayUrl });

  postMessage({
    type: "requestImageUrlEdit",
    editId,
    currentUrl: displayUrl,
    isLocalImage,
    isBase64,
  });

  setTimeout(() => pendingEdits.delete(editId), 60000);
}

/**
 * Handle URL edit response from extension
 */
export function handleUrlEditResponse(editId: string, newUrl: string | null): void {
  const pending = pendingEdits.get(editId);
  if (pending && newUrl !== null && newUrl.trim() !== "") {
    const cleanedUrl = cleanImagePath(newUrl);
    pending.callback(cleanedUrl, pending.originalPath);
  }
  pendingEdits.delete(editId);
}

/**
 * Handle image rename response from extension
 * Called AFTER file has been renamed on disk
 */
export function handleImageRenameResponse(
  renameId: string,
  success: boolean,
  newPath: string,
  webviewUri?: string
): void {
  const pending = pendingRenames.get(renameId);
  if (!pending) return;
  pendingRenames.delete(renameId);

  if (!success) return; // Failed: keep old path, nothing to update.

  if (webviewUri && onImageRenamedCallback) {
    // Preferred path: main.ts handles the map mutation, version bump, all-node
    // update, and baseline re-anchor in one step.
    // `pending.originalSrc` is the webview URI the nodes currently display.
    onImageRenamedCallback(pending.originalSrc, pending.oldPath, newPath, webviewUri);
    return;
  }

  // Fallback: no callback registered (should not happen in production).
  if (webviewUri) {
    mutateImageMap((map) => {
      if (pending.oldPath) {
        delete map[pending.oldPath];
      }
      map[newPath] = webviewUri;
    });
    updateEditorNode(pending.nodePos, pending.nodeAttrs, webviewUri, pending.originalSrc);
  } else {
    if (pending.oldPath) {
      mutateImageMap((map) => {
        delete map[pending.oldPath];
      });
    }
    updateEditorNode(pending.nodePos, pending.nodeAttrs, newPath, pending.originalSrc);
  }
}

