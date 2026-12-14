#!/usr/bin/env node
// Split-test factory. Droid iterates on a UI idea until the developer approves
// it, then both versions (control = main, test = the branch) go live on Vercel
// as separate deployments tagged with app_variant. PostHog collects engagement
// from both; `evaluate` scores them on the metrics in METRICS.md.
// Every step appends to runs/<id>.json so the loop is resumable and auditable.
import { Sentry } from './instrument.mjs'; // first, so it wraps everything below
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, rmSync, statSync, renameSync } from 'node:fs';
import { join, resolve, basename, extname } from 'node:path';

for (const f of ['.env', '.env.local']) try { process.loadEnvFile(new URL(f, import.meta.url)); } catch {}
const env = process.env;
let APP_DIR = resolve(env.APP_DIR || './app'); // switched per run by useRepo()
const APPS = new URL('./apps/', import.meta.url).pathname;
const PH_HOST = env.POSTHOG_HOST || 'https://us.posthog.com';
const PH_INGEST = env.POSTHOG_INGEST_HOST || 'https://us.i.posthog.com';
const RUNS = env.RUNS_DIR ? resolve(env.RUNS_DIR) + '/' : new URL('./runs/', import.meta.url).pathname;
const SHOTS = join(RUNS, '.shots'), BUILDS = join(RUNS, '.builds');
const DAY = 86400e3;
mkdirSync(RUNS, { recursive: true });

