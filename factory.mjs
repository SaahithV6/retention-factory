#!/usr/bin/env node
// Retention factory: Droid proposes + builds a flagged variant, PostHog splits
// traffic and measures who comes back, the winner gets promoted by Droid.
// Every step appends to runs/<id>.json so the loop is resumable and auditable.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const APP_DIR = env.APP_DIR;
const PH_HOST = env.POSTHOG_HOST || 'https://us.posthog.com';
const PH_PROJECT = env.POSTHOG_PROJECT_ID;
const PH_KEY = env.POSTHOG_PERSONAL_API_KEY;
const RETURN_AFTER_SEC = Number(env.RETURN_AFTER_SEC || 86400); // demo: 600
const MIN_USERS = Number(env.MIN_USERS || 30); // per arm before we call it
const RUNS = new URL('./runs/', import.meta.url).pathname;
mkdirSync(RUNS, { recursive: true });

const sh = (cmd, args, cwd = APP_DIR) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const need = (v, name) => { if (!v) throw new Error(`set ${name}`); return v; };
const load = (id) => JSON.parse(readFileSync(join(RUNS, `${id}.json`), 'utf8'));
const save = (run) => { writeFileSync(join(RUNS, `${run.id}.json`), JSON.stringify(run, null, 2) + '\n'); return run; };
const log = (run, step, data) => { run.log.push({ at: new Date().toISOString(), step, ...data }); return save(run); };
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

function droid(prompt, auto) {
  const args = ['exec', '--cwd', need(APP_DIR, 'APP_DIR'), ...(auto ? ['--auto', auto] : []), prompt];
  return sh('droid', args);
}

