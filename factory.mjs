#!/usr/bin/env node
// Split-test factory. Droid iterates on a UI idea until the developer approves
// it, then both versions (control = main, test = the branch) go live on Vercel
// as separate deployments tagged with app_variant. PostHog collects engagement
// from both; `evaluate` scores them on the metrics in METRICS.md.
// Every step appends to runs/<id>.json so the loop is resumable and auditable.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const env = process.env;
const APP_DIR = resolve(env.APP_DIR || './app');
const PH_HOST = env.POSTHOG_HOST || 'https://us.posthog.com';
const PH_INGEST = env.POSTHOG_INGEST_HOST || 'https://us.i.posthog.com';
const RUNS = new URL('./runs/', import.meta.url).pathname;
const DAY = 86400e3;
mkdirSync(RUNS, { recursive: true });

const sh = (cmd, args, cwd = APP_DIR) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const need = (v, name) => { if (!v) throw new Error(`set ${name}`); return v; };
const load = (id) => JSON.parse(readFileSync(join(RUNS, `${need(id, 'run id')}.json`), 'utf8'));
const save = (run) => {
  writeFileSync(join(RUNS, `${run.id}.json`), JSON.stringify(run, null, 2) + '\n');
  const ids = readdirSync(RUNS).filter((f) => /^[^.].*\.json$/.test(f) && f !== 'index.json').map((f) => f.slice(0, -5)).sort();
  writeFileSync(join(RUNS, 'index.json'), JSON.stringify(ids) + '\n'); // dashboard reads this
  return run;
};
const log = (run, step, data) => { run.log.push({ at: new Date().toISOString(), step, ...data }); return save(run); };
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const droid = (prompt, auto, cwd = APP_DIR) => sh('droid', ['exec', '--cwd', cwd, ...(auto ? ['--auto', auto] : []), prompt], cwd);

