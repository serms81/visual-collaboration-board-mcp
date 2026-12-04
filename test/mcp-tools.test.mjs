import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

test("STDIO catalog exposes the complete VCB tool surface", async () => {
  const transport = new StdioClientTransport({ command: "node", args: ["bin/vcb-mcp.mjs"], env: { ...process.env, VCB_PORT: "4224", VCB_DATA_DIR: "/tmp/vcb-mcp-tools-test" } });
  const client = new Client({ name: "vcb-test", version: "1" });
  await client.connect(transport);
  const tools = await client.listTools();
  const names = new Set(tools.tools.map(tool => tool.name));
  for (const expected of ["create_board", "get_board_capture", "get_board_svg", "get_board_structure", "add_elements", "move_elements", "remove_elements", "get_board_history", "get_board_version", "add_image_overlay", "close_board", "set_layer_visibility"]) assert.equal(names.has(expected), true, `missing ${expected}`);
  for (const absent of ["undo_board", "redo_board"]) assert.equal(names.has(absent), false, `${absent} belongs to the person, not to agents`);
  assert.ok(tools.tools.length >= 20);
  await transport.close();
});

test("the agent identity is the MCP client plus the session, or VCB_AGENT_NAME as its name", async () => {
  const dataDir = `/tmp/vcb-mcp-identity-test-${process.pid}`;
  const run = async (clientName, extraEnv) => {
    const env = { ...process.env, VCB_PORT: "4226", VCB_DATA_DIR: dataDir, ...extraEnv };
    for (const key of ["CLAUDE_CODE_SESSION_ID", "CODEX_SESSION_ID", "CODEX_THREAD_ID", "VCB_AGENT_NAME"]) if (!(key in extraEnv)) delete env[key];
    const transport = new StdioClientTransport({ command: "node", args: ["bin/vcb-mcp.mjs"], env });
    const client = new Client({ name: clientName, version: "1" });
    await client.connect(transport);
    const created = JSON.parse((await client.callTool({ name: "create_board", arguments: {} })).content[0].text);
    const structure = JSON.parse((await client.callTool({ name: "get_board_structure", arguments: { boardId: created.boardId } })).content[0].text);
    await transport.close();
    return structure;
  };
  const claude = await run("claude-code", { CLAUDE_CODE_SESSION_ID: "1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809" });
  assert.deepEqual(claude.agents, [{ id: "claude-code:1a2b3c4d", label: "Claude Code · 1a2b3c4d", color: "#cf3b46" }]);
  assert.equal(claude.layers.at(-1).name, "Claude Code · 1a2b3c4d");
  const named = await run("claude-code", { CLAUDE_CODE_SESSION_ID: "1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809", VCB_AGENT_NAME: "vcb-dev" });
  assert.deepEqual(named.agents, [{ id: "claude-code:1a2b3c4d", label: "Claude Code · vcb-dev", color: "#cf3b46" }], "the name changes the label, not the id");
  const anonymous = await run("some-client", {});
  assert.match(anonymous.agents[0].id, /^some-client:[0-9a-f]{8}$/, "without a session variable the process gets its own id");
  rmSync(dataDir, { recursive: true, force: true });
});
