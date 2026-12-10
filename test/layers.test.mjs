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
// A board from before agents had colours: identified agents without one, and their content in the old red.
const precolor = {
  id: "board-precolor", width: 640, height: 400, version: 2, grid: { size: 24, snap: false }, groups: [], overlays: [],
  nextPathNumber: { human: 0, agent: 1 }, nextElementNumber: 1, nextLayerNumber: 2,
  agents: [{ id: "claude-code:aaaa1111", label: "Claude Code · aaaa1111" }, { id: "codex:bbbb2222", label: "Codex · bbbb2222" }],
  layers: [{ id: "l-dibujo", name: "Dibujo", visible: true, locked: false }, { id: "l-agente-codex-bbbb2222", name: "Codex · bbbb2222", visible: true, locked: true, agent: true, agentId: "codex:bbbb2222" }],
  paths: [{ id: "a-1", author: "agent", agentId: "codex:bbbb2222", color: "#cf3b46", width: 5, points: [[2, 2], [12, 12]], layerId: "l-agente-codex-bbbb2222", z: 0 }],
  elements: [{ id: "e-1", type: "text", x: 5, y: 40, text: "rojo a propósito", author: "agent", agentId: "codex:bbbb2222", color: "#cf3b46", layerId: "l-agente-codex-bbbb2222", z: 1 }],
};
writeFileSync(join(dataDir, "boards", "board-precolor.json"), JSON.stringify(precolor));
// A board from before 2026-12-07 whose agent got the old orange, which fell short of 4.5:1 as text.
const retired = {
  id: "board-retired", width: 640, height: 400, version: 1, grid: { size: 24, snap: false }, groups: [], overlays: [],
  nextPathNumber: { human: 0, agent: 1 }, nextElementNumber: 1, nextLayerNumber: 2,
  agents: [{ id: "claude-code:aaaa1111", label: "Claude Code · aaaa1111", color: "#cf3b46" }, { id: "codex:bbbb2222", label: "Codex · bbbb2222", color: "#e07a10" }],
  layers: [{ id: "l-dibujo", name: "Dibujo", visible: true, locked: false }, { id: "l-agente-codex-bbbb2222", name: "Codex · bbbb2222", visible: true, locked: true, agent: true, agentId: "codex:bbbb2222" }],
  paths: [{ id: "a-1", author: "agent", agentId: "codex:bbbb2222", color: "#e07a10", width: 5, points: [[2, 2], [12, 12]], layerId: "l-agente-codex-bbbb2222", z: 0 }],
  elements: [{ id: "e-1", type: "text", x: 5, y: 40, text: "naranja a propósito", author: "agent", agentId: "codex:bbbb2222", color: "#e07a10", layerId: "l-agente-codex-bbbb2222", z: 1 }],
};
writeFileSync(join(dataDir, "boards", "board-retired.json"), JSON.stringify(retired));
writeFileSync(join(dataDir, "states", "board-retired-v1.json"), JSON.stringify(retired));
writeFileSync(join(dataDir, "states", "board-precolor-v2.json"), JSON.stringify(precolor));

process.env.VCB_PORT = "4238";
process.env.VCB_DATA_DIR = dataDir;
process.env.VCB_PING_MS = "150";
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

test("a board saved before layers gets Fondo, Dibujo and the unidentified agent's layer with the old painting order, without rewriting the file", async () => {
  const s = await state("board-legacy");
  assert.deepEqual(s.layers.map(layer => layer.name), ["Calco", "Fondo", "Dibujo", "Agente sin identificar"], "the Calco is added first, under everything");
  assert.equal(s.layers[3].agentId, "unidentified");
  const byId = Object.fromEntries([...s.elements, ...s.paths].map(object => [object.id, object]));
  assert.equal(byId["e-2"].layerId, "l-fondo");
  assert.equal(byId["e-1"].layerId, "l-dibujo");
  assert.equal(byId["h-1"].layerId, "l-dibujo");
  assert.equal(byId["a-1"].layerId, "l-agente");
  assert.ok(byId["e-2"].z < byId["e-1"].z && byId["e-1"].z < byId["h-1"].z, "images, then shapes, then paths, as before");
  assert.equal(JSON.parse(readFileSync(join(dataDir, "boards", "board-legacy.json"), "utf8")).layers, undefined, "reading does not rewrite the saved file");
  const version = await ok("/api/boards/board-legacy/versions/3");
  assert.equal(version.layers.length, 4, "saved versions are normalised on read too");
});

