import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderPng } from "../src/png.mjs";

const dataDir = mkdtempSync(join(tmpdir(), "vcb-contract-"));
process.env.VCB_PORT = "4223";
process.env.VCB_DATA_DIR = dataDir;
const { ensureBoardServer, closeBoardServer } = await import("../src/server.mjs");
await ensureBoardServer();
const base = "http://127.0.0.1:4223";
const json = async (path, options = {}) => { const response = await fetch(`${base}${path}`, options); const value = await response.json(); return { response, value }; };
const ok = async (path, options = {}) => { const { response, value } = await json(path, options); assert.equal(response.ok, true, `${path}: ${JSON.stringify(value)}`); return value; };
const post = (path, body) => ok(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("a big board's canvas capture publishes (a photo board weighs more than 2 MB); one over the largest board's size does not", async () => {
  const { crc32 } = await import("node:zlib");
  // A valid PNG of the board's size, padded with an ancillary chunk (ignored by decoders) to the size wanted.
  const padded = (png, extra) => {
    const data = Buffer.alloc(extra), type = Buffer.from("vcBp"), length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(extra); crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
    const iend = png.length - 12;
    return Buffer.concat([png.subarray(0, iend), length, type, data, crc, png.subarray(iend)]);
  };
  const { boardId } = await post("/api/boards", { origin: "mcp", toolCallId: "contract-big", width: 1600, height: 901 });
  const send = body => fetch(`${base}/api/boards/${boardId}/canvas-capture`, { method: "POST", headers: { "content-type": "image/png", "x-board-version": "0" }, body });
  const base1600 = renderPng({ width: 1600, height: 901, paths: [], elements: [], overlays: [] });
  const photoSized = padded(base1600, 2_850_119 - base1600.length + 12);
  assert.ok(photoSized.length > 2_000_000);
  const published = await send(photoSized);
  assert.equal(published.status, 201, "the measured 2.85 MB capture of the annotated photo now publishes");
  const served = Buffer.from(await (await fetch(`${base}/api/boards/${boardId}/capture`)).arrayBuffer());
  assert.equal(served.length, photoSized.length);
  const tooBig = padded(base1600, 2400 * 1600 * 4 + 1600 + 1_000_001);
  const refused = await send(tooBig).then(response => response.status, () => "connection closed");
  assert.notEqual(refused, 201, "a body over the largest board's capture size is refused");
});

test("capture, history, overlays, listings and model representations", async () => {
  const created = await post("/api/boards", { origin: "mcp", toolCallId: "contract-create", width: 640, height: 400 });
  const id = created.boardId;
  const listed = await ok("/api/boards");
  assert.equal(listed.boards.some(board => board.boardId === id && board.width === 640), true);
  const png = renderPng({ width: 640, height: 400, paths: [], elements: [], overlays: [] });
  const capture = await ok(`/api/boards/${id}/canvas-capture`, { method: "POST", headers: { "content-type": "image/png", "x-board-version": "0", "x-browser-epoch-ms": String(Date.now()) }, body: png });
  assert.equal(capture.version, 0);
  const served = await fetch(`${base}/api/boards/${id}/capture`);
  assert.equal(served.headers.get("x-capture-source"), "browser-canvas");
  assert.equal(served.headers.get("x-capture-width"), "640");
  const overlay = await post(`/api/boards/${id}/overlays`, { origin: "mcp", toolCallId: "contract-overlay", source: "current-capture", fit: "native" });
  assert.equal(overlay.version, 1);
  const stale = await json(`/api/boards/${id}/capture`);
  assert.equal(stale.response.status, 409);
  const overlayImage = await fetch(`${base}/api/boards/${id}/overlays/${overlay.overlayId}/image`);
  assert.equal(overlayImage.headers.get("content-type"), "image/png");
  const history = await ok(`/api/boards/${id}/history`);
  assert.deepEqual(history.versions, [0, 1]);
  const versionZero = await ok(`/api/boards/${id}/versions/0`);
  assert.equal(versionZero.id, id);
  const modelCapture = await fetch(`${base}/api/boards/${id}/model-capture`);
  assert.equal(modelCapture.headers.get("x-capture-source"), "server-model");
  const removed = await fetch(`${base}/api/boards/${id}/overlays/${overlay.overlayId}`, { method: "DELETE" });
  assert.equal(removed.ok, true);
});

test("the Calco: shared tracing layer under everything; each image owned; only images; the person's opacity; old overlays become Calco images", async () => {
  const alpha = { id: "codex:alpha", label: "Codex · alpha" }, beta = { id: "claude-code:beta", label: "Claude Code · beta" };
  const { boardId } = await post("/api/boards", { origin: "mcp", agent: alpha, toolCallId: "ca-create", width: 320, height: 240 });
  const png = renderPng({ width: 100, height: 50, paths: [], elements: [], overlays: [] });
  const file = join(dataDir, "calco.png"); writeFileSync(file, png);
  const added = await post(`/api/boards/${boardId}/overlays`, { origin: "mcp", agent: alpha, toolCallId: "ca-add", source: "file", filePath: file, fit: "native", opacity: 0.3 });
  let state = await ok(`/api/boards/${boardId}/state`);
  const calco = state.layers[0];
  assert.deepEqual([calco.id, calco.name, calco.calco, calco.opacity], ["l-calco", "Calco", true, 30], "every board has the Calco first; the first image's opacity starts it");
  const image = state.elements.find(e => e.id === added.overlayId);
  assert.deepEqual([image.type, image.layerId, image.author, image.agentId, image.width, image.height], ["image", "l-calco", "agent", alpha.id, 100, 50], "the overlay is an image element in the Calco, owned by its agent");
  // Its agent moves and resizes it like any element; another agent cannot touch it.
  const mcp = (path, agent, body) => fetch(`${base}/api/boards/${boardId}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent, toolCallId: "ca", ...body }) });
  assert.equal((await mcp("move-elements", alpha, { elementIds: [image.id], dx: 10, dy: 5 })).status, 200, "its agent moves it");
  assert.equal((await mcp("update-elements", alpha, { updates: [{ id: image.id, width: 120, height: 60 }] })).status, 200, "and resizes it");
  assert.equal((await mcp("move-elements", beta, { elementIds: [image.id], dx: 1, dy: 1, allowHuman: true })).status, 400, "another agent cannot move it, even with allowHuman: the Calco's owner rule stops it");
  // Only images, and only the person sets the opacity, which the SVG follows.
  assert.equal((await fetch(`${base}/api/boards/${boardId}/human-paths`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ points: [[1, 1], [9, 9]], layerId: "l-calco" }) })).status, 400, "no strokes in the Calco");
  assert.equal((await mcp("layers", alpha, { op: "opacity", layerId: "l-calco", opacity: 80 })).status, 400, "an agent cannot set its opacity");
  for (const op of [{ op: "rename", name: "x" }, { op: "delete" }, { op: "set", visible: false }]) assert.equal((await fetch(`${base}/api/boards/${boardId}/layers`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "ui", toolCallId: "u", layerId: "l-calco", ...op }) })).status, 400, `the Calco cannot ${op.op}`);
  await post(`/api/boards/${boardId}/layers`, { origin: "ui", toolCallId: "u", op: "opacity", layerId: "l-calco", opacity: 0 });
  state = await ok(`/api/boards/${boardId}/state`);
  assert.deepEqual([state.layers[0].opacity, state.layers[0].restoreOpacity], [0, 30], "going to 0 remembers the previous opacity");
  let svg = await (await fetch(`${base}/api/boards/${boardId}/svg`)).text();
  assert.match(svg, /^<svg[^>]*><rect[^>]*\/><g id="layer-l-calco"[^>]*data-layer-calco="true" opacity="0" display="none"/, "the Calco is the first group, hidden at 0");
  await post(`/api/boards/${boardId}/layers`, { origin: "ui", toolCallId: "u", op: "opacity", layerId: "l-calco", opacity: 55 });
  svg = await (await fetch(`${base}/api/boards/${boardId}/svg`)).text();
  assert.match(svg, /<g id="layer-l-calco"[^>]*opacity="0.55"/);
  const del = agent => fetch(`${base}/api/boards/${boardId}/overlays/${image.id}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent, toolCallId: "ca-del" }) });
  assert.equal((await del(beta)).status, 403, "another agent cannot remove it");
  assert.equal((await del(alpha)).status, 200, "its agent can");
  // A saved version from before the Calco: its overlays become Calco images on read, with their asset and opacity.
  writeFileSync(join(dataDir, "states", `${boardId}-v99.json`), JSON.stringify({ id: boardId, width: 320, height: 240, version: 99, paths: [], elements: [], layers: [{ id: "l-dibujo", name: "Dibujo", visible: true, locked: false }], overlays: [{ id: "overlay-old1", opacity: 0.6, image: { width: 100, height: 50 }, fit: { draw: { x: 0, y: 0, width: 100, height: 50 } }, data: png.toString("base64") }] }));
  const old = await ok(`/api/boards/${boardId}/versions/99`);
  const migrated = old.elements.find(e => e.id === "overlay-old1");
  assert.deepEqual([old.layers[0].id, old.layers[0].opacity, migrated?.layerId, migrated?.agentId, old.overlays.length], ["l-calco", 60, "l-calco", "unidentified", 0], "an old overlay is a Calco image now, owned by no identified agent");
  assert.equal((await fetch(`${base}/api/assets/${migrated.assetId}`)).status, 200, "its picture became an asset");
});

