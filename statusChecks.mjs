/**
 * statusChecks.mjs: THE STATUS PAGE'S CHECKS (9 Dec 2026, Charles approved: "a public status page, also on my Founder
 * dashboard; no new paid infrastructure").
 *
 * Each check asks one real thing and answers { state, ms, note }:
 *   state  'up' | 'degraded' | 'down', or 'skip' when the thing is not set up on this server (never counted against
 *          uptime, never drawn as an outage);
 *   ms     how long it took (the timeout when it ran out);
 *   note   OUR words for the founder card ("timed out after 8 s", "HTTP 503"). Never a raw error, never a key, never a
 *          host. The public page never sees a note at all (statusBook.mjs publicView).
 *
 * THE CHECKS (CHECKS below), and the component each feeds (COMPONENT_OF):
 *   studio      the studio page loads (GET <base>/studio)                            -> Studio
 *   api         the API's own health with the database and bucket (/api/health?ready=1) -> Studio
 *   editor      the editor's own host answers (EDITOR2_URL, else the Railway editor)  -> Editor
 *   transcribe  the transcription provider answers (GET <TRANSCRIBE_URL>/models)       -> Editor
 *   livekit     a join token can be minted here AND LiveKit's room list answers        -> Live
 *   storage     a small file is written to R2 and read back the same                   -> Recording uploads
 *   queue       the render/export queue is moving (work waiting means work running)   -> Exports
 *   relay       the multistream relay's TCP door opens (RELAY_PUBLIC_HOST)              -> Streaming
 *   email       the email provider answers (any HTTP answer from Resend's API)         -> Email
 *
 * Every check has its own timeout (TIMEOUT_MS, 8 s) and a slow mark (SLOW_MS, 3 s): slower than that is 'degraded'.
 * A check that throws is 'down' with a plain note. Nothing here sends a key anywhere it is not already sent: the
 * transcription check sends the same bearer key our transcription calls send, to the same provider; the email check
 * sends NO key (any answer from the API proves it is reachable).
 *
 * Kill switch: STATUS_ON=0 (statusOn below; server.js reads it). Pure apart from the deps each check is handed.
 */
import net from 'node:net';

export const TIMEOUT_MS = 8000;
export const SLOW_MS = 3000;
export const STATES = Object.freeze(['up', 'degraded', 'down']);
const OFF = ['0', 'off', 'false', 'no'];
/** On unless STATUS_ON is 0 / off / false / no. */
export const statusOn = (env = process.env) => !OFF.includes(String((env && env.STATUS_ON) ?? '').trim().toLowerCase());

/** The public components, in page order, with their names in English and Spanish. */
export const COMPONENTS = Object.freeze([
  { id: 'studio', en: 'Studio', es: 'Estudio' },
  { id: 'editor', en: 'Editor', es: 'Editor' },
  { id: 'live', en: 'Live', es: 'En vivo' },
  { id: 'uploads', en: 'Recording uploads', es: 'Subida de grabaciones' },
  { id: 'exports', en: 'Exports', es: 'Exportaciones' },
  { id: 'streaming', en: 'Streaming', es: 'Transmisión' },
  { id: 'email', en: 'Email', es: 'Correo' },
]);
export const COMPONENT_IDS = Object.freeze(COMPONENTS.map((c) => c.id));
export const COMPONENT_OF = Object.freeze({ studio: 'studio', api: 'studio', editor: 'editor', transcribe: 'editor', livekit: 'live', storage: 'uploads', queue: 'exports', relay: 'streaming', email: 'email' });
export const CHECKS = Object.freeze(Object.keys(COMPONENT_OF));
export const DEFAULT_EDITOR = 'https://brightside-editor-production.up.railway.app';

const RANK = { up: 0, degraded: 1, down: 2 };
/** The worse of two states; 'skip' and anything unknown lose to a real state. */
export function worse(a, b) {
  if (!(a in RANK)) return b in RANK ? b : 'skip';
  if (!(b in RANK)) return a;
  return RANK[b] > RANK[a] ? b : a;
}

const secs = (ms) => `${Math.round(ms / 100) / 10} s`;

