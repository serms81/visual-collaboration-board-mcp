// Server-rendered index of the loaded boards, served at /boards. Every value taken from a board is escaped,
// because titles come from text written by the person or the agent.
import { agentBreakdown } from "./layers.mjs";

const escape = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));

// The title is the largest text on the board (the topmost on a tie). One- or two-character texts,
// such as column numbers on a game board, are not titles.
export function boardTitle(board) {
  const texts = (board.elements ?? []).filter(element => element.type === "text" && typeof element.text === "string" && element.text.trim().length >= 3);
  if (!texts.length) return null;
  const [title] = texts.sort((a, b) => (b.fontSize ?? 18) - (a.fontSize ?? 18) || (a.y ?? 0) - (b.y ?? 0));
  return title.text.trim().replace(/\s+/g, " ").slice(0, 80);
}

export function boardSummary(board, modifiedAt) {
  const count = author => (board.paths ?? []).filter(path => path.author === author).length + (board.elements ?? []).filter(element => element.author === author).length;
  return {
    id: board.id, title: boardTitle(board), width: board.width, height: board.height, version: board.version,
    human: count("human"), agent: count("agent"), agents: agentBreakdown(board),
    images: (board.elements ?? []).filter(element => element.type === "image").length,
    overlays: (board.overlays ?? []).length,
    modifiedAt: modifiedAt ?? null,
  };
}

const date = value => value ? new Date(value).toLocaleString("es-ES", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

export function renderBoardIndex(summaries) {
  const sorted = [...summaries].sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0));
  const cards = sorted.map(board => {
    const title = board.title ?? "Sin título";
    const extras = [board.images ? `${board.images} imagen${board.images === 1 ? "" : "es"}` : "", board.overlays ? `${board.overlays} overlay${board.overlays === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
    // One total (paths plus elements); the agents are named, not counted.
    const total = board.human + board.agent;
    const agents = (board.agents ?? []).map(agent => `<span class="agent" title="${escape(agent.id)}" style="color:${escape(agent.color)}">${escape(agent.label)}</span>`).join(" · ");
    return `<li class="card" data-search="${escape(`${title} ${board.id} ${(board.agents ?? []).map(agent => `${agent.label} ${agent.id}`).join(" ")}`.toLowerCase())}"><a href="/boards/${encodeURIComponent(board.id)}">`
      + `<div class="thumb"><img src="/api/boards/${encodeURIComponent(board.id)}/svg" alt="" loading="lazy" decoding="async"></div>`
      + `<div class="body"><strong class="${board.title ? "" : "untitled"}" title="${escape(title)}">${escape(title)}</strong>`
      + `<span class="meta">${escape(board.id)} · ${board.width}×${board.height} · v${board.version}</span>`
      + `<span class="meta">${escape(date(board.modifiedAt))} · ${total} elemento${total === 1 ? "" : "s"}${agents ? ` · ${agents}` : ""}${extras ? ` · ${escape(extras)}` : ""}</span></div></a></li>`;
  }).join("");
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Boards · VCB</title>
<link rel="stylesheet" href="/tokens.css">
<style>*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text)}main{max-width:1400px;margin:0 auto;padding:var(--s4)}h1{font-size:var(--fs-xl);margin:0 0 var(--s1)}.intro{margin:0 0 var(--s3);color:var(--muted)}.bar{display:flex;gap:var(--s3);align-items:center;margin:0 0 var(--s4)}.bar input{flex:1;max-width:420px;padding:var(--pad-control);border:1px solid var(--control-line);border-radius:var(--r-sm);font:inherit;color:var(--text);background:var(--surface)}.bar input:focus{outline:2px solid var(--accent);outline-offset:-1px}.count{color:var(--muted)}.grid{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:var(--s3)}.card a{display:flex;flex-direction:column;height:100%;background:var(--surface);border:1px solid var(--border);border-radius:var(--r-md);overflow:hidden;color:inherit;text-decoration:none;transition:box-shadow .15s,border-color .15s}.card a:hover,.card a:focus{border-color:var(--accent);box-shadow:var(--shadow-sm);outline:none}.thumb{height:170px;background:var(--surface);border-bottom:1px solid var(--divider);display:flex;align-items:center;justify-content:center;overflow:hidden}.thumb img{width:100%;height:100%;object-fit:contain;display:block}.body{display:flex;flex-direction:column;gap:var(--s1);padding:var(--s3)}.body strong{font-size:var(--fs-md);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.untitled{color:var(--muted);font-weight:600;font-style:italic}.meta{font-size:var(--fs-sm);color:var(--muted)}.empty{color:var(--muted)}[hidden]{display:none!important}@media(prefers-reduced-motion:reduce){.card a{transition:none}}</style></head>
<body><main><h1>Boards</h1><p class="intro">Pizarras guardadas en este servidor, de la más reciente a la más antigua.</p>
<div class="bar"><input id="filter" type="search" placeholder="Filtrar por título o id" aria-label="Filtrar boards" autofocus><span class="count" id="count">${sorted.length} boards</span></div>
${sorted.length ? `<ul class="grid" id="grid">${cards}</ul>` : `<p class="empty">Todavía no hay boards. Pide a un agente que cree uno.</p>`}
<p class="empty" id="none" hidden>Ningún board coincide con el filtro.</p></main>
<script>const input=document.querySelector("#filter"),cards=[...document.querySelectorAll(".card")],count=document.querySelector("#count"),none=document.querySelector("#none");input?.addEventListener("input",()=>{const q=input.value.trim().toLowerCase();let shown=0;for(const card of cards){const hit=!q||card.dataset.search.includes(q);card.hidden=!hit;if(hit)shown++}count.textContent=q?shown+" de "+cards.length+" boards":cards.length+" boards";none.hidden=shown>0||!cards.length})</script></body></html>`;
}
