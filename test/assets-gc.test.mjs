import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectGarbage } from "../src/assets-gc.mjs";
import { renderPng } from "../src/png.mjs";

const id = char => char.repeat(64);
const [A, B, C, D] = ["a", "b", "c", "d"].map(id);
const cli = new URL("../bin/vcb-assets-gc.mjs", import.meta.url).pathname;

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "vcb-gc-"));
  for (const folder of ["boards", "states", "assets"]) mkdirSync(join(dataDir, folder));
  const image = assetId => ({ id: `e-${assetId[0]}`, type: "image", x: 0, y: 0, width: 10, height: 10, assetId, author: "human" });
  // A is in the current board, B only in a past version (undo needs it), C and D in nothing.
  writeFileSync(join(dataDir, "boards", "board-1.json"), JSON.stringify({ id: "board-1", elements: [image(A), { id: "e-9", type: "rectangle" }] }));
  writeFileSync(join(dataDir, "states", "board-1-v1.json"), JSON.stringify({ id: "board-1", elements: [image(B)] }));
  for (const asset of [A, B, C, D]) writeFileSync(join(dataDir, "assets", asset), "x".repeat(10));
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const asset of [A, B, C]) utimesSync(join(dataDir, "assets", asset), old, old);
  return dataDir;
}

test("orphan images are found from boards and every saved version, and only old orphans are deleted", () => {
  const dataDir = fixture();
  const dry = collectGarbage({ dataDir });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.orphans.map(orphan => orphan.id), [C], "B is kept because a past version uses it");
  assert.deepEqual(dry.recent.map(orphan => orphan.id), [D], "a fresh unreferenced image is within the grace period");
  assert.deepEqual(dry.deleted, []);
  assert.equal(readdirSync(join(dataDir, "assets")).length, 4, "a dry run deletes nothing");

  const applied = collectGarbage({ dataDir, apply: true });
  assert.deepEqual(applied.deleted, [C]);
  assert.deepEqual(readdirSync(join(dataDir, "assets")).sort(), [A, B, D].sort());
  rmSync(dataDir, { recursive: true, force: true });
});

test("an unreadable state file stops the collection without deleting anything", () => {
  const dataDir = fixture();
  writeFileSync(join(dataDir, "states", "board-1-v2.json"), "{ not json");
  const result = collectGarbage({ dataDir, apply: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.unreadable, ["states/board-1-v2.json"]);
  assert.equal(readdirSync(join(dataDir, "assets")).length, 4);
  rmSync(dataDir, { recursive: true, force: true });
});

test("the CLI reports by default, deletes only with --apply and rejects unknown options", () => {
  const dataDir = fixture();
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, VCB_DATA_DIR: dataDir } });
  assert.equal(run("--help").status, 0);
  const unknown = run("--bogus");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Uso: vcb-assets-gc/);
  const dry = run();
  assert.equal(dry.status, 0);
  assert.match(dry.stdout, /1 huérfanas/);
  assert.equal(existsSync(join(dataDir, "assets", C)), true);
  assert.equal(run("--apply").status, 0);
  assert.equal(existsSync(join(dataDir, "assets", C)), false);
  writeFileSync(join(dataDir, "states", "board-1-v2.json"), "{ not json");
  assert.equal(run("--apply").status, 1);
  rmSync(dataDir, { recursive: true, force: true });
});

test("VCB_ASSETS_DIR relocates uploads and a rejected upload leaves no file", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "vcb-assets-data-"));
  const assetsDir = mkdtempSync(join(tmpdir(), "vcb-assets-dir-"));
  const png = renderPng({ width: 20, height: 20, paths: [], elements: [], overlays: [] }).toString("base64");
  const script = `
    const { ensureBoardServer, closeBoardServer } = await import(${JSON.stringify(new URL("../src/server.mjs", import.meta.url).href)});
    await ensureBoardServer();
    const base = "http://127.0.0.1:4229";
    const board = await (await fetch(base + "/api/boards", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: "mcp", toolCallId: "t", width: 640, height: 400 }) })).json();
    const upload = q => fetch(base + "/api/boards/" + board.boardId + "/images?" + new URLSearchParams({ origin: "ui", toolCallId: "u", naturalWidth: 20, naturalHeight: 20, ...q }), { method: "POST", headers: { "content-type": "image/png" }, body: Buffer.from(${JSON.stringify(png)}, "base64") });
    const rejected = await upload({ x: 600, y: 0, width: 100, height: 100 });
    const accepted = await upload({ x: 0, y: 0, width: 100, height: 100 });
    console.log(JSON.stringify({ rejected: rejected.status, accepted: accepted.status }));
    await closeBoardServer();`;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, VCB_PORT: "4229", VCB_DATA_DIR: dataDir, VCB_ASSETS_DIR: assetsDir }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)), { rejected: 400, accepted: 201 });
  assert.equal(readdirSync(assetsDir).length, 1, "only the accepted upload is stored, in VCB_ASSETS_DIR");
  assert.equal(existsSync(join(dataDir, "assets")), false, "nothing is written to the default assets folder");
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(assetsDir, { recursive: true, force: true });
});
