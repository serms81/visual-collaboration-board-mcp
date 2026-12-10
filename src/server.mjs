import { createServer } from "node:http";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { renderPng } from "./png.mjs";
import { renderSvg } from "./svg.mjs";
import { boardSummary, renderBoardIndex } from "./board-index.mjs";
import { normalizeLayers, agentLayer, agentColor, HUMAN_COLOR, normalizeAgent, defaultHumanLayer, layerById, maxZ, CALCO_LAYER_ID, CALCO_DEFAULT_OPACITY, calcoLayer, isCalco, agentIdOf } from "./layers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const evidenceDir = process.env.VCB_DATA_DIR ?? join(here, "..", "data");
const port = Number(process.env.VCB_PORT ?? 4183);
const origin = `http://127.0.0.1:${port}`;
const page = readFileSync(join(here, "page.html"));
const tokensCss = readFileSync(join(here, "tokens.css"));
const sessionId = randomUUID();
// The largest board, and the largest canvas capture it can send: an uncompressed RGBA PNG of that board (one
// filter byte per row) plus room for headers. With the default 2 MB body limit, a 1600×901 board with a photo
// (2.85 MB, measured 2026-12-07) could never publish its capture, and the page only saw "Failed to fetch".
const MAX_BOARD_WIDTH = 2400, MAX_BOARD_HEIGHT = 1600;
const MAX_CAPTURE_BYTES = MAX_BOARD_WIDTH * MAX_BOARD_HEIGHT * 4 + MAX_BOARD_HEIGHT + 1_000_000;
const boards = new Map();
const changeListeners = new Set();
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
for (const child of ["states", "captures", "model-captures", "boards"]) mkdirSync(join(evidenceDir, child), { recursive: true });
const assetsDir = process.env.VCB_ASSETS_DIR ?? join(evidenceDir, "assets");
mkdirSync(assetsDir, { recursive: true });
const IMAGE_UPLOAD_LIMIT = 8_000_000;
// Images are stored once by content hash; elements reference them, so snapshots and agent payloads stay small.
function imageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}
const assetPath = assetId => join(assetsDir, assetId);
// A Calco image from PNG bytes and the rectangle a fit chose for them (which may overflow the board when it
// covers it): the part inside the board, with a crop in natural pixels when the rest falls outside.
function calcoImage(board, bytes, image, draw, owner) {
  const assetId = createHash("sha256").update(bytes).digest("hex");
  if (!existsSync(assetPath(assetId))) writeFileSync(assetPath(assetId), bytes);
  const scale = draw.width / image.width;
  const x0 = Math.max(0, draw.x), y0 = Math.max(0, draw.y), x1 = Math.min(board.width, draw.x + draw.width), y1 = Math.min(board.height, draw.y + draw.height);
  const element = { type: "image", x: x0, y: y0, width: x1 - x0, height: y1 - y0, assetId, mime: "image/png", naturalWidth: image.width, naturalHeight: image.height, ...owner, layerId: CALCO_LAYER_ID };
  if (x0 !== draw.x || y0 !== draw.y || x1 !== draw.x + draw.width || y1 !== draw.y + draw.height) element.crop = { x: (x0 - draw.x) / scale, y: (y0 - draw.y) / scale, width: (x1 - x0) / scale, height: (y1 - y0) / scale };
  return element;
}
// Overlays saved before the Calco (0.18.0) become Calco images on read, keeping their id, place and the first one's
// opacity. They had no owner, or the agent that added them; without one they count as the unidentified agent's,
// and the person manages them from the Calco.
function migrateOverlays(state) {
  const overlays = Array.isArray(state.overlays) ? state.overlays : [];
  state.overlays = [];
  if (!overlays.length) return state;
  const calco = calcoLayer(state);
  const hadImages = state.elements.some(element => element.layerId === calco.id);
  let z = maxZ(state) + 1;
  for (const [index, overlay] of overlays.entries()) {
    if (state.elements.some(element => element.id === overlay.id)) continue;
    const bytes = overlay.data ? Buffer.from(overlay.data, "base64") : overlay.bytes;
    if (!bytes?.length) continue;
    const image = overlay.image ?? pngDimensions(bytes);
    const draw = overlay.fit?.draw ?? { x: 0, y: 0, width: state.width, height: state.height };
    state.elements.push({ id: overlay.id, ...calcoImage(state, bytes, image, draw, { author: "agent", agentId: overlay.agentId ?? "unidentified" }), z: z++ });
    if (index === 0 && !hadImages && Number.isFinite(overlay.opacity)) calco.opacity = Math.max(0, Math.min(100, Math.round(overlay.opacity * 100)));
  }
  return state;
}
const validAssetId = assetId => typeof assetId === "string" && /^[0-9a-f]{64}$/.test(assetId) && existsSync(assetPath(assetId));