test("the person's content goes to the chosen or default layer; the agent's to its own layer on top", async () => {
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", toolCallId: "t", width: 640, height: 400 });
  let s = await state(id);
  assert.deepEqual(s.layers.map(layer => layer.name), ["Calco", "Dibujo"]);
  await ok(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]] });
  await ok(`/api/boards/${id}/agent-paths`, { origin: "mcp", toolCallId: "a", paths: [{ points: [[2, 2], [12, 12]] }] });
  s = await state(id);
  assert.deepEqual(s.layers.map(layer => layer.name), ["Calco", "Dibujo", "Agente sin identificar"], "the agent layer is created on top; a request without an identity is the unidentified agent's");
  assert.equal(s.paths.find(path => path.author === "human").layerId, "l-dibujo");
  assert.equal(s.paths.find(path => path.author === "agent").layerId, "l-agente");
  const added = (await layerOps(id, { op: "add", name: "Notas" })).value;
  assert.deepEqual(added.layers.map(layer => layer.name), ["Calco", "Dibujo", "Notas", "Agente sin identificar"], "a new layer goes below the agent's");
  await ok(`/api/boards/${id}/elements`, { origin: "ui", toolCallId: "u", layerId: added.layerId, elements: [{ type: "text", x: 5, y: 20, text: "nota" }] });
  assert.equal((await state(id)).elements[0].layerId, added.layerId);
  await ok(`/api/boards/${id}/elements`, { origin: "mcp", toolCallId: "a", layerId: added.layerId, elements: [{ type: "text", x: 5, y: 40, text: "del agente" }] });
  assert.equal((await state(id)).elements.find(element => element.author === "agent").layerId, "l-agente", "the agent cannot choose a layer");
  assert.equal((await call(`/api/boards/${id}/human-paths`, { points: [[1, 1], [9, 9]], layerId: "l-nope" })).status, 400);
});

