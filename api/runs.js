// Latest snapshot of every run plus the pending queue. Snapshots are immutable paths
// (runs/<id>/<timestamp>.json) so the public Blob CDN never serves a stale one.
import { list } from '@vercel/blob';

export async function GET() {
  const all = [];
  for (let cursor; ;) {
    const page = await list({ cursor, limit: 1000 });
    all.push(...page.blobs);
    if (!page.hasMore) break;
    cursor = page.cursor;
  }
  const latest = new Map();
  for (const b of all.filter((b) => b.pathname.startsWith('runs/'))) {
    const id = b.pathname.split('/')[1];
    if (!latest.has(id) || b.pathname > latest.get(id).pathname) latest.set(id, b);
  }
  const runs = await Promise.all([...latest.values()].map(async (b) => (await fetch(b.url)).json()));
  const pending = all.filter((b) => b.pathname.startsWith('requests/')).length;
  return Response.json({ runs: runs.sort((a, b) => (b.log[0]?.at ?? '').localeCompare(a.log[0]?.at ?? '')), pending },
    { headers: { 'Cache-Control': 'no-store' } });
}