/**
 * Run `run` with a clock on it. → { ok: true, value, ms } | { ok: false, timedOut, ms, error }
 * The timer never holds the process open.
 */
export async function timed(run, ms = TIMEOUT_MS, now = () => Date.now()) {
  const t0 = now();
  let h;
  const late = new Promise((resolve) => { h = setTimeout(() => resolve({ ok: false, timedOut: true }), ms); h.unref?.(); });
  const work = Promise.resolve().then(run).then((value) => ({ ok: true, value }), (error) => ({ ok: false, timedOut: false, error }));
  const r = await Promise.race([work, late]).finally(() => clearTimeout(h));
  return { ...r, ms: Math.max(0, now() - t0) };
}

/** up when fast, degraded when slower than slowMs. */
const bySpeed = (ms, slowMs, note = '') => (ms > slowMs ? { state: 'degraded', ms, note: note || `slow (${secs(ms)})` } : { state: 'up', ms, note });
const failed = (r, timeoutMs, what) => ({ state: 'down', ms: r.ms, note: r.timedOut ? `${what} timed out after ${secs(timeoutMs)}` : `${what} could not be reached` });

/**
 * One GET. 2xx/3xx: up (degraded when slow); `okStatus` lists other codes that are fine (an API that answers 401 to a
 * keyless call is reachable); 4xx: degraded; 5xx: down; no answer or timeout: down.
 */
export async function httpCheck({ url, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, slowMs = SLOW_MS, okStatus = [], headers = undefined, what = 'the page', now } = {}) {
  if (!url) return { state: 'skip', ms: 0, note: 'not set up' };
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const r = await timed(async () => {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', headers, signal: ctl ? ctl.signal : undefined });
    try { await res.body?.cancel?.(); } catch (e) {}
    return res;
  }, timeoutMs, now);
  if (!r.ok) { try { ctl?.abort(); } catch (e) {} return failed(r, timeoutMs, what); }
  const code = Number(r.value && r.value.status) || 0;
  if ((code >= 200 && code < 400) || okStatus.includes(code)) return bySpeed(r.ms, slowMs);
  if (code >= 500 || code === 0) return { state: 'down', ms: r.ms, note: `HTTP ${code}` };
  return { state: 'degraded', ms: r.ms, note: `HTTP ${code}` };
}

/** The API's own health (/api/health?ready=1): 200 with ok up; 503 says the database, bucket or state is down. */
export async function apiCheck({ base, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, slowMs = SLOW_MS, now } = {}) {
  if (!base) return { state: 'skip', ms: 0, note: 'not set up' };
  const r = await timed(async () => {
    const res = await fetchImpl(`${base}/api/health?ready=1`, { method: 'GET' });
    let body = null; try { body = await res.json(); } catch (e) {}
    return { status: res.status, body };
  }, timeoutMs, now);
  if (!r.ok) return failed(r, timeoutMs, 'the API');
  const { status, body } = r.value;
  if (status === 200 && body && body.ok === true) return bySpeed(r.ms, slowMs);
  if (body && typeof body === 'object' && (body.db || body.r2 || body.state)) {
    const bad = ['db', 'r2', 'state'].filter((k) => body[k] && body[k].ok === false);
    const words = { db: 'database', r2: 'storage', state: 'studio state' };
    return { state: 'down', ms: r.ms, note: bad.length ? `${bad.map((k) => words[k]).join(', ')} not answering` : `HTTP ${status}` };
  }
  return { state: status >= 500 ? 'down' : 'degraded', ms: r.ms, note: `HTTP ${status}` };
}

/**
 * LiveKit, through our own server: a join token is minted here (proves the keys and the SDK) and LiveKit's room list
 * answers (proves LiveKit is reachable with those keys). deps: mint() -> token | null, listRooms() -> { configured,
 * rooms }. Says the room COUNT at most, never a key, never the LiveKit host.
 */