// Last top-level {...} block in Droid's text output.
function lastJson(text) {
  let found;
  for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
    const end = findClose(text, i);
    if (end < 0) continue;
    try { found = JSON.parse(text.slice(i, end)); i = end - 1; } catch {}
  }
  if (!found) throw new Error('no JSON in droid output:\n' + text);
  return found;
}
function findClose(t, start) {
  let depth = 0, inStr = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

async function posthog(path, body) {
  const res = await fetch(`${PH_HOST}/api/projects/${need(PH_PROJECT, 'POSTHOG_PROJECT_ID')}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${need(PH_KEY, 'POSTHOG_PERSONAL_API_KEY')}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PostHog ${path} ${res.status}: ${await res.text()}`);
  return res.json();
}

// Two-proportion z-test, two-sided.
export function ztest(n1, k1, n2, k2) {
  const p1 = k1 / n1, p2 = k2 / n2, p = (k1 + k2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  const z = se ? (p2 - p1) / se : 0;
  return { p1, p2, lift: p1 ? (p2 - p1) / p1 : 0, z, pValue: 2 * (1 - phi(Math.abs(z))) };
}
function phi(x) { // standard normal CDF (Abramowitz-Stegun 7.1.26)
  const t = 1 / (1 + 0.3275911 * x / Math.SQRT2);
  const erf = 1 - t * Math.exp(-x * x / 2) * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return 0.5 * (1 + erf);
}

const cmds = {
  // Droid reads the app and picks one retention hypothesis for a workflow.
  async propose(workflow) {
    need(workflow, 'workflow, e.g. "onboarding"');
    const out = droid(`You are optimizing this app for user retention. Read the code for the "${workflow}" workflow.
Propose ONE small, testable change likely to make users come back. Do not edit files.
Reply with only JSON: {"flag": "kebab-case-name", "hypothesis": "...", "change": "exact UI/behavior change for the test variant", "files": ["..."]}`);
    const p = lastJson(out);
    const id = `${new Date().toISOString().slice(0, 10)}-${slug(p.flag)}`;
    const run = save({ id, workflow, flag: `exp-${slug(p.flag)}`, ...p, status: 'proposed', log: [] });
    console.log(JSON.stringify(log(run, 'propose', { hypothesis: p.hypothesis }), null, 2));
  },

  // Droid builds the variant behind the PostHog flag, we open a PR.
  async implement(id) {
    const run = load(id), branch = `exp/${run.flag}`;
    sh('git', ['checkout', '-B', branch]);
    droid(`Implement this A/B test variant behind the PostHog feature flag "${run.flag}".
Variant "test": ${run.change}
Variant "control" (and flag missing/loading) must behave exactly as today.
Use the app's existing posthog-react-native client (useFeatureFlag / posthog.getFeatureFlag). Keep the diff minimal. Run the build/lint if available.`, 'medium');
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-m', `exp(${run.flag}): ${run.hypothesis}`]);
    sh('git', ['push', '-u', 'origin', branch, '--force-with-lease']);
    run.pr = sh('gh', ['pr', 'create', '--fill', '--head', branch, '--body',
      `**Hypothesis:** ${run.hypothesis}\n\n**Test variant:** ${run.change}\n\nGated by PostHog flag \`${run.flag}\`; control is unchanged. Opened by retention-factory.`]);
    run.status = 'implemented';
    log(run, 'implement', { pr: run.pr });
    console.log(run.pr);
  },

  // PostHog experiment = flag with a 50/50 split + start date. Run after the PR is merged and deployed.
  async launch(id) {
    const run = load(id);
    const exp = await posthog('experiments/', {
      name: `${run.workflow}: ${run.hypothesis}`.slice(0, 200),
      feature_flag_key: run.flag,
      parameters: { feature_flag_variants: [{ key: 'control', rollout_percentage: 50 }, { key: 'test', rollout_percentage: 50 }] },
      start_date: new Date().toISOString(),
    });
    run.experimentId = exp.id; run.status = 'running';
    log(run, 'launch', { experimentId: exp.id });
    console.log(`experiment ${exp.id} running on ${run.flag}`);
  },

  // Retention = exposed users with any later activity RETURN_AFTER_SEC after first exposure.
  async evaluate(id) {
    const run = load(id);
    const q = `
      SELECT e.variant AS variant, count() AS users, countIf(a.last_seen > e.t0 + toIntervalSecond(${RETURN_AFTER_SEC})) AS retained
      FROM (SELECT person_id, argMin(properties.$feature_flag_response, timestamp) AS variant, min(timestamp) AS t0
            FROM events WHERE event = '$feature_flag_called' AND properties.$feature_flag = '${run.flag}'
            GROUP BY person_id) AS e
      LEFT JOIN (SELECT person_id, max(timestamp) AS last_seen FROM events
                 WHERE event != '$feature_flag_called' GROUP BY person_id) AS a ON e.person_id = a.person_id
      GROUP BY variant`;
    const { results } = await posthog('query/', { query: { kind: 'HogQLQuery', query: q } });
    const arm = Object.fromEntries(results.map(([v, n, k]) => [v, { users: n, retained: k }]));
    const c = arm.control || { users: 0, retained: 0 }, t = arm.test || { users: 0, retained: 0 };
    const stats = c.users && t.users ? ztest(c.users, c.retained, t.users, t.retained) : null;
    let verdict = 'running';
    if (stats && c.users >= MIN_USERS && t.users >= MIN_USERS && stats.pValue < 0.05) verdict = stats.lift > 0 ? 'test' : 'control';
    run.result = { control: c, test: t, ...stats, verdict };
    log(run, 'evaluate', run.result);
    console.log(JSON.stringify(run.result, null, 2));
  },

  // Droid removes the flag and keeps the winning branch of code.
  async promote(id) {
    const run = load(id), winner = run.result?.verdict;
    if (!['test', 'control'].includes(winner)) throw new Error(`no winner yet (verdict: ${winner})`);
    const branch = `promote/${run.flag}`;
    sh('git', ['checkout', 'main']); sh('git', ['pull', '--ff-only']); sh('git', ['checkout', '-B', branch]);
    droid(`The A/B test on PostHog flag "${run.flag}" finished; "${winner}" won.
Remove the flag check and make the "${winner}" behavior permanent. Delete dead code from the losing variant. Keep the diff minimal.`, 'medium');
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-m', `promote(${run.flag}): ${winner} won (lift ${(run.result.lift * 100).toFixed(1)}%, p=${run.result.pValue.toFixed(3)})`]);
    sh('git', ['push', '-u', 'origin', branch, '--force-with-lease']);
    run.promotePr = sh('gh', ['pr', 'create', '--fill', '--head', branch]);
    run.status = `promoted:${winner}`;
    log(run, 'promote', { pr: run.promotePr });
    console.log(run.promotePr);
  },

  async status() {
    for (const f of readdirSync(RUNS).filter((f) => f.endsWith('.json')).sort()) {
      const r = JSON.parse(readFileSync(join(RUNS, f), 'utf8'));
      const res = r.result ? ` c=${r.result.control.retained}/${r.result.control.users} t=${r.result.test.retained}/${r.result.test.users} → ${r.result.verdict}` : '';
      console.log(`${r.id.padEnd(40)} ${r.status.padEnd(16)}${res}`);
    }
  },

  async selftest() {
    const r = ztest(1000, 200, 1000, 250); // 20% vs 25%
    console.assert(Math.abs(r.z - 2.68) < 0.01, 'z', r.z);
    console.assert(r.pValue < 0.01 && r.pValue > 0.005, 'p', r.pValue);
    console.assert(Math.abs(phi(1.96) - 0.975) < 1e-3, 'phi');
    console.assert(lastJson('blah {"a": {"b": "}"}} trailing').a.b === '}', 'json');
    console.log('ok');
  },
};

const [cmd, ...args] = process.argv.slice(2);
if (!cmds[cmd]) { console.log(`usage: factory.mjs <${Object.keys(cmds).join('|')}> [arg]`); process.exit(1); }
await cmds[cmd](...args);
