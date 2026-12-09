/**
 * statusBook.mjs: THE STATUS PAGE'S HISTORY, INCIDENTS AND PUBLIC VIEW (9 Dec 2026).
 *
 * One small JSON book, the same shape in both places it is kept:
 *   · on our server, in chat_kv (scope 'sys_status', key 'book'), written after each 5 minute round of checks
 *     (statusChecks.mjs), and read by /status.json, the founder card and the morning email;
 *   · in the independent monitor (status-monitor/monitor.mjs, a GitHub Actions cron), as history.json, so an outage
 *     of our whole server is still written down by something that is not our server.
 *
 * THE BOOK (v 1):
 *   {
 *     v: 1,
 *     updated: <ms of the last check>,
 *     days:      { 'YYYY-MM-DD' (UTC): { <component>: [checks, up, degraded, down] } }     90 days kept
 *     recent:    [ { at: <ms>, s: { <component>: 'up' | 'degraded' | 'down' } } ]           the last RECENT_MAX checks
 *     streak:    { <component>: { state, n, since } }      the run of the same state, n checks long, since <ms>
 *     incidents: [ { id, comp, state, from, to, checks } ] newest first; to = null while it is open
 *   }
 *   Component ids only (statusChecks.mjs COMPONENTS), states only, times only. NO host, NO error, NO latency: the
 *   whole book can be published as it is.
 *
 * AN INCIDENT is a component that is not up for 2 checks in a row (INCIDENT_AFTER). It starts at the first of those
 * checks, takes the worst state it reaches, and ends at the first check that is up again. An ALERT (the founder's red
 * banner and the morning email) is a component that is DOWN for 2 checks in a row now.
 *
 * Pure: no store, no clock but the one handed in.
 */
import { COMPONENTS, COMPONENT_IDS } from './statusChecks.mjs';

export const BOOK_V = 1;
export const KEEP_DAYS = 90;
export const RECENT_MAX = 576;          // 48 hours of 5 minute checks
export const INCIDENTS_MAX = 60;
export const INCIDENT_AFTER = 2;
export const ALERT_AFTER = 2;
const DAY = 86400_000;
const STATE_SET = new Set(['up', 'degraded', 'down']);
const RANK = { up: 0, degraded: 1, down: 2 };

export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
export const emptyBook = () => ({ v: BOOK_V, updated: 0, days: {}, recent: [], streak: {}, incidents: [] });
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** A book read from a store or a file, made safe: unknown components, states and fields are dropped. Never throws. */
export function readBook(raw) {
  const b = emptyBook();
  let src = raw;
  if (typeof src === 'string') { try { src = JSON.parse(src); } catch (e) { return b; } }
  if (!src || typeof src !== 'object' || src.v !== BOOK_V) return b;
  b.updated = num(src.updated);
  for (const [d, row] of Object.entries(src.days || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !row || typeof row !== 'object') continue;
    const out = {};
    for (const c of COMPONENT_IDS) if (Array.isArray(row[c]) && row[c].length === 4) out[c] = row[c].map((x) => Math.max(0, Math.round(num(x))));
    b.days[d] = out;
  }
  for (const r of Array.isArray(src.recent) ? src.recent.slice(-RECENT_MAX) : []) {
    if (!r || !num(r.at)) continue;
    const s = {};
    for (const c of COMPONENT_IDS) if (STATE_SET.has(r.s && r.s[c])) s[c] = r.s[c];
    b.recent.push({ at: num(r.at), s });
  }
  for (const c of COMPONENT_IDS) {
    const k = src.streak && src.streak[c];
    if (k && STATE_SET.has(k.state)) b.streak[c] = { state: k.state, n: Math.max(1, Math.round(num(k.n))), since: num(k.since) };
  }
  for (const i of Array.isArray(src.incidents) ? src.incidents.slice(0, INCIDENTS_MAX) : []) {
    if (!i || !COMPONENT_IDS.includes(i.comp) || !(i.state === 'degraded' || i.state === 'down') || !num(i.from)) continue;
    b.incidents.push({ id: String(i.id || `${i.comp}-${num(i.from)}`).replace(/[^a-z0-9-]/gi, '').slice(0, 40), comp: i.comp, state: i.state, from: num(i.from), to: i.to == null ? null : num(i.to), checks: Math.max(1, Math.round(num(i.checks) || 1)) });
  }
  return b;
}

/**
 * The book after one round of checks. round = { at, components: { <id>: 'up'|'degraded'|'down'|'skip' } } (a
 * component's { state } object is taken too). A 'skip' (not set up here) changes nothing. Returns a NEW book.
 */
