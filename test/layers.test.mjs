import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// A board saved before layers existed, written to disk before the server loads.
const dataDir = mkdtempSync(join(tmpdir(), "vcb-layers-"));
for (const folder of ["boards", "states", "assets"]) mkdirSync(join(dataDir, folder), { recursive: true });
const assetId = "a".repeat(64);
writeFileSync(join(dataDir, "assets", assetId), Buffer.from("89504e470d0a1a0a", "hex"));
const legacy = {
  id: "board-legacy", width: 640, height: 400, version: 3, grid: { size: 24, snap: false }, groups: [],
  nextPathNumber: { human: 1, agent: 1 }, nextElementNumber: 2, overlays: [],
  elements: [
    { id: "e-1", type: "rectangle", x: 10, y: 10, width: 50, height: 50, author: "human" },
    { id: "e-2", type: "image", x: 0, y: 0, width: 100, height: 100, assetId, mime: "image/png", naturalWidth: 10, naturalHeight: 10, author: "human" },
  ],
  paths: [
    { id: "h-1", author: "human", color: "#2459a6", width: 5, points: [[1, 1], [20, 20]] },
    { id: "a-1", author: "agent", color: "#cf3b46", width: 5, points: [[5, 5], [30, 30]] },
  ],
};
writeFileSync(join(dataDir, "boards", "board-legacy.json"), JSON.stringify(legacy));
writeFileSync(join(dataDir, "states", "board-legacy-v3.json"), JSON.stringify(legacy));

