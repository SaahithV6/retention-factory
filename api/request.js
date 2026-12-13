// Dashboard actions → queue. The local `factory.mjs watch` worker picks them up:
// {type:'request', text} builds a new variant, {type:'iterate', id, text} revises it, {type:'approve', id} publishes, {type:'base', repo} loads a GitHub repo as the starting app.
import { put } from '@vercel/blob';
import { wake } from '../sandbox/wake.js';

export async function POST(req) {
  const { type = 'request', id = '', workflow = 'onboarding', text = '', repo = '' } = await req.json().catch(() => ({}));
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return Response.json({ error: 'repo should be owner/name' }, { status: 400 });
  if (!['request', 'iterate', 'approve', 'base'].includes(type)) return Response.json({ error: 'bad type' }, { status: 400 });
  const change = String(text).trim().slice(0, 1000);
  if (type === 'base' && !repo) return Response.json({ error: 'pick a repo' }, { status: 400 });
  if ((type === 'request' || type === 'iterate') && change.length < 5) return Response.json({ error: 'describe the change' }, { status: 400 });
  if ((type === 'iterate' || type === 'approve') && !/^[a-z0-9-]{3,60}$/.test(id)) return Response.json({ error: 'bad run id' }, { status: 400 });
  const at = new Date().toISOString();
  await put(`requests/${at}.json`, JSON.stringify({ type, id: id || undefined, repo: repo || undefined, workflow: String(workflow).slice(0, 40), change, at }),
    { access: 'public', addRandomSuffix: true, contentType: 'application/json' });
  const worker = await wake().catch((e) => `wake failed: ${e.message}`);
  return Response.json({ queued: true, at, worker });
}