test("each agent gets its own layer, the board's creator first; objects and groups carry the agent id", async () => {
  const alpha = { id: "claude-code:aaaa1111", label: "Claude Code · aaaa1111" };
  const beta = { id: "codex:bbbb2222", label: "Codex · bbbb2222" };
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", agent: alpha, toolCallId: "t" });
  let s = await state(id);
  assert.deepEqual(s.layers.map(layer => layer.name), ["Calco", "Dibujo", alpha.label], "the creator's layer exists before it writes");
  assert.deepEqual(s.agents, [{ ...alpha, color: "#cf3b46" }], "the first agent keeps the agents' red");
  await ok(`/api/boards/${id}/agent-paths`, { origin: "mcp", agent: beta, toolCallId: "b", paths: [{ points: [[2, 2], [12, 12]] }] });
  await ok(`/api/boards/${id}/agent-paths`, { origin: "mcp", agent: alpha, toolCallId: "a", paths: [{ points: [[3, 3], [13, 13]] }] });
  await ok(`/api/boards/${id}/agent-groups`, { origin: "mcp", agent: beta, toolCallId: "b", groups: [{ name: "flecha", paths: [{ points: [[4, 4], [14, 14]] }] }] });
  await ok(`/api/boards/${id}/elements`, { origin: "mcp", agent: alpha, toolCallId: "a", elements: [{ type: "text", x: 5, y: 40, text: "hola" }] });
  await ok(`/api/boards/${id}/agent-paths`, { origin: "mcp", agent: { id: "bad id with spaces" }, toolCallId: "x", paths: [{ points: [[5, 5], [15, 15]] }] });
  await ok(`/api/boards/${id}/elements`, { origin: "ui", toolCallId: "u", elements: [{ type: "text", x: 5, y: 60, text: "mía", agentId: alpha.id }] });
  s = await state(id);
  const layerOf = agentId => s.layers.find(layer => layer.agentId === agentId)?.id;
  assert.deepEqual(s.layers.map(layer => layer.name), ["Calco", "Dibujo", alpha.label, beta.label, "Agente sin identificar"], "later agents stack on top, in the order they join");
  assert.deepEqual(s.agents.map(agent => agent.id), [alpha.id, beta.id, "unidentified"]);
  assert.deepEqual(s.agents.map(agent => agent.color), ["#cf3b46", "#7c3aed", "#cf3b46"], "each identified agent gets the next free colour; unidentified content stays red");
  const colorOf = agentId => s.agents.find(agent => agent.id === agentId).color;
  for (const object of [...s.paths, ...s.elements]) assert.equal(object.color, object.author === "human" ? "#2459a6" : colorOf(object.agentId), `${object.id} is drawn in its actor's colour`);
  const agentPaths = s.paths.filter(path => path.author === "agent");
  assert.deepEqual(agentPaths.map(path => path.agentId), [beta.id, alpha.id, beta.id, "unidentified"]);
  for (const path of agentPaths) assert.equal(path.layerId, layerOf(path.agentId), "each agent writes to its own layer");
  assert.equal(s.elements.find(element => element.author === "agent").layerId, layerOf(alpha.id));
  assert.equal(s.elements.find(element => element.author === "human").agentId, undefined, "the UI cannot claim an agent id");
  assert.equal((await ok(`/api/boards/${id}/structure`)).groups[0].agentId, beta.id);
  const index = await (await fetch(`${base}/boards`)).text();
  const card = index.slice(index.indexOf(`/boards/${id}"`));
  assert.match(card, /6 elementos · <span class="agent" title="claude-code:aaaa1111" style="color:#cf3b46">Claude Code · aaaa1111<\/span> · <span class="agent" title="codex:bbbb2222" style="color:#7c3aed">Codex · bbbb2222<\/span> · <span class="agent" title="unidentified" style="color:#cf3b46">Agente sin identificar<\/span>/, "the card shows one total and names the agents in their colours");
  assert.doesNotMatch(card.slice(0, card.indexOf("</li>")), /persona \d|agente \d/);
});

