import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dataDir = mkdtempSync(join(tmpdir(), "vcb-test-"));
process.env.VCB_PORT = "4221";
process.env.VCB_DATA_DIR = dataDir;
const { ensureBoardServer, closeBoardServer } = await import("../src/server.mjs");
await ensureBoardServer();
const base = "http://127.0.0.1:4221";
const request = async (path, options = {}) => {
  const response = await fetch(`${base}${path}`, options);
  const value = options.expectText ? await response.text() : await response.json();
  assert.equal(response.ok, true, `${path}: ${JSON.stringify(value)}`);
  return value;
};
const post = (path, body) => request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("rich editing, canonical structure, SVG and version recovery", async () => {
  const created = await post("/api/boards", { origin: "mcp", toolCallId: "test-create", width: 900, height: 600 });
  const id = created.boardId;
  const added = await post(`/api/boards/${id}/elements`, { origin: "mcp", toolCallId: "test-add", elements: [
    { type: "text", x: 30, y: 40, text: "Test", fontSize: 22 },
    { type: "rectangle", x: 60, y: 80, width: 260, height: 150, strokeWidth: 3 },
    { type: "ellipse", x: 360, y: 80, width: 180, height: 120, strokeWidth: 4 },
    { type: "arrow", points: [[80, 300], [220, 330]], strokeWidth: 5 }
  ] });
  assert.equal(added.version, 1);
  const structure = await request(`/api/boards/${id}/structure`);
  assert.equal(structure.format, "vcb-board-structure");
  assert.equal(structure.schemaVersion, 1);
  assert.equal(structure.elements[1].width, 260);
  assert.equal(structure.elements[1].strokeWidth, 3);
  const humanElement = await post(`/api/boards/${id}/elements`, { origin: "ui", toolCallId: "test-human-element", elements: [{ type: "rectangle", x: 700, y: 400, width: 80, height: 60 }] });
  assert.equal(humanElement.added[0].author, "human");
  const svg = await request(`/api/boards/${id}/svg`, { expectText: true });
  assert.match(svg, /data-element-id="e-2"/);
  assert.match(svg, /<text/);
  // The agent's layer starts locked for the person; unlocking it (not a version) lets the UI move its content.
  const lockedMove = await fetch(`${base}/api/boards/${id}/move-elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "ui", toolCallId: "test-locked-move", elementIds: ["e-2"], dx: 10, dy: 5 }) });
  assert.equal(lockedMove.status, 400);
  await post(`/api/boards/${id}/layers`, { origin: "ui", toolCallId: "test-unlock", op: "set", layerId: "l-agente", locked: false });
  const moved = await post(`/api/boards/${id}/move-elements`, { origin: "ui", toolCallId: "test-move", elementIds: ["e-2"], dx: 10, dy: 5 });
  assert.equal(moved.version, 3);
  const removed = await post(`/api/boards/${id}/remove-elements`, { origin: "ui", toolCallId: "test-remove", elementIds: ["e-3"] });
  assert.equal(removed.version, 4);
  const undone = await post(`/api/boards/${id}/undo`, { origin: "ui", toolCallId: "test-undo" });
  assert.equal(undone.version, 3);
  assert.equal(undone.canRedo, true);
  const redone = await post(`/api/boards/${id}/redo`, { origin: "ui", toolCallId: "test-redo" });
  assert.equal(redone.version, 4);
  assert.equal(redone.canUndo, true);
  await post(`/api/boards/${id}/undo`, { origin: "ui", toolCallId: "test-branch-undo" });
  await post(`/api/boards/${id}/elements`, { origin: "mcp", toolCallId: "test-branch-add", elements: [{ type: "text", x: 500, y: 500, text: "branch" }] });
  const noRedo = await fetch(`${base}/api/boards/${id}/redo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "ui", toolCallId: "test-no-redo" }) });
  assert.equal(noRedo.status, 409);
  const restored = await post(`/api/boards/${id}/restore-version`, { origin: "ui", toolCallId: "test-restore", version: 1 });
  assert.equal(restored.restoredVersion, 1);
  // The branch edit after the undo is version 5, not a second version 4 (4 was the undone one), so this is 6.
  assert.equal(restored.version, 6);
  const recovered = await request(`/api/boards/${id}/state`);
  assert.equal(recovered.elements.length, 4);
  assert.equal(recovered.elements.find(element => element.id === "e-2").x, 60);
});

