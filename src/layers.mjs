// Board layers: an ordered list (bottom to top) of { id, name, visible, locked, agent?, agentId? }.
// Every path and element carries a layerId and a z (order inside its layer).
export const AGENT_LAYER_ID = "l-agente";
// The Calco: tracing paper under every layer. One per board, always first (bottom), never reordered, renamed,
// hidden or deleted. It holds only images, each owned by whoever put it there (an agent or the person); its
// opacity (0–100, the person's) is the only thing that says how much it shows.
export const CALCO_LAYER_ID = "l-calco";
export const CALCO_DEFAULT_OPACITY = 45;
export const isCalco = layer => layer?.calco === true;
export const calcoLayer = board => (board.layers ?? []).find(isCalco);

const isImage = element => element?.type === "image";

// Gives a state layers, layerIds and z values. Idempotent. Boards saved before layers existed get
// Fondo (images), Dibujo (the person's) and Agente (the agent's), keeping the old painting order:
// images, then shapes and text, then paths.
export function normalizeLayers(state) {
  const elements = Array.isArray(state.elements) ? state.elements : (state.elements = []);
  const paths = Array.isArray(state.paths) ? state.paths : (state.paths = []);
  if (!Array.isArray(state.layers) || !state.layers.length) {
    const layers = [];
    if (elements.some(isImage)) layers.push({ id: "l-fondo", name: "Fondo", visible: true, locked: false });
    layers.push({ id: "l-dibujo", name: "Dibujo", visible: true, locked: false });
    if ([...elements, ...paths].some(object => object.author === "agent")) layers.push({ id: AGENT_LAYER_ID, name: "Agente", visible: true, locked: false, agent: true });
    state.layers = layers;
    let z = 0;
    for (const object of [...elements.filter(isImage), ...elements.filter(element => !isImage(element)), ...paths]) {
      if (!object.layerId) object.layerId = isImage(object) && layers[0].id === "l-fondo" ? "l-fondo" : object.author === "agent" ? AGENT_LAYER_ID : "l-dibujo";
      if (!Number.isFinite(object.z)) object.z = z;
      z += 1;
    }
  }
  // The Calco exists on every board, first in the list (painted under everything).
  let calco = calcoLayer(state);
  if (!calco) calco = { id: CALCO_LAYER_ID, name: "Calco", calco: true, visible: true, locked: false, opacity: CALCO_DEFAULT_OPACITY };
  calco.opacity = Number.isFinite(calco.opacity) ? Math.max(0, Math.min(100, Math.round(calco.opacity))) : CALCO_DEFAULT_OPACITY;
  state.layers = [calco, ...state.layers.filter(layer => layer !== calco)];
  const ids = new Set(state.layers.map(layer => layer.id));
  const firstOrdinary = state.layers.find(layer => !isCalco(layer)) ?? calco;
  let next = maxZ(state) + 1;
  for (const object of [...elements, ...paths]) {
    // Nothing falls into the Calco by default: an object with no known layer goes to the first ordinary one.
    if (!ids.has(object.layerId)) object.layerId = object.author === "agent" && ids.has(AGENT_LAYER_ID) ? AGENT_LAYER_ID : firstOrdinary.id;
    if (!Number.isFinite(object.z)) object.z = next++;
  }
  // Agent layers from before agents had an identity hold the unidentified agent's content.
  for (const layer of state.layers) if (layer.agent && !layer.agentId) {
    layer.agentId = UNIDENTIFIED_AGENT.id;
    if (layer.name === "Agente") layer.name = UNIDENTIFIED_AGENT.label;
  }
  if (!Array.isArray(state.agents)) state.agents = [];
  migrateRetiredColors(state);
  if (!Number.isInteger(state.nextLayerNumber)) state.nextLayerNumber = state.layers.length;
  return state;
}

export function maxZ(state) {
  let max = -1;
  for (const object of [...(state.elements ?? []), ...(state.paths ?? [])]) if (Number.isFinite(object.z) && object.z > max) max = object.z;
  return max;
}

