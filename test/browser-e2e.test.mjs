import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";

const dataDir = mkdtempSync(join(tmpdir(), "vcb-browser-e2e-"));
process.env.VCB_PORT = "4230";
process.env.VCB_DATA_DIR = dataDir;
const { ensureBoardServer, closeBoardServer } = await import("../src/server.mjs");
await ensureBoardServer();
const base = "http://127.0.0.1:4230";
const json = async path => (await fetch(`${base}${path}`)).json();
const board = await (await fetch(`${base}/api/boards`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "browser-e2e", width: 900, height: 600 }) })).json();
const browser = await chromium.launch({ headless: true, executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });

test("human rich drawing has preview, active mode, movement and UI undo/redo", async () => {
  await page.goto(`${base}/boards/${board.boardId}`);
  await page.getByText("conectado").waitFor();
  await page.getByText("Board cargado").waitFor();
  // 900×600 does not fit this window, so it opens fitted; the coordinates below are at 100 %.
  await page.locator("#zoom-reset").click();
  const canvas = page.locator("canvas");
  const box = await canvas.boundingBox();
  assert.ok(box);
  assert.equal(await page.locator("#show-grid").isChecked(), true);
  assert.equal(await page.locator("#snap-grid").isChecked(), false);
  const gridVisible = await canvas.evaluate(node => node.toDataURL());
  await page.locator("#show-grid").uncheck();
  const gridHidden = await canvas.evaluate(node => node.toDataURL());
  assert.notEqual(gridVisible, gridHidden);
  assert.equal((await json(`/api/boards/${board.boardId}/state`)).version, 0);
  await page.locator("#show-grid").check();
  // Hiding and showing a layer is a shared view setting, not a version.
  const layerVisible = async () => (await json(`/api/boards/${board.boardId}/state`)).layers.find(layer => layer.id === "l-dibujo").visible;
  const eye = page.locator('#layer-list li[data-id="l-dibujo"] .layer-eye');
  assert.equal(await layerVisible(), true);
  await eye.click();
  await page.waitForFunction(async id => (await (await fetch(`/api/boards/${id}/state`)).json()).layers[0].visible === false, board.boardId);
  await page.locator('#layer-list li[data-id="l-dibujo"] .layer-eye').click();
  await page.waitForFunction(async id => (await (await fetch(`/api/boards/${id}/state`)).json()).layers[0].visible === true, board.boardId);
  assert.equal((await json(`/api/boards/${board.boardId}/state`)).version, 0);
  await page.locator('[data-create="rectangle"]').click();
  assert.equal(await page.locator('[data-create="rectangle"]').evaluate(node => node.classList.contains("active")), true);
  const start = { x: box.x + 120, y: box.y + 100 };
  await page.mouse.move(start.x, start.y); await page.mouse.down(); await page.mouse.move(start.x + 240, start.y + 150);
  await page.waitForTimeout(80);
  const preview = await canvas.evaluate(node => node.toDataURL());
  assert.notEqual(preview, await page.evaluate(() => { const c = document.querySelector("canvas"); const copy = c.cloneNode(); return copy.toDataURL(); }));
  const beforeCommit = await json(`/api/boards/${board.boardId}/state`);
  assert.equal(beforeCommit.version, 0);
  assert.equal(beforeCommit.elements.length, 0);
  await page.mouse.up();
  await page.waitForFunction(async id => (await fetch(`/api/boards/${id}/state`)).json().then(value => value.version === 1), board.boardId);
  let state = await json(`/api/boards/${board.boardId}/state`);
  assert.equal(state.elements[0].author, "human");
  assert.equal(state.elements[0].type, "rectangle");
  await page.locator("#select-mode").click();
  await page.mouse.move(start.x + 120, start.y + 75); await page.mouse.down(); await page.mouse.move(start.x + 170, start.y + 105); await page.mouse.up();
  await page.waitForFunction(async id => (await fetch(`/api/boards/${id}/state`)).json().then(value => value.version === 2), board.boardId);
  state = await json(`/api/boards/${board.boardId}/state`);
  assert.equal(state.elements[0].x, 170);
  await page.locator("#undo").click();
  await page.waitForFunction(async id => (await fetch(`/api/boards/${id}/state`)).json().then(value => value.version === 1), board.boardId);
  state = await json(`/api/boards/${board.boardId}/state`);
  assert.equal(state.elements[0].x, 120);
  await page.locator("#redo").click();
  await page.waitForFunction(async id => (await fetch(`/api/boards/${id}/state`)).json().then(value => value.version === 2), board.boardId);
  state = await json(`/api/boards/${board.boardId}/state`);
  assert.equal(state.elements[0].x, 170);
  await page.mouse.click(box.x + 220, box.y + 180);
  await page.locator("#delete").click();
  await page.locator("#delete-confirm").click();
  await page.waitForFunction(async id => (await fetch(`/api/boards/${id}/state`)).json().then(value => value.version === 3), board.boardId);
  state = await json(`/api/boards/${board.boardId}/state`);
  assert.equal(state.elements.length, 0);
  const createShape = async (type, startX, startY, endX, endY) => {
    await page.locator(`[data-create="${type}"]`).click();
    assert.equal(await page.locator(`[data-create="${type}"]`).evaluate(node => node.classList.contains("active")), true);
    await page.mouse.move(box.x + startX, box.y + startY); await page.mouse.down(); await page.mouse.move(box.x + endX, box.y + endY); await page.mouse.up();
    await page.waitForTimeout(80);
    return json(`/api/boards/${board.boardId}/state`);
  };
  state = await createShape("ellipse", 100, 350, 260, 470);
  assert.equal(state.elements.at(-1).type, "ellipse");
  state = await createShape("line", 300, 350, 500, 470);
  assert.equal(state.elements.at(-1).type, "line");
  state = await createShape("arrow", 550, 350, 750, 470);
  assert.equal(state.elements.at(-1).type, "arrow");
  await page.locator('[data-create="text"]').click();
  assert.equal(await page.locator('[data-create="text"]').evaluate(node => node.classList.contains("active")), true);
  await page.mouse.click(box.x + 700, box.y + 100);
  // The text is asked in the system's dialog, not with the browser's prompt(): the field has the focus.
  await page.locator("#ask-dialog.visible").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "ask-input");
  await page.keyboard.type("Texto humano");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(80);
  state = await json(`/api/boards/${board.boardId}/state`);
  assert.equal(state.elements.at(-1).type, "text");
  await page.locator("#snap-grid").check();
  await page.locator('[data-create="rectangle"]').click();
  await page.mouse.move(box.x + 73, box.y + 83); await page.mouse.down(); await page.mouse.move(box.x + 181, box.y + 167); await page.mouse.up();
  await page.waitForTimeout(80);
  state = await json(`/api/boards/${board.boardId}/state`);
  const snapped = state.elements.at(-1);
  assert.equal(snapped.x % 24, 0); assert.equal(snapped.y % 24, 0); assert.equal(snapped.width % 24, 0); assert.equal(snapped.height % 24, 0);
  const agentResponse = await fetch(`${base}/api/boards/${board.boardId}/elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "agent-grid-freedom", elements: [{ type: "rectangle", x: 73, y: 83, width: 108, height: 84 }] }) });
  assert.equal(agentResponse.status, 201);
  state = await json(`/api/boards/${board.boardId}/state`);
  const agentElement = state.elements.at(-1);
  assert.equal(agentElement.author, "agent"); assert.equal(agentElement.x, 73); assert.equal(agentElement.y, 83);
});

test("a board that does not fit opens fitted; one that fits opens at 100 %, and reconnecting keeps the chosen zoom", async () => {
  const create = async (width, height) => (await (await fetch(`${base}/api/boards`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "fit-on-open", width, height }) })).json()).boardId;
  const zoomOf = async () => Number((await page.locator("#zoom-label").textContent()).replace("%", ""));
  const big = await create(2400, 1600);
  await page.goto(`${base}/boards/${big}`);
  await page.getByText("Board cargado").waitFor();
  const fitted = await zoomOf();
  assert.ok(fitted < 100, `a 2400×1600 board opens fitted (${fitted} %)`);
  const frame = await page.locator(".board-frame").boundingBox(), canvasBox = await page.locator("canvas").boundingBox();
  assert.ok(canvasBox.width <= frame.width && canvasBox.height <= frame.height, "and the whole board is visible");
  await page.locator("#zoom-reset").click();
  assert.equal(await zoomOf(), 100);
  await page.evaluate(() => { events.close(); connectEvents(); });
  await page.waitForTimeout(800);
  assert.equal(await zoomOf(), 100, "a reconnection does not fit it again");
  const small = await create(320, 240);
  await page.goto(`${base}/boards/${small}`);
  await page.getByText("Board cargado").waitFor();
  assert.equal(await zoomOf(), 100, "a board that fits is not enlarged");
});

test("accessibility: a heading, named layer controls, 24 px targets, a safe delete dialog and F2 to rename", async () => {
  const { boardId } = await (await fetch(`${base}/api/boards`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "a11y", width: 640, height: 400 }) })).json();
  await fetch(`${base}/api/boards/${boardId}/elements`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "ui", toolCallId: "a11y-rect", elements: [{ type: "rectangle", x: 200, y: 150, width: 200, height: 100 }] }) });
  await page.goto(`${base}/boards/${boardId}`);
  await page.getByText("Board cargado").waitFor();
  assert.equal(await page.locator("h1").textContent(), boardId, "the board id is the page's h1");
  // The canvas reads its colours from tokens.css: the grid is the warm divider, not the old cool #e5ebf2.
  assert.deepEqual(await page.evaluate(() => { const c = canvasColors(); return [c.bg, c.grid, c.placeholder, c.selection]; }), ["#fff", "#e6e6e2", "#8a8a83", "#1d1d1b"]);
  for (const label of ["Capa «Dibujo» visible", "Capa «Dibujo» bloqueada", "Borrar capa «Dibujo»"]) assert.equal(await page.getByRole("button", { name: label }).count(), 1, `a layer button is named «${label}»`);
  const small = await page.evaluate(() => [...document.querySelectorAll("button, a[href], summary, input")].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && !(el.type === "checkbox" && el.closest("label")) && (r.width < 24 || r.height < 24); }).map(el => el.className || el.id || el.tagName));
  assert.deepEqual(small, [], "every visible target is at least 24×24 px (checkboxes count with their label)");
  await page.locator("#zoom-reset").click();
  await page.locator("#select-mode").click();
  const box = await page.locator("canvas").boundingBox();
  await page.mouse.click(box.x + 300, box.y + 200);
  await page.locator("#delete").focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.id), "delete-cancel", "the dialog opens on the safe choice");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "delete-confirm", "Tab stays inside the dialog");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#delete-dialog").evaluate(el => el.classList.contains("visible")), false, "Escape closes it");
  assert.equal(await page.evaluate(() => document.activeElement.id), "delete", "and focus goes back to what opened it");
  assert.equal((await (await fetch(`${base}/api/boards/${boardId}/state`)).json()).elements.length, 1, "nothing was deleted");
  // No browser dialog may open: prompt() and confirm() are replaced by the system's dialog.
  let nativeDialogs = 0;
  const countNative = dialog => { nativeDialogs++; void dialog.dismiss(); };
  page.on("dialog", countNative);
  await page.locator(".layer-name").first().focus();
  await page.keyboard.press("F2");
  assert.equal(await page.locator("#ask-input").inputValue(), "Dibujo", "the rename field starts with the current name");
  await page.locator("#ask-input").fill("Notas");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll(".layer-name")].some(b => b.textContent.startsWith("Notas")));
  assert.equal(await page.evaluate(() => document.activeElement.classList.contains("layer-name") || document.activeElement === document.body), true, "focus goes back to the list");
  // Deleting a layer asks first, on the safe choice; Escape keeps the layer.
  await page.locator("#add-layer").click();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".layer-list li").length === 2);
  await page.locator(".layer-delete").first().click();
  assert.equal(await page.evaluate(() => document.activeElement.id), "ask-cancel", "the delete-layer dialog opens on Cancelar");
  assert.equal(await page.locator("#ask-ok").getAttribute("class"), "danger-action");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".layer-list li").count(), 2, "Escape keeps the layer");
  await page.locator(".layer-delete").first().click();
  await page.locator("#ask-ok").click();
  await page.waitForFunction(() => document.querySelectorAll(".layer-list li").length === 1);
  page.off("dialog", countNative);
  assert.equal(nativeDialogs, 0, "no browser dialog opened");
});

test("an agent's layer and the Agentes list show only its session; the client is in the tooltip and the accessible name", async () => {
  const agent = { id: "claude-code:abcd1234", label: "Claude Code · abcd1234" };
  const { boardId } = await (await fetch(`${base}/api/boards`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent, toolCallId: "short", width: 640, height: 400 }) })).json();
  await fetch(`${base}/api/boards/${boardId}/agent-paths`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", agent, toolCallId: "short", paths: [{ points: [[10, 10], [100, 100]] }] }) });
  await page.goto(`${base}/boards/${boardId}`);
  await page.getByText("Board cargado").waitFor();
  // What is seen: the text without the visually hidden parts (.sr-only is read by screen readers, not shown).
  const seen = el => { const copy = el.cloneNode(true); copy.querySelectorAll(".sr-only").forEach(hidden => hidden.remove()); return copy.textContent.replace(/\s+/g, " ").trim(); };
  const name = page.locator(".agent-layer .layer-name");
  assert.equal(await name.evaluate(seen), "abcd1234 · 1", "the row shows the session, not the client");
  assert.match(await name.getAttribute("title"), /^Claude Code · abcd1234 — /, "the tooltip has the whole name");
  assert.equal(await page.getByRole("button", { name: /^Claude Code · abcd1234/ }).count(), 1, "a screen reader still hears the client");
  // An author's colour only reaches 4.5:1 on white, so hovering the name must not put it on a grey background.
  await name.hover();
  const hovered = await name.evaluate(el => {
    const rgb = value => value.match(/[\d.]+/g).map(Number);
    const lum = ([r, g, b]) => [r, g, b].map(c => c / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    let node = el, ground = "rgb(255, 255, 255)";
    while (node) { const bg = getComputedStyle(node).backgroundColor; if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") { ground = bg; break; } node = node.parentElement; }
    const [a, b] = [lum(rgb(getComputedStyle(el).color)), lum(rgb(ground))].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  });
  assert.ok(hovered >= 4.5, `the hovered agent name keeps 4.5:1 (${hovered.toFixed(2)})`);
  // The arrows give way to the name: hidden at rest, shown on hover or when the keyboard enters the row.
  const row = page.locator("li.agent-layer"), arrow = row.locator(".layer-down");
  await page.mouse.move(5, 5);
  assert.equal(await arrow.isVisible(), false, "the arrows are hidden at rest");
  assert.equal(await name.evaluate(el => el.scrollWidth <= el.clientWidth), true, "so the name fits whole");
  await row.hover();
  assert.equal(await arrow.isVisible(), true, "they show on hover");
  await page.mouse.move(5, 5);
  await row.locator(".layer-eye").focus();
  assert.equal(await arrow.isVisible(), true, "and when the keyboard enters the row");
  const listed = page.locator("#agent-count span").first();
  assert.equal(await listed.evaluate(seen), "abcd1234 (1)");
  assert.equal(await listed.getAttribute("title"), "Claude Code · abcd1234");
});

after(async () => { await browser.close(); await closeBoardServer(); rmSync(dataDir, { recursive: true, force: true }); });