test("served UI exposes collaboration controls and canvas capture route", async () => {
  const created = await post("/api/boards", { origin: "mcp", toolCallId: "test-ui", width: 640, height: 400 });
  const html = await request(`/boards/${created.boardId}`, { expectText: true });
  for (const marker of ["zoom-in", "select-mode", "data-create", "addHumanElement", "layer-list", "add-layer", "orderedObjects", "Traer al frente", "Mover a capa", "show-grid", "snap-grid", "Mostrar cuadrícula", "Cuadrícula «pegajosa»", "undo", "redo", "Deshaciendo", "historyCursor", "canvas-capture", "connection-alert", "connectionFailure", "Conexión perdida", "No cierres la pestaña", "delete-dialog", "delete-confirm", "delete-cancel", "add-image", "image-file", "uploadImage", "zoom-fit", "fitZoom", "image-menu", "contextmenu", "update-elements", "handleAt", "resizeRect", "Cubrir el board", "Restaurar proporción"]) assert.match(html, new RegExp(marker.replace("-", "\\-")));
  // Showing or hiding each author is the eye of its layer; the old per-author filter is gone.
  for (const gone of ["show-human", "show-agent", ">Autor<", ">Ajuste<"]) assert.equal(html.includes(gone), false, `${gone} should be gone`);
});

test("the board page and the index take every colour, radius, size and shadow from /tokens.css", async () => {
  const created = await post("/api/boards", { origin: "mcp", toolCallId: "test-tokens", width: 640, height: 400 });
  const page = await request(`/boards/${created.boardId}`, { expectText: true });
  const index = await request("/boards", { expectText: true });
  const tokens = await fetch(`${base}/tokens.css`);
  assert.equal(tokens.status, 200);
  assert.match(tokens.headers.get("content-type"), /^text\/css/);
  assert.match(await tokens.text(), /:root\s*\{[\s\S]*--accent:[\s\S]*--r-sm:[\s\S]*--fs-sm:/, "the tokens file declares the tokens");
  const css = html => [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(match => match[1]).join("");
  // Contrast of the tokens against white, by the WCAG 2.2 AA minimums: 4.5:1 for text, 3:1 for a control's outline.
  const palette = Object.fromEntries([...(await (await fetch(`${base}/tokens.css`)).text()).matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map(match => [match[1], match[2]]));
  const luminance = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  // Against both backgrounds a token sits on: white surfaces and the grey page background (the index filter field).
  for (const [token, minimum] of [["text", 4.5], ["muted", 4.5], ["danger", 4.5], ["control-line", 3]]) {
    assert.ok(palette[token], `--${token} is a six-digit colour in tokens.css`);
    for (const [ground, hex] of [["white", "#ffffff"], ["--bg", palette.bg]]) assert.ok(contrast(palette[token], hex) >= minimum, `--${token} reaches ${minimum}:1 on ${ground} (${contrast(palette[token], hex).toFixed(2)})`);
  }
  // The neutral scale shares one hue and stays nearly grey: only the lightness changes.
  const hsl = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255); const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min; if (!d) return { h: null, s: 0 }; const s = d / (1 - Math.abs(2 * l - 1)); const h = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4); return { h: (h + 360) % 360, s }; };
  for (const token of ["bg", "accent-soft", "divider", "border", "subtle", "control-line", "muted", "text", "accent"]) {
    const { h, s } = hsl(palette[token]);
    assert.ok(s < 0.1, `--${token} stays nearly grey (saturation ${(s * 100).toFixed(1)} %)`);
    assert.ok(h === null || Math.abs(h - 60) <= 6, `--${token} shares the warm 60° hue of the neutral scale (${h?.toFixed(0)}°)`);
  }
  // The canvas is painted by JavaScript, outside the CSS: its interface colours come from tokens.css too. The only
  // colours written in the script are the author ones (mirrored from layers.mjs) and the diagnostic test mark.
  const script = [...page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]).join("\n");
  const constants = script.match(/const AUTHOR=\{[^}]*\},DIAGNOSTIC=\{[^}]*\};/)?.[0] ?? "";
  assert.ok(constants, "the page script declares its AUTHOR and DIAGNOSTIC colours in one place");
  assert.deepEqual(script.replace(constants, "").match(/#[0-9a-fA-F]{3,8}(?![\w-])/g) ?? [], [], "page script: no colour outside the tokens and the author constants");
  const { HUMAN_COLOR } = await import("../src/layers.mjs");
  assert.match(constants, new RegExp(`human:"${HUMAN_COLOR}"`), "the page's human colour is the server's");
  for (const token of ["canvas-bg", "canvas-grid", "canvas-placeholder"]) assert.match(await (await fetch(`${base}/tokens.css`)).text(), new RegExp(`--${token}:`), `--${token} is a token`);
  for (const [name, html] of [["page", page], ["index", index]]) {
    assert.doesNotMatch(css(html), /(?<![-\w])color:var\(--subtle\)/, `${name}: --subtle (2.5:1) is never a text colour`);
    assert.match(html, /<link rel="stylesheet" href="\/tokens\.css">/, `${name} loads the shared tokens`);
    const rules = css(html);
    assert.doesNotMatch(rules, /--[a-z-]+\s*:/, `${name}: declares no tokens of its own`);
    assert.deepEqual(rules.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], [], `${name}: no colour outside the tokens`);
    // Also spacing, and values that mix a token with a hand-written number ("var(--s2) 10px"): 0 and auto are fine.
    const handWritten = value => value.replace(/var\([^()]*(?:\([^()]*\)[^()]*)*\)/g, " ").match(/(?<![\w.-])-?\d*\.?\d+(?:px|rem|em|%)/g)?.filter(n => parseFloat(n) !== 0) ?? [];
    for (const property of ["border-radius", "font-size", "box-shadow", "gap", "padding", "margin", "inset"]) {
      const literals = [...rules.matchAll(new RegExp(`(?<![-\\w])${property}:([^;}]+)`, "g"))].map(match => match[1]).filter(value => handWritten(value).length);
      assert.deepEqual(literals, [], `${name}: no literal ${property} outside the tokens`);
    }
  }
});

