#!/usr/bin/env node
// Lists, and with --apply deletes, uploaded images that no saved board or version references.
import { parseArgs } from "node:util";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectGarbage } from "../src/assets-gc.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const usage = `Uso: vcb-assets-gc [--data-dir DIR] [--assets-dir DIR] [--grace-minutes N] [--apply]

Busca las imágenes subidas que ya no referencia ningún board ni ninguna versión guardada.
Sin --apply solo informa: no borra nada.

  --data-dir DIR       directorio de datos de VCB (por defecto VCB_DATA_DIR, o data/ del paquete)
  --assets-dir DIR     carpeta de imágenes (por defecto VCB_ASSETS_DIR, o assets/ del directorio de datos)
  --grace-minutes N    no toca imágenes más recientes que N minutos (por defecto 60)
  --apply              borra las huérfanas
  -h, --help           muestra esta ayuda

Si algún fichero de estado no se puede leer, no borra nada y sale con 1.`;

let values;
try {
  ({ values } = parseArgs({ options: { "data-dir": { type: "string" }, "assets-dir": { type: "string" }, "grace-minutes": { type: "string" }, apply: { type: "boolean" }, help: { type: "boolean", short: "h" } }, strict: true, allowPositionals: false }));
} catch (error) {
  process.stderr.write(`${error.message}\n\n${usage}\n`);
  process.exit(2);
}
if (values.help) { process.stdout.write(`${usage}\n`); process.exit(0); }
const grace = values["grace-minutes"] === undefined ? 60 : Number(values["grace-minutes"]);
if (!Number.isFinite(grace) || grace < 0) { process.stderr.write(`--grace-minutes debe ser un número >= 0\n\n${usage}\n`); process.exit(2); }

const dataDir = resolve(values["data-dir"] ?? process.env.VCB_DATA_DIR ?? join(here, "..", "data"));
const assetsDir = resolve(values["assets-dir"] ?? process.env.VCB_ASSETS_DIR ?? join(dataDir, "assets"));
const result = collectGarbage({ dataDir, assetsDir, apply: values.apply === true, graceMs: grace * 60_000 });

if (!result.ok) {
  process.stderr.write(`No se borra nada: no se pudieron leer ${result.unreadable.length} ficheros de estado:\n${result.unreadable.map(name => `  ${name}`).join("\n")}\n`);
  process.exit(1);
}
const mb = bytes => (bytes / 1_000_000).toFixed(2);
process.stdout.write(`Datos: ${dataDir}\nImágenes: ${assetsDir}\n`);
process.stdout.write(`${result.assets} imágenes, ${result.referenced} referenciadas, ${result.orphans.length} huérfanas (${mb(result.bytes)} MB), ${result.recent.length} recientes sin referencia que no se tocan\n`);
for (const orphan of result.orphans) process.stdout.write(`  ${values.apply ? "borrada" : "huérfana"} ${orphan.id} (${mb(orphan.bytes)} MB)\n`);
if (!values.apply && result.orphans.length) process.stdout.write("Sin --apply no se ha borrado nada.\n");
