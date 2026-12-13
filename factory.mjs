#!/usr/bin/env node
// Split-test factory. Droid iterates on a UI idea until the developer approves
// it, then both versions (control = main, test = the branch) go live on Vercel
// as separate deployments tagged with app_variant. PostHog collects engagement
// from both; `evaluate` scores them on the metrics in METRICS.md.
// Every step appends to runs/<id>.json so the loop is resumable and auditable.
import { Sentry } from './instrument.mjs'; // first, so it wraps everything below
import { execFileSync, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, rmSync, statSync, lstatSync, unlinkSync } from 'node:fs';
import { join, resolve, basename, extname } from 'node:path';

for (const f of ['.env', '.env.local']) try { process.loadEnvFile(new URL(f, import.meta.url)); } catch {}
const env = process.env;
let APP_DIR = resolve(env.APP_DIR || './app'); // switched per run by useRepo()
let PROJECT = env.VERCEL_PROJECT || basename(APP_DIR).toLowerCase();
const APPS = new URL('./apps/', import.meta.url).pathname;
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
  return run; // the worker's /runs endpoint serves these files to the dashboard
};
const uploads = new Set();
const log = (run, step, data) => { run.log.push({ at: new Date().toISOString(), step, ...data }); return save(run); };
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const shA = async (cmd, args, cwd = APP_DIR, opts = {}) => (await promisify(execFile)(cmd, args, { cwd, maxBuffer: 64e6, ...opts })).stdout.trim();
const droidA = (prompt, auto, cwd = APP_DIR) => shA('droid', ['exec', '--cwd', cwd, ...(auto ? ['--auto', auto] : []), prompt], cwd);
const droid = (prompt, auto, cwd = APP_DIR) => sh('droid', ['exec', '--cwd', cwd, '-r', env.DROID_REASONING || 'low', ...(auto ? ['--auto', auto] : []), prompt], cwd);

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

// GitHub repo (owner/name) → the local checkout the factory works in.
function useRepo(repo) {
  if (!repo) return; // CLI fallback: APP_DIR from env
  need(/^[\w.-]+\/[\w.-]+$/.test(repo), 'repo as owner/name');
  APP_DIR = join(APPS, repo.replace('/', '__'));
  PROJECT = env.VERCEL_PROJECT || slug(repo.split('/')[1]);
  mkdirSync(APPS, { recursive: true });
  if (!existsSync(APP_DIR)) sh('git', ['clone', '-q', `https://github.com/${repo}.git`, APP_DIR], APPS); // auth: gh helper locally, GH_TOKEN helper in the sandbox
  else sh('git', ['fetch', '-q', 'origin']);
  if (!existsSync(join(APP_DIR, 'node_modules'))) sh('npm', ['install', '--silent', '--no-audit', '--no-fund']);
}