export async function livekitCheck({ mint, listRooms, timeoutMs = TIMEOUT_MS, slowMs = SLOW_MS, now } = {}) {
  if (typeof mint !== 'function' || typeof listRooms !== 'function') return { state: 'skip', ms: 0, note: 'not set up' };
  const t = await timed(mint, timeoutMs, now);
  if (!t.ok) return failed(t, timeoutMs, 'minting a join token');
  if (!t.value) return { state: 'skip', ms: t.ms, note: 'LiveKit is not set up on this server' };
  const l = await timed(listRooms, timeoutMs, now);
  if (!l.ok) return { ...failed(l, timeoutMs, 'the LiveKit room list'), ms: t.ms + l.ms };
  if (l.value && l.value.configured === false) return { state: 'skip', ms: t.ms + l.ms, note: 'LiveKit is not set up on this server' };
  const rooms = l.value && Number.isFinite(l.value.rooms) ? l.value.rooms : null;
  return bySpeed(t.ms + l.ms, slowMs, rooms == null ? '' : `${rooms} room${rooms === 1 ? '' : 's'} open`);
}

export const PROBE_KEY = 'status/probe.txt';
/** R2: write a small file and read it back. deps: configured() -> bool, put(key, body) -> truthy, get(key) -> Buffer|null. */
export async function storageCheck({ configured = () => true, put, get, timeoutMs = TIMEOUT_MS, slowMs = SLOW_MS, now = () => Date.now() } = {}) {
  if (typeof put !== 'function' || typeof get !== 'function' || !configured()) return { state: 'skip', ms: 0, note: 'not set up' };
  const stamp = `ok ${now()} ${Math.random().toString(36).slice(2, 10)}`;
  const w = await timed(() => put(PROBE_KEY, Buffer.from(stamp)), timeoutMs, now);
  if (!w.ok) return failed(w, timeoutMs, 'the storage write');
  if (!w.value) return { state: 'down', ms: w.ms, note: 'the storage write was refused' };
  const g = await timed(() => get(PROBE_KEY), timeoutMs, now);
  if (!g.ok) return { ...failed(g, timeoutMs, 'the storage read'), ms: w.ms + g.ms };
  const back = g.value == null ? '' : Buffer.isBuffer(g.value) ? g.value.toString('utf8') : String(g.value);
  if (back !== stamp) return { state: 'down', ms: w.ms + g.ms, note: back ? 'the storage read gave back something else' : 'the storage read found nothing' };
  return bySpeed(w.ms + g.ms, slowMs * 2);   // a write and a read
}

/**
 * The render/export queue is MOVING. stats() -> renderQueue.queueStats(); exports() -> how many exports run now.
 * prev = this check's last sample (state kept by the caller), so a queue that has waiters and nothing running twice in
 * a row is stuck. → { state, ms, note, sample } (the sample is the next call's prev).
 *   nothing waiting                      up
 *   waiting, something running           up (degraded when the queue is 80% full)
 *   waiting, nothing running, once       degraded (it may be between jobs)
 *   waiting, nothing running, twice      down (stuck)
 *   full                                 degraded
 */
export async function queueCheck({ stats, exports = () => 0, prev = null, now = () => Date.now(), timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof stats !== 'function') return { state: 'skip', ms: 0, note: 'not set up' };
  const r = await timed(async () => ({ q: await stats(), x: Number(await exports()) || 0 }), timeoutMs, now);
  if (!r.ok) return failed(r, timeoutMs, 'the queue count');
  const q = r.value.q || {};
  const waiting = (Number(q.waiting) || 0) + (Number(q.freeWaiting) || 0);
  const running = (Number(q.active) || 0) + r.value.x;
  const max = Number(q.maxQueue) || 0;
  const idle = waiting > 0 && running === 0;
  const sample = { at: now(), waiting, running, idle };
  const note = `${running} running, ${waiting} waiting`;
  if (idle) return { state: prev && prev.idle ? 'down' : 'degraded', ms: r.ms, note: prev && prev.idle ? `stuck: ${note}` : note, sample };
  if (max > 0 && waiting >= max) return { state: 'degraded', ms: r.ms, note: `full: ${note}`, sample };
  if (max > 0 && waiting >= Math.ceil(max * 0.8)) return { state: 'degraded', ms: r.ms, note: `nearly full: ${note}`, sample };
  return { state: 'up', ms: r.ms, note, sample };
}