test("an agent edits only its own layer, and can show or hide any layer", async () => {
  const alpha = { id: "claude-code:aaaa1111", label: "Claude Code · aaaa1111" };
  const beta = { id: "codex:bbbb2222", label: "Codex · bbbb2222" };
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", agent: alpha, toolCallId: "t" });
  const as = agent => ({ origin: "mcp", agent, toolCallId: "x" });
  const alphaPath = (await ok(`/api/boards/${id}/agent-paths`, { ...as(alpha), paths: [{ points: [[2, 2], [12, 12]] }] })).added[0].id;
  const alphaText = (await ok(`/api/boards/${id}/elements`, { ...as(alpha), elements: [{ type: "rectangle", x: 5, y: 40, width: 20, height: 20 }] })).added[0].id;
  const alphaGroup = (await ok(`/api/boards/${id}/agent-groups`, { ...as(alpha), groups: [{ name: "g", paths: [{ points: [[3, 3], [9, 9]] }] }] })).groups[0].id;
  const human = (await ok(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]] })).id;
  const before = (await state(id)).version;
  const refused = [
    [`move-paths`, { ...as(beta), pathIds: [alphaPath], dx: 1, dy: 1 }],
    [`remove-agent-paths`, { ...as(beta), pathIds: [alphaPath] }],
    [`remove-agent-groups`, { ...as(beta), groupIds: [alphaGroup] }],
    [`move-elements`, { ...as(beta), elementIds: [alphaText], dx: 1, dy: 1 }],
    [`remove-elements`, { ...as(beta), elementIds: [alphaText] }],
    [`update-elements`, { ...as(beta), updates: [{ id: alphaText, width: 30 }] }],
    [`arrange`, { ...as(beta), ids: [alphaPath], position: "back" }],
    [`move-paths`, { ...as(beta), pathIds: [alphaPath], dx: 1, dy: 1, allowHuman: true }],
  ];
  for (const [route, body] of refused) {
    const { status, value } = await call(`/api/boards/${id}/${route}`, body);
    assert.equal(status, 400, `${route} by another agent must be refused`);
    assert.match(value.error, /another agent's layer/, route);
  }
  const betaLayer = (await state(id)).layers.find(layer => layer.agentId === beta.id);
  assert.equal(betaLayer, undefined, "refused calls do not create a layer; only writes do");
  await ok(`/api/boards/${id}/agent-paths`, { ...as(beta), paths: [{ points: [[4, 4], [8, 8]] }] });
  const betaId = (await state(id)).layers.find(layer => layer.agentId === beta.id).id;
  assert.match((await call(`/api/boards/${id}/arrange`, { ...as(alpha), ids: [alphaPath], layerId: betaId })).value.error, /another agent's layer/, "nor move its own content into another agent's layer");
  assert.equal((await state(id)).version, before + 1, "only beta's own write created a version");
  assert.equal((await state(id)).layers.find(layer => layer.agentId === alpha.id).locked, true, "an agent's layer starts locked for the person");
  await ok(`/api/boards/${id}/arrange`, { ...as(alpha), ids: [alphaPath], position: "back" });
  await ok(`/api/boards/${id}/arrange`, { ...as(alpha), ids: [alphaPath], layerId: (await state(id)).layers.find(layer => layer.agentId === alpha.id).id, position: "front" });
  await ok(`/api/boards/${id}/move-paths`, { ...as(alpha), pathIds: [alphaPath], dx: 1, dy: 1 });
  await ok(`/api/boards/${id}/update-elements`, { ...as(alpha), updates: [{ id: alphaText, width: 30 }] });
  await ok(`/api/boards/${id}/remove-agent-groups`, { ...as(alpha), groupIds: [alphaGroup] });
  assert.equal((await call(`/api/boards/${id}/move-paths`, { ...as(beta), pathIds: [human], dx: 1, dy: 1 })).status, 400, "the person's content still needs allowHuman");
  await ok(`/api/boards/${id}/move-paths`, { ...as(beta), pathIds: [human], dx: 1, dy: 1, allowHuman: true });
  const alphaLayer = (await state(id)).layers.find(layer => layer.agentId === alpha.id).id;
  const v = (await state(id)).version;
  await ok(`/api/boards/${id}/layers`, { ...as(beta), op: "set", layerId: alphaLayer, visible: false });
  assert.equal((await state(id)).layers.find(layer => layer.id === alphaLayer).visible, false, "an agent can hide another agent's layer");
  assert.equal((await state(id)).version, v, "without creating a version");
  await ok(`/api/boards/${id}/layers`, { ...as(beta), op: "set", layerId: alphaLayer, visible: true });
  for (const body of [{ op: "set", layerId: alphaLayer, locked: true }, { op: "set", layerId: alphaLayer, visible: false, locked: true }, { op: "rename", layerId: alphaLayer, name: "mía" }, { op: "delete", layerId: alphaLayer }])
    assert.equal((await call(`/api/boards/${id}/layers`, { ...as(beta), ...body })).status, 400, `an agent cannot ${body.op} ${JSON.stringify(body)}`);
});