test("human paths reject MCP deletion until force is explicit and remain undoable", async () => {
  const created = await post("/api/boards", { origin: "mcp", toolCallId: "human-lock-create", width: 640, height: 400 });
  const id = created.boardId;
  const human = await post(`/api/boards/${id}/human-paths`, { points: [[20, 20], [120, 80]] });
  assert.equal(human.version, 1);
  const blocked = await json(`/api/boards/${id}/remove-human-paths`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "human-lock-blocked", pathIds: [human.id] }) });
  assert.equal(blocked.response.status, 423);
  assert.equal(blocked.value.error, "HUMAN_CONTENT_LOCKED");
  const removed = await ok(`/api/boards/${id}/remove-human-paths`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "human-lock-force", pathIds: [human.id], force: true }) });
  assert.deepEqual(removed.removed, [human.id]);
  const undone = await ok(`/api/boards/${id}/undo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "ui", toolCallId: "human-lock-undo" }) });
  assert.equal(undone.version, 1);
  const state = await ok(`/api/boards/${id}/state`);
  assert.equal(state.paths.some(path => path.id === human.id), true);
});

test("agent group identities persist in every path version", async () => {
  const { boardId } = await post("/api/boards", { origin: "mcp", toolCallId: "groups-create" });
  const result = await post(`/api/boards/${boardId}/agent-groups`, { origin: "mcp", toolCallId: "groups-add", groups: [
    { name: "First", paths: [{ points: [[10, 10], [20, 20]] }, { points: [[30, 30], [40, 40]] }] },
    { name: "Second", paths: [{ points: [[50, 50], [60, 60]] }] }
  ] });
  assert.equal(result.version, 3);
  assert.deepEqual(result.groups.map(group => group.pathIds), [["a-1", "a-2"], ["a-3"]]);
  const first = await ok(`/api/boards/${boardId}/versions/1`);
  assert.deepEqual(first.groups.map(group => group.pathIds), [["a-1"]]);
  const second = await ok(`/api/boards/${boardId}/versions/2`);
  assert.deepEqual(second.groups.map(group => group.pathIds), [["a-1", "a-2"]]);
  const third = await ok(`/api/boards/${boardId}/versions/3`);
  assert.deepEqual(third.groups.map(group => group.pathIds), [["a-1", "a-2"], ["a-3"]]);
  const persisted = JSON.parse(readFileSync(join(dataDir, "boards", `${boardId}.json`), "utf8"));
  assert.deepEqual(persisted.groups.map(group => group.pathIds), [["a-1", "a-2"], ["a-3"]]);

  const legacy = { ...persisted, groups: persisted.groups.slice(0, 1) };
  writeFileSync(join(dataDir, "boards", `${boardId}.json`), JSON.stringify(legacy));
  writeFileSync(join(dataDir, "states", `${boardId}-v3.json`), JSON.stringify(legacy));
  const recoveredVersion = await ok(`/api/boards/${boardId}/versions/3`);
  assert.deepEqual(recoveredVersion.groups.map(group => group.pathIds), [["a-1", "a-2"], ["a-3"]]);
  const script = `const { ensureBoardServer, closeBoardServer } = await import(${JSON.stringify(new URL("../src/server.mjs", import.meta.url).href)}); await ensureBoardServer(); const response = await fetch("http://127.0.0.1:4227/api/boards/${boardId}/structure"); const value = await response.json(); console.log(JSON.stringify(value.groups.map(group => group.pathIds))); await closeBoardServer();`;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, VCB_PORT: "4227", VCB_DATA_DIR: dataDir }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)), [["a-1", "a-2"], ["a-3"]]);
});

test("person-uploaded images are stored once, referenced by hash, movable and protected", async () => {
  const { boardId: id } = await post("/api/boards", { origin: "mcp", toolCallId: "contract-images", width: 640, height: 400 });
  const png = renderPng({ width: 40, height: 20, paths: [], elements: [], overlays: [] });
  const upload = (bytes, query, type = "image/png") => json(`/api/boards/${id}/images?${new URLSearchParams(query)}`, { method: "POST", headers: { "content-type": type }, body: bytes });
  const place = { origin: "ui", toolCallId: "ui-image", x: 10, y: 20, width: 200, height: 100, naturalWidth: 40, naturalHeight: 20 };

  const added = await upload(png, place);
  assert.equal(added.response.status, 201, JSON.stringify(added.value));
  const [image] = added.value.added;
  assert.equal(image.type, "image");
  assert.equal(image.author, "human");
  assert.match(image.assetId, /^[0-9a-f]{64}$/);

  const asset = await fetch(`${base}/api/assets/${image.assetId}`);
  assert.equal(asset.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()), png);

  const state = await ok(`/api/boards/${id}/state`);
  const stored = state.elements.find(element => element.id === image.id);
  assert.deepEqual([stored.x, stored.y, stored.width, stored.height, stored.mime], [10, 20, 200, 100, "image/png"]);
  assert.ok(JSON.stringify(state).length < 2000, "state carries the hash, not the image bytes");

  const again = await upload(png, { ...place, x: 300 });
  assert.equal(again.value.added[0].assetId, image.assetId, "same bytes reuse the same asset");

  const svg = await (await fetch(`${base}/api/boards/${id}/svg`)).text();
  assert.match(svg, new RegExp(`<image data-element-id="${image.id}"[^>]*href="http://127\\.0\\.0\\.1:4223/api/assets/${image.assetId}"`));
  assert.ok(svg.indexOf(`data-element-id="${image.id}"`) < svg.indexOf("<polyline") || !svg.includes("<polyline"), "images render below drawings");

  // Negative cases: not an image, outside the board, not from the UI, unknown asset.
  assert.equal((await upload(Buffer.from("not an image"), place, "image/png")).response.status, 400);
  assert.equal((await upload(png, { ...place, x: 500 })).response.status, 400);
  assert.equal((await upload(png, { ...place, origin: "mcp" })).response.status, 400);
  assert.equal((await fetch(`${base}/api/assets/${"0".repeat(64)}`)).status, 404);

  const moveAgent = await json(`/api/boards/${id}/move-elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "agent-move", elementIds: [image.id], dx: 5, dy: 5 }) });
  assert.equal(moveAgent.response.status, 400, "the agent cannot move a person's image without allowHuman");
  const outside = await json(`/api/boards/${id}/move-elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "ui", toolCallId: "ui-move", elementIds: [image.id], dx: 500, dy: 0, allowHuman: true }) });
  assert.equal(outside.response.status, 400, "a move may not leave the board");
  await post(`/api/boards/${id}/move-elements`, { origin: "ui", toolCallId: "ui-move", elementIds: [image.id], dx: 30, dy: 40, allowHuman: true });
  const moved = (await ok(`/api/boards/${id}/state`)).elements.find(element => element.id === image.id);
  assert.deepEqual([moved.x, moved.y, moved.assetId], [40, 60, image.assetId]);

  await ok(`/api/boards/${id}/undo`, { method: "POST", body: JSON.stringify({ origin: "ui", toolCallId: "ui-undo" }) });
  assert.equal((await ok(`/api/boards/${id}/state`)).elements.find(element => element.id === image.id).x, 10, "undo restores the previous position");
});

test("image geometry and crop change in one version, inside the board and the natural size", async () => {
  const { boardId: id } = await post("/api/boards", { origin: "mcp", toolCallId: "contract-geometry", width: 640, height: 400 });
  const png = renderPng({ width: 40, height: 20, paths: [], elements: [], overlays: [] });
  const upload = query => json(`/api/boards/${id}/images?${new URLSearchParams(query)}`, { method: "POST", headers: { "content-type": "image/png" }, body: png });
  const place = { origin: "ui", toolCallId: "ui-image", x: 10, y: 20, width: 80, height: 40 };
  assert.equal((await upload(place)).response.status, 400, "the natural size is required");
  const { value } = await upload({ ...place, naturalWidth: 40, naturalHeight: 20 });
  const imageId = value.added[0].id;
  const update = (changes, extra = {}) => json(`/api/boards/${id}/update-elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "ui", toolCallId: "ui-update", allowHuman: true, updates: [{ id: imageId, ...changes }], ...extra }) });
  const read = async () => (await ok(`/api/boards/${id}/state`)).elements.find(element => element.id === imageId);

  const before = (await ok(`/api/boards/${id}/state`)).version;
  assert.equal((await update({ x: 0, y: 0, width: 640, height: 400, crop: { x: 5, y: 0, width: 32, height: 20 } })).response.status, 200);
  const covered = await read();
  assert.deepEqual([covered.x, covered.y, covered.width, covered.height, covered.crop], [0, 0, 640, 400, { x: 5, y: 0, width: 32, height: 20 }]);
  assert.equal((await ok(`/api/boards/${id}/state`)).version, before + 1, "one update is one version");
  const svg = await (await fetch(`${base}/api/boards/${id}/svg`)).text();
  assert.match(svg, new RegExp(`<svg data-element-id="${imageId}"[^>]*viewBox="5 0 32 20"`));

  assert.equal((await update({ crop: null, width: 120, height: 60 })).response.status, 200);
  const restored = await read();
  assert.equal(restored.crop, undefined, "crop null removes the crop");
  assert.deepEqual([restored.width, restored.height], [120, 60]);

  // Negative cases: outside the board, crop beyond the natural size, agent without allowHuman, non-box element.
  assert.equal((await update({ x: 600 })).response.status, 400);
  assert.equal((await update({ crop: { x: 30, y: 0, width: 20, height: 20 } })).response.status, 400);
  assert.equal((await update({ x: 1 }, { origin: "mcp", allowHuman: false })).response.status, 400);
  const line = await post(`/api/boards/${id}/elements`, { origin: "mcp", toolCallId: "agent-line", elements: [{ type: "line", points: [[0, 0], [10, 10]] }] });
  const lineUpdate = await json(`/api/boards/${id}/update-elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "u", updates: [{ id: line.added[0].id, x: 5 }] }) });
  assert.equal(lineUpdate.response.status, 400);
  const final = await read();
  assert.deepEqual([final.width, final.x], [120, 0], "rejected updates change nothing");
});

after(async () => { await closeBoardServer(); rmSync(dataDir, { recursive: true, force: true }); });
