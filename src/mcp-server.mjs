import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { EmptyResultSchema, SubscribeRequestParamsSchema, UnsubscribeRequestParamsSchema } from "@modelcontextprotocol/core/internal";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { ensureBoardServer, onBoardChange } from "./server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const evidenceDir = process.env.VCB_DATA_DIR ?? join(here, "..", "data");
const base = `http://127.0.0.1:${process.env.VCB_PORT ?? 4183}`;
mkdirSync(evidenceDir, { recursive: true });
function record(kind, fields = {}) {
  appendFileSync(join(evidenceDir, "mcp-events.jsonl"), JSON.stringify({ at: new Date().toISOString(), kind, ...fields }) + "\n");
}
async function json(response) {
  const value = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(value));
  return value;
}
function failure(kind, toolCallId, error, extra = {}) {
  record(kind, { toolCallId, ...extra, outcome: "error", error: String(error) });
  return { isError: true, content: [{ type: "text", text: String(error) }] };
}
const server = new McpServer({ name: "visual-collaboration-board", version: "0.18.0" }, { capabilities: { resources: { subscribe: true } } });

// Who is writing: the MCP client (from the initialize handshake) plus the session that launched this
// process. Claude Code passes CLAUDE_CODE_SESSION_ID to its MCP servers, but not the session name, so the
// name comes from VCB_AGENT_NAME when set and otherwise the label shows the short session id. Without any
// session variable the id is this process's own, which still tells two agents apart.
const processSession = randomUUID();
const CLIENT_LABELS = { "claude-code": "Claude Code", "codex-mcp-client": "Codex", codex: "Codex" };
function agentIdentity(clientName = server.server.getClientVersion()?.name, env = process.env) {
  const client = typeof clientName === "string" && clientName.trim() ? clientName.trim() : "mcp";
  const session = (env.CLAUDE_CODE_SESSION_ID || env.CODEX_SESSION_ID || env.CODEX_THREAD_ID || processSession).replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  const name = env.VCB_AGENT_NAME?.trim();
  const clientSlug = client.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 40) || "mcp";
  const clientLabel = CLIENT_LABELS[client.toLowerCase()] ?? client;
  return { id: `${clientSlug}:${session}`, label: `${clientLabel} · ${name || session}`.slice(0, 80) };
}

async function readBoardResource(uri, boardId, kind) {
  await ensureBoardServer();
  if (kind === "state") {
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/state`, { cache: "no-store" });
    if (!response.ok) throw new Error(`State HTTP ${response.status}`);
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await response.json()) }] };
  }
  const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/${kind === "svg" ? "svg" : "capture"}`, { cache: "no-store" });
  if (response.status === 409) return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await response.json()) }] };
  if (!response.ok) throw new Error(`Capture HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  return { contents: [{ uri: uri.href, mimeType: kind === "svg" ? "image/svg+xml" : "image/png", blob: bytes.toString("base64") }] };
}

server.registerResource("board-state", new ResourceTemplate("vcb://boards/{boardId}/state", { list: undefined }), {
  title: "Current VCB board state", description: "Current paths, groups, overlays, dimensions and version.", mimeType: "application/json"
}, async (uri, variables) => readBoardResource(uri, variables.boardId, "state"));
server.registerResource("board-capture", new ResourceTemplate("vcb://boards/{boardId}/capture", { list: undefined }), {
  title: "Current VCB browser canvas capture", description: "Latest PNG published by the open browser canvas, or an explicit pending state.", mimeType: "image/png"
}, async (uri, variables) => readBoardResource(uri, variables.boardId, "capture"));
server.registerResource("board-svg", new ResourceTemplate("vcb://boards/{boardId}/svg", { list: undefined }), {
  title: "Current VCB server-rendered SVG", description: "Current vector rendering of the board model.", mimeType: "image/svg+xml"
}, async (uri, variables) => readBoardResource(uri, variables.boardId, "svg"));
onBoardChange(({ boardId }) => {
  server.server.sendResourceUpdated({ uri: `vcb://boards/${boardId}/state` });
  server.server.sendResourceUpdated({ uri: `vcb://boards/${boardId}/capture` });
  server.server.sendResourceUpdated({ uri: `vcb://boards/${boardId}/svg` });
});
// The installed SDK exposes resource notification primitives but does not wire
// the legacy subscribe request into McpServer. Register the small compatibility
// handlers so clients using resources/subscribe can opt in as well.
server.server.setRequestHandler("resources/subscribe", { params: SubscribeRequestParamsSchema, result: EmptyResultSchema }, async () => ({}));
server.server.setRequestHandler("resources/unsubscribe", { params: UnsubscribeRequestParamsSchema, result: EmptyResultSchema }, async () => ({}));