test("the person's undo, redo and restore leave an entry agents can read, which survives new branches", async () => {
  const alpha = { id: "claude-code:aaaa1111", label: "Claude Code · aaaa1111" };
  const beta = { id: "codex:bbbb2222", label: "Codex · bbbb2222" };
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", agent: alpha, toolCallId: "t" });
  const alphaPath = (await ok(`/api/boards/${id}/agent-paths`, { origin: "mcp", agent: alpha, toolCallId: "a", paths: [{ points: [[2, 2], [12, 12]] }] })).added[0].id;
  const betaPath = (await ok(`/api/boards/${id}/agent-paths`, { origin: "mcp", agent: beta, toolCallId: "b", paths: [{ points: [[4, 4], [14, 14]] }] })).added[0].id;
  const ui = { origin: "ui", toolCallId: "u" };
  assert.equal((await ok(`/api/boards/${id}/structure`)).lastHistoryAction, null);
  await ok(`/api/boards/${id}/undo`, ui);
  let last = (await ok(`/api/boards/${id}/structure`)).lastHistoryAction;
  assert.equal(last.action, "undo");
  assert.equal(last.by, "person");
  assert.deepEqual(last.removed.map(item => [item.id, item.agentId]), [[betaPath, beta.id]]);
  assert.deepEqual(last.agentIds, [beta.id]);
  assert.equal(last.toVersion, last.fromVersion - 1);
  await ok(`/api/boards/${id}/redo`, ui);
  last = (await ok(`/api/boards/${id}/structure`)).lastHistoryAction;
  assert.deepEqual([last.action, last.reappeared.map(item => item.id)], ["redo", [betaPath]]);
  await ok(`/api/boards/${id}/undo`, ui);
  await ok(`/api/boards/${id}/move-paths`, { origin: "mcp", agent: alpha, toolCallId: "a", pathIds: [alphaPath], dx: 3, dy: 3 });
  let history = await ok(`/api/boards/${id}/history`);
  assert.deepEqual(history.actions.map(item => item.action), ["undo", "redo", "undo"], "a new branch keeps the record of what was undone");
  assert.ok(!history.historyVersions.includes(history.actions[2].fromVersion), "even though the undone version left the branch");
  const undone = await ok(`/api/boards/${id}/versions/${history.actions[2].fromVersion}`);
  assert.ok(undone.paths.some(path => path.id === betaPath), "the edit after an undo takes a new number and does not overwrite the undone version");
  assert.equal(history.currentVersion, Math.max(...history.versions), "the new edit is the highest version");
  await ok(`/api/boards/${id}/undo`, ui);
  last = (await ok(`/api/boards/${id}/structure`)).lastHistoryAction;
  assert.deepEqual([last.changed.map(item => item.id), last.removed, last.agentIds], [[alphaPath], [], [alpha.id]], "undoing a move reports the object as changed");
  await ok(`/api/boards/${id}/restore-version`, { ...ui, version: 0 });
  last = (await ok(`/api/boards/${id}/structure`)).lastHistoryAction;
  assert.equal(last.action, "restore");
  assert.deepEqual(last.removed.map(item => item.id), [alphaPath]);
  history = await ok(`/api/boards/${id}/history`);
  assert.equal(history.actions.length, 5, "restoring keeps the record too");
  assert.deepEqual((await ok(`/api/boards/${id}/structure`)).agents.map(agent => agent.id), [alpha.id, beta.id], "going back in time does not forget who took part");
});

test("an agent's paths drawn before it had a colour take its colour; its elements keep theirs", async () => {
  const beta = { id: "codex:bbbb2222", label: "Codex · bbbb2222" };
  const id = "board-precolor";
  await ok(`/api/boards/${id}/agent-paths`, { origin: "mcp", agent: beta, toolCallId: "b", paths: [{ points: [[3, 3], [13, 13]] }] });
  const s = await state(id);
  assert.deepEqual(s.agents.map(agent => agent.color), ["#cf3b46", "#7c3aed"], "colours go in join order");
  assert.deepEqual(s.paths.map(path => [path.id, path.color]), [["a-1", "#7c3aed"], ["a-2", "#7c3aed"]], "the old path takes beta's colour too");
  assert.equal(s.elements[0].color, "#cf3b46", "an element keeps the colour it was given");
});

test("every actor colour reads as text on white (4.5:1), and retired palette colours are moved over when read", async () => {
  const { AGENT_PALETTE, HUMAN_COLOR, RETIRED_AGENT_COLORS } = await import("../src/layers.mjs");
  const luminance = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  for (const color of [HUMAN_COLOR, ...AGENT_PALETTE]) assert.ok(contrast(color, "#ffffff") >= 4.5, `${color} reaches 4.5:1 on white (${contrast(color, "#ffffff").toFixed(2)})`);
  for (const old of Object.keys(RETIRED_AGENT_COLORS)) assert.ok(!AGENT_PALETTE.includes(old), `${old} is no longer handed out`);
  const s = await state("board-retired");
  assert.deepEqual(s.agents.map(agent => agent.color), ["#cf3b46", "#b45309"], "the stored orange becomes the new one");
  assert.equal(s.paths[0].color, "#b45309", "and so do the agent's paths in it");
  assert.equal(s.elements[0].color, "#e07a10", "an element keeps the colour it was given");
});