process.env.VCB_PORT = "4238";
process.env.VCB_DATA_DIR = dataDir;
const { ensureBoardServer, closeBoardServer } = await import("../src/server.mjs");
await ensureBoardServer();
const base = "http://127.0.0.1:4238";
const call = async (path, body) => {
  const response = await fetch(`${base}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, value: await response.json() };
};
const ok = async (path, body) => { const { status, value } = await call(path, body); assert.ok(status < 300, `${path}: ${JSON.stringify(value)}`); return value; };
const state = id => ok(`/api/boards/${id}/state`);
const layerOps = (id, body) => call(`/api/boards/${id}/layers`, { origin: "ui", toolCallId: "ui-layers", ...body });

test("a board saved before layers gets Fondo, Dibujo and Agente with the old painting order, without rewriting the file", async () => {
  const s = await state("board-legacy");
  assert.deepEqual(s.layers.map(layer => layer.name), ["Fondo", "Dibujo", "Agente"]);
  const byId = Object.fromEntries([...s.elements, ...s.paths].map(object => [object.id, object]));
  assert.equal(byId["e-2"].layerId, "l-fondo");
  assert.equal(byId["e-1"].layerId, "l-dibujo");
  assert.equal(byId["h-1"].layerId, "l-dibujo");
  assert.equal(byId["a-1"].layerId, "l-agente");
  assert.ok(byId["e-2"].z < byId["e-1"].z && byId["e-1"].z < byId["h-1"].z, "images, then shapes, then paths, as before");
  assert.equal(JSON.parse(readFileSync(join(dataDir, "boards", "board-legacy.json"), "utf8")).layers, undefined, "reading does not rewrite the saved file");
  const version = await ok("/api/boards/board-legacy/versions/3");
  assert.equal(version.layers.length, 3, "saved versions are normalised on read too");
});

test("the person's content goes to the chosen or default layer; the agent's to its own layer on top", async () => {
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", toolCallId: "t", width: 640, height: 400 });
  let s = await state(id);
  assert.deepEqual(s.layers.map(layer => layer.name), ["Dibujo"]);
  await ok(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]] });
  await ok(`/api/boards/${id}/agent-paths`, { origin: "mcp", toolCallId: "a", paths: [{ points: [[2, 2], [12, 12]] }] });
  s = await state(id);
  assert.deepEqual(s.layers.map(layer => layer.name), ["Dibujo", "Agente"], "the agent layer is created on top");
  assert.equal(s.paths.find(path => path.author === "human").layerId, "l-dibujo");
  assert.equal(s.paths.find(path => path.author === "agent").layerId, "l-agente");
  const added = (await layerOps(id, { op: "add", name: "Notas" })).value;
  assert.deepEqual(added.layers.map(layer => layer.name), ["Dibujo", "Notas", "Agente"], "a new layer goes below the agent's");
  await ok(`/api/boards/${id}/elements`, { origin: "ui", toolCallId: "u", layerId: added.layerId, elements: [{ type: "text", x: 5, y: 20, text: "nota" }] });
  assert.equal((await state(id)).elements[0].layerId, added.layerId);
  await ok(`/api/boards/${id}/elements`, { origin: "mcp", toolCallId: "a", layerId: added.layerId, elements: [{ type: "text", x: 5, y: 40, text: "del agente" }] });
  assert.equal((await state(id)).elements.find(element => element.author === "agent").layerId, "l-agente", "the agent cannot choose a layer");
  assert.equal((await call(`/api/boards/${id}/human-paths`, { points: [[1, 1], [9, 9]], layerId: "l-nope" })).status, 400);
});

test("layer operations: rename, reorder and delete are versions; show, hide, lock and unlock are not", async () => {
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", toolCallId: "t" });
  const notas = (await layerOps(id, { op: "add", name: "Notas" })).value.layerId;
  await ok(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]], layerId: notas });
  let v = (await state(id)).version;
  assert.equal((await layerOps(id, { op: "rename", layerId: notas, name: "Notas mías" })).status, 200);
  assert.equal((await state(id)).version, v + 1);
  v += 1;
  assert.equal((await layerOps(id, { op: "set", layerId: notas, visible: false })).status, 200);
  assert.equal((await state(id)).version, v, "hiding does not create a version");
  assert.equal((await state(id)).layers.find(layer => layer.id === notas).visible, false);
  assert.equal((await layerOps(id, { op: "reorder", order: [notas, "l-dibujo"] })).status, 200);
  assert.deepEqual((await state(id)).layers.map(layer => layer.id), [notas, "l-dibujo"]);
  assert.equal((await layerOps(id, { op: "reorder", order: [notas] })).status, 400, "reorder needs every layer");
  await ok(`/api/boards/${id}/undo`, { });
  assert.deepEqual((await state(id)).layers.map(layer => layer.id), ["l-dibujo", notas], "undo restores the previous order");
  assert.equal((await layerOps(id, { op: "add", name: "  " })).status, 400);
  const deleted = (await layerOps(id, { op: "delete", layerId: notas })).value;
  assert.equal(deleted.removedObjects.length, 1, "deleting a layer deletes its objects");
  assert.deepEqual((await state(id)).paths, []);
  assert.equal((await layerOps(id, { op: "delete", layerId: "l-dibujo" })).status, 400, "the last layer stays");
  assert.equal((await call(`/api/boards/${id}/layers`, { origin: "mcp", toolCallId: "a", op: "add" })).status, 400, "the agent does not manage layers");
});

test("a locked layer refuses the person's changes but not the agent's own layer writes", async () => {
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", toolCallId: "t" });
  const path = (await ok(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]] })).id;
  await layerOps(id, { op: "set", layerId: "l-dibujo", locked: true });
  assert.equal((await call(`/api/boards/${id}/human-paths`, { points: [[2, 2], [9, 9]], layerId: "l-dibujo" })).status, 400);
  assert.equal((await call(`/api/boards/${id}/human-paths`, { points: [[2, 2], [9, 9]] })).status, 400, "no unlocked layer left for the person");
  assert.equal((await call(`/api/boards/${id}/move-paths`, { origin: "ui", toolCallId: "u", pathIds: [path], dx: 1, dy: 1, allowHuman: true })).status, 400);
  assert.equal((await call(`/api/boards/${id}/remove-human-paths`, { origin: "ui", toolCallId: "u", pathIds: [path] })).status, 400);
  assert.equal((await call(`/api/boards/${id}/agent-paths`, { origin: "mcp", toolCallId: "a", paths: [{ points: [[3, 3], [8, 8]] }] })).status, 201);
  await layerOps(id, { op: "set", layerId: "l-dibujo", locked: false });
  assert.equal((await call(`/api/boards/${id}/move-paths`, { origin: "ui", toolCallId: "u", pathIds: [path], dx: 1, dy: 1, allowHuman: true })).status, 200, "the UI can move the person's paths (it could not before)");
});

test("arrange moves objects between layers and to the front or back; the SVG follows layers and skips hidden ones", async () => {
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", toolCallId: "t" });
  const top = (await layerOps(id, { op: "add", name: "Arriba" })).value.layerId;
  // Both start in Dibujo; without a layerId the person's content would go to the topmost layer (Arriba).
  const [a, b] = [(await ok(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]], layerId: "l-dibujo" })).id, (await ok(`/api/boards/${id}/human-paths`, { points: [[2, 2], [20, 20]], layerId: "l-dibujo" })).id];
  const z = async objectId => (await state(id)).paths.find(path => path.id === objectId).z;
  assert.ok(await z(a) < await z(b));
  await ok(`/api/boards/${id}/arrange`, { origin: "ui", toolCallId: "u", ids: [a], position: "front", allowHuman: true });
  assert.ok(await z(a) > await z(b), "front puts it above the rest of its layer");
  await ok(`/api/boards/${id}/arrange`, { origin: "ui", toolCallId: "u", ids: [a], position: "back", allowHuman: true });
  assert.ok(await z(a) < await z(b));
  assert.equal((await call(`/api/boards/${id}/arrange`, { origin: "mcp", toolCallId: "a", ids: [a], position: "front" })).status, 400, "human content needs allowHuman");
  await ok(`/api/boards/${id}/arrange`, { origin: "ui", toolCallId: "u", ids: [b], layerId: top, allowHuman: true });
  assert.equal((await state(id)).paths.find(path => path.id === b).layerId, top);
  let svg = await (await fetch(`${base}/api/boards/${id}/svg`)).text();
  assert.ok(svg.indexOf(`data-path-id="${a}"`) < svg.indexOf(`data-path-id="${b}"`), "the upper layer is painted later");
  await ok(`/api/boards/${id}/layers`, { origin: "ui", toolCallId: "u", op: "reorder", order: [top, "l-dibujo"] });
  svg = await (await fetch(`${base}/api/boards/${id}/svg`)).text();
  assert.ok(svg.indexOf(`data-path-id="${b}"`) < svg.indexOf(`data-path-id="${a}"`), "reordering layers reorders the painting");
  assert.match(svg, new RegExp(`<g id="layer-${top}" data-layer-id="${top}" data-layer-name="Arriba" inkscape:groupmode="layer" inkscape:label="Arriba"><polyline data-path-id="${b}"`), "each layer is an Inkscape layer group holding its objects");
  assert.match(svg, /xmlns:inkscape="http:\/\/www\.inkscape\.org\/namespaces\/inkscape"/);
  await layerOps(id, { op: "set", layerId: top, visible: false });
  await layerOps(id, { op: "set", layerId: "l-dibujo", locked: true });
  svg = await (await fetch(`${base}/api/boards/${id}/svg`)).text();
  assert.match(svg, new RegExp(`<g id="layer-${top}"[^>]* display="none"><polyline data-path-id="${b}"`), "hidden layers stay, with display none");
  assert.match(svg, /<g id="layer-l-dibujo"[^>]* sodipodi:insensitive="true">/, "locked layers are marked as insensitive");
});

after(async () => { await closeBoardServer(); rmSync(dataDir, { recursive: true, force: true }); });