// Last top-level {...} block in Droid's text output.
function lastJson(text) {
  let found;
  for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
    const end = findClose(text, i);
    if (end < 0) continue;
    try { found = JSON.parse(text.slice(i, end)); i = end - 1; } catch {}
  }
  if (!found) throw new Error('no JSON in droid output:\n' + text);
  return found;
}
function findClose(t, start) {
  let depth = 0, inStr = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

// Expo web export is what Vercel serves; add the config if the app doesn't have it.
function expoOnVercel(dir = APP_DIR) {
  const f = join(dir, 'vercel.json');
  if (existsSync(f)) return;
  writeFileSync(f, JSON.stringify({ buildCommand: 'npx expo export -p web', outputDirectory: 'dist', framework: null,
    rewrites: [{ source: '/(.*)', destination: '/' }] }, null, 2) + '\n');
}

// Vercel deploy of the app dir with the variant baked into the Expo web build.
function deploy(cwd, run, variant) {
  const out = sh('vercel', ['deploy', '--yes', ...(env.VERCEL_SCOPE ? ['--scope', env.VERCEL_SCOPE] : []),
    '-b', `EXPO_PUBLIC_VARIANT=${variant}`, '-b', `EXPO_PUBLIC_EXPERIMENT_ID=${run.id}`,
    '-e', `EXPO_PUBLIC_VARIANT=${variant}`, '-e', `EXPO_PUBLIC_EXPERIMENT_ID=${run.id}`], cwd);
  return out.split('\n').filter((l) => l.startsWith('https://')).pop();
}

// ---------- statistics ----------
export function ztest(n1, k1, n2, k2) {
  const p1 = k1 / n1, p2 = k2 / n2, p = (k1 + k2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  const z = se ? (p2 - p1) / se : 0;
  return { p1, p2, lift: p1 ? (p2 - p1) / p1 : 0, z, pValue: 2 * (1 - phi(Math.abs(z))) };
}
function phi(x) { // standard normal CDF (Abramowitz-Stegun 7.1.26)
  const t = 1 / (1 + 0.3275911 * x / Math.SQRT2);
  const erf = 1 - t * Math.exp(-x * x / 2) * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return 0.5 * (1 + erf);
}
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

// ---------- metrics (definitions in METRICS.md) ----------
// rows: {event, user, ts (ms), variant, session}
export function metrics(rows, now = Date.now()) {
  const users = new Map();
  for (const r of rows) {
    let u = users.get(r.user);
    if (!u) users.set(r.user, (u = { variant: r.variant, ev: [] }));
    u.ev.push(r);
  }
  const arms = {};
  for (const u of users.values()) {
    u.ev.sort((a, b) => a.ts - b.ts);
    const t0 = u.ev[0].ts, s0 = u.ev[0].session;
    const a = (arms[u.variant] ??= { users: 0, activated: 0, d1Eligible: 0, d1: 0, w1Eligible: 0, w1: 0,
      started: 0, completed: 0, ttv: [], sessions7: [], sessionLen: [], sessions: 0, errorSessions: 0 });
    a.users++;
    const day = (r) => Math.floor((r.ts - t0) / DAY);
    const firstDone = u.ev.find((r) => r.event === 'workflow_completed');
    if (u.ev.some((r) => r.event === 'workflow_completed' && r.session === s0)) a.activated++;
    if (firstDone) a.ttv.push(firstDone.ts - t0);
    if (now - t0 >= 2 * DAY) { a.d1Eligible++; if (u.ev.some((r) => day(r) === 1)) a.d1++; }
    if (now - t0 >= 8 * DAY) { a.w1Eligible++; if (u.ev.some((r) => day(r) >= 1 && day(r) <= 7)) a.w1++; }
    a.started += u.ev.filter((r) => r.event === 'workflow_started').length;
    a.completed += u.ev.filter((r) => r.event === 'workflow_completed').length;
    const bySession = Map.groupBy(u.ev, (r) => r.session);
    a.sessions7.push([...bySession.values()].filter((s) => day(s[0]) <= 6).length);
    for (const s of bySession.values()) {
      a.sessions++;
      a.sessionLen.push(s.at(-1).ts - s[0].ts);
      if (s.some((r) => r.event === '$exception')) a.errorSessions++;
    }
  }
  const out = {};
  for (const [v, a] of Object.entries(arms)) {
    out[v] = {
      users: a.users,
      activation: a.activated / a.users,
      d1Retention: a.d1Eligible ? a.d1 / a.d1Eligible : null,
      w1Retention: a.w1Eligible ? a.w1 / a.w1Eligible : null,
      completionRate: a.started ? a.completed / a.started : null,
      medianTimeToValueSec: median(a.ttv) / 1e3,
      sessionsPerUser7d: a.sessions7.reduce((x, y) => x + y, 0) / a.users,
      medianSessionSec: median(a.sessionLen) / 1e3,
      errorSessionRate: a.errorSessions / a.sessions,
      _counts: { activated: a.activated, d1: [a.d1, a.d1Eligible], w1: [a.w1, a.w1Eligible] },
    };
  }
  return out;
}

// Primary = W1 retention (D1 if no cohort is 8 days old yet); guardrails must not regress.
export function verdict(m, minUsers = 30) {
  const c = m.control, t = m.test;
  if (!c || !t) return { decision: 'need both arms' };
  const [key, ck, tk] = c._counts.w1[1] >= minUsers && t._counts.w1[1] >= minUsers
    ? ['w1Retention', c._counts.w1, t._counts.w1] : ['d1Retention', c._counts.d1, t._counts.d1];
  if (ck[1] < minUsers || tk[1] < minUsers) return { decision: 'collecting', primary: key };
  const primary = { metric: key, ...ztest(ck[1], ck[0], tk[1], tk[0]) };
  const activation = ztest(c.users, c._counts.activated, t.users, t._counts.activated);
  const guardrails = {
    errorSessionRate: t.errorSessionRate <= c.errorSessionRate * 1.1 + 0.005,
    completionRate: (t.completionRate ?? 0) >= (c.completionRate ?? 0) - 0.02,
  };
  const ok = Object.values(guardrails).every(Boolean);
  const decision = primary.pValue >= 0.05 ? 'inconclusive'
    : primary.lift > 0 ? (ok ? 'test better' : 'test retains more but trips a guardrail') : 'control better';
  return { decision, primary, activation, guardrails };
}

// ---------- simulation ----------
// Synthetic users with a simple engagement model. Every event carries simulated: true.
const SIM_DEFAULT = {
  control: { complete: 0.55, ret1: 0.30, ret7: 0.12, error: 0.03 },
  test: { complete: 0.65, ret1: 0.36, ret7: 0.16, error: 0.03 },
};
function rng(seed) { // mulberry32
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function simulate(run, usersPerArm = 300, now = Date.now(), seed = 1) {
  const rand = rng(seed), events = [], p = run.sim ?? SIM_DEFAULT;
  const platforms = ['web', 'ios', 'android'];
  for (const variant of ['control', 'test']) {
    const m = p[variant];
    for (let n = 0; n < usersPerArm; n++) {
      const user = `sim-${run.id}-${variant}-${n}`, platform = platforms[Math.floor(rand() * 3)];
      const t0 = now - rand() * 14 * DAY; // first open somewhere in the last two weeks
      let s = 0;
      const session = (start) => {
        const sid = `${user}-s${s++}`;
        let ts = start;
        const ev = (event, props = {}) => events.push({ event, user, ts: (ts += 2e3 + rand() * 20e3), variant, session: sid, platform, props });
        ev('app_opened');
        ev('$screen', { $screen_name: run.workflow });
        ev('workflow_started', { workflow: run.workflow });
        if (rand() < m.complete) { ts += 15e3 + rand() * 90e3; ev('workflow_completed', { workflow: run.workflow }); }
        else ev('workflow_abandoned', { workflow: run.workflow, step: 1 + Math.floor(rand() * 3) });
        if (rand() < m.error) ev('$exception', { $exception_message: 'simulated error' });
      };
      session(t0);
      for (let d = 1; d <= 13; d++) {
        const pd = d === 1 ? m.ret1 : m.ret1 * (m.ret7 / m.ret1) ** ((d - 1) / 6); // decays to ret7 by day 7
        const start = t0 + d * DAY + rand() * 12 * 3600e3;
        if (start < now && rand() < pd) session(start);
      }
    }
  }
  return events.filter((e) => e.ts < now);
}

// ---------- PostHog ----------
async function phQuery(query) {
  const project = need(env.POSTHOG_PROJECT_ID, 'POSTHOG_PROJECT_ID');
  const res = await fetch(`${PH_HOST}/api/projects/${project}/query/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${need(env.POSTHOG_PERSONAL_API_KEY, 'POSTHOG_PERSONAL_API_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
  });
  if (!res.ok) throw new Error(`PostHog query ${res.status}: ${await res.text()}`);
  return (await res.json()).results;
}
async function phCapture(events) {
  const api_key = need(env.POSTHOG_PROJECT_API_KEY, 'POSTHOG_PROJECT_API_KEY');
  for (let i = 0; i < events.length; i += 500) {
    const batch = events.slice(i, i + 500).map((e) => ({
      event: e.event, distinct_id: e.user, timestamp: new Date(e.ts).toISOString(),
      properties: { ...e.props, app_variant: e.variant, experiment_id: e.user.split('-').slice(1, -2).join('-'),
        $session_id: e.session, platform: e.platform, simulated: true },
    }));
    const res = await fetch(`${PH_INGEST}/batch/`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key, historical_migration: true, batch }) });
    if (!res.ok) throw new Error(`PostHog batch ${res.status}: ${await res.text()}`);
  }
}
async function phRows(id) {
  const rows = [];
  for (let offset = 0; ; offset += 10000) {
    const page = await phQuery(`SELECT event, distinct_id, toUnixTimestamp(timestamp), properties.app_variant, properties.$session_id
      FROM events WHERE properties.experiment_id = '${slug(id)}' AND timestamp > now() - INTERVAL 30 DAY
      ORDER BY timestamp LIMIT 10000 OFFSET ${offset}`);
    rows.push(...page.map(([event, user, ts, variant, session]) => ({ event, user, ts: ts * 1e3, variant, session })));
    if (page.length < 10000) return rows;
  }
}

// ---------- commands ----------
const cmds = {
  // Developer describes the change in plain text; Droid builds it and we return a preview.
  async request(workflow, ...words) {
    const change = words.join(' ');
    need(workflow && change, 'request <workflow> "<what you want, in plain text>"');
    const name = slug(change.split(/\s+/).slice(0, 5).join(' '));
    const id = `${new Date().toISOString().slice(5, 10)}-${name}`;
    const run = save({ id, workflow, branch: `exp/${id}`, name, change, status: 'requested', sim: SIM_DEFAULT, log: [] });
    log(run, 'request', { change });
    await cmds.iterate(id);
  },

  // Droid builds (or revises, given feedback) the variant on its branch; prints a preview URL to review.
  async iterate(id, ...feedback) {
    const run = load(id), note = feedback.join(' ');
    const exists = sh('git', ['branch', '--list', run.branch]);
    sh('git', ['checkout', ...(exists ? [] : ['-b']), run.branch]);
    expoOnVercel();
    droid(note
      ? `Revise the change on this branch ("${run.change}") based on developer feedback: ${note}`
      : `The developer asked for this change to the "${run.workflow}" workflow: ${run.change}
Implement it.
Keep the diff minimal and keep existing PostHog events (workflow_started/completed/abandoned) firing. Run lint/typecheck if available.`, 'medium');
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-m', `${run.name}: ${note || run.hypothesis}`]);
    sh('git', ['push', '-u', 'origin', run.branch]);
    const url = deploy(APP_DIR, run, 'test');
    run.status = 'in review'; run.previewUrl = url;
    log(run, 'iterate', { feedback: note || null, previewUrl: url });
    console.log(`preview: ${url}\nnot right? node factory.mjs iterate ${id} "<feedback>"   happy? node factory.mjs approve ${id}`);
  },

  // Developer signed off: deploy main as control and the branch as test, side by side.
  async approve(id) {
    const run = load(id), wt = join(RUNS, `.wt-${id}`);
    const appRel = sh('git', ['rev-parse', '--show-prefix']); // APP_DIR relative to repo root
    sh('git', ['fetch', 'origin', 'main']);
    if (!existsSync(wt)) sh('git', ['worktree', 'add', '--detach', wt, 'origin/main']);
    else sh('git', ['checkout', '--detach', 'origin/main'], wt);
    expoOnVercel(join(wt, appRel));
    run.deployments = { control: deploy(join(wt, appRel), run, 'control'), test: deploy(APP_DIR, run, 'test') };
    run.status = 'live';
    log(run, 'approve', run.deployments);
    console.log(JSON.stringify(run.deployments, null, 2));
  },

  // Synthetic engagement for both arms. --local writes runs/<id>.events.jsonl instead of sending to PostHog.
  async simulate(id, ...rest) {
    const run = load(id), local = rest.includes('--local');
    const n = Number(rest.find((a) => /^\d+$/.test(a)) || 300);
    const events = simulate(run, n, Date.now(), Date.now() & 0xffff);
    if (local) writeFileSync(join(RUNS, `${id}.events.jsonl`), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    else await phCapture(events);
    log(run, 'simulate', { usersPerArm: n, events: events.length, to: local ? 'local' : 'posthog', model: run.sim });
    console.log(`${events.length} simulated events for ${2 * n} users → ${local ? 'local' : 'PostHog'}`);
  },

  // Score both arms. --local reads the simulated jsonl; otherwise pulls from PostHog.
  async evaluate(id, flag) {
    const run = load(id);
    const rows = flag === '--local'
      ? readFileSync(join(RUNS, `${id}.events.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      : await phRows(id);
    const m = metrics(rows), v = verdict(m);
    run.result = { metrics: m, verdict: v };
    log(run, 'evaluate', { rows: rows.length, decision: v.decision });
    const fmt = (x) => x == null ? '—' : x < 1 ? (x * 100).toFixed(1) + '%' : x.toFixed(1);
    const keys = Object.keys(m.control ?? m.test ?? {}).filter((k) => !k.startsWith('_'));
    console.log('metric'.padEnd(22) + 'control'.padStart(10) + 'test'.padStart(10));
    for (const k of keys) console.log(k.padEnd(22) + fmt(m.control?.[k]).padStart(10) + fmt(m.test?.[k]).padStart(10));
    console.log(`\n${v.decision}` + (v.primary ? ` — ${v.primary.metric} lift ${(v.primary.lift * 100).toFixed(1)}%, p=${v.primary.pValue.toFixed(4)}` : ''));
  },

  async status() {
    for (const f of readdirSync(RUNS).filter((f) => f.endsWith('.json')).sort()) {
      const r = JSON.parse(readFileSync(join(RUNS, f), 'utf8'));
      console.log(`${r.id.padEnd(36)} ${r.status.padEnd(10)} ${r.result?.verdict.decision ?? ''}`);
    }
  },

  async selftest() {
    const assert = (c, ...m) => { if (!c) { console.error('FAIL', ...m); process.exit(1); } };
    const r = ztest(1000, 200, 1000, 250); // 20% vs 25%
    assert(Math.abs(r.z - 2.68) < 0.01 && r.pValue < 0.01 && r.pValue > 0.005, 'ztest', r);
    assert(Math.abs(phi(1.96) - 0.975) < 1e-3, 'phi');
    assert(lastJson('blah {"a": {"b": "}"}} trailing').a.b === '}', 'lastJson');
    // The pipeline should recover the effect we simulate, and see nothing when there is none.
    const now = Date.UTC(2026, 11, 13);
    const run = { id: 'selftest', workflow: 'onboarding', sim: SIM_DEFAULT };
    const m = metrics(simulate(run, 2000, now, 7), now);
    assert(Math.abs(m.control.completionRate - 0.55) < 0.03 && Math.abs(m.test.completionRate - 0.65) < 0.03, 'completion', m);
    assert(Math.abs(m.control.d1Retention - 0.30) < 0.04 && Math.abs(m.test.d1Retention - 0.36) < 0.04, 'd1', m);
    assert(verdict(m).decision === 'test better', 'verdict', verdict(m));
    const same = { ...run, sim: { control: SIM_DEFAULT.control, test: SIM_DEFAULT.control } };
    let falsePositives = 0; // at p<0.05 expect ~1 in 20 by chance
    for (let s = 0; s < 20; s++) falsePositives += verdict(metrics(simulate(same, 500, now, 100 + s), now)).decision !== 'inconclusive';
    assert(falsePositives <= 3, 'null effect false positives', falsePositives);
    console.log('ok');
  },
};

const [cmd, ...args] = process.argv.slice(2);
if (!cmds[cmd]) { console.log(`usage: factory.mjs <${Object.keys(cmds).join('|')}> [args]`); process.exit(1); }
await cmds[cmd](...args);