test("the person cannot write in or move anything into an agent's layer", async () => {
  const alpha = { id: "claude-code:aaaa1111", label: "Claude Code · aaaa1111" };
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", agent: alpha, toolCallId: "t" });
  const agentLayerId = (await state(id)).layers.find(layer => layer.agentId === alpha.id).id;
  const refusals = [
    await call(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]], layerId: agentLayerId }),
    await call(`/api/boards/${id}/elements`, { origin: "ui", toolCallId: "u", layerId: agentLayerId, elements: [{ type: "rectangle", x: 5, y: 5, width: 20, height: 20 }] }),
  ];
  for (const { status, value } of refusals) { assert.equal(status, 400); assert.match(value.error, /belongs to an agent/); }
  const image = await fetch(`${base}/api/boards/${id}/images?${new URLSearchParams({ origin: "ui", toolCallId: "u", x: 0, y: 0, width: 10, height: 10, naturalWidth: 10, naturalHeight: 10, layerId: agentLayerId })}`, { method: "POST", headers: { "content-type": "image/png" }, body: Buffer.from("89504e470d0a1a0a", "hex") });
  assert.equal(image.status, 400, "nor upload an image into it");
  const human = (await ok(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]] })).id;
  assert.equal((await state(id)).paths.find(path => path.id === human).layerId, "l-dibujo", "without a layer, the person's content goes to their own layer");
  assert.match((await call(`/api/boards/${id}/arrange`, { origin: "ui", toolCallId: "u", ids: [human], layerId: agentLayerId, allowHuman: true })).value.error, /belongs to an agent/, "the UI cannot move anything into an agent's layer");
  assert.match((await call(`/api/boards/${id}/arrange`, { origin: "mcp", agent: alpha, toolCallId: "a", ids: [human], layerId: agentLayerId, allowHuman: true })).value.error, /belongs to an agent/, "nor can the agent take the person's content into its layer");
  await ok(`/api/boards/${id}/layers`, { origin: "ui", toolCallId: "u", op: "delete", layerId: "l-dibujo" });
  assert.match((await call(`/api/boards/${id}/human-paths`, { points: [[1, 1], [10, 10]] })).value.error, /no layer of the person's/, "with only agent layers left, the person is told to add one");
});

test("every event stream gets a ping, so the page can tell a silent stream is dead", async () => {
  const { boardId: id } = await ok("/api/boards", { origin: "mcp", toolCallId: "t" });
  const controller = new AbortController();
  const response = await fetch(`${base}/api/boards/${id}/events`, { signal: controller.signal });
  const reader = response.body.getReader();
  let text = "";
  const deadline = Date.now() + 2000;
  // Each read races the deadline, so a stream that never pings fails the test instead of hanging it.
  while (!text.includes("event: ping") && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), deadline - Date.now()))]);
    if (chunk.timedOut || chunk.done) break;
    text += new TextDecoder().decode(chunk.value);
  }
  controller.abort();
  assert.match(text, /event: connected/);
  assert.match(text, /event: ping/, "a ping arrives without any board change");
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
  // The Calco stays first whatever order arrives.
  assert.equal((await layerOps(id, { op: "reorder", order: [notas, "l-calco", "l-dibujo"] })).status, 200);
  assert.deepEqual((await state(id)).layers.map(layer => layer.id), ["l-calco", notas, "l-dibujo"]);
  assert.equal((await layerOps(id, { op: "reorder", order: [notas] })).status, 400, "reorder needs every layer");
  assert.equal((await call(`/api/boards/${id}/undo`, { origin: "mcp", toolCallId: "a" })).status, 400, "an agent cannot undo");
  assert.equal((await call(`/api/boards/${id}/redo`, {})).status, 400, "nor can a call without the UI origin");
  assert.equal((await call(`/api/boards/${id}/restore-version`, { origin: "mcp", toolCallId: "a", version: 0 })).status, 400, "nor restore a version");
  await ok(`/api/boards/${id}/undo`, { origin: "ui", toolCallId: "u" });
  assert.deepEqual((await state(id)).layers.map(layer => layer.id), ["l-calco", "l-dibujo", notas], "undo restores the previous order");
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
