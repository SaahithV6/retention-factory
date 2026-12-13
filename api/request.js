// Dashboard actions → the worker in the Sandbox (woken on demand):
// {type:'request', text} builds a new variant, {type:'iterate', id, text} revises it,
// {type:'approve', id} publishes, {type:'base', repo} loads a GitHub repo as the starting app.
import { wake, ready } from '../sandbox/wake.js';
import { withSentry } from '../instrument.mjs';

export const POST = withSentry(async (req) => {
  const { type = 'request', id = '', workflow = 'onboarding', text = '', repo = '' } = await req.json().catch(() => ({}));
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return Response.json({ error: 'repo should be owner/name' }, { status: 400 });
  if (!['request', 'iterate', 'approve', 'base'].includes(type)) return Response.json({ error: 'bad type' }, { status: 400 });
  const change = String(text).trim().slice(0, 1000);
  if (type === 'base' && !repo) return Response.json({ error: 'pick a repo' }, { status: 400 });
  if ((type === 'request' || type === 'iterate') && change.length < 5) return Response.json({ error: 'describe the change' }, { status: 400 });
  if ((type === 'iterate' || type === 'approve') && !/^[a-z0-9-]{3,60}$/.test(id)) return Response.json({ error: 'bad run id' }, { status: 400 });
  const api = await wake();
  if (!(await ready(api, 20000))) return Response.json({ error: 'worker is starting up (first start installs tools, ~3 min); try again shortly' }, { status: 503 });
  const res = await fetch(`${api}/request`, { method: 'POST', body: JSON.stringify({ type, id: id || undefined, repo: repo || undefined, workflow: String(workflow).slice(0, 40), change }) });
  return Response.json(await res.json(), { status: res.status });
});
export const config = { maxDuration: 60 };