function readPngDimensions(filePath) {
  const bytes = readFileSync(filePath);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("Expected a PNG file");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

server.registerTool("inspect_image", {
  title: "Inspect a PNG before creating a board",
  description: "Read PNG dimensions and aspect ratio from a local file without creating or mutating a board. Use these facts to choose board dimensions before create_board.",
  inputSchema: z.object({ filePath: z.string().min(1) })
}, async ({ filePath }) => {
  const toolCallId = randomUUID();
  try {
    const image = readPngDimensions(filePath);
    const result = { filePath, ...image, aspectRatio: Number((image.width / image.height).toFixed(6)) };
    record("inspect_image-result", { toolCallId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("inspect_image-result", toolCallId, error, { filePath }); }
});

server.registerTool("create_board", {
  title: "Create a local board",
  description: "Create a new empty local board through MCP and return its browser URL, board ID and dimensions. Omit width/height for 640×400; choose dimensions before creation when a reference needs more space. Existing boards are never resized.",
  inputSchema: z.object({ width: z.number().int().min(320).max(2400).optional(), height: z.number().int().min(240).max(1600).optional() })
}, async ({ width, height }) => {
  const toolCallId = randomUUID();
  record("create_board-called", { toolCallId, width, height });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, width, height }) });
    const result = await json(response);
    record("create_board-result", { toolCallId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("create_board-result", toolCallId, error); }
});

server.registerTool("list_boards", {
  title: "List local boards",
  description: "List boards currently loaded by the local VCB server, including dimensions and current version.",
  inputSchema: z.object({})
}, async () => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards`, { cache: "no-store" }); const result = await json(response); record("list_boards", { toolCallId, count: result.boards?.length ?? 0 }); return { content: [{ type: "text", text: JSON.stringify(result) }] }; }
  catch (error) { return failure("list_boards", toolCallId, error); }
});

server.registerTool("get_board_history", {
  title: "Get board history",
  description: "List persisted versions of a board without changing its current state. actions lists every undo, redo and version restore the person made (only the person can): versions, the objects that disappeared, reappeared or changed, and agentIds, the agents whose content was affected.",
  inputSchema: z.object({ boardId: z.string().min(1) })
}, async ({ boardId }) => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/history`, { cache: "no-store" }); const result = await json(response); record("get_board_history", { toolCallId, boardId, currentVersion: result.currentVersion }); return { content: [{ type: "text", text: JSON.stringify(result) }] }; }
  catch (error) { return failure("get_board_history", toolCallId, error, { boardId }); }
});

