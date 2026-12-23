// Status page: a dark, media-server style page. Server-rendered; a small script refreshes the
// list in place every few seconds (the page still works, and still refreshes, without scripts).

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><defs><linearGradient id="hs-arc" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5eead4"/><stop offset="1" stop-color="#22a6f2"/></linearGradient></defs><circle cx="32" cy="32" r="25" fill="none" stroke="#5eead4" stroke-opacity=".18" stroke-width="7"/><circle cx="32" cy="32" r="25" fill="none" stroke="url(#hs-arc)" stroke-width="7" stroke-linecap="round" stroke-dasharray="104 157.1" transform="rotate(-90 32 32)"/><path d="M26.5 21.5 L44 32 L26.5 42.5 Z" fill="url(#hs-arc)" stroke="url(#hs-arc)" stroke-width="3" stroke-linejoin="round"/></svg>`;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mbps = (b) => (b == null ? null : `${(b / 1048576).toFixed(1)} MB/s`);
const gb = (b) => (b == null ? '' : b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.round(b / 1048576)} MB`);
function dur(sec) {
  if (sec == null || !isFinite(sec)) return null;
  const m = Math.max(1, Math.round(sec / 60));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** What kind of state a file line is in: ok (playable), lib (in the library), done (being imported), err, or wait. */
export function fileState(f) {
  if (f.placeholder) return 'ok';
  const n = f.note ?? '';
  if (/^error|could not|no placeholder/i.test(n)) return 'err';
  if (/^imported/i.test(n)) return 'lib';
  if (/import|downloaded/i.test(n)) return 'done';
  return 'wait';
}

const LABEL = { ok: 'Playable now', lib: 'In library', done: 'Finishing up', err: 'Problem', wait: 'Getting ready' };

function sentence(s) {
  const t = String(s ?? '').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}

function card(r) {
  if (r.progress == null) {
    return `<article class="card"><div class="head"><h2>${esc(r.title)}</h2></div><p class="note err">${esc(sentence(r.note))}</p></article>`;
  }
  const pct = Math.max(0, Math.min(100, Math.round(r.progress * 100)));
  const files = r.files ?? [];
  const anyOk = files.some((f) => f.placeholder);
  const facts = [
    `${pct}%`,
    r.size ? `${gb(r.size * r.progress)} of ${gb(r.size)}` : null,
    pct < 100 ? mbps(r.speed) ?? 'measuring speed' : null,
    pct < 100 && r.etaSec ? `done in ~${dur(r.etaSec)}` : null,
  ].filter(Boolean);
  const tags = [r.arr, r.quality].filter(Boolean).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
  const lines = files.map((f) => {
    const st = fileState(f);
    const extra = st === 'wait' && f.etaSec ? ` · playable in ~${dur(f.etaSec)}` : '';
    const detail = st === 'ok' ? (f.note === 'playable now' ? 'In your Downloading library' : sentence(f.note))
      : st === 'lib' ? 'Finished early and added to your library'
      : sentence(f.note) + extra;
    return `<li class="${st}"><span class="pill ${st}">${LABEL[st]}</span><span class="fname">${esc(f.name)}</span><span class="detail">${esc(detail)}</span></li>`;
  }).join('');
  return `<article class="card${anyOk ? ' live' : ''}">
  <div class="head"><h2>${esc(r.title)}</h2><div class="tags">${tags}</div></div>
  <div class="bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>
  <p class="facts">${facts.map(esc).join(' <i>·</i> ')}</p>
  ${lines ? `<ul class="files">${lines}</ul>` : ''}
</article>`;
}

/**
 * data: { rows, playable, updated: Date|null, staleName: {seen, want}|null, server: 'Jellyfin'|'Emby' }
 */
export function renderStatusPage({ rows = [], playable = 0, updated = null, staleName = null, server = 'Jellyfin' }) {
  const time = updated ? updated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : null;
  const downloading = rows.filter((r) => r.progress != null && r.progress < 1).length;
  const notice = staleName
    ? `<div class="notice">Jellyfin still shows the library as “${esc(staleName.seen)}” instead of “${esc(staleName.want)}”. Restarting Jellyfin fixes this.</div>`
    : '';
  const body = rows.length
    ? rows.map(card).join('\n')
    : `<div class="empty">${ICON_SVG}<h2>Nothing downloading</h2><p>Requests from Seerr, Radarr or Sonarr show up here, and in ${esc(server)}'s <b>Downloading</b> library as soon as they can be played.</p></div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<noscript><meta http-equiv="refresh" content="15"></noscript>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<title>${playable ? `(${playable}) ` : ''}Headstarr</title>
