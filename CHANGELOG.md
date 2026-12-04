# Changelog

## 0.15.0 — 2026-12-04

- **Layers.** Every board has ordered layers (bottom to top) with a name, visibility and a lock; every path, shape, text and image belongs to a layer and has an order inside it. The Layers panel (eye, lock, click to activate, double click to rename, up/down, drag to reorder, delete, + Layer) replaces the Images and Drawings toggles.
- What the person draws or uploads goes to the active layer, remembered per board in each browser; drawing on a hidden or locked layer warns and creates nothing. The agent always writes to its own "Agente" layer, created on top the first time; new layers go below it. The board structure exposes `layers`, `layerId` and `z`; the agent cannot manage layers.
- Adding, renaming, reordering and deleting layers (deleting removes their objects) are undoable versions; showing, hiding, locking and unlocking are saved and shared without a version. The server refuses the person's writes, moves and deletions on a locked layer.
- Right-click menu for any object: Bring to front, Send to back and Move to layer; image actions still appear only on images. New routes `layers` and `arrange`.
- Boards saved before layers get "Fondo" (images), "Dibujo" (the person's) and "Agente" (the agent's) on read, with the same painting order as before, without rewriting their files.
- The SVG groups each layer in a `<g>` marked as an Inkscape layer (`inkscape:groupmode="layer"`, `inkscape:label`); locked layers carry `sodipodi:insensitive`, and hidden layers are kept with `display="none"`.
- `/boards` is a navigable index: one card per board, most recently changed first, with a thumbnail, a title (the largest text, short labels skipped), size, version, last change and authorship, plus a filter. `/` redirects to it and every board links back.
- Fixed: moving one of your own strokes from the board UI always failed with HTTP 400, because `move-paths` only accepted MCP calls.

## 0.14.0 — 2026-12-03

- The person can add their own images (PNG, JPEG, WebP or GIF, up to 8 MB) with the Image button, by pasting or by dropping them on the board. They enter scaled to 60% of the board and behave like any element: select, drag, delete and undo. They render below every drawing and have their own Images toggle in the View panel.
- Selected images show corner handles: dragging one resizes keeping the proportion with the opposite corner fixed; Shift resizes freely. Always inside the board, with a live preview.
- Right-click on an image: centre it, move it to any corner, stretch it to the board, contain it, cover the board (keeping proportion with a centred crop), restore its original proportion, or delete it. Each action is one undoable version.
- Images are stored once by SHA-256 under the assets directory (`VCB_ASSETS_DIR`, default `assets/` inside `VCB_DATA_DIR`); elements keep only placement, natural size, crop and the hash, so history and agent payloads do not grow with the image. The SVG links images instead of inlining them, and renders crops. The agent cannot add images, and cannot move or delete the person's without `allowHuman`.
- New `update-elements` route changes the position, size and image crop of box elements in one version.
- New `vcb-assets-gc` command (`npm run assets:gc`) lists images that no saved board or version references and deletes them only with `--apply`, after a grace period, and never when a state file is unreadable.
- Zoom: Reset becomes 100% and Fit to show the whole board; the minimum zoom goes down to 10%. Dragging shows a preview and is clamped to the board.
- Fixed: the selection is no longer lost when a board refresh arrives after the click. This caused the intermittent browser e2e failure waiting for the Delete button.
- Fixed: an upload rejected for its placement no longer leaves the image file stored.

## 0.13.7 — 2026-12-03

- The board page fills the browser window: the canvas frame and side panel take the remaining height and scroll on their own. The page itself no longer scrolls, so injected nodes or classic scrollbars cannot overflow it. Below 820px wide the page grows vertically as before.
- Drawing tools (create, edit, grid snap) moved from the top bar to the top of the side panel; the view block sticks to the panel's bottom on tall screens. Below 820px the tools sit above the canvas and the view block below it.
- The undo/redo note sits under its buttons, and the author filters show a colour swatch instead of the bottom legend.
- Status pills and the activity line moved above the canvas; on connect, the activity line reports the loaded board version.

## 0.13.6 — 2026-09-25

- Fixed semantic group persistence so every saved path version includes its group and current member IDs.
- Reconstructed missing group records from path metadata when reading older snapshots, without rewriting historical files on read.
- Added regression coverage for intermediate versions, the final snapshot, and loading an older snapshot.

## 0.13.5 — 2026-09-25

- Documented numeric board coordinates in the MCP tool descriptions, input schema and README.
- Clarified the top-left origin, board bounds and browser zoom behavior without changing stored geometry.

## 0.13.4 — 2026-09-25

- First distribution snapshot separated from the private product and research repository.
- Includes the local MCP server, browser UI, persistence, history, rich elements, resources, capture and test suite.
- Verified locally on macOS with Node.js 24.