server.registerTool("get_board_version", {
  title: "Get board version",
  description: "Read one persisted historical version of a board without changing the current board.",
  inputSchema: z.object({ boardId: z.string().min(1), version: z.number().int().min(0) })
}, async ({ boardId, version }) => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/versions/${version}`, { cache: "no-store" }); const result = await json(response); record("get_board_version", { toolCallId, boardId, version }); return { content: [{ type: "text", text: JSON.stringify(result) }] }; }
  catch (error) { return failure("get_board_version", toolCallId, error, { boardId, version }); }
});

// There is no undo_board or redo_board: undo and redo move the whole board's history, whoever made the
// change, so they belong to the person in the UI. An agent removes its own content with the remove tools.

server.registerTool("get_board_capture", {
  title: "See the browser canvas bitmap",
  description: "Get the latest PNG published automatically by the open board page from its actual canvas bitmap. Returns image pixels and provenance/version/hash and dimensions, not path geometry. If the browser has not published the current version yet, retry after it renders.",
  inputSchema: z.object({ boardId: z.string().min(1) })
}, async ({ boardId }) => {
  const toolCallId = randomUUID();
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/capture`, { cache: "no-store",
      headers: { "x-tool-call-id": toolCallId } });
    if (!response.ok) throw new Error(`Capture HTTP ${response.status}: ${await response.text()}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const version = Number(response.headers.get("x-board-version"));
    if (response.headers.get("x-capture-source") !== "browser-canvas" || sha256 !== response.headers.get("x-capture-sha256")) throw new Error("Capture provenance/hash mismatch");
    record("get_board_capture", { toolCallId, boardId, version, sha256, bytes: bytes.length, source: "browser-canvas", outcome: "ok" });
    const captureWidth = Number(response.headers.get("x-capture-width"));
    const captureHeight = Number(response.headers.get("x-capture-height"));
    return { content: [
      { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
      { type: "text", text: `Board capture: boardId=${boardId}; version=${version}; source=browser-canvas; sha256=${sha256}; size=${captureWidth}x${captureHeight}.` }
    ] };
  } catch (error) { return failure("get_board_capture", toolCallId, error, { boardId }); }
});

server.registerTool("get_board_svg", {
  title: "Get the board SVG",
  description: "Get a deterministic server-rendered SVG of the current board model. This is a vector representation, not the literal browser canvas bitmap.",
  inputSchema: z.object({ boardId: z.string().min(1) })
}, async ({ boardId }) => {
  const toolCallId = randomUUID();
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/svg`, { cache: "no-store", headers: { "x-tool-call-id": toolCallId } });
    if (!response.ok) throw new Error(`SVG HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const version = Number(response.headers.get("x-board-version"));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    record("get_board_svg", { toolCallId, boardId, version, sha256, bytes: bytes.length, source: "server-model", outcome: "ok" });
    return { content: [{ type: "resource", resource: { uri: `vcb://boards/${boardId}/svg`, mimeType: "image/svg+xml", blob: bytes.toString("base64") } }, { type: "text", text: `Board SVG: boardId=${boardId}; version=${version}; source=server-model; sha256=${sha256}.` }] };
  } catch (error) { return failure("get_board_svg", toolCallId, error, { boardId }); }
});

const boardPointSchema = z.tuple([z.number(), z.number()]).describe("[x, y] as JSON numbers in board coordinates; origin at top left, x right, y down. One unit equals one pixel of the canvas bitmap at native board size. Browser zoom does not change these values.");
const boardPointsSchema = z.array(boardPointSchema).min(2).max(512).describe("Ordered board points, for example [[10, 20], [100, 20]]. Use numbers without quotes; x is within 0..board width and y within 0..board height.");

server.registerTool("add_agent_paths", {
  title: "Add paths to the open board",
  description: "Add 1–4 new paths in your agent colour (each agent has its own, listed in agents in get_board_structure; the person draws in blue). Each path has points: [[x, y], ...] with JSON numbers, not quoted strings. Coordinates use the board's native canvas size: top-left origin, x right, y down; browser zoom does not change them. Use get_board_structure for width and height. Preserve all human paths. The open browser updates automatically.",
  inputSchema: z.object({
    boardId: z.string().min(1),
    paths: z.array(z.object({ points: boardPointsSchema })).min(1).max(4)
  })
}, async ({ boardId, paths }) => {
  const toolCallId = randomUUID();
  record("add_agent_paths-called", { toolCallId, boardId, paths });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/agent-paths`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, paths }) });
    const result = await json(response);
    record("add_agent_paths-result", { toolCallId, boardId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("add_agent_paths-result", toolCallId, error, { boardId }); }
});

server.registerTool("add_agent_groups", {
  title: "Add named semantic groups to the open board",
  description: "Add 1–4 named groups in your agent colour, each composed of 1–32 paths. Each path uses points: [[x, y], ...] with JSON numbers, not quoted strings, in the board's native canvas coordinates. The origin is top left; x goes right and y down. Use get_board_structure for width and height. Groups can be removed or replaced together; preserve all human paths.",
  inputSchema: z.object({
    boardId: z.string().min(1),
    groups: z.array(z.object({ name: z.string().min(1), paths: z.array(z.object({ points: boardPointsSchema })).min(1).max(32) })).min(1).max(4)
  })
}, async ({ boardId, groups }) => {
  const toolCallId = randomUUID();
  record("add_agent_groups-called", { toolCallId, boardId, groups });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/agent-groups`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, groups }) });
    const result = await json(response);
    record("add_agent_groups-result", { toolCallId, boardId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("add_agent_groups-result", toolCallId, error, { boardId }); }
});

