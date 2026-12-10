import { paintOrder } from "./layers.mjs";

function escape(value) { return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[char])); }

function imageSvg(element, assetUrl) {
  const href = escape(assetUrl(element.assetId)), attrs = `data-element-id="${escape(element.id)}" data-author="${escape(element.author)}"`;
  const crop = element.crop;
  // A cropped image is a nested viewport whose viewBox is the crop rectangle in natural pixels.
  if (crop && Number.isFinite(element.naturalWidth)) return `<svg ${attrs} x="${element.x}" y="${element.y}" width="${element.width}" height="${element.height}" viewBox="${crop.x} ${crop.y} ${crop.width} ${crop.height}" preserveAspectRatio="none"><image width="${element.naturalWidth}" height="${element.naturalHeight}" href="${href}"/></svg>`;
  return `<image ${attrs} x="${element.x}" y="${element.y}" width="${element.width}" height="${element.height}" preserveAspectRatio="none" href="${href}"/>`;
}

function elementSvg(element, assetUrl) {
  if (element.type === "image") return imageSvg(element, assetUrl);
  const color = escape(element.color ?? "#cf3b46"); const width = Number(element.strokeWidth ?? 2);
  const attrs = `data-element-id="${escape(element.id)}" data-author="${escape(element.author)}"`;
  if (element.type === "text") return `<text ${attrs} x="${element.x}" y="${element.y}" fill="${color}" font-size="${Number(element.fontSize ?? 18)}px">${escape(element.text ?? "")}</text>`;
  if (element.type === "rectangle") return `<rect ${attrs} x="${element.x}" y="${element.y}" width="${element.width}" height="${element.height}" fill="none" stroke="${color}" stroke-width="${width}"/>`;
  if (element.type === "ellipse") return `<ellipse ${attrs} cx="${element.x + element.width / 2}" cy="${element.y + element.height / 2}" rx="${element.width / 2}" ry="${element.height / 2}" fill="none" stroke="${color}" stroke-width="${width}"/>`;
  if (element.points?.length) return `<polyline ${attrs} points="${element.points.map(([x, y]) => `${x},${y}`).join(" ")}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
  return "";
}

function pathSvg(path) {
  return `<polyline data-path-id="${escape(path.id)}" data-author="${escape(path.author)}" points="${path.points.map(([x, y]) => `${x},${y}`).join(" ")}" fill="none" stroke="${escape(path.color)}" stroke-width="${path.width}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

const objectSvg = ({ kind, object }, assetUrl) => kind === "path" ? pathSvg(object) : elementSvg(object, assetUrl);

// Images are linked, not inlined, to keep the SVG small. Each layer is a <g>, bottom to top, marked as an
// Inkscape layer (name, and lock as sodipodi:insensitive) so editors show the same layers. Hidden layers stay
// in the file with display="none". A board without layers keeps the old flat order.
export function renderSvg(board, { assetUrl = assetId => `/api/assets/${assetId}` } = {}) {
  const parts = [`<rect width="${board.width}" height="${board.height}" fill="white"/>`];
  const overlaySvg = overlay => {
    if (!overlay.bytes?.length) return "";
    const draw = overlay.fit?.draw ?? { x: 0, y: 0, width: board.width, height: board.height };
    return `<image data-overlay-id="${escape(overlay.id)}" x="${draw.x}" y="${draw.y}" width="${draw.width}" height="${draw.height}" opacity="${overlay.opacity}" href="data:image/png;base64,${overlay.bytes.toString("base64")}"/>`;
  };
  // An overlay with a layer goes first inside that layer's group; one without (saved before layers had overlays)
  // stays under every layer.
  const layerIds = new Set((board.layers ?? []).map(layer => layer.id));
  for (const overlay of board.overlays ?? []) if (!layerIds.has(overlay.layerId)) parts.push(overlaySvg(overlay));
  if (board.layers?.length) {
    const ordered = paintOrder(board);
    for (const layer of board.layers) {
      const attrs = [`id="layer-${escape(layer.id)}"`, `data-layer-id="${escape(layer.id)}"`, `data-layer-name="${escape(layer.name)}"`, `inkscape:groupmode="layer"`, `inkscape:label="${escape(layer.name)}"`];
      if (layer.visible === false) attrs.push(`display="none"`);
      if (layer.locked) attrs.push(`sodipodi:insensitive="true"`);
      if (layer.agent) attrs.push(`data-layer-agent="true"`);
      const overlays = (board.overlays ?? []).filter(overlay => overlay.layerId === layer.id).map(overlaySvg).join("");
      parts.push(`<g ${attrs.join(" ")}>${overlays}${ordered.filter(item => item.object.layerId === layer.id).map(item => objectSvg(item, assetUrl)).join("")}</g>`);
    }
  } else {
    for (const item of [
      ...(board.elements ?? []).filter(element => element.type === "image").map(object => ({ kind: "element", object })),
      ...(board.elements ?? []).filter(element => element.type !== "image").map(object => ({ kind: "element", object })),
      ...(board.paths ?? []).map(object => ({ kind: "path", object })),
    ]) parts.push(objectSvg(item, assetUrl));
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" width="${board.width}" height="${board.height}" viewBox="0 0 ${board.width} ${board.height}">${parts.join("")}</svg>`;
}
