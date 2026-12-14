// Runs come straight from the worker in the Sandbox. If it's asleep, wake it and say so.
import { workerUrl, wake, auth } from '../sandbox/wake.js';
import { withSentry } from '../instrument.mjs';

export const GET = withSentry(async () => {
  const api = await workerUrl();
  if (api) {
    try {
      const r = await fetch(`${api}/runs`, { headers: auth(), signal: AbortSignal.timeout(4000) });
      if (r.ok) return Response.json(await r.json(), { headers: { 'Cache-Control': 'no-store' } });
    } catch {}
  }
  await wake(); // resumes the sandbox and starts the worker; the next poll gets data
  return Response.json({ runs: [], pending: 0, waking: true }, { headers: { 'Cache-Control': 'no-store' } });
});
export const config = { maxDuration: 60 };