function record(kind, fields = {}) {
  const event = { at: new Date().toISOString(), epochMs: Date.now(), sessionId, kind, ...fields };
  appendFileSync(join(evidenceDir, "session.jsonl"), JSON.stringify(event) + "\n");
  return event;
}
function sha(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
export function onBoardChange(listener) { changeListeners.add(listener); return () => changeListeners.delete(listener); }
function emitBoardChange(board, event) {
  const payload = { boardId: board.id, version: board.version, serverEpochMs: event.epochMs };
  for (const subscriber of board.subscribers) subscriber.write(`event: board-change\ndata: ${JSON.stringify(payload)}\n\n`);
  for (const listener of changeListeners) listener(payload);
}
// A ping on every event stream every 15 s (VCB_PING_MS, for tests): the page treats 40 s of silence as a dead
// stream and reconnects, because a stream can die without the browser noticing. unref() keeps it from holding
// the process open.
setInterval(() => {
  for (const board of boards.values()) for (const subscriber of board.subscribers) subscriber.write("event: ping\ndata: {}\n\n");
}, Number(process.env.VCB_PING_MS) || 15_000).unref();
function pngDimensions(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24 || !bytes.subarray(0, 8).equals(pngSignature)) throw new Error("Expected a PNG image");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
function imageFit(image, board, mode) {
  const fitsNative = image.width <= board.width && image.height <= board.height;
  const containScale = Math.min(board.width / image.width, board.height / image.height, 1);
  const coverScale = Math.max(board.width / image.width, board.height / image.height);
  const option = (scale, cropped) => {
    const width = Math.round(image.width * scale); const height = Math.round(image.height * scale);
    return { mode, scale, rendered: { width, height }, margins: { left: Math.floor((board.width - width) / 2), right: Math.ceil((board.width - width) / 2), top: Math.floor((board.height - height) / 2), bottom: Math.ceil((board.height - height) / 2) }, cropped, distorted: false,
      draw: { x: Math.floor((board.width - width) / 2), y: Math.floor((board.height - height) / 2), width, height } };
  };
  const options = [
    { ...option(1, false), mode: "native", scale: 1, rendered: { width: image.width, height: image.height }, margins: { left: Math.floor((board.width - image.width) / 2), right: Math.ceil((board.width - image.width) / 2), top: Math.floor((board.height - image.height) / 2), bottom: Math.ceil((board.height - image.height) / 2) } },
    { ...option(containScale, false), mode: "contain" },
    { ...option(coverScale, true), mode: "cover" }
  ];
  if (mode === "native" && !fitsNative) return { fitsNative, options, rejection: "IMAGE_DOES_NOT_FIT" };
  return { fitsNative, selected: options.find(item => item.mode === mode) };
}
function respondJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}
function readBody(req, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limit) { reject(new Error("Body too large")); req.destroy(); }
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJson(req) { return JSON.parse((await readBody(req, 1_000_000)).toString("utf8")); }
function persistCurrent(board) {
  const { capture, subscribers, ...value } = board;
  value.overlays = board.overlays.map(({ id, opacity, fit, image, agentId, layerId, bytes }) => ({ id, opacity, fit, image, agentId, layerId, data: bytes?.toString("base64") ?? null }));
  writeFileSync(join(evidenceDir, "boards", `${board.id}.json`), JSON.stringify(value, null, 2) + "\n");
}
// The highest version number this board has saved, including versions an undo left out of the branch.
function highestSavedVersion(board) {
  let highest = board.version;
  for (const version of board.historyVersions ?? []) if (version > highest) highest = version;
  try {
    for (const name of readdirSync(join(evidenceDir, "states"))) {
      const match = name.startsWith(`${board.id}-v`) && name.match(/-v(\d+)\.json$/);
      if (match && Number(match[1]) > highest) highest = Number(match[1]);
    }
  } catch {}
  return highest;
}
function snapshot(board, { trackHistory = true, writeState = true } = {}) {
  if (trackHistory) {
    if (!Number.isInteger(board.highestVersion)) board.highestVersion = highestSavedVersion(board);
    if (!Array.isArray(board.historyVersions)) { board.historyVersions = [board.version]; board.historyCursor = 0; }
    else if (board.historyVersions[board.historyCursor] !== board.version) {
      // A new edit. After an undo the board is back at an older number, so the edit would reuse the number
      // of the version that was undone and overwrite its saved state; it takes a number never used instead.
      if (board.version <= board.highestVersion) board.version = board.highestVersion + 1;
      board.historyVersions = board.historyVersions.slice(0, (board.historyCursor ?? board.historyVersions.length - 1) + 1);
      board.historyVersions.push(board.version); board.historyCursor = board.historyVersions.length - 1;
    }
    board.highestVersion = Math.max(board.highestVersion, board.version);
  }
  const { capture, subscribers, ...value } = board;
  value.overlays = board.overlays.map(({ id, opacity, fit, image, agentId, layerId, bytes }) => ({ id, opacity, fit, image, agentId, layerId, data: bytes?.toString("base64") ?? null }));
  if (writeState) writeFileSync(join(evidenceDir, "states", `${board.id}-v${board.version}.json`), JSON.stringify(value, null, 2) + "\n");
  writeFileSync(join(evidenceDir, "boards", `${board.id}.json`), JSON.stringify(value, null, 2) + "\n");
}
function validPath(board, points) {
  return Array.isArray(points) && points.length >= 2 && points.length <= 512 && points.every(point =>
    Array.isArray(point) && point.length === 2 && Number.isFinite(point[0]) && Number.isFinite(point[1]) &&
    point[0] >= 0 && point[0] <= board.width && point[1] >= 0 && point[1] <= board.height);
}
function validElement(board, element) {
  if (!element || typeof element !== "object" || typeof element.type !== "string") return false;
  if (!["text", "rectangle", "ellipse", "line", "arrow", "image"].includes(element.type)) return false;
  if (["text", "rectangle", "ellipse", "image"].includes(element.type) && (!Number.isFinite(element.x) || !Number.isFinite(element.y))) return false;
  if (["rectangle", "ellipse", "image"].includes(element.type) && (!Number.isFinite(element.width) || !Number.isFinite(element.height) || element.width <= 0 || element.height <= 0)) return false;
  if (element.type === "image" && (!validAssetId(element.assetId) || element.x < 0 || element.y < 0 || element.x + element.width > board.width || element.y + element.height > board.height)) return false;
  if (element.type === "image" && element.crop != null) {
    // A crop is a source rectangle in the image's natural pixels; it needs the natural size to be checked.
    const { crop, naturalWidth: nw, naturalHeight: nh } = element;
    if (!Number.isFinite(nw) || !Number.isFinite(nh) || typeof crop !== "object" || ![crop.x, crop.y, crop.width, crop.height].every(Number.isFinite)) return false;
    if (crop.width <= 0 || crop.height <= 0 || crop.x < 0 || crop.y < 0 || crop.x + crop.width > nw + 1e-6 || crop.y + crop.height > nh + 1e-6) return false;
  }
  if (["line", "arrow"].includes(element.type) && !validPath(board, element.points)) return false;
  if (element.strokeWidth !== undefined && (!Number.isFinite(element.strokeWidth) || element.strokeWidth <= 0)) return false;
  return true;
}
function snapCoordinate(board, value) {
  const size = board.grid?.size ?? 24;
  return board.grid?.snap ? Math.round(value / size) * size : value;
}
function snapElement(board, element) {
  if (!board.grid?.snap) return element;
  const snapped = { ...element };
  if (Number.isFinite(snapped.x)) snapped.x = snapCoordinate(board, snapped.x);
  if (Number.isFinite(snapped.y)) snapped.y = snapCoordinate(board, snapped.y);
  if (Array.isArray(snapped.points)) snapped.points = snapped.points.map(([x, y]) => [snapCoordinate(board, x), snapCoordinate(board, y)]);
  if (Number.isFinite(snapped.width)) snapped.width = Math.max(board.grid.size, snapCoordinate(board, snapped.width));
  if (Number.isFinite(snapped.height)) snapped.height = Math.max(board.grid.size, snapCoordinate(board, snapped.height));
  return snapped;
}
// The layer for new content: each agent always writes to its own layer; the person to the layer the UI
// names (which must exist, be unlocked and not be an agent's) or, if none, the topmost unlocked layer that is
// not an agent's. An agent's layer holds only that agent's content.
function resolveLayer(board, author, layerId, agent, { image = false } = {}) {
  if (author === "agent") return agentLayer(board, agent).id;
  if (layerId === undefined || layerId === null || layerId === "") {
    const layer = defaultHumanLayer(board);
    if (!layer || layer.agent) throw new Error("There is no layer of the person's: add one");
    if (layer.locked) throw new Error("Every layer is locked");
    return layer.id;
  }
  const layer = layerById(board, layerId);
  if (!layer) throw new Error(`Layer ${layerId} not found`);
  if (isCalco(layer)) { if (!image) throw new Error("The Calco holds only images: choose another layer to draw"); return layer.id; }
  if (layer.agent) throw new Error(`Layer ${layer.name} belongs to an agent; only that agent writes in it`);
  if (layer.locked) throw new Error(`Layer ${layer.name} is locked`);
  return layer.id;
}
// An agent edits only its own layer: another agent's layer is out of its reach, and anything in the
// person's layers needs allowHuman=true (which needs the person's confirmation), as before.
function assertAgentScope(board, input, objects, targetLayer = null) {
  if (input.origin !== "mcp") return;
  const me = normalizeAgent(input.agent).id;
  const othersLayer = layer => layer?.agent && (layer.agentId ?? "unidentified") !== me;
  for (const object of objects) {
    const layer = layerById(board, object.layerId);
    // The Calco is shared: an agent edits only the images in it that it put there.
    if (isCalco(layer)) {
      if (object.author !== "agent" || agentIdOf(object) !== me) throw new Error(`${object.id} is in the Calco but is not yours (${object.author === "agent" ? `agent ${agentIdOf(object)}` : "the person's"}); an agent edits only its own Calco images`);
      continue;
    }
    if (othersLayer(layer)) throw new Error(`${object.id} is in «${layer.name}», another agent's layer; an agent edits only its own layer`);
    if (!layer?.agent && input.allowHuman !== true) throw new Error(`${object.id} is in the person's layer «${layer?.name ?? object.layerId}»; editing it requires allowHuman=true`);
  }
  if (othersLayer(targetLayer)) throw new Error(`«${targetLayer.name}» is another agent's layer; an agent edits only its own layer`);
}
function assertUnlocked(board, objects) {
  for (const object of objects) { const layer = layerById(board, object.layerId); if (layer?.locked) throw new Error(`Layer ${layer.name} is locked`); }
}
function addPath(board, author, points, toolCallId = null, metadata = {}, beforeSnapshot = null) {
  const prefix = author === "human" ? "h" : "a";
  const { layerId: requestedLayer, agent, ...rest } = metadata;
  const layerId = resolveLayer(board, author, requestedLayer, agent);
  const agentId = author === "agent" ? normalizeAgent(agent).id : undefined;
  board.nextPathNumber[author] += 1;
  const id = `${prefix}-${board.nextPathNumber[author]}`;
  const path = { id, author, ...(agentId && { agentId }), color: author === "human" ? HUMAN_COLOR : agentColor(board, agentId), width: 5, points, ...rest, layerId, z: maxZ(board) + 1 };
  board.paths.push(path); board.version += 1; board.capture = null;
  beforeSnapshot?.(path);
  snapshot(board);
  const event = record("path-added", { boardId: board.id, version: board.version, id, author, ...(agentId && { agentId }), toolCallId,
    pointCount: points.length, humanIds: board.paths.filter(p => p.author === "human").map(p => p.id),
    agentIds: board.paths.filter(p => p.author === "agent").map(p => p.id) });
  emitBoardChange(board, event);
  return { id, version: board.version, pathCount: board.paths.length };
}
function boardFrom(pathname) {
  const match = pathname.match(/^\/api\/boards\/([^/]+)(?:\/(.*))?$/);
  return match ? { board: boards.get(match[1]), id: match[1], action: match[2] ?? "" } : null;
}