server.registerTool("get_board_structure", {
  title: "Get named board structure",
  description: "Get the canonical versioned board model: dimensions, layers, agents, paths, semantic groups, rich elements and schema version. layers[0] is always the Calco (calco: true): the shared tracing layer under everything, holding only images, each owned by whoever put it there; its opacity (0–100) is the person's. Use it to save, inspect or edit theboard without requesting a rendered PNG. Each agent edits only its own layer (the one whose agentId is yours). lastHistoryAction is the person's latest undo, redo or version restore, with the objects it removed or brought back and the agents they belong to; if it removed your content, the person undid it: ask before adding it again.",
  inputSchema: z.object({ boardId: z.string().min(1) })
}, async ({ boardId }) => {
  const toolCallId = randomUUID();
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/structure`, { cache: "no-store", headers: { "x-tool-call-id": toolCallId } });
    const result = await json(response);
    record("get_board_structure", { toolCallId, boardId, version: result.version, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("get_board_structure", toolCallId, error, { boardId }); }
});

const richElementSchema = z.object({
  type: z.enum(["text", "rectangle", "ellipse", "line", "arrow"]),
  x: z.number().describe("Horizontal board coordinate as a JSON number; 0 is the left edge.").optional(),
  y: z.number().describe("Vertical board coordinate as a JSON number; 0 is the top edge.").optional(),
  width: z.number().positive().describe("Width in native board coordinate units.").optional(),
  height: z.number().positive().describe("Height in native board coordinate units.").optional(),
  text: z.string().optional(),
  fontSize: z.number().positive().optional(),
  points: boardPointsSchema.optional(),
  color: z.string().optional(), strokeWidth: z.number().positive().optional()
});

server.registerTool("add_elements", {
  title: "Add text and basic shapes",
  description: "Add agent-owned text, rectangles, ellipses, lines or arrows. For a line or arrow, use points: [[10, 20], [100, 20]] with JSON numbers, not quoted strings. For text, rectangles and ellipses, use numeric x/y; sizes use numeric width/height. Coordinates use the board's native canvas size with a top-left origin and do not change with browser zoom. Elements receive stable ids and render in the browser and SVG; human paths stay intact.",
  inputSchema: z.object({ boardId: z.string().min(1), elements: z.array(richElementSchema).min(1).max(16) })
}, async ({ boardId, elements }) => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, elements }) }); const result = await json(response); record("add_elements-result", { toolCallId, boardId, result, outcome: "ok" }); return { content: [{ type: "text", text: JSON.stringify(result) }] }; }
  catch (error) { return failure("add_elements-result", toolCallId, error, { boardId }); }
});

server.registerTool("move_elements", {
  title: "Move board elements",
  description: "Translate selected rich elements by a delta while preserving ids and author. Only elements in this agent's own layer, or this agent's own images in the Calco; another agent's are refused. Human elements require allowHuman=true.",
  inputSchema: z.object({ boardId: z.string().min(1), elementIds: z.array(z.string().min(1)).min(1).max(32), dx: z.number(), dy: z.number(), allowHuman: z.boolean().optional() })
}, async ({ boardId, elementIds, dx, dy, allowHuman }) => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/move-elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, elementIds, dx, dy, allowHuman }) }); const result = await json(response); record("move_elements-result", { toolCallId, boardId, result, outcome: "ok" }); return { content: [{ type: "text", text: JSON.stringify(result) }] }; }
  catch (error) { return failure("move_elements-result", toolCallId, error, { boardId, elementIds }); }
});

server.registerTool("update_elements", {
  title: "Resize or reposition board elements",
  description: "Change the box of images, rectangles and ellipses: x, y, width and height in board pixels (an image keeps whatever proportion you give it). Only elements in this agent's own layer, or this agent's own images in the Calco; another agent's are refused. Human elements require allowHuman=true.",
  inputSchema: z.object({ boardId: z.string().min(1), updates: z.array(z.object({ id: z.string().min(1), x: z.number().optional(), y: z.number().optional(), width: z.number().positive().optional(), height: z.number().positive().optional() })).min(1).max(32), allowHuman: z.boolean().optional() })
}, async ({ boardId, updates, allowHuman }) => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/update-elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, updates, allowHuman }) }); const result = await json(response); record("update_elements-result", { toolCallId, boardId, result, outcome: "ok" }); return { content: [{ type: "text", text: JSON.stringify(result) }] }; }
  catch (error) { return failure("update_elements-result", toolCallId, error, { boardId }); }
});

server.registerTool("remove_elements", {
  title: "Remove board elements",
  description: "Remove selected rich elements from this agent's own layer, or this agent's own images in the Calco; another agent's are refused. Human elements require allowHuman=true; paths are unaffected.",
  inputSchema: z.object({ boardId: z.string().min(1), elementIds: z.array(z.string().min(1)).min(1).max(32), allowHuman: z.boolean().optional() })
}, async ({ boardId, elementIds, allowHuman }) => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/remove-elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, elementIds, allowHuman }) }); const result = await json(response); record("remove_elements-result", { toolCallId, boardId, result, outcome: "ok" }); return { content: [{ type: "text", text: JSON.stringify(result) }] }; }
  catch (error) { return failure("remove_elements-result", toolCallId, error, { boardId, elementIds }); }
});

server.registerTool("move_paths", {
  title: "Move board paths",
  description: "Translate selected paths by a delta. Only paths in this agent's own layer; another agent's layer is refused. Human paths require an explicit allowHuman=true confirmation. Other paths are preserved.",
  inputSchema: z.object({ boardId: z.string().min(1), pathIds: z.array(z.string().min(1)).min(1).max(32), dx: z.number(), dy: z.number(), allowHuman: z.boolean().optional() })
}, async ({ boardId, pathIds, dx, dy, allowHuman }) => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/move-paths`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, pathIds, dx, dy, allowHuman }) }); const result = await json(response); record("move_paths-result", { toolCallId, boardId, result, outcome: "ok" }); return { content: [{ type: "text", text: JSON.stringify(result) }] }; }
  catch (error) { return failure("move_paths-result", toolCallId, error, { boardId, pathIds }); }
});

