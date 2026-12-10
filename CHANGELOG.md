# Changelog

## 0.18.0 — 2026-12-10

Minor version: the MCP contract changes (overlays become Calco images; new `update_elements` tool).

- **The Calco.** Every board has a "Calco" layer: always the last row of the layer list and under everything on the canvas, the board's tracing paper, shared by all agents and holding only images. Its only control is opacity (a 0–100 slider with the percentage beside it; clicking the percentage hides it or brings back the last value). Each image belongs to whoever put it there: an agent moves, resizes or removes only its own; the person edits any of them by hand by making the Calco the active layer, and cannot draw in it while it is active. An image uploaded with the Calco active goes to the Calco. Existing overlays become Calco images on read, keeping their opacity; the "Overlays" checkbox is gone. `get_board_structure` shows the Calco as `layers[0]` with its opacity.
- **Agents can resize.** New `update_elements` tool: changes the position and size of the agent's own images, rectangles and ellipses, including its Calco images. `add_image_overlay` now adds an image to the Calco and returns its element id; `remove_image_overlay` removes one of your Calco images.

## 0.17.1 — 2026-12-10

- **Reorder layers with the keyboard.** Alt+Up/Down on a layer moves it up or down, and focus goes with it. The layers note tells all the ways: drag a layer, use its arrows (shown on hover or focus), or Alt+↑/↓.

## 0.17.0 — 2026-12-10

Minor version: overlays gain fields (`agentId`, `layerId`) and who may remove them changes.