const sh = (cmd, args, cwd = APP_DIR) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const need = (v, name) => { if (!v) throw new Error(`set ${name}`); return v; };
const load = (id) => JSON.parse(readFileSync(join(RUNS, `${need(id, 'run id')}.json`), 'utf8'));
const save = (run) => {
  const f = join(RUNS, `${run.id}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify(run, null, 2) + '\n'); renameSync(`${f}.tmp`, f); // atomic: a crash can't leave half a file
  return run;
};
// Read-modify-write in one synchronous step. Anything that writes after an await goes through this, so a walk or
// review finishing in the background is never overwritten by a stale copy.
const update = (id, fn) => { const run = load(id); fn(run); return save(run); };
const runIds = () => readdirSync(RUNS).filter((f) => /^[^.].*\.json$/.test(f) && f !== 'index.json').map((f) => f.slice(0, -5));
const allRuns = () => runIds().flatMap((id) => { try { return [load(id)]; } catch { return []; } }); // one unreadable file doesn't take the list down
const log = (run, step, data) => { run.log.push({ at: new Date().toISOString(), step, ...data }); return save(run); };
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const shA = async (cmd, args, cwd = APP_DIR, opts = {}) => (await promisify(execFile)(cmd, args, { cwd, maxBuffer: 64e6, ...opts })).stdout.trim();
const droidA = (prompt, auto, cwd = APP_DIR) => shA('droid', ['exec', '--cwd', cwd, ...(auto ? ['--auto', auto] : []), prompt], cwd);
// Async, so the worker keeps answering the dashboard while Droid works.
const droid = (prompt, auto, cwd = APP_DIR) => shA('droid', ['exec', '--cwd', cwd, '-r', env.DROID_REASONING || 'low', ...(auto ? ['--auto', auto] : []), prompt], cwd);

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
const appDir = (repo) => (repo ? join(APPS, repo.replace('/', '__')) : APP_DIR);
// Anything that talks to GitHub is async with a timeout and never prompts: a stalled network must not freeze the worker.
const gitNet = (args, app = APP_DIR, ms = 45000) => shA('git', args, app, { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: ms });
const fetchMain = (app) => gitNet(['fetch', '-q', 'origin', 'main'], app).catch((e) => console.error('fetch failed, using the refs already here:', (e.stderr || e.message).trim().slice(-120)));
async function useRepo(repo) {
  if (!repo) { if (!existsSync(APP_DIR)) throw new Error('load an app first'); return; } // CLI fallback: APP_DIR from env
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('repo should be owner/name');
  APP_DIR = appDir(repo);
  mkdirSync(APPS, { recursive: true });
  if (!existsSync(join(APP_DIR, '.git'))) { rmSync(APP_DIR, { recursive: true, force: true }); await gitNet(['clone', '-q', `https://github.com/${repo}.git`, APP_DIR], APPS, 120000); } // auth: gh helper locally, GH_TOKEN helper in the sandbox
  else await fetchMain(APP_DIR);
  if (!existsSync(join(APP_DIR, 'node_modules'))) await shA('npm', ['install', '--silent', '--no-audit', '--no-fund'], APP_DIR);
}
const revOf = (ref, app = APP_DIR) => { try { return sh('git', ['rev-parse', '-q', '--verify', ref], app); } catch { return null; } };

// ---------- builds: one static export per commit ----------
// The walker and the live phones both read the same folder, so a screenshot and a live phone can't disagree
// about which code they show, and every walk is stamped with the commit it was taken from.
const queueOn = (lock) => (fn) => { const p = lock.tail.then(() => fn()); lock.tail = p.catch(() => {}); return p; };
const building = queueOn({ tail: Promise.resolve() }), reviewing = queueOn({ tail: Promise.resolve() }); // one checkout each

// A detached checkout of one commit next to the app, so builds and reviews never touch the tree Droid edits.
async function checkoutAt(app, sha, name, deps = true) {
  const wt = join(RUNS, `.wt-${basename(app)}-${name}`);
  if (existsSync(wt)) { sh('git', ['checkout', '-q', '--force', '--detach', sha], wt); sh('git', ['clean', '-qfd', '-e', 'node_modules', '-e', '.rf-deps'], wt); }
  else { sh('git', ['worktree', 'prune'], app); sh('git', ['worktree', 'add', '-q', '--force', '--detach', wt, sha], app); }
  if (!deps) return wt;
  // node_modules has to be real files inside the checkout: through a symlink Expo Router resolves the app's screens
  // in the main checkout and builds whatever branch that is on. Hard links are fast and take no extra disk.
  // A commit that changes the lockfile gets its own install.
  const lock = (ref) => revOf(`${ref}:package-lock.json`, app) ?? 'none';
  const want = lock(sha) === lock('origin/main') ? 'main' : lock(sha), nm = join(wt, 'node_modules'), mark = join(wt, '.rf-deps');
  if (!existsSync(nm) || !existsSync(mark) || readFileSync(mark, 'utf8') !== want) {
    rmSync(nm, { recursive: true, force: true });
    if (want === 'main') await shA('cp', ['-al', join(app, 'node_modules'), nm], wt);
    else await shA('npm', ['ci', '--silent', '--no-audit', '--no-fund'], wt);
    writeFileSync(mark, want);
  }
  return wt;
}

const buildPath = (app, sha, variant) => join(BUILDS, basename(app), `${sha}-${variant}`);
// Export a commit once; asking again for the same commit returns the same folder.
const buildFor = (app, sha, variant, experiment) => building(async () => {
  const dir = buildPath(app, sha, variant), tmp = `${dir}.tmp`;
  if (existsSync(join(dir, '.done'))) return dir;
  const wt = await checkoutAt(app, sha, 'build');
  rmSync(tmp, { recursive: true, force: true }); mkdirSync(join(BUILDS, basename(app)), { recursive: true });
  // Static output is forced for this build only; the checkout is reset before its next use.
  const appJson = join(wt, 'app.json');
  try {
    const conf = JSON.parse(readFileSync(appJson, 'utf8'));
    if (conf.expo?.web?.output && conf.expo.web.output !== 'single') { conf.expo.web.output = 'single'; writeFileSync(appJson, JSON.stringify(conf, null, 2)); }
  } catch {} // no app.json, or not plain JSON: export with the app's own settings
  await shA('npx', ['expo', 'export', '-p', 'web', '--clear', '--output-dir', tmp], wt,
    { env: { ...env, CI: '1', EXPO_NO_TELEMETRY: '1', EXPO_PUBLIC_VARIANT: variant, EXPO_PUBLIC_EXPERIMENT_ID: experiment } });
  if (!existsSync(join(tmp, 'index.html'))) throw new Error('expo export produced no index.html');
  rmSync(dir, { recursive: true, force: true }); renameSync(tmp, dir); writeFileSync(join(dir, '.done'), sha);
  return dir;
});

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.jpg': 'image/jpeg' };
// The dashboard opens live screens with ?rf_fresh=1 so the app starts from a clean phone each time; without it,
// finishing onboarding once in a live phone would redirect every later onboarding screen to home.
const FRESH = '<script>if(/[?&]rf_fresh=/.test(location.search))try{localStorage.clear();sessionStorage.clear()}catch(e){}</script>';
// Static server with SPA fallback. root() is read per request, so a public port can switch builds in place.
function serveRoot(root, port = 0, hostname = port ? '0.0.0.0' : '127.0.0.1') {
  return new Promise((ok, fail) => {
    const srv = createServer((req, res) => {
      try {
        const dir = root();
        if (!dir) { res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end('Nothing is live here yet.'); }
        const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        let f = join(dir, path);
        if (!f.startsWith(dir) || !existsSync(f) || statSync(f).isDirectory()) f = join(dir, 'index.html');
        const html = extname(f) === '.html', hashed = /^\/(_expo|assets)\//.test(path); // Expo content-hashes these
        res.writeHead(200, { 'Content-Type': MIME[extname(f)] ?? 'application/octet-stream',
          'Cache-Control': !html && hashed ? 'public, max-age=31536000, immutable' : 'no-store' });
        res.end(html ? readFileSync(f, 'utf8').replace(/<head[^>]*>/i, (m) => m + FRESH) : readFileSync(f));
      } catch { res.writeHead(400); res.end(); }
    });
    srv.once('error', fail);
    srv.listen(port, hostname, () => ok({ url: `http://127.0.0.1:${srv.address().port}/`, close: () => srv.close() }));
  });
}

// The two public ports and what each serves right now. Only the worker binds them.
const PORTS = { control: Number(env.PORT_CONTROL || 3000), test: Number(env.PORT_TEST || 3001) };
const live = { control: null, test: null }; // { sha, dir, id }
let serving = false;
function host(variant, dir, sha, id = null) {
  if (!serving) return;
  live[variant] = dir ? { sha, dir, id } : null;
  writeFileSync(join(RUNS, '.live.json'), JSON.stringify({ test: live.test?.id ?? null }));
}
const publicUrl = (variant) => env[`SANDBOX_URL_${variant.toUpperCase()}`] ?? `http://localhost:${PORTS[variant]}`;
const liveState = () => ({ control: live.control?.sha ?? null, test: live.test ? { id: live.test.id, sha: live.test.sha } : null });

// Walk a build and keep its screenshots under the run. The result carries the commit it shows.
async function walkBuild(id, variant, dir, sha) {
  const { crawl } = await import('./crawl.mjs');
  const rel = `${id}/${variant}/${sha.slice(0, 12)}-${Date.now()}`, local = await serveRoot(() => dir);
  try {
    const g = await crawl(local.url, join(SHOTS, rel));
    for (const n of g.nodes) n.shot = `${rel}/${n.shot}`; // relative; the dashboard asks /api/shot for it
    return { ...g, sha, at: new Date().toISOString() };
  } finally { local.close(); }
}

// Bring one side of a run to a commit: build it (once per commit), put it on its public port, walk it.
// A run's flow for a side is valid only while flows[side].sha === shas[side]; nothing else marks staleness.
async function ship(id, variant, sha, app, { background = false, goLive = true } = {}) {
  const dir = await buildFor(app, sha, variant, variant === 'control' ? 'base' : id);
  if (goLive) host(variant, dir, sha, variant === 'test' ? id : null);
  const run = update(id, (r) => { r.shas = { ...r.shas, [variant]: sha }; r.deployments = { ...r.deployments, [variant]: publicUrl(variant) }; delete r.walkError; });
  if (run.flows?.[variant]?.sha === sha) return; // this commit is already walked
  const walkIt = async () => {
    const g = await walkBuild(id, variant, dir, sha).catch(() => walkBuild(id, variant, dir, sha)); // one retry
    update(id, (r) => { if (r.shas?.[variant] === sha) r.flows = { ...r.flows, [variant]: g }; }); // a newer round's walk wins
  };
  if (!background) return walkIt();
  walkIt().catch((e) => {
    console.error(`walk of ${id} failed:`, e.message);
    try { update(id, (r) => { if (r.shas?.[variant] === sha) r.walkError = e.message.slice(0, 200); }); } catch {} // run deleted meanwhile
  });
}

// Factory Primitives validation: does the Droid-built artifact do what was asked without breaking measurement?
// Runs in its own checkout of the commit, so a later request switching branches can't change what gets reviewed.
const validate = (run, sha, app) => reviewing(async () => {
  const grep = (word, ref) => { try { return !!sh('git', ['grep', '-l', word, ref, '--', ':!node_modules'], app); } catch { return false; } };
  const tracked = ['onboarding_step_viewed', 'onboarding_completed'].filter((w) => grep(w, 'origin/main'));
  const events = tracked.length // only applies once the app sends analytics events
    ? { name: 'Analytics events still in code', pass: tracked.every((w) => grep(w, sha)) }
    : { name: 'Analytics events (app has none yet)', pass: true, note: 'skipped' };
  let review;
  try {
    const wt = await checkoutAt(app, sha, 'review', false);
    const ask = (prompt) => droidA(prompt, undefined, wt).catch(() => droidA(prompt, undefined, wt)); // one retry: transient start-up failures happen
    review = lastJson(await ask(`You are reviewing the change in this checkout (compare with \`git diff origin/main...HEAD\`; if origin/main is missing use the full tree).
The developer asked for: "${run.change}"${(() => { const fb = run.log.filter((l) => l.step === 'build' && l.feedback).map((l) => `"${l.feedback}"`);
  return fb.length ? `\nThen gave this feedback, in order (later feedback overrides earlier wording): ${fb.join(', ')}` : ''; })()}
Check: (1) the diff implements that request as amended by the feedback; (2) nothing outside the request changed behavior; (3) if origin/main sends onboarding analytics events (onboarding_step_viewed, onboarding_completed), they still fire correctly; if it sends none, mark this check passed with note "not applicable". Do not edit files.
Reply with only JSON: {"pass": true|false, "checks": [{"name": "...", "pass": true|false, "note": "..."}]}`));
  } catch (e) { review = { pass: false, checks: [{ name: 'Droid review', pass: false, note: `review didn't run: ${(e.stderr || e.message).trim().split('\n').slice(-3).join(' ').slice(-300)}` }] }; }
  const checks = [{ name: 'Expo web build', pass: true }, events, ...(review.checks ?? [])];
  return { pass: checks.every((c) => c.pass), checks };
});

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
let current = null; // the job the worker is on: { type, id }

const tipOf = (branch, app = APP_DIR) => revOf(`refs/heads/${branch}`, app) ?? revOf(`refs/remotes/origin/${branch}`, app); // local first: a push may have failed
const WORKING = ['requested', 'building', 'validating', 'walking flows', 'deploying'];

// Create the test's record the moment it's asked for, so the dashboard can open its page straight away.
// The id names the branch too, so it must be new in both places: a reused branch would stack this test on an old one.
function reserve({ workflow = 'onboarding', change, repo }) {
  if (!change) throw new Error('request <workflow> "<what you want, in plain text>"');
  const app = appDir(repo), known = existsSync(join(app, '.git'));
  const taken = (id) => existsSync(join(RUNS, `${id}.json`)) || (known && !!tipOf(`exp/${id}`, app));
  const stem = `${new Date().toISOString().slice(5, 10)}-${slug(change.split(/\s+/).slice(0, 5).join(' '))}`;
  let id = stem;
  for (let n = 2; taken(id); n++) id = `${stem.slice(0, 56)}-${n}`;
  const base = existsSync(join(RUNS, 'base.json')) ? load('base') : null; // reuse the walked base as control
  const same = base?.flows?.control?.sha && base.flows.control.sha === base.shas?.control && (base.repo ?? null) === (repo ?? null);
  save({ id, repo: repo ?? null, workflow, branch: `exp/${id}`, name: id.slice(6), change, status: 'requested', sim: SIM_DEFAULT,
    log: [{ at: new Date().toISOString(), step: 'request', change, repo }],
    ...(same && { shas: { control: base.shas.control }, deployments: { control: base.deployments.control }, flows: { control: base.flows.control } }) });
  return id;
}

async function start(r) {
  const id = r.id ?? reserve(r); // from the dashboard the record already exists
  if (current) current.id = id;
  const run = load(id);
  await useRepo(run.repo);
  if (tipOf(run.branch) && !run.log.some((l) => l.step === 'build')) throw new Error(`branch ${run.branch} already exists in the app's repo`); // never stack on an old test
  await cmds.iterate(id);
}

// Bring a test's build and screenshots back in line with its branch (after a restart, or on demand).
// With finish, also complete a round that was interrupted after Droid had committed.
async function refresh(id, finish = false) {
  const run = load(id);
  if (run.base) return;
  await useRepo(run.repo);
  if (!revOf(`refs/heads/${run.branch}`)) await gitNet(['fetch', '-q', 'origin', run.branch]).catch(() => {}); // a fresh worker only has what's on GitHub
  const app = APP_DIR, tip = tipOf(run.branch);
  if (!tip) throw new Error(`branch ${run.branch} is gone`);
  const base = existsSync(join(RUNS, 'base.json')) ? load('base') : null;
  if (!run.shas?.control && base?.shas?.control && base.flows?.control?.sha === base.shas.control && (base.repo ?? null) === (run.repo ?? null))
    update(id, (r) => { r.shas = { ...r.shas, control: base.shas.control }; r.deployments = { ...r.deployments, control: base.deployments.control }; r.flows = { ...r.flows, control: base.flows.control }; });
  await ship(id, 'test', tip, app, { goLive: false });
  if (finish) update(id, (r) => { r.status = 'in review'; r.log.push({ at: new Date().toISOString(), step: 'iterate', sha: tip, recovered: true }); });
}

// Put a test (and its control) on the public ports. Instant: its build already exists.
function activate(id) {
  const r = load(id), app = appDir(r.repo);
  if (!r.shas?.test || !existsSync(join(buildPath(app, r.shas.test, 'test'), '.done'))) return false;
  if (r.shas.control && live.control?.sha !== r.shas.control && existsSync(join(buildPath(app, r.shas.control, 'control'), '.done')))
    host('control', buildPath(app, r.shas.control, 'control'), r.shas.control);
  host('test', buildPath(app, r.shas.test, 'test'), r.shas.test, id);
  return true;
}

// Delete a test: its record, screenshots and any build nothing else uses. Its branch stays in the app's repo.
function remove(id) {
  if (load(id).base) throw new Error("the base app can't be deleted");
  for (const f of [`${id}.json`, `${id}.events.jsonl`]) rmSync(join(RUNS, f), { force: true });
  rmSync(join(SHOTS, id), { recursive: true, force: true });
  if (live.test?.id === id) host('test', null);
  const keep = new Set([...allRuns().flatMap((r) => Object.entries(r.shas ?? {})), ['control', live.control?.sha], ['test', live.test?.sha]].map(([v, sha]) => `${sha}-${v}`));
  for (const app of existsSync(BUILDS) ? readdirSync(BUILDS) : [])
    for (const d of readdirSync(join(BUILDS, app))) if (!keep.has(d.replace(/\.tmp$/, ''))) rmSync(join(BUILDS, app, d), { recursive: true, force: true });
}

const cmds = {
  // The app as it is today (main of the repo): build, walk, put it on the control port. Every test starts from this.
  async base(arg) {
    const repo = arg || env.APP_REPO || undefined;
    await useRepo(repo); // fetches main
    const app = APP_DIR;
    const prev = existsSync(join(RUNS, 'base.json')) ? load('base') : null, kept = prev && (prev.repo ?? null) === (repo ?? null) ? prev : null; // same app: reuse its walk if main hasn't moved
    save({ id: 'base', base: true, repo: repo ?? null, workflow: 'onboarding', change: '', status: 'walking flows', log: [],
      ...(kept?.shas && { shas: kept.shas, deployments: kept.deployments, flows: kept.flows }) });
    await ship('base', 'control', revOf('origin/main'), app);
    const run = update('base', (r) => { r.status = 'base'; r.log.push({ at: new Date().toISOString(), step: 'base', repo: r.repo, sha: r.shas.control, screens: r.flows.control.nodes.length }); });
    console.log(`base: ${run.flows.control.nodes.length} screens at ${run.shas.control.slice(0, 7)}`);
  },

  // Developer describes the change in plain text; Droid builds it and we return a preview.
  async request(workflow, ...words) { return start({ workflow, change: words.join(' '), repo: env.APP_REPO }); },

  // Droid builds (or revises, given feedback) the variant on its branch. The commit is then exported once; the
  // After phone runs that export live, and the walk and Droid's review of the same commit finish in the background.
  async iterate(id, ...feedback) {
    const note = feedback.join(' ');
    let run = load(id);
    if (run.base) throw new Error('pick a test, not the base app');
    await useRepo(run.repo); // fetches main
    const app = APP_DIR, at = () => new Date().toISOString();
    sh('git', ['reset', '-q', '--hard']); sh('git', ['clean', '-qfd', '-e', 'node_modules']); // nothing left over from an interrupted round
    sh('git', ['checkout', '-q', ...(revOf(`refs/heads/${run.branch}`) ? [run.branch] : ['-b', run.branch, 'origin/main'])]);
    run = update(id, (r) => { r.status = 'building'; r.validation = null; r.log.push({ at: at(), step: 'build', feedback: note || null }); });
    const files = sh('git', ['ls-files', '--', `*${run.workflow}*`]).split('\n').filter(Boolean).slice(0, 20).join(', ');
    const summary = await droid(`${note
      ? `Revise the change on this branch ("${run.change}") based on developer feedback: ${note}`
      : `The developer asked for this change to the "${run.workflow}" workflow: ${run.change}\nImplement it.`}
Start from these files: ${files || 'the app router screens'} (and components they import).
Keep the diff minimal. Do not run lint, typecheck, tests, builds or installs; the factory builds and checks the app itself.
If the app sends analytics events for this workflow, keep them firing for every step.`, 'medium');
    // A stray lockfile rewrite is dropped unless package.json really changed.
    if (!sh('git', ['status', '--porcelain', 'package.json'])) sh('git', ['checkout', '--', 'package-lock.json']);
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-q', '--allow-empty', '-m', `${run.name}: ${note || run.change}`]); // a no-op round still gets a commit
    const sha = revOf('HEAD');
    run = update(id, (r) => { r.status = 'walking flows'; r.log.push({ at: at(), step: 'built', sha, summary: summary.split('\n').filter(Boolean).slice(-6).join('\n').slice(0, 800) }); });
    const note2 = (step, data) => { try { update(id, (r) => { r.log.push({ at: at(), step, ...data }); }); } catch {} }; // the test may be deleted meanwhile
    gitNet(['push', '-q', '-u', 'origin', run.branch], app, 90000)
      .catch((e) => note2('push failed', { message: (e.stderr || e.message).trim().slice(-200) }));
    const review = validate(run, sha, app); // background; reads only this commit
    if (run.flows?.control?.sha !== run.shas?.control || !run.shas?.control) await ship(id, 'control', revOf('origin/main'), app);
    await ship(id, 'test', sha, app, { background: true });
    update(id, (r) => { r.status = 'in review'; r.validation = { pending: true, checks: [{ name: 'Expo web build', pass: true }] }; r.log.push({ at: at(), step: 'iterate', sha, feedback: note || null }); });
    console.log(`ready for review: ${id} at ${sha.slice(0, 7)}`);
    review.then((v) => { try { update(id, (r) => {
      if (r.shas?.test !== sha) return; // a newer round replaced this commit
      r.validation = v; if (!v.pass && r.status === 'in review') r.status = 'needs revision';
      r.log.push({ at: at(), step: 'validate', pass: v.pass });
    }); } catch {} });
  },

  // Designer is satisfied: publish both versions and start measuring. Usage stats exist only from here on.
  async approve(id) {
    const run = load(id);
    need(run.deployments?.control && run.deployments?.test, 'both versions (run iterate first)');
    run.status = 'published';
    log(run, 'publish', run.deployments);
    const real = env.POSTHOG_PROJECT_API_KEY && env.POSTHOG_PERSONAL_API_KEY;
    await cmds.simulate(id, ...(real ? [] : ['--local']), String(env.SIM_USERS || 2000));
    await cmds.evaluate(id, ...(real ? [] : ['--local']));
  },

  // Re-run Droid's review for a test's current commit.
  async review(id) {
    const run = load(id);
    await useRepo(run.repo);
    const sha = run.shas?.test ?? tipOf(run.branch);
    const v = await validate(run, sha, APP_DIR);
    update(id, (r) => { r.validation = v; if (r.status === 'in review' || r.status === 'needs revision') r.status = v.pass ? 'in review' : 'needs revision';
      r.log.push({ at: new Date().toISOString(), step: 'validate', pass: v.pass }); });
    console.log(v.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'} ${c.name}`).join('\n'));
  },

  // Rebuild a test's screenshots from its own branch tip. Never changes its status.
  async walk(id) {
    await refresh(id);
    const g = load(id).flows.test;
    console.log(`test: ${g.nodes.length} screens, ${g.edges.length} taps at ${g.sha.slice(0, 7)}`);
  },

  // Synthetic engagement for both arms. --local writes runs/<id>.events.jsonl instead of sending to PostHog.
  async simulate(id, ...rest) {
    const run = load(id), local = rest.includes('--local');
    const n = Number(rest.find((a) => /^\d+$/.test(a)) || 300);
    const events = simulate(run, n, Date.now(), Date.now() & 0xffff);
    if (local) writeFileSync(join(RUNS, `${id}.events.jsonl`), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    else await phCapture(events);
    update(id, (r) => { r.log.push({ at: new Date().toISOString(), step: 'simulate', usersPerArm: n, events: events.length, to: local ? 'local' : 'posthog', model: run.sim }); });
    console.log(`${events.length} simulated events for ${2 * n} users → ${local ? 'local' : 'PostHog'}`);
  },

  // Score both arms. --local reads the simulated jsonl; otherwise pulls from PostHog.
  async evaluate(id, flag) {
    const run = load(id);
    const rows = flag === '--local'
      ? readFileSync(join(RUNS, `${id}.events.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      : await phRows(id);
    const m = metrics(rows), v = verdict(m);
    update(id, (r) => { r.result = { metrics: m, verdict: v }; r.log.push({ at: new Date().toISOString(), step: 'evaluate', rows: rows.length, decision: v.decision }); });
    const fmt = (x) => x == null ? '—' : x <= 1 ? (x * 100).toFixed(1) + '%' : x.toFixed(1);
    const keys = Object.keys(m.control ?? m.test ?? {}).filter((k) => !k.startsWith('_') && k !== 'funnel');
    console.log('metric'.padEnd(22) + 'control'.padStart(10) + 'test'.padStart(10));
    for (const k of keys) console.log(k.padEnd(22) + fmt(m.control?.[k]).padStart(10) + fmt(m.test?.[k]).padStart(10));
    (m.control?.funnel ?? []).forEach((_, i) => console.log(`reached step ${i + 1}`.padEnd(22) + fmt(m.control.funnel[i]).padStart(10) + fmt(m.test?.funnel[i]).padStart(10)));
    console.log(`\n${v.decision}` + (v.primary ? ` — ${v.primary.metric} lift ${(v.primary.lift * 100).toFixed(1)}%, p=${v.primary.pValue.toFixed(4)}` : ''));
  },

  // The worker is also the backend: the Vercel API routes forward /runs and /request here, and it serves the
  // two public app ports. On start it repairs anything a restart interrupted.
  async watch() {
    const queue = [], TOKEN = env.WORKER_TOKEN;
    const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
    const KINDS = ['request', 'iterate', 'approve', 'base', 'activate', 'delete'];
    const problem = (b) => { // the Vercel route checks too, but this port is public
      const type = b?.type ?? 'request';
      if (!b || typeof b !== 'object' || !KINDS.includes(type)) return 'bad type';
      if (b.repo != null && !/^[\w.-]+\/[\w.-]+$/.test(b.repo)) return 'repo should be owner/name';
      if (['iterate', 'approve', 'activate', 'delete'].includes(type) && !(typeof b.id === 'string' && /^[a-z0-9-]{3,60}$/.test(b.id) && b.id !== 'base' && existsSync(join(RUNS, `${b.id}.json`)))) return 'unknown test';
      if (['request', 'iterate'].includes(type) && !(typeof b.change === 'string' && b.change.trim().length >= 5)) return 'describe the change';
      if (type === 'base' && !b.repo) return 'pick a repo';
      return null;
    };
    createServer(async (req, res) => {
      try {
        const { pathname } = new URL(req.url, 'http://x');
        if (req.method === 'GET' && pathname.startsWith('/shots/')) { // pictures are public and never change once written
          const f = join(SHOTS, decodeURIComponent(pathname.slice(7)));
          if (!f.startsWith(SHOTS + '/') || !f.endsWith('.png') || !existsSync(f)) return json(res, 404, { error: 'not found' });
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' }); return res.end(readFileSync(f));
        }
        if (TOKEN && req.headers['x-worker-token'] !== TOKEN) return json(res, 401, { error: 'unauthorized' });
        if (req.method === 'GET' && pathname === '/runs')
          return json(res, 200, { runs: allRuns().sort((a, b) => (b.log[0]?.at ?? '').localeCompare(a.log[0]?.at ?? '')), pending: queue.length, working: current?.id ?? null, live: liveState() });
        if (req.method === 'POST' && pathname === '/request') {
          let body = '';
          for await (const c of req) { body += c; if (body.length > 20000) return json(res, 413, { error: 'too large' }); }
          let b; try { b = JSON.parse(body); } catch { return json(res, 400, { error: 'not JSON' }); }
          const bad = problem(b);
          if (bad) return json(res, 400, { error: bad });
          if (b.type === 'activate') return json(res, 200, { live: activate(b.id), state: liveState() }); // instant, no queue
          const job = { type: b.type ?? 'request', id: b.id, repo: b.repo, workflow: typeof b.workflow === 'string' ? b.workflow.slice(0, 40) : undefined, change: b.change?.trim().slice(0, 1000) };
          if (job.type === 'request') job.id = reserve(job); // the record exists now; the dashboard opens its page right away
          queue.push(job);
          return json(res, 200, { queued: true, pending: queue.length, id: job.id });
        }
        json(res, 404, { error: 'not found' });
      } catch (e) { try { json(res, 500, { error: e.message }); } catch {} }
    }).listen(Number(env.WORKER_PORT || 3002), '0.0.0.0');
    serving = true;
    await serveRoot(() => live.control?.dir, PORTS.control);
    await serveRoot(() => live.test?.dir, PORTS.test);

    // ---- recover: make the files and the ports agree with the runs on disk ----
    for (const d of readdirSync(RUNS)) if (/^\.(web|flows)-|^\.wt-.*-(control|test|snap)$/.test(d)) rmSync(join(RUNS, d), { recursive: true, force: true }); // earlier layouts
    const runs = allRuns(), base = runs.find((r) => r.base), done = (r, v) => r.shas?.[v] && existsSync(join(buildPath(appDir(r.repo), r.shas[v], v), '.done'));
    if (base && done(base, 'control') && base.flows?.control?.sha === base.shas.control) host('control', buildPath(appDir(base.repo), base.shas.control, 'control'), base.shas.control);
    else if (base?.repo) queue.push({ type: 'base', repo: base.repo }); // older record, or its build is gone
    for (const r of runs.filter((r) => !r.base).sort((a, b) => (a.log[0]?.at ?? '').localeCompare(b.log[0]?.at ?? ''))) {
      const lastBuild = r.log.findLastIndex((l) => l.step === 'build'), lastBuilt = r.log.findLastIndex((l) => l.step === 'built');
      if (r.status === 'requested' && lastBuild < 0) queue.push({ type: 'request', id: r.id }); // was still waiting in the queue
      else if (WORKING.includes(r.status) && lastBuilt < lastBuild) // Droid hadn't committed: nothing to finish
        update(r.id, (x) => { x.status = 'failed'; x.log.push({ at: new Date().toISOString(), step: 'error', message: 'Interrupted by a worker restart. Send it again.' }); });
      else if (WORKING.includes(r.status)) queue.push({ type: 'finish', id: r.id });
      else if (!done(r, 'test') || r.flows?.test?.sha !== r.shas?.test || !r.shas?.control) queue.push({ type: 'refresh', id: r.id });
      if (r.validation?.pending) queue.push({ type: 'review', id: r.id });
    }
    let was = null; try { was = JSON.parse(readFileSync(join(RUNS, '.live.json'), 'utf8')).test; } catch {}
    queue.push({ type: 'relive', id: was }); // runs after the repairs above

    const jobs = {
      request: (r) => start(r), iterate: (r) => cmds.iterate(r.id, r.change), approve: (r) => cmds.approve(r.id), base: (r) => cmds.base(r.repo),
      refresh: (r) => refresh(r.id), finish: async (r) => { await refresh(r.id, true); await cmds.review(r.id); }, review: (r) => cmds.review(r.id), activate: (r) => activate(r.id), delete: (r) => remove(r.id),
      // The test that was live before the restart, else the most recently active one that has a build.
      relive: (r) => { [r.id, ...allRuns().filter((x) => !x.base).sort((a, b) => (b.log.at(-1)?.at ?? '').localeCompare(a.log.at(-1)?.at ?? '')).map((x) => x.id)]
        .some((id) => id && existsSync(join(RUNS, `${id}.json`)) && activate(id)); },
    };
    console.log(`worker listening; ${queue.length} recovery job(s)`);
    for (;;) {
      const r = queue.shift();
      if (!r) { await new Promise((ok) => setTimeout(ok, 300)); continue; }
      console.log(`\n→ ${r.type} ${r.id ?? r.repo ?? ''}: ${r.change ?? ''}`);
      current = { type: r.type, id: r.type === 'relive' ? null : r.id ?? (r.type === 'base' ? 'base' : null) };
      try { await jobs[r.type](r); }
      catch (e) {
        Sentry.captureException(e, { tags: { request: r.type } });
        console.error('failed:', e.message);
        const id = current.id;
        if (id && r.type !== 'delete' && existsSync(join(RUNS, `${id}.json`))) try {
          update(id, (x) => { if (['request', 'iterate', 'finish', 'base'].includes(r.type)) x.status = 'failed'; x.log.push({ at: new Date().toISOString(), step: 'error', message: (e.stderr || e.message).trim().slice(-500) }); });
        } catch {}
      }
      current = null;
    }
  },

  async status() {
    for (const r of allRuns()) console.log(`${r.id.padEnd(36)} ${r.status.padEnd(14)} ${(r.shas?.test ?? '').slice(0, 7)} ${r.result?.verdict.decision ?? ''}`);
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
  if (['request', 'iterate', 'base'].includes(cmd) && id && existsSync(join(RUNS, `${id}.json`))) update(id, (r) => { r.status = 'failed'; r.log.push({ at: new Date().toISOString(), step: 'error', message: e.message.slice(0, 500) }); });
  Sentry.captureException(e, { tags: { cmd } });
  console.error(e.message); process.exitCode = 1;
}
await Sentry.flush(2000);