server.registerTool("set_layer_visibility", {
  title: "Show or hide a layer",
  description: "Show or hide one board layer (see layers in get_board_structure), for example to look at the board without another agent's proposal. Any layer can be shown or hidden; it is a shared view setting and does not create a version. An agent cannot rename, reorder, lock or delete layers, and it edits only its own layer.",
  inputSchema: z.object({ boardId: z.string().min(1), layerId: z.string().min(1), visible: z.boolean() })
}, async ({ boardId, layerId, visible }) => {
  const toolCallId = randomUUID();
  try { await ensureBoardServer(); const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/layers`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, op: "set", layerId, visible }) }); const result = await json(response); record("set_layer_visibility-result", { toolCallId, boardId, layerId, visible, outcome: "ok" }); return { content: [{ type: "text", text: JSON.stringify({ boardId: result.boardId, version: result.version, layerId, visible }) }] }; }
  catch (error) { return failure("set_layer_visibility-result", toolCallId, error, { boardId, layerId }); }
});

server.registerTool("remove_agent_groups", {
  title: "Remove named agent groups",
  description: "Remove selected semantic groups of this agent and all paths belonging to them; another agent's groups are refused. Human paths and other groups remain unchanged.",
  inputSchema: z.object({ boardId: z.string().min(1), groupIds: z.array(z.string().min(1)).min(1).max(16) })
}, async ({ boardId, groupIds }) => {
  const toolCallId = randomUUID();
  record("remove_agent_groups-called", { toolCallId, boardId, groupIds });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/remove-agent-groups`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, groupIds }) });
    const result = await json(response);
    record("remove_agent_groups-result", { toolCallId, boardId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("remove-agent-groups-result", toolCallId, error, { boardId, groupIds }); }
});

