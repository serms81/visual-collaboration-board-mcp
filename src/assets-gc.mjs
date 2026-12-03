// Finds and optionally deletes uploaded image assets that no board references any more.
// References are read from every saved board and every saved version, because undo and
// version recovery need the images of past versions too.
import { readdirSync, readFileSync, statSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";

const ASSET_ID = /^[0-9a-f]{64}$/;

function referencesIn(state) {
  return (state?.elements ?? []).filter(element => element?.type === "image" && ASSET_ID.test(element.assetId)).map(element => element.assetId);
}

export function collectReferences(dataDir) {
  const referenced = new Set();
  const unreadable = [];
  for (const folder of ["boards", "states"]) {
    const dir = join(dataDir, folder);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter(file => file.endsWith(".json"))) {
      try { for (const id of referencesIn(JSON.parse(readFileSync(join(dir, name), "utf8")))) referenced.add(id); }
      catch { unreadable.push(join(folder, name)); }
    }
  }
  return { referenced, unreadable };
}

export function collectGarbage({ dataDir, assetsDir = join(dataDir, "assets"), apply = false, graceMs = 60 * 60 * 1000, now = Date.now() }) {
  const { referenced, unreadable } = collectReferences(dataDir);
  // Without a complete view of what is referenced, deleting would be guessing.
  if (unreadable.length) return { ok: false, reason: "unreadable-state", unreadable, referenced: referenced.size, orphans: [], recent: [], deleted: [], bytes: 0 };
  const assets = existsSync(assetsDir) ? readdirSync(assetsDir).filter(name => ASSET_ID.test(name)) : [];
  const orphans = [], recent = [];
  for (const id of assets.filter(name => !referenced.has(name))) {
    const info = statSync(join(assetsDir, id));
    (now - info.mtimeMs < graceMs ? recent : orphans).push({ id, bytes: info.size });
  }
  const deleted = [];
  if (apply) for (const orphan of orphans) { unlinkSync(join(assetsDir, orphan.id)); deleted.push(orphan.id); }
  return { ok: true, assets: assets.length, referenced: referenced.size, orphans, recent, deleted, bytes: orphans.reduce((sum, orphan) => sum + orphan.bytes, 0) };
}
