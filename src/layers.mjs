// Board layers: an ordered list (bottom to top) of { id, name, visible, locked, agent? }.
// Every path and element carries a layerId and a z (order inside its layer).
export const AGENT_LAYER_ID = "l-agente";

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
  const ids = new Set(state.layers.map(layer => layer.id));
  let next = maxZ(state) + 1;
  for (const object of [...elements, ...paths]) {
    if (!ids.has(object.layerId)) object.layerId = object.author === "agent" && ids.has(AGENT_LAYER_ID) ? AGENT_LAYER_ID : state.layers[0].id;
    if (!Number.isFinite(object.z)) object.z = next++;
  }
  if (!Number.isInteger(state.nextLayerNumber)) state.nextLayerNumber = state.layers.length;
  return state;
}

export function maxZ(state) {
  let max = -1;
  for (const object of [...(state.elements ?? []), ...(state.paths ?? [])]) if (Number.isFinite(object.z) && object.z > max) max = object.z;
  return max;
}

export const layerById = (board, layerId) => (board.layers ?? []).find(layer => layer.id === layerId);

// The agent always writes to its own layer, created on top the first time.
export function agentLayer(board) {
  let layer = (board.layers ?? []).find(item => item.agent) ?? layerById(board, AGENT_LAYER_ID);
  if (!layer) { layer = { id: AGENT_LAYER_ID, name: "Agente", visible: true, locked: false, agent: true }; board.layers.push(layer); }
  return layer;
}

// Where the person's new content goes when the UI does not say: the topmost unlocked layer that is not the agent's.
export function defaultHumanLayer(board) {
  const candidates = (board.layers ?? []).filter(layer => !layer.agent && !layer.locked);
  return candidates.at(-1) ?? board.layers.find(layer => !layer.agent) ?? board.layers[0];
}

// Order of every object for painting and hit-testing: by layer position, then by z.
export function paintOrder(board, { visibleOnly = false } = {}) {
  const rank = new Map((board.layers ?? []).map((layer, index) => [layer.id, index]));
  const hidden = new Set((board.layers ?? []).filter(layer => layer.visible === false).map(layer => layer.id));
  return [...(board.elements ?? []).map(object => ({ kind: "element", object })), ...(board.paths ?? []).map(object => ({ kind: "path", object }))]
    .filter(item => !visibleOnly || !hidden.has(item.object.layerId))
    .sort((a, b) => (rank.get(a.object.layerId) ?? 0) - (rank.get(b.object.layerId) ?? 0) || (a.object.z ?? 0) - (b.object.z ?? 0));
}