/** A TCP connect to host:port, closed at once. → resolves true, rejects on an error. */
export function tcpConnect(hostPort, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const m = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(String(hostPort || '').trim());
    if (!m) return reject(new Error('bad address'));
    const s = net.connect({ host: m[1], port: Number(m[2]) });
    s.setTimeout(timeoutMs, () => { s.destroy(); reject(new Error('timeout')); });
    s.once('connect', () => { s.end(); s.destroy(); resolve(true); });
    s.once('error', (e) => { s.destroy(); reject(e); });
  });
}
/** The multistream relay's public TCP door (RELAY_PUBLIC_HOST, host:port). */
export async function relayCheck({ host, connect = tcpConnect, timeoutMs = TIMEOUT_MS, slowMs = SLOW_MS, now } = {}) {
  if (!host) return { state: 'skip', ms: 0, note: 'not set up' };
  const r = await timed(() => connect(host, timeoutMs), timeoutMs, now);
  if (!r.ok) return failed(r, timeoutMs, 'the relay');
  return bySpeed(r.ms, slowMs);
}

/** The email provider answers at all. NO key is sent: 401/404 from its API still proves it is reachable. */
export function emailCheck({ configured = true, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, slowMs = SLOW_MS, now } = {}) {
  if (!configured) return Promise.resolve({ state: 'skip', ms: 0, note: 'not set up' });
  return httpCheck({ url: 'https://api.resend.com/domains', fetchImpl, timeoutMs, slowMs, okStatus: [401, 403, 404, 405], what: 'the email provider', now });
}

/** The transcription provider answers its model list with our key (a read; costs nothing). 401: our key is refused. */
export async function transcribeCheck({ url, key, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, slowMs = SLOW_MS, now } = {}) {
  if (!url || !key) return { state: 'skip', ms: 0, note: 'not set up' };
  const r = await httpCheck({ url: `${String(url).replace(/\/+$/, '')}/models`, fetchImpl, timeoutMs, slowMs, headers: { Authorization: `Bearer ${key}` }, what: 'the transcription provider', now });
  if (r.state === 'degraded' && /HTTP 40[13]/.test(r.note)) return { ...r, note: 'the provider refused our key' };
  return r;
}

/**
 * Every check side by side, and each component's state (the worst of its checks; a component whose checks all
 * skipped is 'skip'). deps: one entry per check id, each a function () -> check result. A missing dep is 'skip'.
 * → { at, checks: { id: { state, ms, note } }, components: { id: { state, ms } } }
 */
export async function runChecks(deps = {}, now = () => Date.now()) {
  const at = now();
  const ids = CHECKS;
  const res = await Promise.all(ids.map(async (id) => {
    const fn = deps[id];
    if (typeof fn !== 'function') return { state: 'skip', ms: 0, note: 'not set up' };
    try { const r = await fn(); return r && typeof r === 'object' && (r.state in RANK || r.state === 'skip') ? r : { state: 'down', ms: 0, note: 'the check gave no answer' }; }
    catch (e) { return { state: 'down', ms: 0, note: 'the check broke' }; }
  }));
  const checks = {};
  ids.forEach((id, i) => { const { sample, ...r } = res[i]; checks[id] = { state: r.state, ms: Math.round(Number(r.ms) || 0), note: String(r.note || '').slice(0, 120) }; if (sample) checks[id].sample = sample; });
  const components = {};
  for (const c of COMPONENT_IDS) {
    let state = 'skip', ms = 0;
    for (const id of ids) if (COMPONENT_OF[id] === c) { state = worse(state, checks[id].state); if (checks[id].state !== 'skip') ms = Math.max(ms, checks[id].ms); }
    components[c] = { state, ms };
  }
  return { at, checks, components };
}

export default { TIMEOUT_MS, SLOW_MS, STATES, COMPONENTS, COMPONENT_IDS, COMPONENT_OF, CHECKS, DEFAULT_EDITOR, PROBE_KEY, statusOn, worse, timed, httpCheck, apiCheck, livekitCheck, storageCheck, queueCheck, tcpConnect, relayCheck, emailCheck, transcribeCheck, runChecks };
