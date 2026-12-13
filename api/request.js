// Dashboard actions → queue. The local `factory.mjs watch` worker picks them up:
// {type:'request', text} builds a new variant, {type:'iterate', id, text} revises it, {type:'approve', id} publishes.
import { put } from '@vercel/blob';

export async function POST(req) {
  const { type = 'request', id = '', workflow = 'onboarding', text = '', passcode = '' } = await req.json().catch(() => ({}));
  if (!process.env.REQUEST_PASSCODE || passcode !== process.env.REQUEST_PASSCODE) return Response.json({ error: 'wrong passcode' }, { status: 401 });
  if (!['request', 'iterate', 'approve'].includes(type)) return Response.json({ error: 'bad type' }, { status: 400 });
  const change = String(text).trim().slice(0, 1000);
  if (type !== 'approve' && change.length < 5) return Response.json({ error: 'describe the change' }, { status: 400 });
  if (type !== 'request' && !/^[a-z0-9-]{3,60}$/.test(id)) return Response.json({ error: 'bad run id' }, { status: 400 });
  const at = new Date().toISOString();
  await put(`requests/${at}.json`, JSON.stringify({ type, id: id || undefined, workflow: String(workflow).slice(0, 40), change, at }),
    { access: 'public', addRandomSuffix: true, contentType: 'application/json' });
  return Response.json({ queued: true, at });
}
