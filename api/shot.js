// Screenshots live on the worker; this route puts them behind Vercel's CDN. A walk never rewrites a picture
// (its folder is named after the commit and the time), so each one is cached for good and keeps loading while
// the sandbox sleeps.
import { workerUrl, wake, ready } from '../sandbox/wake.js';
import { withSentry } from '../instrument.mjs';

export const GET = withSentry(async (req) => {
  const p = new URL(req.url).searchParams.get('p') ?? '';
  if (!/^[\w-]+(\/[\w-]+){1,4}\/\d+\.png$/.test(p)) return new Response('bad path', { status: 400 });
  const get = (api) => fetch(`${api}/shots/${p}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  let api = await workerUrl(), r = api && await get(api);
  if (!r || (!r.ok && r.status !== 404)) { api = await wake(); if (await ready(api, 20000)) r = await get(api); } // asleep: wake it and try once more
  if (!r?.ok) return new Response('not available', { status: r?.status === 404 ? 404 : 503, headers: { 'Cache-Control': 'no-store' } });
  return new Response(r.body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable' } });
});
export const config = { maxDuration: 60 };