export const layerById = (board, layerId) => (board.layers ?? []).find(layer => layer.id === layerId);

// Who wrote agent content. The MCP server sends { id, label } (client plus session name or short
// session id); anything missing or malformed, and everything written before agents had an identity,
// belongs to the unidentified agent.
export const UNIDENTIFIED_AGENT = Object.freeze({ id: "unidentified", label: "Agente sin identificar" });
const AGENT_ID = /^[A-Za-z0-9._:-]{1,80}$/;
export function normalizeAgent(agent) {
  if (!agent || typeof agent.id !== "string" || !AGENT_ID.test(agent.id) || agent.id === UNIDENTIFIED_AGENT.id) return { ...UNIDENTIFIED_AGENT };
  const label = typeof agent.label === "string" && agent.label.trim() ? agent.label.trim().replace(/\s+/g, " ").slice(0, 80) : agent.id;
  return { id: agent.id, label };
}
export const agentIdOf = object => object?.agentId ?? UNIDENTIFIED_AGENT.id;

// Each actor has a colour: the person blue, the unidentified agent red, and every identified agent the next
// colour of the palette that no other agent of the board has, in the order they join (so the first one is
// red, as agents were before). Blue is kept for the person. It is the default for new content; a colour the
// agent asks for is kept, and content already drawn keeps the colour it was drawn with.
// Every actor colour is also used as text (layer names, «Agentes», the index), always on white, so each one
// reaches 4.5:1 against white (WCAG 2.2 AA for text; the test checks it). Hues stay apart so agents can be told
// apart: red 356°, violet 262°, orange 26°, green 142°, magenta 295°, brown 30°, pink 335°, olive 69°.
export const HUMAN_COLOR = "#2459a6";
export const AGENT_PALETTE = Object.freeze(["#cf3b46", "#7c3aed", "#b45309", "#15803d", "#a21caf", "#8a5a2b", "#be185d", "#5b6b00"]);
const UNIDENTIFIED_COLOR = AGENT_PALETTE[0];
// Palette values before 2026-12-07 that fell short of 4.5:1 as text (orange, green, pink) or sat too close to
// the new pink (magenta), and what replaces each. Boards that stored them are moved over when read.
export const RETIRED_AGENT_COLORS = Object.freeze({ "#e07a10": "#b45309", "#1f9d55": "#15803d", "#d9488f": "#be185d", "#c026a3": "#a21caf" });
// Moves an agent's stored colour, and its paths drawn in it, to the colour that replaced it. Elements keep theirs:
// an element's colour may have been chosen.
export function migrateRetiredColors(board) {
  const moved = new Map();
  for (const agent of board.agents ?? []) {
    const next = RETIRED_AGENT_COLORS[agent.color];
    if (next) { moved.set(agent.id, [agent.color, next]); agent.color = next; }
  }
  for (const path of board.paths ?? []) {
    const change = moved.get(path.agentId);
    if (path.author === "agent" && change && path.color === change[0]) path.color = change[1];
  }
}
function assignColor(board, who) {
  if (who.id === UNIDENTIFIED_AGENT.id) return UNIDENTIFIED_COLOR;
  const taken = new Set(board.agents.filter(item => item.id !== who.id && item.color).map(item => item.color));
  return AGENT_PALETTE.find(color => !taken.has(color)) ?? AGENT_PALETTE[board.agents.findIndex(item => item.id === who.id) % AGENT_PALETTE.length];
}
// An agent's paths drawn before it had a colour carry the red all agents used, so the colour no longer told
// who drew them. Paths never had a chosen colour (only elements can ask for one), so they take the agent's.
// Elements keep theirs: their red may have been chosen.
export function recolorAgentPaths(board) {
  const colors = new Map((board.agents ?? []).filter(item => item.id !== UNIDENTIFIED_AGENT.id && item.color).map(item => [item.id, item.color]));
  for (const path of board.paths ?? []) if (path.author === "agent" && path.color === UNIDENTIFIED_COLOR && colors.has(path.agentId)) path.color = colors.get(path.agentId);
}
// The colour of an agent of the board (assigned when it joined); red when the board does not know it.
export function agentColor(board, agentId) {
  return (board.agents ?? []).find(item => item.id === agentId)?.color ?? UNIDENTIFIED_COLOR;
}

