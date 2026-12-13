#!/usr/bin/env node
// Split-test factory. Droid iterates on a UI idea until the developer approves
// it, then both versions (control = main, test = the branch) go live on Vercel
// as separate deployments tagged with app_variant. PostHog collects engagement
// from both; `evaluate` scores them on the metrics in METRICS.md.
// Every step appends to runs/<id>.json so the loop is resumable and auditable.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';

for (const f of ['.env', '.env.local']) try { process.loadEnvFile(new URL(f, import.meta.url)); } catch {}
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
  writeFileSync(join(RUNS, 'index.json'), JSON.stringify(ids) + '\n'); // static fallback for the dashboard
  if (env.BLOB_READ_WRITE_TOKEN) uploads.add(import('@vercel/blob').then(({ put }) => // live dashboard reads Blob
    put(`runs/${run.id}/${Date.now()}${String(seq++ % 1e4).padStart(4, '0')}.json`, JSON.stringify(run), { access: 'public', addRandomSuffix: false, contentType: 'application/json' }))
    .catch((e) => console.error('blob sync failed:', e.message)));
  return run;
};
const uploads = new Set();
let seq = 0; // keeps same-millisecond snapshots distinct and sortable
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
  // Control (a main worktree) and test (the branch) land in one Vercel project named after the app.
  const project = env.VERCEL_PROJECT || basename(APP_DIR), scope = env.VERCEL_SCOPE ? ['--scope', env.VERCEL_SCOPE] : [];
  try { sh('vercel', ['project', 'inspect', project, ...scope], cwd); }
  catch { sh('vercel', ['project', 'add', project, ...scope], cwd); } // first deploy of this app
  const out = sh('vercel', ['deploy', '--yes', '--project', project, ...scope,
    '-b', `EXPO_PUBLIC_VARIANT=${variant}`, '-b', `EXPO_PUBLIC_EXPERIMENT_ID=${run.id}`,
    '-e', `EXPO_PUBLIC_VARIANT=${variant}`, '-e', `EXPO_PUBLIC_EXPERIMENT_ID=${run.id}`], cwd);
  unprotect();
  return out.split('\n').filter((l) => l.startsWith('https://')).pop();
}

// Variant URLs must open signed out and inside the dashboard's iframes, so turn off Vercel Authentication.
function unprotect() {
  const project = env.VERCEL_PROJECT || basename(APP_DIR);
  execFileSync('vercel', ['api', `/v9/projects/${project}${env.VERCEL_SCOPE ? `?slug=${env.VERCEL_SCOPE}` : ''}`, '-X', 'PATCH', '--input', '-'],
    { input: '{"ssoProtection":null}', stdio: ['pipe', 'ignore', 'inherit'] });
}

// Walk both deployed versions and attach the screen graphs (screenshots on Blob) to the run.
async function flows(run, variants = ['control', 'test']) {
  const { crawl } = await import('./crawl.mjs');
  const { put } = await import('@vercel/blob');
  run.flows ??= {};
  for (const variant of variants) {
    const url = run.deployments?.[variant];
    if (!url) continue;
    const dir = join(RUNS, `.flows-${run.id}`, variant);
    const g = await crawl(url, dir);
    const stamp = Date.now();
    for (const n of g.nodes) n.shot = (await put(`flows/${run.id}/${variant}/${stamp}-${n.shot}`, readFileSync(join(dir, n.shot)),
      { access: 'public', addRandomSuffix: false, contentType: 'image/png' })).url;
    run.flows[variant] = g;
  }
}

// main checked out next to the branch, for the control deployment.
function controlDir(run) {
  const wt = join(RUNS, `.wt-${run.id}`);
  const appRel = sh('git', ['rev-parse', '--show-prefix']); // APP_DIR relative to repo root
  sh('git', ['fetch', 'origin', 'main']);
  if (!existsSync(wt)) sh('git', ['worktree', 'add', '--detach', wt, 'origin/main']);
  else sh('git', ['checkout', '--detach', 'origin/main'], wt);
  expoOnVercel(join(wt, appRel));
  return join(wt, appRel);
}