- **The canvas works with the keyboard.** Tab reaches the canvas; Enter selects the first object you can edit; Tab and Shift+Tab go to the next and previous, and past the ends leave the canvas; arrows move it (Shift: 10 px; with snap, one grid cell); Delete asks to delete it; Shift+F10 or the Menu key open its menu; Escape clears the selection; Alt+arrows resize an image (with Shift, without keeping its proportion). Freehand drawing still needs a mouse or pen.
- **Whose each thing is, in words.** Selecting an object says in the activity line what it is and whose ("rectángulo e-1, de la persona"); in select mode, hovering any object shows the same as a tooltip, also when it sits in a locked layer.
- **An agent's overlay lives in its layer.** A reference image an agent adds goes into that agent's layer: it is painted in that layer's place in the order and hides with it, and only that agent can remove it (`remove_image_overlay` now sends who asks; another agent gets a 403). Existing overlays have no layer and stay under every layer.
- **The layer list is one Tab stop.** It used to be six per layer; now Tab enters it and the arrows walk it (up and down between layers, left and right across a row's buttons). A board with five layers goes from 47 Tab stops to 21.

## 0.16.3 — 2026-12-08

- **Filter field contrast.** Control outlines reached 3:1 on white but only 2.97:1 on the grey page background, where the index's filter field sits; they are a touch darker and reach 3.1:1.
- **Hovered layer name contrast.** Hovering a layer name put it on a grey background where an agent's red dropped to 4.07:1; the name is now underlined and stays on white.
- **Own dialogs.** Creating, renaming or deleting a layer and writing a text no longer open the browser's prompt() and confirm(): they use VCB's dialog, with focus on the field (or on "Cancelar" before deleting), Escape to cancel and focus returned to where it was.
- **The canvas uses the design system's colours.** The grid moves from a bluish grey to the interface's warm grey, and the selection, drag ghost and missing-image placeholder take their colours from `tokens.css`.
- **Spacing from the scale.** Buttons and fields are a little more compact (4 × 8 px padding instead of 6 × 10), and no interface spacing leaves the 4 px scale.

## 0.16.2 — 2026-12-07

- **Fix: a large board with a photo could not publish its capture.** The server cut the capture upload at 2 MB; a 1600×901 board with a photo weighs about 2.85 MB. The limit now follows the largest board allowed.
- **A neutral interface, canvas first.** Colours, radii, spacing, type and shadows come from one file, `tokens.css`, loaded by both the board and the `/boards` index. The interface moves to warm greys and a graphite accent: no interface state uses an author's colour, so on the canvas colour only says who. A white top bar (back, board, connection, agents and "Detalles") replaces the title, intro line and status pills: in a 1440×900 window the canvas starts at 52 px instead of 153. Thin line icons replace emoji and glyphs.
- **AA contrast.** The orange, green and pink agent colours did not reach 4.5:1 as text and move to darker tones (boards that stored them are updated when read). Button outlines reach 3:1, and the faint grey is no longer used for text.
- **Accessibility.** The board id is the page's main heading; each layer button says which layer it acts on; every control is at least 24×24 px; the delete dialog opens on "Cancelar", closes with Escape, keeps Tab inside and returns focus; F2 renames the focused layer; cut names show the full name in a tooltip. The canvas still cannot be used with the keyboard (select, move, delete).
- **Agents show by their session.** Layers and the "Agentes" list show "2ebd179e" or a session name instead of a cut "Claude Code · …"; the client is in the tooltip and still read by screen readers. A layer's up and down arrows appear when the pointer is over its row or the keyboard is inside it; on touch screens they stay visible.

## 0.16.1 — 2026-12-05

- **A board that does not fit opens fitted.** On opening, a board larger than the available space is fitted, as with "Encajar"; one that fits stays at 100 % (never enlarged). Reconnecting keeps the zoom the person chose.

## 0.16.0 — 2026-12-04

Removes the `undo_board` and `redo_board` tools, an incompatible change for anyone using them; released as a minor version while VCB is 0.x.

- **Every agent is identified.** With each write the MCP server sends the client (from `initialize`) and the short session id, e.g. `claude-code:2ab3c4d5`, shown as "Claude Code · 2ab3c4d5". Claude Code does not pass the session name; `VCB_AGENT_NAME` puts a name in the label without changing the id. Without a session variable the id is the process's own. Paths, elements and groups carry `agentId`; the structure lists `agents`.
- **One layer per agent**: the board creator's from creation, the others on top in the order they join. Older content, and anything written without an identity, belongs to "Agente sin identificar" (older "Agente" layers are renamed so when read).
- **Every actor has a colour.** The person is blue; each identified agent gets the next free colour of a palette without blue (the first keeps the old red); unidentified content stays red. It is the default for new content; a colour the agent asks for is kept. An agent's paths drawn before it had a colour take its colour; elements keep theirs. Layer rows, the Agents pill and the index cards show each actor in its colour.
- **An agent edits only its own layer.** Moving, removing, resizing or ordering anything in another agent's layer is refused, and nothing can be moved into it. The person's content still needs `allowHuman` (or `force`). New tool `set_layer_visibility`: an agent can show or hide any layer; renaming, reordering, locking and deleting layers stay with the UI.
- **The person does not write in agent layers**: no drawing, shapes or images, and nothing moved into them; the panel will not activate them. Agent layers start **locked** for the person, who can unlock one for a one-off change to the agent's content; the lock does not bind the agent.
- **Undo, redo and restoring a version belong to the person.** The `undo_board` and `redo_board` tools are gone and those routes require the UI origin. An agent takes back its own content with the remove tools.
- **Undo record for agents.** Every undo, redo or restore leaves an entry that survives history branches: versions, the objects that disappeared, reappeared or changed, and whose they are. `get_board_history` returns it as `actions` and `get_board_structure` the latest as `lastHistoryAction`.
- **Fix: after an undo, the next edit reused the undone version's number** and overwrote its saved state. It now takes a number never used; restoring keeps the current history.
- **Fix: the page got stuck on a stale state when its event stream died** (still "open" but receiving nothing), so lock and eye clicks kept sending the same value. The server pings every stream every 15 s, the page reconnects after 40 s of silence and reloads the state after each of its own changes.
- **Panel.** The Author (User/Agent) filter is gone: each author is shown or hidden with its layer's eye. The grid gets its own section under View ("Mostrar cuadrícula" and "Cuadrícula «pegajosa»"). An unlocked layer shows a grey padlock. The Agents pill breaks content down per agent.
- **`/boards` index.** Each card gives one total, "N elementos", and names the agents that took part; the filter also matches agents.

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
