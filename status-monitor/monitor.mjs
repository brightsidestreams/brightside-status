/**
 * status-monitor/monitor.mjs: THE INDEPENDENT STATUS MONITOR (9 Dec 2026).
 *
 * A server cannot report its own outage. This runs OUTSIDE it, on GitHub Actions every 5 minutes
 * (.github/workflows/status-monitor.yml), with no secret at all: it reads only public addresses.
 *
 *   1. our main pages, from outside: the home page and /studio (Studio), /api/health?ready=1 (Studio: the database,
 *      the bucket and the studio state answer), the editor's own host (Editor);
 *   2. our server's own public view, /status.json: what only the server can check from inside (LiveKit, R2, the
 *      export queue, the relay, email, transcription) is taken from there;
 *      · when /status.json cannot be read AND the API is down, those parts are DOWN (they all go through the API);
 *      · when /status.json cannot be read but the API answers (the page is switched off, STATUS_ON=0), or the server's
 *        view is older than STALE_MS, those parts are not recorded at all this round: never a guess;
 *   3. the round goes into the same book our server keeps (statusBook.mjs), history.json, carried from the last run;
 *   4. out come history.json, status.json (statusBook publicView) and index.html (static/status.html, as it is):
 *      the GitHub Pages site. No host, no error, no latency in any of them.
 *
 * Usage: node status-monitor/monitor.mjs <dir>   (reads <dir>/history.json when there is one, writes all three)
 * Env (not secrets): STATUS_BASE (default https://brightsidestreams.com), STATUS_EDITOR (default the Railway editor).
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpCheck, apiCheck, worse, COMPONENT_IDS, DEFAULT_EDITOR } from '../statusChecks.mjs';
import { readBook, record, publicView } from '../statusBook.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STALE_MS = 20 * 60_000;
export const FROM_SERVER = Object.freeze(['live', 'uploads', 'exports', 'streaming', 'email']);
const STATE = new Set(['up', 'degraded', 'down']);

/** The server's own view, /status.json → { <component>: state } | null when it could not be read or is stale. */
export async function serverView({ base, fetchImpl = fetch, now = () => Date.now(), timeoutMs = 10_000 } = {}) {
  let h;
  try {
    const ctl = new AbortController();
    h = setTimeout(() => ctl.abort(), timeoutMs); h.unref?.();
    const r = await fetchImpl(`${base}/status.json`, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!r || r.status !== 200) return null;
    const j = await r.json();
    const at = Date.parse(j && j.updated);
    if (!at || now() - at > STALE_MS) return null;
    const out = {};
    for (const c of Array.isArray(j.components) ? j.components : []) if (c && COMPONENT_IDS.includes(c.id) && STATE.has(c.state)) out[c.id] = c.state;
    return out;
  } catch (e) { return null; } finally { clearTimeout(h); }
}

/**
 * One round from outside. → { at, components: { <id>: state } } (a part left out is not recorded this round)
 */
export async function probe({ base = 'https://brightsidestreams.com', editor = DEFAULT_EDITOR, fetchImpl = fetch, now = () => Date.now() } = {}) {
  const at = now();
  const site = String(base).replace(/\/+$/, '');
  const [home, studio, api, ed, view] = await Promise.all([
    httpCheck({ url: `${site}/`, fetchImpl, timeoutMs: 10_000, now }),
    httpCheck({ url: `${site}/studio`, fetchImpl, timeoutMs: 10_000, now }),
    apiCheck({ base: site, fetchImpl, timeoutMs: 10_000, now }),
    httpCheck({ url: String(editor).replace(/\/+$/, ''), fetchImpl, timeoutMs: 10_000, now }),
    serverView({ base: site, fetchImpl, now }),
  ]);
  const components = {};
  components.studio = [home, studio, api].reduce((s, c) => worse(s, c.state), 'skip');
  components.editor = worse(ed.state, view && view.editor ? view.editor : 'skip');
  for (const c of FROM_SERVER) {
    if (view && view[c]) components[c] = view[c];
    else if (!view && api.state === 'down') components[c] = 'down';
  }
  for (const k of Object.keys(components)) if (!STATE.has(components[k])) delete components[k];
  return { at, components };
}

/** Read the last history, add a round, write history.json, status.json and index.html. → the new book */
export async function main(dir, { env = process.env, fetchImpl = fetch, now = () => Date.now(), page = path.join(HERE, '..', 'static', 'status.html') } = {}) {
  mkdirSync(dir, { recursive: true });
  const hist = path.join(dir, 'history.json');
  const book0 = existsSync(hist) ? readBook(readFileSync(hist, 'utf8')) : readBook(null);
  const round = await probe({ base: env.STATUS_BASE || undefined, editor: env.STATUS_EDITOR || undefined, fetchImpl, now });
  const book = record(book0, round);
  writeFileSync(hist, JSON.stringify(book));
  writeFileSync(path.join(dir, 'status.json'), JSON.stringify(publicView(book, now())));
  writeFileSync(path.join(dir, 'index.html'), readFileSync(page));
  writeFileSync(path.join(dir, '.nojekyll'), '');
  return { book, round };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] || 'site';
  main(dir).then(({ round }) => {
    console.log(`status monitor: ${Object.entries(round.components).map(([k, v]) => `${k} ${v}`).join(', ') || 'nothing recorded'}`);
  }, (e) => { console.error('status monitor broke:', e && e.message); process.exit(1); });
}