// Factory Primitives validation: does the Droid-built artifact do what was asked without breaking measurement?
function validate(run) {
  const grep = (word) => { try { return !!sh('git', ['grep', '-l', word, '--', ':!node_modules']); } catch { return false; } };
  const events = { name: 'PostHog onboarding events still in code', pass: grep('onboarding_step_viewed') && grep('onboarding_completed') };
  let review;
  try {
    review = lastJson(droid(`You are reviewing a change on this branch (compare with \`git diff origin/main...HEAD\`; if origin/main is missing use the full tree).
The developer asked for: "${run.change}"
Check: (1) the diff implements that request; (2) nothing outside the request changed behavior; (3) every onboarding screen still fires onboarding_step_viewed with the right 1-based step and step_name, and onboarding_completed fires at the end. Do not edit files.
Reply with only JSON: {"pass": true|false, "checks": [{"name": "...", "pass": true|false, "note": "..."}]}`));
  } catch (e) { review = { pass: false, checks: [{ name: 'Droid review', pass: false, note: e.message.slice(0, 200) }] }; }
  const checks = [events, ...(review.checks ?? [])];
  return { pass: checks.every((c) => c.pass), checks };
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
// rows: {event, user, ts (ms), variant, session, step?}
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
    const t0 = u.ev[0].ts;
    const a = (arms[u.variant] ??= { users: 0, completed: 0, reached: [], d1Eligible: 0, d1: 0, w1Eligible: 0, w1: 0,
      onboardTime: [], sessions7: [], sessions: 0, errorSessions: 0 });
    a.users++;
    const day = (r) => Math.floor((r.ts - t0) / DAY);
    const maxStep = Math.max(0, ...u.ev.filter((r) => r.event === 'onboarding_step_viewed').map((r) => Number(r.step ?? r.props?.step)));
    for (let i = 1; i <= maxStep; i++) a.reached[i - 1] = (a.reached[i - 1] ?? 0) + 1;
    const done = u.ev.find((r) => r.event === 'onboarding_completed');
    if (done) { a.completed++; a.onboardTime.push(done.ts - t0); }
    if (now - t0 >= 2 * DAY) { a.d1Eligible++; if (u.ev.some((r) => day(r) === 1)) a.d1++; }
    if (now - t0 >= 8 * DAY) { a.w1Eligible++; if (u.ev.some((r) => day(r) >= 1 && day(r) <= 7)) a.w1++; }
    const bySession = Map.groupBy(u.ev, (r) => r.session);
    a.sessions7.push([...bySession.values()].filter((s) => day(s[0]) <= 6).length);
    for (const s of bySession.values()) { a.sessions++; if (s.some((r) => r.event === '$exception')) a.errorSessions++; }
  }
  const out = {};
  for (const [v, a] of Object.entries(arms)) {
    out[v] = {
      users: a.users,
      onboardingCompletion: a.completed / a.users,
      d1Retention: a.d1Eligible ? a.d1 / a.d1Eligible : null,
      w1Retention: a.w1Eligible ? a.w1 / a.w1Eligible : null,
      medianOnboardingSec: median(a.onboardTime) / 1e3,
      sessionsPerUser7d: a.sessions7.reduce((x, y) => x + y, 0) / a.users,
      errorSessionRate: a.errorSessions / a.sessions,
      funnel: [...a.reached].map((n) => (n ?? 0) / a.users), // share of users who reached step i+1
      _counts: { completed: a.completed, d1: [a.d1, a.d1Eligible], w1: [a.w1, a.w1Eligible] },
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
  const onboarding = ztest(c.users, c._counts.completed, t.users, t._counts.completed);
  const guardrails = {
    errorSessionRate: t.errorSessionRate <= c.errorSessionRate * 1.1 + 0.005,
    onboardingCompletion: t.onboardingCompletion >= c.onboardingCompletion - 0.02,
  };
  const ok = Object.values(guardrails).every(Boolean);
  const decision = primary.pValue >= 0.05 ? 'inconclusive'
    : primary.lift > 0 ? (ok ? 'test better' : 'test retains more but trips a guardrail') : 'control better';
  return { decision, primary, onboarding, guardrails };
}

// ---------- simulation ----------
// Synthetic B2C onboarding: users walk the steps, may drop at each, and those who finish come back more.
// Every event carries simulated: true.
const STEPS = ['welcome', 'create_account', 'pick_interests', 'enable_notifications'];
const SIM_DEFAULT = {
  control: { stepPass: [0.85, 0.72, 0.80, 0.85], ret1: 0.40, ret7: 0.18, dropoutReturn: 0.3, error: 0.03 },
  test: { stepPass: [0.90, 0.80, 0.85, 0.88], ret1: 0.44, ret7: 0.21, dropoutReturn: 0.3, error: 0.03 },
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
      let s = 0, completed = false;
      const session = (start, first) => {
        const sid = `${user}-s${s++}`;
        let ts = start;
        const ev = (event, props = {}) => events.push({ event, user, ts: (ts += 2e3 + rand() * 20e3), variant, session: sid, platform, step: props.step, props });
        ev('app_opened');
        if (first) {
          for (let i = 0; i < STEPS.length; i++) {
            ev('onboarding_step_viewed', { step: i + 1, step_name: STEPS[i] });
            if (rand() >= m.stepPass[i]) break;
            if (i === STEPS.length - 1) { completed = true; ev('onboarding_completed'); }
          }
        } else {
          ev('$screen', { $screen_name: 'home' });
          ev('core_action');
        }
        if (rand() < m.error) ev('$exception', { $exception_message: 'simulated error' });
      };
      session(t0, true);
      const k = completed ? 1 : m.dropoutReturn;
      for (let d = 1; d <= 13; d++) {
        const pd = k * (d === 1 ? m.ret1 : m.ret1 * (m.ret7 / m.ret1) ** ((d - 1) / 6)); // decays to ret7 by day 7
        const start = t0 + d * DAY + rand() * 12 * 3600e3;
        if (start < now && rand() < pd) session(start, false);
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
    const page = await phQuery(`SELECT event, distinct_id, toUnixTimestamp(timestamp), properties.app_variant, properties.$session_id, properties.step
      FROM events WHERE properties.experiment_id = '${slug(id)}' AND timestamp > now() - INTERVAL 30 DAY
      ORDER BY timestamp LIMIT 10000 OFFSET ${offset}`);
    rows.push(...page.map(([event, user, ts, variant, session, step]) => ({ event, user, ts: ts * 1e3, variant, session, step })));
    if (page.length < 10000) return rows;
  }
}

// ---------- commands ----------
const cmds = {
  // The app as it is today: deploy main (or use a given URL) and walk it. Every run starts from this.
  async base(url) {
    const run = { id: 'base', base: true, workflow: 'onboarding', change: '', status: 'walking flows', log: [] };
    save(run);
    run.deployments = { control: url || deploy(controlDir(run), run, 'control') };
    await flows(run, ['control']);
    run.status = 'base';
    log(run, 'base', { screens: run.flows.control.nodes.length });
    console.log(`base: ${run.flows.control.nodes.length} screens at ${run.deployments.control}`);
  },

  // Developer describes the change in plain text; Droid builds it and we return a preview.
  async request(workflow, ...words) {
    const change = words.join(' ');
    need(workflow && change, 'request <workflow> "<what you want, in plain text>"');
    const name = slug(change.split(/\s+/).slice(0, 5).join(' '));
    const id = `${new Date().toISOString().slice(5, 10)}-${name}`;
    const base = existsSync(join(RUNS, 'base.json')) ? load('base') : null; // control = the walked base, no need to redo it
    const run = save({ id, workflow, branch: `exp/${id}`, name, change, status: 'requested', sim: SIM_DEFAULT, log: [],
      ...(base && { deployments: { control: base.deployments.control }, flows: { control: base.flows.control } }) });
    log(run, 'request', { change });
    await cmds.iterate(id);
  },

  // Droid builds (or revises, given feedback) the variant on its branch; prints a preview URL to review.
  async iterate(id, ...feedback) {
    const run = load(id), note = feedback.join(' ');
    const exists = sh('git', ['branch', '--list', run.branch]);
    sh('git', ['checkout', ...(exists ? [] : ['-b']), run.branch]);
    expoOnVercel();
    run.status = 'building'; log(run, 'build', { feedback: note || null });
    const summary = droid(note
      ? `Revise the change on this branch ("${run.change}") based on developer feedback: ${note}`
      : `The developer asked for this change to the "${run.workflow}" workflow: ${run.change}
Implement it.
Keep the diff minimal and keep the PostHog onboarding events (onboarding_step_viewed with step/step_name, onboarding_completed) firing for every step, renumbering steps if you add or remove any. Run lint/typecheck if available.`, 'medium');
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-m', `${run.name}: ${note || run.change}`]);
    sh('git', ['push', '-u', 'origin', run.branch]);
    log(run, 'built', { summary: summary.split('\n').filter(Boolean).slice(-6).join('\n').slice(0, 800) });
    run.status = 'validating'; save(run);
    const v = validate(run);
    log(run, 'validate', v);
    run.status = 'deploying'; save(run);
    const url = deploy(APP_DIR, run, 'test'); // Vercel runs the Expo web build; a failed build throws here
    v.checks.unshift({ name: 'Expo web build on Vercel', pass: !!url });
    run.deployments = { control: run.deployments?.control ?? deploy(controlDir(run), run, 'control'), test: url };
    run.status = 'walking flows'; save(run);
    await flows(run, run.flows?.control ? ['test'] : ['control', 'test']);
    run.status = v.pass && url ? 'in review' : 'needs revision'; run.validation = v;
    log(run, 'iterate', { feedback: note || null, previewUrl: url, validation: v.pass && !!url,
      screens: { control: run.flows.control?.nodes.length, test: run.flows.test?.nodes.length } });
    console.log(`preview: ${url}\nnot right? node factory.mjs iterate ${id} "<feedback>"   happy? node factory.mjs approve ${id}`);
  },

  // Designer is satisfied: publish both versions and start measuring. Usage stats exist only from here on.
  async approve(id) {
    const run = load(id);
    need(run.deployments?.control && run.deployments?.test, 'both deployments (run iterate first)');
    run.status = 'published';
    log(run, 'publish', run.deployments);
    const live = env.POSTHOG_PROJECT_API_KEY && env.POSTHOG_PERSONAL_API_KEY;
    await cmds.simulate(id, ...(live ? [] : ['--local']), String(env.SIM_USERS || 2000));
    await cmds.evaluate(id, ...(live ? [] : ['--local']));
  },

  // Re-walk both deployed versions (e.g. after a manual deploy).
  async walk(id) {
    const run = load(id);
    run.status = 'walking flows'; save(run);
    await flows(run);
    run.status = 'in review';
    log(run, 'iterate', { screens: { control: run.flows.control?.nodes.length, test: run.flows.test?.nodes.length } });
    console.log(Object.entries(run.flows).map(([v, g]) => `${v}: ${g.nodes.length} screens, ${g.edges.length} taps`).join('\n'));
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
    const fmt = (x) => x == null ? '—' : x <= 1 ? (x * 100).toFixed(1) + '%' : x.toFixed(1);
    const keys = Object.keys(m.control ?? m.test ?? {}).filter((k) => !k.startsWith('_') && k !== 'funnel');
    console.log('metric'.padEnd(22) + 'control'.padStart(10) + 'test'.padStart(10));
    for (const k of keys) console.log(k.padEnd(22) + fmt(m.control?.[k]).padStart(10) + fmt(m.test?.[k]).padStart(10));
    (m.control?.funnel ?? []).forEach((_, i) => console.log(`reached step ${i + 1}`.padEnd(22) + fmt(m.control.funnel[i]).padStart(10) + fmt(m.test?.funnel[i]).padStart(10)));
    console.log(`\n${v.decision}` + (v.primary ? ` — ${v.primary.metric} lift ${(v.primary.lift * 100).toFixed(1)}%, p=${v.primary.pValue.toFixed(4)}` : ''));
  },

  // Worker for the dashboard textbox: pull queued requests from Blob and run them one at a time.
  async watch() {
    const { list, del } = await import('@vercel/blob');
    need(env.BLOB_READ_WRITE_TOKEN, 'BLOB_READ_WRITE_TOKEN (vercel env pull .env.local)');
    console.log('watching for dashboard requests…');
    for (;;) {
      const { blobs } = await list({ prefix: 'requests/' });
      for (const b of blobs.sort((x, y) => x.pathname.localeCompare(y.pathname))) {
        const r = await (await fetch(b.url)).json();
        await del(b.url);
        console.log(`\n→ ${r.type ?? 'request'} ${r.id ?? r.workflow}: ${r.change ?? ''}`);
        try {
          if (r.type === 'iterate') await cmds.iterate(r.id, r.change);
          else if (r.type === 'approve') await cmds.approve(r.id);
          else await cmds.request(r.workflow, r.change);
        } catch (e) {
          console.error('failed:', e.message);
          const id = r.id ?? readdirSync(RUNS).filter((f) => f.endsWith('.json') && f !== 'index.json').sort().map((f) => f.slice(0, -5))
            .map(load).sort((x, y) => x.log[0].at.localeCompare(y.log[0].at)).at(-1)?.id;
          if (id) { const run = load(id); run.status = 'failed'; log(run, 'error', { message: e.message.slice(0, 500) }); }
        }
        await Promise.all(uploads);
      }
      await new Promise((ok) => setTimeout(ok, 4000));
    }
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
    const prod = (a) => a.reduce((x, y) => x * y, 1);
    assert(Math.abs(m.control.onboardingCompletion - prod(SIM_DEFAULT.control.stepPass)) < 0.03, 'control completion', m.control);
    assert(Math.abs(m.test.onboardingCompletion - prod(SIM_DEFAULT.test.stepPass)) < 0.03, 'test completion', m.test);
    assert(Math.abs(m.test.funnel[1] - 0.90) < 0.02 && m.test.funnel.length === 4, 'funnel', m.test.funnel);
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
try { await cmds[cmd](...args); }
catch (e) { // record failures on the run so the dashboard shows them
  const id = args[0];
  if (id && existsSync(join(RUNS, `${id}.json`))) { const run = load(id); run.status = 'failed'; log(run, 'error', { message: e.message.slice(0, 500) }); }
  console.error(e.message); process.exitCode = 1;
}
await Promise.all(uploads);
