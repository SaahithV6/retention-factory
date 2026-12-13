// Wake the worker in a persistent Vercel Sandbox so Droid doesn't depend on anyone's laptop.
// Called by the API on every request; cheap when the worker is already running.
import { Sandbox } from '@vercel/sandbox';

const SECRETS = ['BLOB_READ_WRITE_TOKEN', 'FACTORY_API_KEY', 'GH_TOKEN', 'VERCEL_TOKEN', 'VERCEL_SCOPE'];

export async function wake() {
  if (!process.env.FACTORY_API_KEY || !process.env.GH_TOKEN) return 'laptop'; // no secrets → a local `factory.mjs watch` serves the queue
  const env = Object.fromEntries(SECRETS.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const sbx = await Sandbox.getOrCreate({
    name: 'rf-worker', resume: true, timeout: 45 * 60e3, resources: { vcpus: 4 }, env, ports: [3000, 3001],
    source: { type: 'git', url: 'https://github.com/SaahithV6/retention-factory.git' },
  });
  const running = await sbx.runCommand('pgrep', ['-f', 'factory.mjs watch']);
  if (running.exitCode === 0) { await sbx.extendTimeout(10 * 60e3).catch(() => {}); return 'running'; }
  env.SANDBOX_URL_CONTROL = sbx.domain(3000); // the phones load the two versions from here
  env.SANDBOX_URL_TEST = sbx.domain(3001);
  await sbx.runCommand({
    cmd: 'bash', args: ['-lc', 'git pull -q --ff-only || true; bash sandbox/setup.sh >> /tmp/setup.log 2>&1 && PATH=$HOME/.local/bin:$PATH node factory.mjs watch >> /tmp/worker.log 2>&1'],
    detached: true, env, cwd: '/vercel/retention-factory', // where source.git is cloned
  });
  return 'started';
}