export function record(book, round) {
  const b = readBook(JSON.parse(JSON.stringify(book || emptyBook())));
  const at = num(round && round.at);
  if (!at) return b;
  const states = {};
  for (const c of COMPONENT_IDS) {
    const v = round.components && round.components[c];
    const s = v && typeof v === 'object' ? v.state : v;
    if (STATE_SET.has(s)) states[c] = s;
  }
  b.updated = Math.max(b.updated, at);
  /* the day's tally */
  const d = dayOf(at);
  const row = b.days[d] || (b.days[d] = {});
  for (const [c, s] of Object.entries(states)) {
    const t = row[c] || (row[c] = [0, 0, 0, 0]);
    t[0] += 1; t[1 + RANK[s]] += 1;
  }
  const cut = dayOf(at - (KEEP_DAYS - 1) * DAY);
  for (const k of Object.keys(b.days)) if (k < cut) delete b.days[k];
  /* the recent strip */
  b.recent.push({ at, s: states });
  if (b.recent.length > RECENT_MAX) b.recent = b.recent.slice(-RECENT_MAX);
  /* the streaks, and the incidents they open and close */
  for (const [c, s] of Object.entries(states)) {
    const k = b.streak[c];
    b.streak[c] = k && k.state === s ? { state: s, n: k.n + 1, since: k.since } : { state: s, n: 1, since: at };
    const open = b.incidents.find((i) => i.comp === c && i.to == null);
    if (s === 'up') { if (open) open.to = at; continue; }
    if (open) { open.checks += 1; if (RANK[s] > RANK[open.state]) open.state = s; continue; }
    /* not up: how long has it been not up? the run of not-up checks ends at the last up one */
    let run = 0, from = at;
    for (let i = b.recent.length - 1; i >= 0; i--) { const x = b.recent[i].s[c]; if (!x) continue; if (x === 'up') break; run += 1; from = b.recent[i].at; }
    if (run >= INCIDENT_AFTER) {
      let worst = 'degraded';
      for (let i = b.recent.length - 1; i >= 0 && b.recent[i].at >= from; i--) if (b.recent[i].s[c] === 'down') worst = 'down';
      b.incidents.unshift({ id: `${c}-${from}`, comp: c, state: worst, from, to: null, checks: run });
    }
  }
  const old = at - KEEP_DAYS * DAY;
  b.incidents = b.incidents.filter((i) => i.to == null || i.to >= old).slice(0, INCIDENTS_MAX);
  return b;
}

/** Components DOWN for ALERT_AFTER checks in a row now. → [{ comp, since, checks }] */
export function alertsOf(book) {
  const b = readBook(book);
  return COMPONENT_IDS.filter((c) => b.streak[c] && b.streak[c].state === 'down' && b.streak[c].n >= ALERT_AFTER)
    .map((c) => ({ comp: c, since: b.streak[c].since, checks: b.streak[c].n }));
}

/** Uptime over the last `days` days as a percent with two decimals (a down check is the only one that counts against
 *  it), or null with no checks. */
export function uptimeOf(book, comp, days = KEEP_DAYS, now = Date.now()) {
  const b = readBook(book);
  const cut = dayOf(now - (days - 1) * DAY);
  let n = 0, down = 0;
  for (const [d, row] of Object.entries(b.days)) if (d >= cut && row[comp]) { n += row[comp][0]; down += row[comp][3]; }
  return n ? Math.floor(((n - down) / n) * 10000) / 100 : null;
}

/** The 90 day bars, oldest first: { d, s: 'up'|'degraded'|'down'|'none', p: percent up | null } */
export function barsOf(book, comp, now = Date.now(), days = KEEP_DAYS) {
  const b = readBook(book);
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = dayOf(now - i * DAY);
    const t = b.days[d] && b.days[d][comp];
    if (!t || !t[0]) { out.push({ d, s: 'none', p: null }); continue; }
    out.push({ d, s: t[3] > 0 ? 'down' : t[2] > 0 ? 'degraded' : 'up', p: Math.floor(((t[0] - t[3]) / t[0]) * 10000) / 100 });
  }
  return out;
}

const NAME = Object.fromEntries(COMPONENTS.map((c) => [c.id, { en: c.en, es: c.es }]));
/* What each component's trouble means to a host, in plain words: [down, slow] x [en, es]. */
const WHAT = {
  studio: [['The studio would not open', 'El estudio no abría'], ['The studio was slow to open', 'El estudio tardaba en abrir']],
  editor: [['The editor would not open', 'El editor no abría'], ['The editor was slow to open', 'El editor tardaba en abrir']],
  live: [['Joining a live show or a recording room was not working', 'No se podía entrar a un show en vivo o a una sala de grabación'], ['Joining a live show or a recording room was slow', 'Entrar a un show en vivo o a una sala de grabación era lento']],
  uploads: [['Recordings could not be saved', 'Las grabaciones no se guardaban'], ['Recordings were slow to save', 'Las grabaciones tardaban en guardarse']],
  exports: [['Exports and renders were stuck', 'Las exportaciones estaban detenidas'], ['Exports and renders were waiting longer than they should', 'Las exportaciones esperaban más de lo normal']],
  streaming: [['Streaming to other platforms was not working', 'La transmisión a otras plataformas no funcionaba'], ['Streaming to other platforms was slow to start', 'La transmisión a otras plataformas tardaba en empezar']],
  email: [['Emails from us were not going out', 'Nuestros correos no salían'], ['Emails from us were delayed', 'Nuestros correos llegaban con retraso']],
};
/** An incident in plain words, English and Spanish. Times are not in the words (the page draws them in the reader's
 *  own time zone). */