// Every agent writes to its own layer, created on top the first time it writes (the agent that
// creates the board gets its layer at creation, so it comes first). board.agents lists the agents
// in the order they joined, each with its colour.
export function agentLayer(board, agent) {
  const who = normalizeAgent(agent);
  if (!Array.isArray(board.agents)) board.agents = [];
  let known = board.agents.find(item => item.id === who.id);
  if (known) known.label = who.label; else { known = { ...who }; board.agents.push(known); }
  // Agents that joined before colours existed get theirs the next time they write, in join order.
  for (const item of board.agents) if (!item.color) item.color = assignColor(board, item);
  recolorAgentPaths(board);
  let layer = (board.layers ?? []).find(item => item.agent && (item.agentId ?? UNIDENTIFIED_AGENT.id) === who.id);
  if (!layer) {
    const base = who.id === UNIDENTIFIED_AGENT.id ? AGENT_LAYER_ID : `l-agente-${who.id.replace(/[^A-Za-z0-9_-]+/g, "-")}`;
    let id = base;
    for (let n = 2; layerById(board, id); n += 1) id = `${base}-${n}`;
    // Locked for the person from the start, so the agent's content is not moved or deleted by accident; the
    // person can unlock it. The lock does not bind the agent, which still writes in its own layer.
    layer = { id, name: who.label, visible: true, locked: true, agent: true, agentId: who.id };
    board.layers.push(layer);
  }
  return layer;
}

// Agent content per agent, in the order the agents joined the board; unidentified content last.
export function agentBreakdown(board) {
  const counts = new Map();
  for (const object of [...(board.paths ?? []), ...(board.elements ?? [])]) if (object.author === "agent") counts.set(agentIdOf(object), (counts.get(agentIdOf(object)) ?? 0) + 1);
  const labels = new Map((board.agents ?? []).map(agent => [agent.id, agent.label]));
  const order = (board.agents ?? []).map(agent => agent.id).filter(agentId => agentId !== UNIDENTIFIED_AGENT.id);
  for (const agentId of counts.keys()) if (agentId !== UNIDENTIFIED_AGENT.id && !order.includes(agentId)) order.push(agentId);
  order.push(UNIDENTIFIED_AGENT.id);
  return order.filter(agentId => counts.has(agentId)).map(agentId => ({ id: agentId, label: agentId === UNIDENTIFIED_AGENT.id ? UNIDENTIFIED_AGENT.label : labels.get(agentId) ?? agentId, count: counts.get(agentId), color: agentColor(board, agentId) }));
}

// Where the person's new content goes when the UI does not say: the topmost unlocked layer that is not the agent's.
export function defaultHumanLayer(board) {
  const candidates = (board.layers ?? []).filter(layer => !layer.agent && !layer.locked && !isCalco(layer));
  return candidates.at(-1) ?? board.layers.find(layer => !layer.agent && !isCalco(layer)) ?? null;
}

// Order of every object for painting and hit-testing: by layer position, then by z.
export function paintOrder(board, { visibleOnly = false } = {}) {
  const rank = new Map((board.layers ?? []).map((layer, index) => [layer.id, index]));
  const hidden = new Set((board.layers ?? []).filter(layer => layer.visible === false).map(layer => layer.id));
  return [...(board.elements ?? []).map(object => ({ kind: "element", object })), ...(board.paths ?? []).map(object => ({ kind: "path", object }))]
    .filter(item => !visibleOnly || !hidden.has(item.object.layerId))
    .sort((a, b) => (rank.get(a.object.layerId) ?? 0) - (rank.get(b.object.layerId) ?? 0) || (a.object.z ?? 0) - (b.object.z ?? 0));
}