<style>
:root{--bg:#101010;--card:#1c1c1c;--card2:#242424;--line:#2e2e2e;--text:#e8e8e8;--dim:#9a9a9a;--accent:#22a6f2;--teal:#5eead4;--ok:#5eead4;--warn:#f0b44c;--err:#f2706a}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 "Noto Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:.7rem;padding:.75rem 1.25rem;background:rgba(16,16,16,.92);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
header svg{width:30px;height:30px;flex:none}
header h1{font-size:1.2rem;font-weight:600;margin:0;letter-spacing:.01em}
header .meta{margin-left:auto;color:var(--dim);font-size:.85rem;display:flex;gap:.5rem;flex-wrap:wrap;justify-content:flex-end}
.chip{background:var(--card2);border-radius:999px;padding:.15rem .65rem;white-space:nowrap}
.chip b{color:var(--text);font-weight:600}
main{max-width:860px;margin:0 auto;padding:1.25rem}
.card{background:var(--card);border-radius:10px;padding:1rem 1.15rem;margin:0 0 .9rem;border:1px solid transparent;transition:border-color .3s}
.card.live{border-color:rgba(94,234,212,.35)}
.head{display:flex;align-items:baseline;gap:.75rem;flex-wrap:wrap}
.head h2{font-size:1.08rem;font-weight:600;margin:0;flex:1 1 auto;min-width:0}
.tags{display:flex;gap:.35rem}
.tag{font-size:.72rem;text-transform:uppercase;letter-spacing:.05em;color:var(--dim);background:var(--card2);border-radius:4px;padding:.1rem .45rem}
.bar{height:6px;background:var(--card2);border-radius:3px;overflow:hidden;margin:.75rem 0 .45rem}
.bar span{display:block;height:100%;background:linear-gradient(90deg,var(--teal),var(--accent));border-radius:3px;transition:width .8s ease}
.facts{margin:0;color:var(--dim);font-size:.88rem}
.facts i{font-style:normal;opacity:.5;margin:0 .15rem}
.files{list-style:none;margin:.7rem 0 0;padding:0;border-top:1px solid var(--line)}
.files li{display:grid;grid-template-columns:auto 1fr;column-gap:.7rem;row-gap:.1rem;padding:.55rem 0;border-bottom:1px solid var(--line);align-items:center}
.files li:last-child{border-bottom:0}
.fname{font-size:.9rem;overflow-wrap:anywhere}
.detail{grid-column:2;color:var(--dim);font-size:.82rem}
.pill{grid-row:span 2;min-width:7.6em;text-align:center;font-size:.72rem;font-weight:600;border-radius:999px;padding:.2rem .6rem;white-space:nowrap;align-self:start;margin-top:.1rem}
.pill.ok{background:rgba(94,234,212,.15);color:var(--ok)}
.pill.lib{background:rgba(255,255,255,.07);color:#c8c8c8}
.pill.done{background:rgba(34,166,242,.15);color:var(--accent)}
.pill.wait{background:rgba(240,180,76,.13);color:var(--warn)}
.pill.err{background:rgba(242,112,106,.15);color:var(--err)}
.note.err{color:var(--err);margin:.4rem 0 0}
.notice{background:rgba(240,180,76,.1);border:1px solid rgba(240,180,76,.35);color:#f3d29a;border-radius:10px;padding:.7rem 1rem;margin:0 0 .9rem;font-size:.9rem}
.empty{text-align:center;color:var(--dim);padding:4rem 1rem}
.empty svg{width:72px;height:72px;opacity:.85}
.empty h2{color:var(--text);font-weight:600;font-size:1.15rem;margin:.9rem 0 .3rem}
.empty p{max-width:420px;margin:0 auto}
footer{max-width:860px;margin:0 auto;padding:0 1.25rem 2rem;color:#5e5e5e;font-size:.78rem}
@media (max-width:560px){header .meta .chip.when{display:none}main{padding:.8rem}.card{padding:.85rem}}
</style></head>
<body>
<header>${ICON_SVG}<h1>Headstarr</h1>
  <div class="meta" id="meta"><span class="chip"><b>${playable}</b> playable early</span><span class="chip"><b>${downloading}</b> downloading</span><span class="chip when">${time ? `Updated ${esc(time)}` : 'Starting…'}</span></div>
</header>
<main id="main">${notice}${body}</main>
<footer>Updates every few seconds. Items marked <b>Playable now</b> are in ${esc(server)}'s Downloading library.</footer>
<script>
(function () {
  async function refresh() {
    try {
      const r = await fetch(location.pathname, { cache: 'no-store', credentials: 'same-origin' });
      if (!r.ok) return;
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      for (const id of ['main', 'meta']) {
        const now = document.getElementById(id), next = doc.getElementById(id);
        if (now && next && now.innerHTML !== next.innerHTML) now.innerHTML = next.innerHTML;
      }
      if (doc.title && doc.title !== document.title) document.title = doc.title;
    } catch (e) { /* offline for a moment; try again next time */ }
  }
  setInterval(refresh, 5000);
})();
</script>
</body></html>`;
}