server.registerTool("remove_agent_paths", {
  title: "Remove agent paths",
  description: "Remove selected paths from this agent's own layer; another agent's paths are refused. Human paths are never removed. The open browser updates automatically.",
  inputSchema: z.object({ boardId: z.string().min(1), pathIds: z.array(z.string().min(1)).min(1).max(16) })
}, async ({ boardId, pathIds }) => {
  const toolCallId = randomUUID();
  record("remove_agent_paths-called", { toolCallId, boardId, pathIds });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/remove-agent-paths`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, pathIds }) });
    const result = await json(response);
    record("remove_agent_paths-result", { toolCallId, boardId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("remove_agent_paths-result", toolCallId, error, { boardId, pathIds }); }
});

server.registerTool("remove_human_paths", {
  title: "Remove human paths by explicit request",
  description: "Remove selected blue paths only after an explicit user confirmation. The first attempt is rejected while human content is protected; after the user confirms, retry with force=true. The operation is versioned and can be undone.",
  inputSchema: z.object({ boardId: z.string().min(1), pathIds: z.array(z.string().min(1)).min(1).max(16), force: z.boolean().optional() })
}, async ({ boardId, pathIds, force }) => {
  const toolCallId = randomUUID();
  record("remove_human_paths-called", { toolCallId, boardId, pathIds });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/remove-human-paths`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, pathIds, force: force === true }) });
    const result = await json(response);
    record("remove_human_paths-result", { toolCallId, boardId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("remove_human_paths-result", toolCallId, error, { boardId, pathIds }); }
});

server.registerTool("add_image_overlay", {
  title: "Add an image to the Calco (tracing layer)",
  description: "Put a PNG reference image in the Calco: the board's tracing layer, always under every other layer, shared by all agents. The image is an element you own (its id is returned as overlayId and elementId): you can move it with move_elements, resize it with update_elements and remove it with remove_elements or remove_image_overlay; other agents cannot touch it, and the person can edit it by hand. The Calco's opacity (layers[0].opacity, 0–100) is the person's: at 0 the Calco is not seen, even in captures. Your opacity (0–1) only sets it when the Calco has no images yet. Uses an explicit fit policy. Default native rejects images that do not fit without mutating the board and returns geometric options. Retry with contain (preserve all, margins) or cover (explicit crop); no silent distortion.",
  inputSchema: z.object({ boardId: z.string().min(1), source: z.enum(["current-capture", "stored-capture", "file"]), captureBoardId: z.string().min(1).optional(), captureVersion: z.number().int().min(0).optional(), filePath: z.string().min(1).optional(), opacity: z.number().min(0).max(1).optional(), fit: z.enum(["native", "contain", "cover"]).optional() })
}, async ({ boardId, source, captureBoardId, captureVersion, filePath, opacity, fit }) => {
  const toolCallId = randomUUID();
  record("add_image_overlay-called", { toolCallId, boardId, source, opacity });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/overlays`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId, source, captureBoardId, captureVersion, filePath, opacity, fit }) });
    const result = await json(response);
    record("add_image_overlay-result", { toolCallId, boardId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("add_image_overlay-result", toolCallId, error, { boardId }); }
});

server.registerTool("remove_image_overlay", {
  title: "Remove one of your Calco images",
  description: "Remove one of your images from the Calco by its id (overlayId), without touching anything else. An agent removes only the Calco images it added.",
  inputSchema: z.object({ boardId: z.string().min(1), overlayId: z.string().min(1) })
}, async ({ boardId, overlayId }) => {
  const toolCallId = randomUUID();
  record("remove_image_overlay-called", { toolCallId, boardId, overlayId });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/overlays/${encodeURIComponent(overlayId)}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent: agentIdentity(), toolCallId }) });
    const result = await json(response);
    record("remove_image_overlay-result", { toolCallId, boardId, overlayId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("remove_image_overlay-result", toolCallId, error, { boardId, overlayId }); }
});

server.registerTool("close_board", {
  title: "Close one board",
  description: "Close one board by ID while leaving the MCP server and other boards running. This invalidates the board URL and removes that board's in-memory state.",
  inputSchema: z.object({ boardId: z.string().min(1) })
}, async ({ boardId }) => {
  const toolCallId = randomUUID();
  record("close_board-called", { toolCallId, boardId });
  try {
    await ensureBoardServer();
    const response = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}`, {
      method: "DELETE",
      headers: { "x-tool-call-id": toolCallId }
    });
    const result = await json(response);
    record("close_board-result", { toolCallId, boardId, result, outcome: "ok" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) { return failure("close_board-result", toolCallId, error, { boardId }); }
});

void serveStdio(() => server);
