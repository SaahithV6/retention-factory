// Repo lookup for the dashboard: GitHub search, biased to Expo projects.
import { withSentry } from '../instrument.mjs';
export const GET = withSentry(async (req) => {
  const q = new URL(req.url).searchParams.get('q')?.trim().slice(0, 80) ?? '';
  if (q.length < 2) return Response.json({ repos: [] });
  // owner/name is taken as-is (private repos aren't searchable; the worker clones with its own GitHub login)
  if (/^[\w.-]+\/[\w.-]+$/.test(q)) return Response.json({ repos: [{ name: q, description: 'use this repo', stars: 0 }] });
  const search = `${q} "expo" in:readme fork:false`;
  const res = await fetch(`https://api.github.com/search/repositories?per_page=8&q=${encodeURIComponent(search)}`,
    { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'retention-factory' } });
  if (!res.ok) return Response.json({ repos: [], error: `GitHub ${res.status}` }, { status: 200 });
  const { items = [] } = await res.json();
  return Response.json({ repos: items.map((r) => ({ name: r.full_name, description: r.description, stars: r.stargazers_count })) },
    { headers: { 'Cache-Control': 's-maxage=300' } });
});