function recoverMissingGroups(state) {
  const groups = Array.isArray(state.groups) ? state.groups : [];
  const byId = new Map(groups.map(group => [group.id, group]));
  for (const path of state.paths ?? []) {
    if (!path.groupId) continue;
    let group = byId.get(path.groupId);
    if (!group) {
      group = { id: path.groupId, name: path.groupName ?? path.groupId, author: path.author, pathIds: [] };
      groups.push(group);
      byId.set(group.id, group);
    }
    if (!Array.isArray(group.pathIds)) group.pathIds = [];
    if (!group.pathIds.includes(path.id)) group.pathIds.push(path.id);
  }
  state.groups = groups;
  // Every read of a saved state goes through here, so boards saved before layers existed get them on read, and
  // boards saved before the Calco get it, with their overlays turned into its images.
  return migrateOverlays(normalizeLayers(state));
}

function loadBoards() {
  for (const filename of readdirSync(join(evidenceDir, "boards"))) {
    if (!filename.endsWith(".json")) continue;
    try {
      const value = recoverMissingGroups(JSON.parse(readFileSync(join(evidenceDir, "boards", filename), "utf8")));
      if (!value?.id || !Number.isInteger(value.width) || !Number.isInteger(value.height)) continue;
      const persistedVersions = readdirSync(join(evidenceDir, "states")).filter(name => name.startsWith(`${value.id}-v`) && name.endsWith(".json")).map(name => Number(name.match(/-v(\d+)\.json$/)?.[1])).filter(Number.isInteger).sort((a, b) => a - b);
      const historyVersions = value.historyVersions ?? (persistedVersions.length ? persistedVersions : [value.version]);
      boards.set(value.id, { ...value, grid: value.grid ?? { size: 24, snap: false }, elements: value.elements ?? [], nextElementNumber: value.nextElementNumber ?? 0, historyVersions, historyCursor: value.historyCursor ?? Math.max(0, historyVersions.length - 1), capture: null, subscribers: new Set(), overlays: (value.overlays ?? []).map(({ id, opacity, fit, image, agentId, layerId, data }) => ({ id, opacity, fit, image, agentId, layerId, bytes: data ? Buffer.from(data, "base64") : Buffer.alloc(0) })) });
    } catch (error) { record("board-load-failed", { filename, error: String(error) }); }
  }
}
loadBoards();

