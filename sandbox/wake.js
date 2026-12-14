// The worker runs in a persistent Vercel Sandbox, so Droid doesn't depend on anyone's laptop.
// It also serves the dashboard's data on port 3002; the API routes wake it and forward requests.
import { Sandbox } from '@vercel/sandbox';

const NAME = 'rf-worker2', API_PORT = 3002;
const SECRETS = ['WORKER_TOKEN', 'FACTORY_API_KEY', 'GH_TOKEN', 'VERCEL_SCOPE', 'SENTRY_DSN', 'POSTHOG_PROJECT_ID', 'POSTHOG_PROJECT_API_KEY', 'POSTHOG_PERSONAL_API_KEY'];

// The worker's port is public, so its API only answers requests carrying this shared secret.
export const auth = () => (process.env.WORKER_TOKEN ? { 'x-worker-token': process.env.WORKER_TOKEN } : {});

// URL of the worker's API if it's up right now (no resume, no side effects).
export async function workerUrl() {
  const sbx = await Sandbox.get({ name: NAME }).catch(() => null);
  return sbx ? sbx.domain(API_PORT) : null;
}

// Resume (or create) the sandbox and make sure the worker process is running. Returns its API URL.
export async function wake() {
  const env = Object.fromEntries(SECRETS.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const sbx = await Sandbox.getOrCreate({
    name: NAME, resume: true, timeout: 45 * 60e3, resources: { vcpus: 4 }, env, ports: [3000, 3001, API_PORT],
    source: { type: 'git', url: 'https://github.com/SaahithV6/retention-factory.git' },
  });
  const api = sbx.domain(API_PORT);
  const running = await sbx.runCommand('pgrep', ['-f', 'factory.mjs watch']);
  if (running.exitCode === 0) { await sbx.extendTimeout(15 * 60e3).catch(() => {}); return api; }
  Object.assign(env, { SANDBOX_URL_CONTROL: sbx.domain(3000), SANDBOX_URL_TEST: sbx.domain(3001), SANDBOX_URL_API: api }); // phones + screenshots load from here
  await sbx.runCommand({
    cmd: 'bash', args: ['-lc', 'pkill -f "[e]xpo start" || true; git fetch -q && git reset -q --hard origin/main; bash sandbox/setup.sh >> /tmp/setup.log 2>&1 && npm install --no-audit --no-fund --silent >> /tmp/setup.log 2>&1 && PATH=$HOME/.local/bin:$PATH node factory.mjs watch >> /tmp/worker.log 2>&1'],
    detached: true, env, cwd: '/vercel/retention-factory', // where source.git is cloned
  });
  return api;
}

// Wait for the worker's API to answer (first wake includes setup: droid, npm, Chromium).
export async function ready(api, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((ok) => setTimeout(ok, 500))) {
    try { const r = await fetch(`${api}/runs`, { headers: auth(), signal: AbortSignal.timeout(1500) }); if (r.ok) return true; } catch {}
  }
  return false;
}