// Expo web export on this machine: much faster than a remote Vercel build, and the walk can start
// before the upload finishes. Static output ('single') is forced for the build only; app.json is restored.
async function buildWeb(dir, run, variant) {
  const out = join(RUNS, `.web-${run.id}-${variant}`), site = join(out, '.vercel', 'output', 'static'); // Build Output API layout
  rmSync(out, { recursive: true, force: true });
  const appJson = join(dir, 'app.json'), orig = existsSync(appJson) ? readFileSync(appJson, 'utf8') : null;
  const conf = orig && JSON.parse(orig);
  if (conf?.expo?.web?.output && conf.expo.web.output !== 'single') { conf.expo.web.output = 'single'; writeFileSync(appJson, JSON.stringify(conf, null, 2)); }
  try {
    // --clear: checkouts share one build folder and Metro's file cache misses changes between commits
    await shA('npx', ['expo', 'export', '-p', 'web', '--clear', '--output-dir', site], dir,
      { env: { ...env, CI: '1', EXPO_PUBLIC_VARIANT: variant, EXPO_PUBLIC_EXPERIMENT_ID: run.id } });
  } finally { if (orig) writeFileSync(appJson, orig); }
  writeFileSync(join(out, '.vercel', 'output', 'config.json'),
    JSON.stringify({ version: 3, routes: [{ handle: 'filesystem' }, { src: '/(.*)', dest: '/index.html' }] }));
  return { out, site };
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.jpg': 'image/jpeg' };
// Static server with SPA fallback. root() is read per request so a hosted port can switch builds in place.
function serveRoot(root, port = 0, hostname = port ? '0.0.0.0' : '127.0.0.1') {
  return new Promise((ok) => {
    const srv = createServer((req, res) => {
      const dir = root();
      let f = join(dir, decodeURIComponent(new URL(req.url, 'http://x').pathname));
      if (!f.startsWith(dir) || !existsSync(f) || statSync(f).isDirectory()) f = join(dir, 'index.html');
      res.writeHead(200, { 'Content-Type': TYPES[extname(f)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(readFileSync(f));
    });
    srv.listen(port, hostname, () => ok({ url: `http://127.0.0.1:${srv.address().port}/`, close: () => srv.close() }));
  });
}
const serve = (dir) => serveRoot(() => dir); // throwaway local server for the walker

// Upload the prebuilt output; Vercel serves it without building anything.
async function deployStatic(dir) {
  const scope = env.VERCEL_SCOPE ? ['--scope', env.VERCEL_SCOPE] : [];
  try { await shA('vercel', ['project', 'inspect', PROJECT, ...scope], dir); }
  catch { await shA('vercel', ['project', 'add', PROJECT, ...scope], dir); } // first deploy of this app
  const out = await shA('vercel', ['deploy', dir, '--prebuilt', '--yes', '--project', PROJECT, ...scope], dir);
  await unprotect();
  try { return JSON.parse(out).deployment.url; } catch { return out.match(/https:\/\/\S+\.vercel\.app/)?.[0]; }
}

// Variant URLs must open signed out and inside iframes, so turn off Vercel Authentication.
async function unprotect() {
  const child = execFile('vercel', ['api', `/v9/projects/${PROJECT}${env.VERCEL_SCOPE ? `?slug=${env.VERCEL_SCOPE}` : ''}`, '-X', 'PATCH', '--input', '-']);
  child.stdin.end('{"ssoProtection":null}');
  await new Promise((ok) => child.on('close', ok));
}

// Walk one version; screenshots stay on the worker and are served from its /shots route.
async function walk(run, variant, url) {
  const { crawl } = await import('./crawl.mjs');
  const rel = `${run.id}/${variant}/${Date.now()}`, dir = join(RUNS, '.shots', rel);
  const g = await crawl(url, dir);
  for (const n of g.nodes) n.shot = `${env.SANDBOX_URL_API ?? ''}/shots/${rel}/${n.shot}`;
  return g;
}

// Build, walk locally (tree + fallback screenshots right away) and upload the build so the phones run it live.
// In the Sandbox the phones point straight at the worker's public ports; no upload, no Vercel login needed.
const PORTS = { control: 3000, test: 3001 }, hosted = {};
function host(variant, site) {
  const url = env[`SANDBOX_URL_${variant.toUpperCase()}`];
  if (!url) return null;
  if (!hosted[variant]) { hosted[variant] = { site }; serveRoot(() => hosted[variant].site, PORTS[variant]); }
  hosted[variant].site = site;
  return url;
}

// Sandbox: the active test runs on an Expo dev server over its checkout, so the walk skips the export.
// Started non-interactively it doesn't pick up file changes, so it restarts whenever the checkout moves to a new commit.
let dev = null;
async function devServer(dir, run) {
  const sha = sh('git', ['rev-parse', 'HEAD'], dir);
  if (!dev || dev.dir !== dir || dev.sha !== sha) {
    if (dev && dev.proc.exitCode === null) { dev.proc.kill(); await new Promise((ok) => dev.proc.once('exit', ok).once('error', ok)); } // don't wait on one that already exited
    const proc = spawn('npx', ['expo', 'start', '--web', '--no-dev', '--minify', '--clear', '--port', String(PORTS.test)], { cwd: dir, stdio: 'ignore', // no dev overlay
      env: { ...env, CI: '1', EXPO_NO_TELEMETRY: '1', EXPO_PUBLIC_VARIANT: 'test', EXPO_PUBLIC_EXPERIMENT_ID: run.id } });
    dev = { dir, proc, sha };
  }
  for (let i = 0; i < 90; i++) { // first bundle takes a few seconds
    try {
      const res = await fetch(`http://127.0.0.1:${PORTS.test}/`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) { // also build the client bundle now, so the phone's first load isn't the one waiting for it
        for (const src of (await res.text()).match(/src="(\/[^"]+\.js)"/g) ?? []) await fetch(`http://127.0.0.1:${PORTS.test}${src.slice(5, -1)}`).catch(() => {});
        return;
      }
    } catch {}
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  throw new Error('Expo dev server did not start');
}

async function ship(run, variant, dir) {
  if (variant === 'test' && env.SANDBOX_URL_TEST) {
    await devServer(dir, run);
    run.deployments = { ...run.deployments, test: env.SANDBOX_URL_TEST };
    // Cached walk: the phones run the new code live right away, so show the last known flow (this test's previous
    // round, else the base's) and refresh it from a real walk in the background.
    const cached = run.flows?.test ?? run.flows?.control;
    if (cached) {
      run.flows = { ...run.flows, test: { ...cached, stale: true } };
      const at = run.log.at(-1)?.at;
      walk(run, 'test', `http://127.0.0.1:${PORTS.test}/`).then((g) => {
        const latest = load(run.id);
        if (latest.log.findLast((l) => l.step === 'build')?.at > at) return; // a newer round started; its walk wins
        latest.flows = { ...latest.flows, test: g }; save(latest);
      }, (e) => console.error('background walk failed:', e.message));
      return save(run);
    }
    run.flows = { ...run.flows, test: await walk(run, 'test', `http://127.0.0.1:${PORTS.test}/`) };
    return save(run);
  }
  const { out, site } = await buildWeb(dir, run, variant), local = await serve(site);
  const sandboxUrl = host(variant, site);
  const deployed = sandboxUrl ? Promise.resolve(sandboxUrl) : deployStatic(out); // laptop: prebuilt upload (~15s)
  try { run.flows = { ...run.flows, [variant]: await walk(run, variant, local.url) }; run.builds = { ...run.builds, [variant]: out }; save(run); }
  finally { local.close(); }
  run.deployments = { ...run.deployments, [variant]: await deployed };
  save(run);
}

// A detached checkout next to the app for building, so builds never touch the tree Droid and the reviewer use.
function buildDir(ref, name) {
  const wt = join(RUNS, `.wt-${basename(APP_DIR)}-${name}`);
  const sha = sh('git', ['rev-parse', ref]); // resolve in the app repo: inside the worktree "HEAD" would mean its own old commit
  if (!existsSync(wt)) sh('git', ['worktree', 'add', '-q', '--detach', wt, sha]);
  else sh('git', ['checkout', '-q', '--force', '--detach', sha], wt);
  // A real node_modules, hard-linked (fast, no extra disk). A symlink makes Expo Router resolve the app's screens
  // through it into the main checkout, so every build would compile whatever branch that checkout is on.
  const nm = join(wt, 'node_modules');
  if (existsSync(nm) && lstatSync(nm).isSymbolicLink()) unlinkSync(nm);
  if (!existsSync(nm)) sh('cp', ['-al', join(APP_DIR, 'node_modules'), nm], wt);
  return wt;
}
const controlDir = () => { sh('git', ['fetch', '-q', 'origin', 'main']); return buildDir('origin/main', 'control'); };

// Factory Primitives validation: does the Droid-built artifact do what was asked without breaking measurement?
async function validate(run) {
  const grep = (word, ref = 'HEAD') => { try { return !!sh('git', ['grep', '-l', word, ref, '--', ':!node_modules']); } catch { return false; } };
  const tracked = ['onboarding_step_viewed', 'onboarding_completed'].filter((w) => grep(w, 'origin/main'));
  const events = tracked.length // only applies once the app sends analytics events
    ? { name: 'Analytics events still in code', pass: tracked.every((w) => grep(w)) }
    : { name: 'Analytics events (app has none yet)', pass: true, note: 'skipped' };
  let review;
  const ask = (prompt) => droidA(prompt).catch(() => droidA(prompt)); // one retry: transient start-up failures happen
  try {
    review = lastJson(await ask(`You are reviewing a change on this branch (compare with \`git diff origin/main...HEAD\`; if origin/main is missing use the full tree).
The developer asked for: "${run.change}"${(() => { const fb = run.log.filter((l) => l.step === 'build' && l.feedback).map((l) => `"${l.feedback}"`);
  return fb.length ? `\nThen gave this feedback, in order (later feedback overrides earlier wording): ${fb.join(', ')}` : ''; })()}
Check: (1) the diff implements that request as amended by the feedback; (2) nothing outside the request changed behavior; (3) if origin/main sends onboarding analytics events (onboarding_step_viewed, onboarding_completed), they still fire correctly; if it sends none, mark this check passed with note "not applicable". Do not edit files.
Reply with only JSON: {"pass": true|false, "checks": [{"name": "...", "pass": true|false, "note": "..."}]}`));
  } catch (e) { review = { pass: false, checks: [{ name: 'Droid review', pass: false, note: `review didn't run: ${(e.stderr || e.message).trim().split('\n').slice(-3).join(' ').slice(-300)}` }] }; }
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
async function start({ workflow = 'onboarding', change, repo }) {
  need(change, 'request <workflow> "<what you want, in plain text>"');
  const name = slug(change.split(/\s+/).slice(0, 5).join(' '));
  const id = `${new Date().toISOString().slice(5, 10)}-${name}`;
  const base = existsSync(join(RUNS, 'base.json')) ? load('base') : null; // reuse the walked base as control
  const same = base?.flows?.control && (base.repo ?? null) === (repo ?? null);
  const run = save({ id, repo: repo ?? null, workflow, branch: `exp/${id}`, name, change, status: 'requested', sim: SIM_DEFAULT, log: [],
    ...(same && { builds: { control: base.builds?.control }, deployments: { control: base.deployments?.control }, flows: { control: base.flows.control } }) });
  log(run, 'request', { change, repo });
  await cmds.iterate(id);
}

const cmds = {
  // The app as it is today (main of the repo, or any URL): build, walk, deploy. Every run starts from this.
  async base(arg) {
    const repo = arg && !arg.startsWith('http') ? arg : !arg ? env.APP_REPO : undefined;
    useRepo(repo);
    const run = save({ id: 'base', base: true, repo: repo ?? null, workflow: 'onboarding', change: '', status: 'walking flows', log: [] });
    if (arg?.startsWith('http')) { run.flows = { control: await walk(run, 'control', arg) }; }
    else await ship(run, 'control', controlDir());
    run.status = 'base';
    log(run, 'base', { repo: run.repo, screens: run.flows.control.nodes.length });
    console.log(`base: ${run.flows.control.nodes.length} screens`);
  },

  // Developer describes the change in plain text; Droid builds it and we return a preview.
  async request(workflow, ...words) { return start({ workflow, change: words.join(' '), repo: env.APP_REPO }); },

  // Droid builds (or revises, given feedback) the variant on its branch, then build/walk/deploy/validate run together.
  async iterate(id, ...feedback) {
    const run = load(id), note = feedback.join(' ');
    useRepo(run.repo);
    const exists = sh('git', ['branch', '--list', run.branch]);
    sh('git', ['checkout', '-q', ...(exists ? [run.branch] : ['-b', run.branch, 'origin/main'])]);
    run.status = 'building'; log(run, 'build', { feedback: note || null });
    const files = sh('git', ['ls-files', '--', `*${run.workflow}*`]).split('\n').filter(Boolean).slice(0, 20).join(', ');
    const summary = droid(`${note
      ? `Revise the change on this branch ("${run.change}") based on developer feedback: ${note}`
      : `The developer asked for this change to the "${run.workflow}" workflow: ${run.change}\nImplement it.`}
Start from these files: ${files || 'the app router screens'} (and components they import).
Keep the diff minimal. Do not run lint, typecheck, tests, builds or installs; the factory builds and checks the app itself.
If the app sends analytics events for this workflow, keep them firing for every step.`, 'medium');
    // Lint/typecheck runs can install tools and rewrite the lockfile; drop that unless package.json really changed.
    if (!sh('git', ['status', '--porcelain', 'package.json'])) sh('git', ['checkout', '--', 'package-lock.json']);
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-q', '--allow-empty', '-m', `${run.name}: ${note || run.change}`]); // a no-op round still rebuilds
    log(run, 'built', { summary: summary.split('\n').filter(Boolean).slice(-6).join('\n').slice(0, 800) });
    run.status = 'walking flows'; run.validation = null; save(run);
    // The review runs alongside and doesn't hold up "Ready"; its checks land on the run when it finishes.
    const review = validate(run);
    await Promise.all([ship(run, 'test', buildDir('HEAD', 'test')), run.flows?.control ? null : ship(run, 'control', controlDir()),
      shA('git', ['push', '-q', '-u', 'origin', run.branch])]);
    run.status = 'in review'; run.validation = { pending: true, checks: [{ name: 'Expo web build', pass: true }] };
    log(run, 'iterate', { feedback: note || null, screens: { control: run.flows.control?.nodes.length, test: run.flows.test?.nodes.length } });
    console.log(`ready for review: ${run.flows.test.nodes.length} screens`);
    review.then((v) => {
      const latest = load(id); // another round may have started meanwhile
      if (latest.log.at(-1)?.at !== run.log.at(-1)?.at) return;
      v.checks.unshift({ name: 'Expo web build', pass: true });
      latest.validation = v; if (!v.pass) latest.status = 'needs revision';
      log(latest, 'validate', { pass: v.pass });
    }, (e) => console.error('review failed:', e.message));
  },

  // Designer is satisfied: publish both versions and start measuring. Usage stats exist only from here on.
  async approve(id) {
    const run = load(id);
    need(run.deployments?.control && run.deployments?.test, 'both versions (run iterate first)');
    run.status = 'published';
    log(run, 'publish', run.deployments);
    const live = env.POSTHOG_PROJECT_API_KEY && env.POSTHOG_PERSONAL_API_KEY;
    await cmds.simulate(id, ...(live ? [] : ['--local']), String(env.SIM_USERS || 2000));
    await cmds.evaluate(id, ...(live ? [] : ['--local']));
  },

  // Re-run Droid's review for a test (e.g. after a transient failure).
  async review(id) {
    const run = load(id);
    useRepo(run.repo);
    sh('git', ['checkout', '-q', run.branch]);
    const v = await validate(run);
    v.checks.unshift({ name: 'Expo web build', pass: true });
    run.validation = v; if (run.status === 'in review' || run.status === 'needs revision') run.status = v.pass ? 'in review' : 'needs revision';
    log(run, 'validate', { pass: v.pass });
    console.log(v.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'} ${c.name}`).join('\n'));
  },

  // Refresh a test's screenshots from its own commit (the live test port only ever serves the active test).
  // Builds the branch tip separately, walks it locally, and never changes the test's status.
  async walk(id) {
    const run = load(id);
    useRepo(run.repo);
    sh('git', ['fetch', '-q', 'origin', run.branch]);
    const { site } = await buildWeb(buildDir(`origin/${run.branch}`, 'snap'), run, 'test'), local = await serve(site);
    try { run.flows = { ...run.flows, test: await walk(run, 'test', local.url) }; } finally { local.close(); }
    save(run);
    console.log(`test: ${run.flows.test.nodes.length} screens, ${run.flows.test.edges.length} taps`);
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

  // The worker is also the backend: the Vercel API routes forward /runs and /request here (port 3002).
  async watch() {
    const queue = [];
    const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
    createServer(async (req, res) => {
      const { pathname } = new URL(req.url, 'http://x');
      if (req.method === 'GET' && pathname === '/runs') {
        const runs = readdirSync(RUNS).filter((f) => f.endsWith('.json') && f !== 'index.json').map((f) => load(f.slice(0, -5)));
        return json(res, 200, { runs: runs.sort((a, b) => (b.log[0]?.at ?? '').localeCompare(a.log[0]?.at ?? '')), pending: queue.length });
      }
      if (req.method === 'POST' && pathname === '/request') {
        let body = ''; for await (const c of req) body += c;
        queue.push(JSON.parse(body)); return json(res, 200, { queued: true, pending: queue.length });
      }
      if (req.method === 'GET' && pathname.startsWith('/shots/')) {
        const f = join(RUNS, '.shots', pathname.slice(7));
        if (!f.startsWith(join(RUNS, '.shots')) || !existsSync(f)) return json(res, 404, { error: 'not found' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }); return res.end(readFileSync(f));
      }
      json(res, 404, { error: 'not found' });
    }).listen(Number(env.WORKER_PORT || 3002), '0.0.0.0');
    // Serve what was live before a restart: the base app and the test with the latest activity (only one test is live).
    const all = readdirSync(RUNS).filter((f) => f.endsWith('.json') && f !== 'index.json').map((f) => load(f.slice(0, -5)));
    const live = all.filter((r) => !r.base && r.flows?.test).sort((a, b) => (b.log.at(-1)?.at ?? '').localeCompare(a.log.at(-1)?.at ?? ''))[0];
    const site = (out) => join(out, '.vercel', 'output', 'static');
    const b0 = all.find((r) => r.base);
    if (b0?.builds?.control && existsSync(site(b0.builds.control))) host('control', site(b0.builds.control));
    if (live && env.SANDBOX_URL_TEST) { useRepo(live.repo); const wt = join(RUNS, `.wt-${basename(APP_DIR)}-test`); if (existsSync(wt)) devServer(wt, live).catch((e) => console.error(e.message)); }
    else if (live?.builds?.test && existsSync(site(live.builds.test))) host('test', site(live.builds.test));
    console.log('worker listening; waiting for requests…');
    for (;;) {
      const r = queue.shift();
      if (!r) { await new Promise((ok) => setTimeout(ok, 300)); continue; }
      console.log(`\n→ ${r.type ?? 'request'} ${r.id ?? r.repo ?? ''}: ${r.change ?? ''}`);
      try {
        if (r.type === 'iterate') await cmds.iterate(r.id, r.change);
        else if (r.type === 'approve') await cmds.approve(r.id);
        else if (r.type === 'base') await cmds.base(r.repo);
        else await start({ workflow: r.workflow, change: r.change, repo: r.repo });
      } catch (e) {
        Sentry.captureException(e, { tags: { request: r.type ?? 'request' } });
        console.error('failed:', e.message);
        const id = r.id ?? readdirSync(RUNS).filter((f) => f.endsWith('.json') && f !== 'index.json' && f !== 'base.json').map((f) => load(f.slice(0, -5)))
          .sort((x, y) => x.log[0].at.localeCompare(y.log[0].at)).at(-1)?.id ?? (r.type === 'base' ? 'base' : null);
        if (id && existsSync(join(RUNS, `${id}.json`))) { const run = load(id); run.status = 'failed'; log(run, 'error', { message: e.message.slice(0, 500) }); }
      }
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
  if (!['walk', 'review'].includes(cmd) && id && existsSync(join(RUNS, `${id}.json`))) { const run = load(id); run.status = 'failed'; log(run, 'error', { message: e.message.slice(0, 500) }); }
  Sentry.captureException(e, { tags: { cmd } });
  console.error(e.message); process.exitCode = 1;
}
await Promise.all(uploads);
await Sentry.flush(2000);