// Undo, redo and restoring a version leave an entry in board.historyLog, which survives new history
// branches: who did it (always the person), the versions, and which objects disappeared, reappeared or
// changed, with the agent each belongs to. Agents read it in get_board_history and, the last one, in
// get_board_structure, so they learn when the person undid their work.
function objectsById(board) {
  return new Map([...(board.paths ?? []).map(object => ["path", object]), ...(board.elements ?? []).map(object => ["element", object])].map(([kind, object]) => [object.id, { kind, object }]));
}
function logHistoryAction(board, action, before, fromVersion, layersBefore) {
  const after = objectsById(board);
  const brief = ({ kind, object }) => ({ id: object.id, kind, author: object.author, ...(object.author === "agent" && { agentId: object.agentId ?? "unidentified" }), layerId: object.layerId });
  const removed = [], reappeared = [], changed = [];
  for (const [objectId, item] of before) {
    const now = after.get(objectId);
    if (!now) removed.push(brief(item)); else if (JSON.stringify(now.object) !== JSON.stringify(item.object)) changed.push(brief(now));
  }
  for (const [objectId, item] of after) if (!before.has(objectId)) reappeared.push(brief(item));
  const agentIds = [...new Set([...removed, ...reappeared, ...changed].map(item => item.agentId).filter(Boolean))];
  const entry = { at: new Date().toISOString(), action, by: "person", fromVersion, toVersion: board.version, removed, reappeared, changed, layersChanged: layersBefore !== JSON.stringify(board.layers), agentIds };
  board.historyLog = [...(board.historyLog ?? []), entry].slice(-100);
  return entry;
}
function applyHistoryVersion(board, version) {
  const filename = `${board.id}-v${version}.json`;
  if (!existsSync(join(evidenceDir, "states", filename))) throw new Error("Board version not found");
  const saved = recoverMissingGroups(JSON.parse(readFileSync(join(evidenceDir, "states", filename), "utf8")));
  const subscribers = board.subscribers;
  const historyVersions = board.historyVersions;
  const historyCursor = board.historyCursor;
  Object.assign(board, saved, { version: saved.version, historyVersions, historyCursor, historyLog: board.historyLog, highestVersion: board.highestVersion, agents: board.agents ?? saved.agents, capture: null, subscribers,
    overlays: (saved.overlays ?? []).map(({ id, opacity, fit, image, agentId, layerId, data }) => ({ id, opacity, fit, image, agentId, layerId, bytes: data ? Buffer.from(data, "base64") : Buffer.alloc(0) })) });
  persistCurrent(board);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  const pathname = url.pathname;
  if (req.method === "GET" && pathname === "/api/health") return respondJson(res, 200, { ok: true, boardCount: boards.size, sessionId });
  const assetMatch = pathname.match(/^\/api\/assets\/([0-9a-f]{64})$/);
  if (req.method === "GET" && assetMatch) {
    if (!existsSync(assetPath(assetMatch[1]))) return respondJson(res, 404, { error: "Asset not found" });
    const bytes = readFileSync(assetPath(assetMatch[1]));
    res.writeHead(200, { "content-type": imageMime(bytes) ?? "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" });
    return res.end(bytes);
  }
  if (req.method === "GET" && pathname === "/api/boards") return respondJson(res, 200, { boards: [...boards.values()].map(board => ({ boardId: board.id, width: board.width, height: board.height, version: board.version })) });
  if (req.method === "POST" && pathname === "/api/boards") {
    try {
      const input = await readJson(req);
      if (input.origin !== "mcp" || typeof input.toolCallId !== "string") throw new Error("Expected MCP tool origin");
      const width = input.width === undefined ? 640 : input.width;
      const height = input.height === undefined ? 400 : input.height;
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || height < 240 || width > MAX_BOARD_WIDTH || height > MAX_BOARD_HEIGHT) throw new Error(`Board dimensions must be integers within 320..${MAX_BOARD_WIDTH} × 240..${MAX_BOARD_HEIGHT}`);
      const id = `board-${randomUUID().slice(0, 8)}`;
      const board = { id, width, height, version: 0, grid: { size: 24, snap: false }, paths: [], elements: [], groups: [], nextPathNumber: { human: 0, agent: 0 }, nextElementNumber: 0, nextGroupNumber: 0, overlays: [], layers: [{ id: CALCO_LAYER_ID, name: "Calco", calco: true, visible: true, locked: false, opacity: CALCO_DEFAULT_OPACITY }, { id: "l-dibujo", name: "Dibujo", visible: true, locked: false }], nextLayerNumber: 1, capture: null, subscribers: new Set() };
      // The agent that creates the board gets the first agent layer, before anyone writes.
      const creator = normalizeAgent(input.agent);
      if (creator.id !== "unidentified") { agentLayer(board, creator); board.createdBy = creator.id; }
      boards.set(id, board); snapshot(board);
      const boardUrl = `${origin}/boards/${id}`;
      record("board-created", { boardId: id, version: 0, agentId: creator.id, toolCallId: input.toolCallId, url: boardUrl });
      return respondJson(res, 201, { boardId: id, url: boardUrl, version: 0, width, height });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "GET" && pathname === "/") { res.writeHead(302, { location: "/boards" }); return res.end(); }
  if (req.method === "GET" && (pathname === "/boards" || pathname === "/boards/")) {
    const modifiedAt = boardId => { try { return statSync(join(evidenceDir, "boards", `${boardId}.json`)).mtimeMs; } catch { return null; } };
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(renderBoardIndex([...boards.values()].map(board => boardSummary(board, modifiedAt(board.id)))));
  }
  if (req.method === "GET" && pathname === "/tokens.css") {
    // Shared by the board page and the index. no-cache: the browser revalidates, so a new install is seen at once.
    res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" });
    return res.end(tokensCss);
  }
  const pageMatch = pathname.match(/^\/boards\/([^/]+)$/);
  if (req.method === "GET" && pageMatch) {
    if (!boards.has(pageMatch[1])) return respondJson(res, 404, { error: "Board not found" });
    record("page-request", { boardId: pageMatch[1], diagnostic: url.searchParams.get("diagnostic") === "1" });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(page);
  }
  const route = boardFrom(pathname);
  if (!route) return respondJson(res, 404, { error: "Not found" });
  const { board, id, action } = route;
  if (!board) return respondJson(res, 404, { error: "Board not found" });
  if (req.method === "DELETE" && action === "") {
    for (const subscriber of board.subscribers) subscriber.end();
    board.subscribers.clear();
    boards.delete(id);
    record("board-closed", { boardId: id, version: board.version });
    return respondJson(res, 200, { boardId: id, closed: true });
  }
  if (req.method === "GET" && action === "state") return respondJson(res, 200, { id, width: board.width, height: board.height, version: board.version, grid: board.grid ?? { size: 24, snap: false }, historyVersions: board.historyVersions ?? [board.version], historyCursor: board.historyCursor ?? 0, layers: board.layers, agents: board.agents ?? [], paths: board.paths, elements: board.elements ?? [], overlays: board.overlays.map(({ id: overlayId, opacity, fit, image, agentId, layerId }) => ({ id: overlayId, opacity, fit, image, agentId, layerId })) });
  if (req.method === "POST" && action === "grid") {
    try {
      const input = await readJson(req);
      if (input.origin !== "ui" || typeof input.toolCallId !== "string" || typeof input.snap !== "boolean") throw new Error("Grid settings are controlled by the UI");
      const size = input.size === undefined ? (board.grid?.size ?? 24) : input.size;
      if (!Number.isInteger(size) || size < 8 || size > 128) throw new Error("Grid size must be an integer within 8..128");
      board.grid = { size, snap: input.snap };
      persistCurrent(board);
      const event = record("grid-settings-changed", { boardId: id, version: board.version, grid: board.grid, toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, grid: board.grid, agentUnaffected: true });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "GET" && action === "history") {
    const versions = readdirSync(join(evidenceDir, "states")).filter(name => name.startsWith(`${id}-v`) && name.endsWith(".json")).map(name => Number(name.match(/-v(\d+)\.json$/)?.[1])).filter(Number.isInteger).sort((a, b) => a - b);
    return respondJson(res, 200, { boardId: id, currentVersion: board.version, versions, historyVersions: board.historyVersions ?? versions, historyCursor: board.historyCursor ?? Math.max(0, versions.indexOf(board.version)), actions: board.historyLog ?? [] });
  }
  if (req.method === "POST" && (action === "undo" || action === "redo")) {
    try {
      // Undo and redo move the whole board's history, whoever made the change, so they belong to the person.
      // An agent takes back its own content with the remove tools, which only reach its own layer.
      const raw = (await readBody(req, 10_000)).toString("utf8");
      if ((raw ? JSON.parse(raw) : {}).origin !== "ui") throw new Error("Undo and redo belong to the person in the UI; an agent removes its own content with the remove tools");
      const historyVersions = board.historyVersions ?? [board.version];
      const cursor = board.historyCursor ?? historyVersions.length - 1;
      const nextCursor = action === "undo" ? cursor - 1 : cursor + 1;
      if (nextCursor < 0 || nextCursor >= historyVersions.length) return respondJson(res, 409, { error: action === "undo" ? "Nothing to undo" : "Nothing to redo", boardId: id, version: board.version, canUndo: cursor > 0, canRedo: cursor < historyVersions.length - 1 });
      const before = objectsById(board), fromVersion = board.version, layersBefore = JSON.stringify(board.layers);
      board.historyCursor = nextCursor;
      applyHistoryVersion(board, historyVersions[nextCursor]);
      const entry = logHistoryAction(board, action, before, fromVersion, layersBefore);
      persistCurrent(board);
      const event = record(`board-${action}`, { boardId: id, version: board.version, historyCursor: nextCursor, fromVersion, agentIds: entry.agentIds, removed: entry.removed.length, reappeared: entry.reappeared.length, changed: entry.changed.length });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, historyCursor: nextCursor, canUndo: nextCursor > 0, canRedo: nextCursor < historyVersions.length - 1 });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  const versionMatch = action.match(/^versions\/(\d+)$/);
  if (req.method === "GET" && versionMatch) {
    const version = Number(versionMatch[1]);
    const filename = `${id}-v${version}.json`;
    if (!existsSync(join(evidenceDir, "states", filename))) return respondJson(res, 404, { error: "Board version not found", boardId: id, version });
    return respondJson(res, 200, recoverMissingGroups(JSON.parse(readFileSync(join(evidenceDir, "states", filename), "utf8"))));
  }
  if (req.method === "POST" && action === "restore-version") {
    try {
      const input = await readJson(req);
      if (input.origin !== "ui") throw new Error("Restoring a version belongs to the person in the UI");
      if (!Number.isInteger(input.version) || input.version < 0) throw new Error("Expected a board version");
      const filename = `${id}-v${input.version}.json`;
      if (!existsSync(join(evidenceDir, "states", filename))) throw new Error("Board version not found");
      const saved = recoverMissingGroups(JSON.parse(readFileSync(join(evidenceDir, "states", filename), "utf8")));
      const subscribers = board.subscribers;
      const before = objectsById(board), fromVersion = board.version, layersBefore = JSON.stringify(board.layers);
      // The history (branch, cursor, highest number) stays the current one: restoring is a new edit on it.
      Object.assign(board, saved, { version: board.version + 1, historyVersions: board.historyVersions, historyCursor: board.historyCursor, highestVersion: board.highestVersion, historyLog: board.historyLog, agents: board.agents ?? saved.agents, capture: null, subscribers });
      snapshot(board);
      logHistoryAction(board, "restore", before, fromVersion, layersBefore);
      persistCurrent(board);
      const restoredVersion = board.version;
      const event = record("board-restored", { boardId: id, version: restoredVersion, restoredVersion: input.version, toolCallId: input.toolCallId ?? null });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: restoredVersion, restoredVersion: input.version });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "GET" && action === "events") {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
    board.subscribers.add(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ version: board.version })}\n\n`);
    record("sse-connected", { boardId: id, version: board.version, subscribers: board.subscribers.size });
    req.on("close", () => { board.subscribers.delete(res); record("sse-disconnected", { boardId: id, subscribers: board.subscribers.size }); });
    return;
  }
  if (req.method === "POST" && action === "human-paths") {
    try {
      const input = await readJson(req);
      if (!validPath(board, input.points)) throw new Error("Expected 2–512 board-coordinate points");
      return respondJson(res, 201, addPath(board, "human", input.points, null, { layerId: input.layerId }));
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "agent-paths") {
    try {
      const input = await readJson(req);
      if (input.origin !== "mcp" || typeof input.toolCallId !== "string") throw new Error("Expected MCP tool origin");
      if (!Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > 4 || input.paths.some(p => !validPath(board, p.points))) throw new Error("Expected 1–4 valid paths");
      const beforeHuman = JSON.stringify(board.paths.filter(p => p.author === "human"));
      const added = input.paths.map(p => addPath(board, "agent", p.points, input.toolCallId, { agent: input.agent }));
      const humanPathsUnchanged = beforeHuman === JSON.stringify(board.paths.filter(p => p.author === "human"));
      return respondJson(res, 201, { boardId: id, version: board.version, added, humanPathsUnchanged });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "elements") {
    try {
      const input = await readJson(req);
      if (!(input.origin === "mcp" || input.origin === "ui") || typeof input.toolCallId !== "string" || !Array.isArray(input.elements) || input.elements.length < 1 || input.elements.length > 16) throw new Error("Expected 1–16 elements");
      const elements = input.origin === "ui" && board.grid?.snap ? input.elements.map(element => snapElement(board, element)) : input.elements;
      if (elements.some(element => !validElement(board, element))) throw new Error("Invalid rich element");
      const author = input.origin === "ui" ? "human" : "agent";
      const layerId = resolveLayer(board, author, input.layerId, input.agent);
      const agentId = author === "agent" ? normalizeAgent(input.agent).id : undefined;
      const created = elements.map(({ agentId: _claimed, ...element }) => {
        board.nextElementNumber += 1;
        const id = `e-${board.nextElementNumber}`;
        const normalized = { ...element, id, author, ...(agentId && { agentId }), color: element.color ?? (author === "human" ? HUMAN_COLOR : agentColor(board, agentId)), strokeWidth: element.strokeWidth ?? 2, layerId, z: maxZ(board) + 1 };
        board.elements.push(normalized);
        return normalized;
      });
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("elements-added", { boardId: id, version: board.version, elementIds: created.map(element => element.id), ...(agentId && { agentId }), toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 201, { boardId: id, version: board.version, added: created.map(element => ({ id: element.id, type: element.type, author: element.author, ...(agentId && { agentId }) })), humanElementsUnchanged: input.origin === "mcp" });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "images") {
    try {
      // The person uploads an image as a raw body; placement comes in the query string.
      if (url.searchParams.get("origin") !== "ui" || !url.searchParams.get("toolCallId")) throw new Error("Images are uploaded from the UI");
      const bytes = await readBody(req, IMAGE_UPLOAD_LIMIT);
      const mime = imageMime(bytes);
      if (!mime) throw new Error("Expected a PNG, JPEG, GIF or WebP image");
      const [x, y, width, height] = ["x", "y", "width", "height"].map(key => Number(url.searchParams.get(key)));
      // Check the placement before writing the asset, so a rejected upload leaves no orphan file behind.
      if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 || x < 0 || y < 0 || x + width > board.width || y + height > board.height) throw new Error("Image placement must be numeric and inside the board");
      const [naturalWidth, naturalHeight] = ["naturalWidth", "naturalHeight"].map(key => Number(url.searchParams.get(key)));
      if (![naturalWidth, naturalHeight].every(value => Number.isInteger(value) && value >= 1 && value <= 20000)) throw new Error("Expected the image's natural width and height");
      // The layer is also checked before writing (a locked or unknown layer must not leave a file behind).
      const layerId = resolveLayer(board, "human", url.searchParams.get("layerId"), undefined, { image: true });
      const assetId = createHash("sha256").update(bytes).digest("hex");
      if (!existsSync(assetPath(assetId))) writeFileSync(assetPath(assetId), bytes);
      const element = { type: "image", x, y, width, height, assetId, mime, naturalWidth, naturalHeight };
      if (!validElement(board, element)) throw new Error("Image placement must be numeric and inside the board");
      board.nextElementNumber += 1;
      const created = { ...element, id: `e-${board.nextElementNumber}`, author: "human", layerId, z: maxZ(board) + 1 };
      board.elements.push(created);
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("elements-added", { boardId: id, version: board.version, elementIds: [created.id], toolCallId: url.searchParams.get("toolCallId"), image: { assetId, mime, bytes: bytes.length } });
      emitBoardChange(board, event);
      return respondJson(res, 201, { boardId: id, version: board.version, added: [{ id: created.id, type: "image", author: "human", assetId }] });
    } catch (error) { return respondJson(res, String(error).includes("Body too large") ? 413 : 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "layers") {
    try {
      // Layer operations from the UI. Showing, hiding, locking and unlocking are view settings: saved and shared,
      // but they do not create a version. Adding, renaming, reordering and deleting do, so they can be undone.
      const input = await readJson(req);
      // An agent may only show or hide a layer (any layer, its own or not); everything else is the UI's.
      const agentVisibility = input.origin === "mcp" && input.op === "set" && typeof input.visible === "boolean" && input.locked === undefined;
      if (!(input.origin === "ui" || agentVisibility) || typeof input.toolCallId !== "string") throw new Error("Layers are managed from the UI; an agent can only show or hide one");
      const layer = input.layerId === undefined ? null : layerById(board, input.layerId);
      if (input.layerId !== undefined && !layer) throw new Error(`Layer ${input.layerId} not found`);
      // The Calco is fixed: its only setting is its opacity, which is the person's.
      if (isCalco(layer) && input.op !== "opacity") throw new Error("The Calco cannot be renamed, deleted, hidden or locked: only its opacity changes");
      if (input.op === "opacity" && input.origin !== "ui") throw new Error("The Calco's opacity is the person's");
      const cleanName = name => { if (typeof name !== "string" || !name.trim() || name.trim().length > 60) throw new Error("A layer name needs 1–60 characters"); return name.trim(); };
      let versioned = true, result = {};
      if (input.op === "add") {
        board.nextLayerNumber = (board.nextLayerNumber ?? board.layers.length) + 1;
        const added = { id: `l-${board.nextLayerNumber}`, name: cleanName(input.name ?? `Capa ${board.nextLayerNumber}`), visible: true, locked: false };
        // A new layer goes just below the agent's, so the agent's proposal stays on top.
        const agentIndex = board.layers.findIndex(item => item.agent);
        board.layers.splice(agentIndex === -1 ? board.layers.length : agentIndex, 0, added);
        result = { layerId: added.id };
      } else if (input.op === "rename") {
        if (!layer) throw new Error("rename needs a layerId");
        layer.name = cleanName(input.name);
      } else if (input.op === "reorder") {
        // The Calco's place is fixed, so an order may leave it out.
        const calcoId = calcoLayer(board)?.id;
        const order = Array.isArray(input.order) && calcoId && !input.order.includes(calcoId) ? [calcoId, ...input.order] : input.order;
        if (!Array.isArray(order) || order.length !== board.layers.length || new Set(order).size !== order.length || order.some(layerId => !layerById(board, layerId))) throw new Error("reorder needs every layer id exactly once, bottom to top");
        // The Calco stays at the bottom whatever order arrives.
        const ordered = order.map(layerId => layerById(board, layerId));
        board.layers = [...ordered.filter(isCalco), ...ordered.filter(item => !isCalco(item))];
      } else if (input.op === "opacity") {
        if (!isCalco(layer)) throw new Error("Only the Calco has an opacity");
        if (!Number.isInteger(input.opacity) || input.opacity < 0 || input.opacity > 100) throw new Error("opacity must be an integer 0–100");
        // Going to 0 remembers the value it had, so the UI can bring it back with one click.
        if (input.opacity === 0 && layer.opacity > 0) layer.restoreOpacity = layer.opacity;
        layer.opacity = input.opacity;
        versioned = false;
      } else if (input.op === "delete") {
        if (!layer) throw new Error("delete needs a layerId");
        if (board.layers.filter(item => !isCalco(item)).length === 1) throw new Error("A board needs at least one layer besides the Calco");
        if (layer.locked) throw new Error(`Layer ${layer.name} is locked`);
        const removedObjects = [...board.paths, ...board.elements].filter(object => object.layerId === layer.id).map(object => object.id);
        board.paths = board.paths.filter(path => path.layerId !== layer.id);
        board.elements = board.elements.filter(element => element.layerId !== layer.id);
        board.layers = board.layers.filter(item => item.id !== layer.id);
        result = { removedObjects };
      } else if (input.op === "set") {
        if (!layer) throw new Error("set needs a layerId");
        if (input.visible !== undefined) { if (typeof input.visible !== "boolean") throw new Error("visible must be a boolean"); layer.visible = input.visible; }
        if (input.locked !== undefined) { if (typeof input.locked !== "boolean") throw new Error("locked must be a boolean"); layer.locked = input.locked; }
        versioned = false;
      } else throw new Error("Expected op add, rename, reorder, delete, set or opacity");
      if (versioned) { board.version += 1; board.capture = null; snapshot(board); } else persistCurrent(board);
      const event = record("layers-changed", { boardId: id, version: board.version, op: input.op, layerId: input.layerId ?? result.layerId ?? null, ...(input.op === "set" && { visible: input.visible, locked: input.locked }), ...(input.op === "opacity" && { opacity: input.opacity }), ...(input.origin === "mcp" && { agentId: normalizeAgent(input.agent).id }), toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, layers: board.layers, ...result });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "arrange") {
    try {
      // Moves paths and elements to another layer and/or brings them to the front or sends them to the back of their layer.
      const input = await readJson(req);
      if (!(input.origin === "mcp" || input.origin === "ui") || typeof input.toolCallId !== "string" || !Array.isArray(input.ids) || input.ids.length < 1 || input.ids.length > 32) throw new Error("Expected 1–32 object ids");
      if (input.layerId === undefined && !["front", "back"].includes(input.position)) throw new Error("Expected a layerId and/or position front or back");
      const objects = input.ids.map(objectId => [...board.paths, ...board.elements].find(object => object.id === objectId));
      if (objects.some(object => !object)) throw new Error("One or more object ids were not found");
      if (objects.some(object => object.author === "human") && input.allowHuman !== true) throw new Error("Arranging human content requires allowHuman=true");
      if (input.origin === "ui") assertUnlocked(board, objects);
      const target = input.layerId === undefined ? null : layerById(board, input.layerId);
      if (input.layerId !== undefined && !target) throw new Error(`Layer ${input.layerId} not found`);
      // An agent's layer holds only that agent's content: nothing moves into it from the UI, and the person's
      // content never goes into one. Ownership comes before the lock, which binds only the person.
      if (target?.agent && (input.origin === "ui" || objects.some(object => object.author === "human"))) throw new Error(`Layer ${target.name} belongs to an agent; only that agent's content goes in it`);
      if (isCalco(target) && objects.some(object => object.type !== "image")) throw new Error("The Calco holds only images");
      assertAgentScope(board, input, objects, target);
      if (target?.locked && input.origin === "ui") throw new Error(`Layer ${target.name} is locked`);
      for (const object of objects) if (target) object.layerId = target.id;
      const position = input.position ?? "front";
      for (const object of objects) {
        const zs = [...board.paths, ...board.elements].filter(other => other.layerId === object.layerId && other !== object).map(other => other.z);
        object.z = position === "back" ? (zs.length ? Math.min(...zs) : 0) - 1 : (zs.length ? Math.max(...zs) : 0) + 1;
      }
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("objects-arranged", { boardId: id, version: board.version, ids: input.ids, layerId: target?.id ?? null, position, toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, arranged: input.ids });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "update-elements") {
    try {
      // Changes the geometry of images, rectangles and ellipses (position, size and, for images, crop) in one version.
      const input = await readJson(req);
      if (!(input.origin === "mcp" || input.origin === "ui") || typeof input.toolCallId !== "string" || !Array.isArray(input.updates) || input.updates.length < 1 || input.updates.length > 32) throw new Error("Expected 1–32 element updates");
      const next = input.updates.map(update => {
        const element = (board.elements ?? []).find(item => item.id === update?.id);
        if (!element) throw new Error(`Element ${update?.id} not found`);
        if (!["image", "rectangle", "ellipse"].includes(element.type)) throw new Error(`Element ${element.id} has no box geometry`);
        if (element.author === "human" && input.allowHuman !== true) throw new Error("Updating human elements requires allowHuman=true");
        if (input.origin === "ui") assertUnlocked(board, [element]);
        assertAgentScope(board, input, [element]);
        const changed = { ...element };
        for (const key of ["x", "y", "width", "height"]) if (update[key] !== undefined) changed[key] = update[key];
        if ("crop" in update) { if (element.type !== "image") throw new Error("Only images can be cropped"); if (update.crop === null) delete changed.crop; else changed.crop = update.crop; }
        if (!validElement(board, changed) || changed.x < 0 || changed.y < 0 || changed.x + changed.width > board.width || changed.y + changed.height > board.height) throw new Error(`Invalid geometry for ${element.id}`);
        return [element, changed];
      });
      for (const [element, changed] of next) { for (const key of Object.keys(element)) if (!(key in changed)) delete element[key]; Object.assign(element, changed); }
      board.version += 1; board.capture = null; snapshot(board);
      const updated = next.map(([element]) => element.id);
      const event = record("elements-updated", { boardId: id, version: board.version, updated, toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, updated });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "move-elements") {
    try {
      const input = await readJson(req);
      if (!(input.origin === "mcp" || input.origin === "ui") || typeof input.toolCallId !== "string" || !Array.isArray(input.elementIds) || input.elementIds.length < 1 || input.elementIds.length > 32) throw new Error("Expected 1–32 element IDs");
      if (!Number.isFinite(input.dx) || !Number.isFinite(input.dy)) throw new Error("Expected numeric dx and dy");
      const requested = new Set(input.elementIds); const selected = (board.elements ?? []).filter(element => requested.has(element.id));
      if (selected.length !== requested.size) throw new Error("One or more element IDs were not found");
      if (selected.some(element => element.author === "human") && input.allowHuman !== true) throw new Error("Moving human elements requires allowHuman=true");
      if (input.origin === "ui") assertUnlocked(board, selected);
      assertAgentScope(board, input, selected);
      for (const element of selected) {
        const moved = { ...element, x: element.x + input.dx, y: element.y + input.dy, points: element.points?.map(([x, y]) => [x + input.dx, y + input.dy]) };
        if (!validElement(board, moved) || moved.x < 0 || moved.y < 0 || (moved.width && moved.x + moved.width > board.width) || (moved.height && moved.y + moved.height > board.height) || moved.points?.some(([x, y]) => x < 0 || x > board.width || y < 0 || y > board.height)) throw new Error(`Move would leave board bounds for ${element.id}`);
        Object.assign(element, moved);
      }
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("elements-moved", { boardId: id, version: board.version, moved: [...requested], dx: input.dx, dy: input.dy, toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, moved: [...requested] });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "remove-elements") {
    try {
      const input = await readJson(req);
      if (!(input.origin === "mcp" || input.origin === "ui") || typeof input.toolCallId !== "string" || !Array.isArray(input.elementIds) || input.elementIds.length < 1 || input.elementIds.length > 32) throw new Error("Expected 1–32 element IDs");
      const requested = new Set(input.elementIds); const selected = (board.elements ?? []).filter(element => requested.has(element.id));
      if (selected.length !== requested.size) throw new Error("One or more element IDs were not found");
      if (selected.some(element => element.author === "human") && input.allowHuman !== true) throw new Error("Removing human elements requires allowHuman=true");
      if (input.origin === "ui") assertUnlocked(board, selected);
      assertAgentScope(board, input, selected);
      board.elements = board.elements.filter(element => !requested.has(element.id));
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("elements-removed", { boardId: id, version: board.version, removed: [...requested], toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, removed: [...requested] });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "move-paths") {
    try {
      const input = await readJson(req);
      // The UI moves the person's paths through this route too; it used to accept only MCP calls.
      if (!(input.origin === "mcp" || input.origin === "ui") || typeof input.toolCallId !== "string" || !Array.isArray(input.pathIds) || input.pathIds.length < 1 || input.pathIds.length > 32) throw new Error("Expected 1–32 path IDs");
      if (!Number.isFinite(input.dx) || !Number.isFinite(input.dy)) throw new Error("Expected numeric dx and dy");
      const requested = new Set(input.pathIds);
      const selected = board.paths.filter(path => requested.has(path.id));
      if (selected.length !== requested.size) throw new Error("One or more path IDs were not found");
      if (input.origin === "ui") assertUnlocked(board, selected);
      if (selected.some(path => path.author === "human") && input.allowHuman !== true) throw new Error("Moving human paths requires allowHuman=true");
      assertAgentScope(board, input, selected);
      const moved = selected.map(path => {
        const points = path.points.map(([x, y]) => [x + input.dx, y + input.dy]);
        if (!validPath(board, points)) throw new Error(`Move would leave board bounds for ${path.id}`);
        path.points = points;
        return path.id;
      });
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("paths-moved", { boardId: id, version: board.version, moved, dx: input.dx, dy: input.dy, toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, moved });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "agent-groups") {
    try {
      const input = await readJson(req);
      if (input.origin !== "mcp" || typeof input.toolCallId !== "string" || !Array.isArray(input.groups) || input.groups.length < 1 || input.groups.length > 4) throw new Error("Expected 1–4 semantic groups");
      if (input.groups.some(group => typeof group.name !== "string" || !group.name.trim() || !Array.isArray(group.paths) || group.paths.length < 1 || group.paths.length > 32 || group.paths.some(path => !validPath(board, path.points)))) throw new Error("Expected named groups with 1–32 valid paths");
      const beforeHuman = JSON.stringify(board.paths.filter(path => path.author === "human"));
      const created = input.groups.map(group => {
        board.nextGroupNumber += 1;
        const groupId = `g-${board.nextGroupNumber}`;
        const record = { id: groupId, name: group.name.trim(), author: "agent", agentId: normalizeAgent(input.agent).id, pathIds: [] };
        board.groups.push(record);
        for (const path of group.paths) addPath(board, "agent", path.points, input.toolCallId, { groupId, groupName: record.name, agent: input.agent }, added => record.pathIds.push(added.id));
        return { id: groupId, name: record.name, pathIds: [...record.pathIds] };
      });
      const humanPathsUnchanged = beforeHuman === JSON.stringify(board.paths.filter(path => path.author === "human"));
      return respondJson(res, 201, { boardId: id, version: board.version, groups: created, humanPathsUnchanged });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "GET" && action === "structure") {
    return respondJson(res, 200, { format: "vcb-board-structure", schemaVersion: 1, id, width: board.width, height: board.height, version: board.version, grid: board.grid ?? { size: 24, snap: false }, layers: board.layers, agents: board.agents ?? [], lastHistoryAction: board.historyLog?.at(-1) ?? null, groups: board.groups, paths: board.paths, elements: board.elements ?? [], overlays: board.overlays.map(({ id: overlayId, opacity, fit, image, agentId, layerId }) => ({ id: overlayId, opacity, fit, image, agentId, layerId })) });
  }
  if (req.method === "POST" && action === "remove-agent-groups") {
    try {
      const input = await readJson(req);
      if (input.origin !== "mcp" || typeof input.toolCallId !== "string" || !Array.isArray(input.groupIds) || input.groupIds.length < 1 || input.groupIds.length > 16) throw new Error("Expected 1–16 agent group IDs");
      const requested = new Set(input.groupIds);
      const groups = board.groups.filter(group => group.author === "agent" && requested.has(group.id));
      if (groups.length === 0) throw new Error("No matching agent groups found");
      const pathIds = new Set(groups.flatMap(group => group.pathIds));
      assertAgentScope(board, input, board.paths.filter(path => pathIds.has(path.id)));
      board.paths = board.paths.filter(path => !pathIds.has(path.id));
      board.groups = board.groups.filter(group => !requested.has(group.id));
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("groups-removed", { boardId: id, version: board.version, removed: groups.map(group => group.id), toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, removed: groups.map(group => group.id), humanPathsUnchanged: true });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "remove-agent-paths") {
    try {
      const input = await readJson(req);
      if (!(input.origin === "mcp" || input.origin === "ui") || typeof input.toolCallId !== "string" || !Array.isArray(input.pathIds) || input.pathIds.length < 1 || input.pathIds.length > 16) throw new Error("Expected 1–16 agent path IDs");
      const requested = new Set(input.pathIds);
      const removed = board.paths.filter(path => path.author === "agent" && requested.has(path.id)).map(path => path.id);
      if (removed.length === 0) throw new Error("No matching agent paths found");
      if (input.origin === "ui") assertUnlocked(board, board.paths.filter(path => removed.includes(path.id)));
      assertAgentScope(board, input, board.paths.filter(path => removed.includes(path.id)));
      board.paths = board.paths.filter(path => !removed.includes(path.id));
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("paths-removed", { boardId: id, version: board.version, removed, toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, removed, humanPathsUnchanged: true });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "remove-human-paths") {
    try {
      const input = await readJson(req);
      if (!(input.origin === "mcp" || input.origin === "ui") || typeof input.toolCallId !== "string" || !Array.isArray(input.pathIds) || input.pathIds.length < 1 || input.pathIds.length > 16) throw new Error("Expected 1–16 human path IDs");
      if (input.origin === "mcp" && input.force !== true) return respondJson(res, 423, { error: "HUMAN_CONTENT_LOCKED", message: "Human paths are protected. Ask the user for confirmation and retry with force=true.", pathIds: input.pathIds, humanContentLocked: true });
      const requested = new Set(input.pathIds);
      const removed = board.paths.filter(path => path.author === "human" && requested.has(path.id)).map(path => path.id);
      if (removed.length === 0) throw new Error("No matching human paths found");
      if (input.origin === "ui") assertUnlocked(board, board.paths.filter(path => removed.includes(path.id)));
      assertAgentScope(board, { ...input, allowHuman: input.force === true }, board.paths.filter(path => removed.includes(path.id)));
      board.paths = board.paths.filter(path => !removed.includes(path.id));
      board.version += 1; board.capture = null; snapshot(board);
      const event = record("human-paths-removed", { boardId: id, version: board.version, removed, force: input.force === true, toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 200, { boardId: id, version: board.version, removed });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  if (req.method === "POST" && action === "overlays") {
    try {
      const input = await readJson(req, 20_000_000);
      if (input.origin !== "mcp" || typeof input.toolCallId !== "string" || !["current-capture", "stored-capture", "file"].includes(input.source)) throw new Error("Expected current-capture, stored-capture or file overlay source");
      let bytes;
      if (input.source === "current-capture") {
        if (!board.capture || board.capture.version !== board.version) throw new Error("Current canvas capture not yet published");
        bytes = board.capture.bytes;
      } else if (input.source === "stored-capture") {
        if (typeof input.captureBoardId !== "string" || !Number.isInteger(input.captureVersion) || input.captureVersion < 0) throw new Error("Expected captureBoardId and captureVersion");
        const filename = readdirSync(join(evidenceDir, "captures")).find(name => name.startsWith(`${input.captureBoardId}-v${input.captureVersion}-`) && name.endsWith(".png"));
        if (!filename) throw new Error("Stored capture not found");
        bytes = readFileSync(join(evidenceDir, "captures", filename));
      } else {
        if (typeof input.filePath !== "string" || !input.filePath.endsWith(".png")) throw new Error("Expected a local PNG filePath");
        bytes = readFileSync(input.filePath);
      }
      const fitMode = input.fit ?? "native";
      if (!["native", "contain", "cover"].includes(fitMode)) throw new Error("Expected fit native, contain or cover");
      const image = pngDimensions(bytes); const fit = imageFit(image, board, fitMode);
      if (fit.rejection) return respondJson(res, 409, { error: fit.rejection, board: { width: board.width, height: board.height }, image, fitsNative: fit.fitsNative, options: fit.options });
      // The image goes to the Calco (tracing paper under every layer), owned by this agent, which can then move,
      // resize or remove it like any of its elements. The Calco's opacity is the person's; an agent's opacity only
      // sets it when the Calco had no images yet.
      const agent = normalizeAgent(input.agent), calco = calcoLayer(board);
      agentLayer(board, agent); // registers the agent (name and colour) as any write does
      if (Number.isFinite(input.opacity) && !board.elements.some(element => element.layerId === calco.id)) calco.opacity = Math.max(0, Math.min(100, Math.round(input.opacity * 100)));
      board.nextElementNumber += 1;
      const element = { id: `e-${board.nextElementNumber}`, ...calcoImage(board, bytes, image, fit.selected.draw, { author: "agent", agentId: agent.id }), z: maxZ(board) + 1 };
      board.elements.push(element); board.version += 1; board.capture = null; snapshot(board);
      const event = record("calco-image-added", { boardId: id, version: board.version, elementId: element.id, agentId: agent.id, source: input.source, toolCallId: input.toolCallId });
      emitBoardChange(board, event);
      return respondJson(res, 201, { boardId: id, version: board.version, overlayId: element.id, elementId: element.id, layerId: calco.id, calcoOpacity: calco.opacity, image, fit: fit.selected });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  // An overlay id is now the id of a Calco image: its picture is its asset.
  const calcoElement = imageId => (board.elements ?? []).find(item => item.id === imageId && item.layerId === calcoLayer(board)?.id);
  const overlayImage = action.match(/^overlays\/([^/]+)\/image$/);
  if (req.method === "GET" && overlayImage) {
    const element = calcoElement(overlayImage[1]);
    if (!element || !validAssetId(element.assetId)) return respondJson(res, 404, { error: "Calco image not found" });
    res.writeHead(200, { "content-type": element.mime ?? "image/png", "cache-control": "no-store" });
    return res.end(readFileSync(assetPath(element.assetId)));
  }
  const overlayDelete = action.match(/^overlays\/([^/]+)$/);
  if (req.method === "DELETE" && overlayDelete) {
    const element = calcoElement(overlayDelete[1]);
    if (!element) return respondJson(res, 404, { error: "Calco image not found" });
    // An agent removes only its own Calco images (the request body says who asks; older clients send none).
    let input = {};
    try { input = await readJson(req); } catch { input = {}; }
    try { assertAgentScope(board, { ...input, origin: input.origin ?? "mcp" }, [element]); } catch (error) { return respondJson(res, 403, { error: String(error) }); }
    board.elements = board.elements.filter(item => item !== element); board.version += 1; board.capture = null; snapshot(board);
    const event = record("calco-image-removed", { boardId: id, version: board.version, elementId: element.id });
    emitBoardChange(board, event);
    return respondJson(res, 200, { boardId: id, version: board.version, removed: element.id });
  }
  if (req.method === "POST" && action === "canvas-capture") {
    try {
      const bytes = await readBody(req, MAX_CAPTURE_BYTES);
      const version = Number(req.headers["x-board-version"]);
      const width = bytes.length >= 24 ? bytes.readUInt32BE(16) : 0;
      const height = bytes.length >= 24 ? bytes.readUInt32BE(20) : 0;
      if (!bytes.subarray(0, 8).equals(pngSignature) || width !== board.width || height !== board.height) throw new Error(`Expected ${board.width}x${board.height} PNG canvas bytes`);
      if (version !== board.version) throw new Error(`Stale canvas version ${version}; current ${board.version}`);
      const hash = sha(bytes);
      const file = `${id}-v${version}-${hash.slice(0, 12)}.png`;
      writeFileSync(join(evidenceDir, "captures", file), bytes);
      board.capture = { bytes, version, sha256: hash, file, width, height,
        diagnostic: req.headers["x-diagnostic-marker"] === "1" };
      record("canvas-capture-published", { boardId: id, version, sha256: hash, file, bytes: bytes.length, width, height,
        diagnostic: board.capture.diagnostic, browserEpochMs: Number(req.headers["x-browser-epoch-ms"]) });
      return respondJson(res, 201, { boardId: id, version, sha256: hash, file });
    } catch (error) { return respondJson(res, 409, { error: String(error) }); }
  }
  if (req.method === "GET" && action === "capture") {
    if (!board.capture || board.capture.version !== board.version) return respondJson(res, 409, { error: "Current canvas capture not yet published", boardId: id, version: board.version });
    const c = board.capture;
    record("canvas-capture-served", { boardId: id, version: c.version, sha256: c.sha256, file: c.file, toolCallId: req.headers["x-tool-call-id"] ?? null });
    res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store", "x-board-id": id,
      "x-board-version": String(c.version), "x-capture-sha256": c.sha256, "x-capture-source": "browser-canvas", "x-capture-width": String(c.width), "x-capture-height": String(c.height), "x-diagnostic-marker": c.diagnostic ? "1" : "0" });
    return res.end(c.bytes);
  }
  if (req.method === "GET" && action === "model-capture") {
    const bytes = renderPng(board); const hash = sha(bytes); const file = `${id}-v${board.version}-${hash.slice(0, 12)}.png`;
    writeFileSync(join(evidenceDir, "model-captures", file), bytes);
    record("model-capture-created", { boardId: id, version: board.version, sha256: hash, file });
    res.writeHead(200, { "content-type": "image/png", "x-capture-sha256": hash, "x-capture-source": "server-model" });
    return res.end(bytes);
  }
  if (req.method === "GET" && action === "svg") {
    const bytes = Buffer.from(renderSvg(board, { assetUrl: assetId => `${origin}/api/assets/${assetId}` }), "utf8");
    const hash = sha(bytes);
    record("model-svg-served", { boardId: id, version: board.version, sha256: hash, toolCallId: req.headers["x-tool-call-id"] ?? null });
    res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store", "x-board-id": id, "x-board-version": String(board.version), "x-render-source": "server-model", "x-render-sha256": hash, "x-render-width": String(board.width), "x-render-height": String(board.height) });
    return res.end(bytes);
  }
  if (req.method === "POST" && action === "browser-event") {
    try {
      const input = await readJson(req);
      if (!["page-ready", "rendered"].includes(input.kind)) throw new Error("Unknown browser event");
      record(`browser-${input.kind}`, { boardId: id, version: input.version, source: input.source,
        browserEpochMs: input.browserEpochMs, serverEpochMs: input.serverEpochMs,
        latencyMs: Number.isFinite(input.serverEpochMs) ? input.browserEpochMs - input.serverEpochMs : null,
        humanIds: input.humanIds, agentIds: input.agentIds });
      return respondJson(res, 200, { ok: true });
    } catch (error) { return respondJson(res, 400, { error: String(error) }); }
  }
  return respondJson(res, 404, { error: "Not found" });
});

let serverReady;
export function ensureBoardServer() {
  if (!serverReady) serverReady = new Promise((resolve, reject) => {
    const onError = async error => {
      serverReady = undefined;
      if (error.code === "EADDRINUSE") {
        try {
          const response = await fetch(`${origin}/api/health`, { cache: "no-store" });
          const health = await response.json();
          if (response.ok && health.ok === true && typeof health.sessionId === "string") {
            record("server-reused", { origin, existingSessionId: health.sessionId, boardCount: health.boardCount });
            resolve(origin);
            return;
          }
        } catch {
          // The occupied port is not a healthy VCB server; preserve the original error.
        }
      }
      reject(error);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      record("server-started", { origin, boardCount: boards.size });
      process.stderr.write(`VCB board server: ${origin}\n`);
      resolve(origin);
    });
  });
  return serverReady;
}

export async function closeBoardServer() {
  if (!serverReady) return;
  await serverReady;
  await new Promise((resolve, reject) => server.close(error => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve()));
  serverReady = undefined;
}
