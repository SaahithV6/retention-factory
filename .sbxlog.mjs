import { Sandbox } from '@vercel/sandbox';
const sbx = await Sandbox.get({ name: 'rf-worker2' });
const r = await sbx.runCommand('bash', ['-lc', 'tail -n 6 /tmp/setup.log 2>/dev/null; echo ---worker; tail -n 10 /tmp/worker.log 2>/dev/null; echo ---; ls ~/.rf-ready 2>&1; pgrep -fa "factory.mjs|playwright|npm|curl" | cut -c1-90']);
console.log(await r.stdout());