test("/boards is a navigable index with escaped titles, and / redirects to it", async () => {
  const titled = await post("/api/boards", { origin: "mcp", toolCallId: "index-titled", width: 800, height: 500 });
  await post(`/api/boards/${titled.boardId}/elements`, { origin: "mcp", toolCallId: "index-title", elements: [{ type: "text", x: 10, y: 20, text: "1" }, { type: "text", x: 10, y: 400, text: "nota al pie" }, { type: "text", x: 10, y: 60, fontSize: 28, text: "Plano <script>alert(1)</script> & más" }] });
  const untitled = await post("/api/boards", { origin: "mcp", toolCallId: "index-untitled", width: 640, height: 400 });

  const html = await request("/boards", { expectText: true });
  for (const id of [titled.boardId, untitled.boardId]) {
    assert.match(html, new RegExp(`href="/boards/${id}"`), `${id} links to its board`);
    assert.match(html, new RegExp(`src="/api/boards/${id}/svg"`), `${id} has a thumbnail`);
  }
  assert.match(html, /<strong class="" title="Plano &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; más">Plano &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; más<\/strong>/, "the title is the largest text, escaped (also in its tooltip), not a short label or a later note");
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/, "no raw markup from board content");
  assert.match(html, /Sin título/);
  assert.match(html, /800×500 · v1/);

  const root = await fetch(`${base}/`, { redirect: "manual" });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/boards");
  assert.equal((await fetch(`${base}/boards/`)).status, 200, "a trailing slash also serves the index");
  assert.match(await request(`/boards/${titled.boardId}`, { expectText: true }), /href="\/boards">← Boards/);
});

after(async () => { await closeBoardServer(); rmSync(dataDir, { recursive: true, force: true }); });