export function incidentNote(i) {
  const w = (WHAT[i.comp] || [['Something was not working', 'Algo no funcionaba'], ['Something was slow', 'Algo iba lento']])[i.state === 'degraded' ? 1 : 0];
  return {
    en: w[0] + (i.to == null ? '. We are on it.' : '. It is working again.'),
    es: w[1] + (i.to == null ? '. Estamos en ello.' : '. Ya funciona otra vez.'),
  };
}

/**
 * What the public page shows, and NOTHING else: built field by field from the book, so no host, no error and no
 * internal note can reach it whatever the book holds. → {
 *   v, updated (ISO | null), overall,
 *   components: [{ id, name: { en, es }, state ('up'|'degraded'|'down'|'unknown'), uptime90, bars }],
 *   incidents: [{ comp, name, state, from (ISO), to (ISO | null), note: { en, es } }]   the last INCIDENT_SHOW
 * }
 */
export const INCIDENT_SHOW = 20;
export function publicView(book, now = Date.now()) {
  const b = readBook(book);
  const components = COMPONENT_IDS.map((id) => ({
    id, name: NAME[id],
    state: b.streak[id] ? b.streak[id].state : 'unknown',
    uptime90: uptimeOf(b, id, KEEP_DAYS, now),
    bars: barsOf(b, id, now),
  }));
  const known = components.filter((c) => c.state !== 'unknown');
  const overall = !known.length ? 'unknown' : known.some((c) => c.state === 'down') ? 'down' : known.some((c) => c.state === 'degraded') ? 'degraded' : 'up';
  const incidents = b.incidents.slice(0, INCIDENT_SHOW).map((i) => ({
    comp: i.comp, name: NAME[i.comp], state: i.state,
    from: new Date(i.from).toISOString(), to: i.to == null ? null : new Date(i.to).toISOString(),
    note: incidentNote(i),
  }));
  return { v: BOOK_V, updated: b.updated ? new Date(b.updated).toISOString() : null, overall, components, incidents };
}

/** The founder card's rows: each component's state, its slowest check's time, its last incident and its uptime. */
export function founderView(book, last = null, now = Date.now()) {
  const b = readBook(book);
  const comps = (last && last.components) || {};
  return {
    checkedAt: last && last.at ? new Date(last.at).toISOString() : (b.updated ? new Date(b.updated).toISOString() : null),
    alerts: alertsOf(b).map((a) => ({ ...a, name: NAME[a.comp], since: new Date(a.since).toISOString() })),
    components: COMPONENT_IDS.map((id) => {
      const inc = b.incidents.find((i) => i.comp === id) || null;
      return {
        id, name: NAME[id],
        state: comps[id] ? comps[id].state : (b.streak[id] ? b.streak[id].state : 'unknown'),
        ms: comps[id] && Number.isFinite(comps[id].ms) ? comps[id].ms : null,
        uptime30: uptimeOf(b, id, 30, now), uptime90: uptimeOf(b, id, KEEP_DAYS, now),
        lastIncident: inc ? { state: inc.state, from: new Date(inc.from).toISOString(), to: inc.to == null ? null : new Date(inc.to).toISOString(), note: incidentNote(inc).en } : null,
      };
    }),
    checks: last && last.checks ? Object.fromEntries(Object.entries(last.checks).map(([k, v]) => [k, { state: v.state, ms: v.ms, note: v.note }])) : null,
  };
}

/** The morning email's rows: what is down now (2 checks in a row), and the incidents of the last 24 hours. → null
 *  when there is nothing to say. */
export function morningStatus(book, now = Date.now()) {
  const b = readBook(book);
  const down = alertsOf(b).map((a) => ({ comp: a.comp, name: NAME[a.comp].en, since: a.since, checks: a.checks }));
  const day = b.incidents.filter((i) => (i.to == null ? true : i.to >= now - DAY) && i.from >= now - 7 * DAY)
    .map((i) => ({ comp: i.comp, name: NAME[i.comp].en, state: i.state, from: i.from, to: i.to, note: incidentNote(i).en }));
  return { down, incidents: day };
}

export default { BOOK_V, KEEP_DAYS, RECENT_MAX, INCIDENTS_MAX, INCIDENT_AFTER, ALERT_AFTER, INCIDENT_SHOW, dayOf, emptyBook, readBook, record, alertsOf, uptimeOf, barsOf, incidentNote, publicView, founderView, morningStatus };
