// Walks an app's web build like a user: taps every button/link it can reach,
// screenshots each distinct screen, and returns the screen graph. The dashboard
// plays the screenshots on the phone frames and draws the graph (loops, dead ends).
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// System Chromium on the laptop; Playwright's bundled one in the sandbox.
const CHROME = process.env.CHROME_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
const CLICKABLE = 'button, a[href], [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"]';

// Visible, labelled tap targets in DOM order.
async function targets(page) {
  return page.$$eval(CLICKABLE, (els) => els.map((el) => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    const label = (el.getAttribute('aria-label') || el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !el.disabled && label ? label : null;
  }).filter(Boolean));
}

// A screen is its route plus its visible text, so in-place state changes count as new screens.
async function screenKey(page) {
  const { text, heading } = await page.evaluate(() => ({
    text: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 300),
    heading: (document.querySelector('h1, h2, [role="heading"]')?.innerText || [...document.querySelectorAll('body *')] // else the biggest text
      .filter((el) => { // leaf text that's actually on screen (RN-web stacks keep old screens mounted)
        if (el.childElementCount || !el.innerText?.trim() || el.closest('[aria-hidden="true"]')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1 && r.top < innerHeight && r.bottom > 0 && getComputedStyle(el).visibility !== 'hidden';
      })
      .sort((a, b) => parseFloat(getComputedStyle(b).fontSize) - parseFloat(getComputedStyle(a).fontSize))[0]?.innerText || '').trim(),
  }));
  const u = new URL(page.url());
  // Expo Router gives every screen its own URL, so the URL is the screen. In-place state (counters, toggles)
  // stays on the same screen, which keeps the walk short.
  return { key: `${u.pathname}${u.hash}`, title: (heading || text.split(' ').slice(0, 5).join(' ') || u.pathname).slice(0, 40) };
}

async function fillInputs(page) {
  for (const el of await page.$$('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea')) {
    if (!(await el.isVisible()) || (await el.inputValue())) continue;
    const type = (await el.getAttribute('type')) || '';
    const hint = `${type} ${(await el.getAttribute('placeholder')) || ''} ${(await el.getAttribute('name')) || ''}`.toLowerCase();
    await el.fill(hint.includes('mail') ? 'demo@example.com' : hint.includes('pass') ? 'demo-password-1' : 'Demo User').catch(() => {});
  }
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});
  await page.waitForTimeout(350); // RN-web screen transitions
}

async function tap(page, label) {
  await fillInputs(page);
  const loc = page.locator(CLICKABLE).filter({ hasText: label }).or(page.locator(`[aria-label="${label.replace(/"/g, '\\"')}"]`)).first();
  await loc.click({ timeout: 8000 });
  await settle(page);
}

export async function crawl(url, outDir, { maxScreens = 20, maxDepth = 8, maxTaps = 8 } = {}) {
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const nodes = [], edges = [], byKey = new Map();
  // Get back to a screen: straight to its URL when it opens that way (Expo Router screens do), else replay its taps.
  const here = () => { const u = new URL(page.url()); return `${u.pathname}${u.search}${u.hash}`; };
  const visit = async (path, node) => {
    if (node?.route && node.jump !== false) {
      await page.goto(new URL(node.route, url).href); await settle(page);
      if (here() === node.route) { node.jump = true; return; }
      node.jump = false;
    }
    await page.goto(url); await settle(page);
    for (const label of path) await tap(page, label);
  };
  const record = async (path, depth) => {
    const { key, title } = await screenKey(page);
    if (byKey.has(key)) return { node: byKey.get(key), fresh: false };
    const u = new URL(page.url());
    const node = { id: nodes.length, title, path, depth, route: `${u.pathname}${u.search}${u.hash}`, shot: `${nodes.length}.png` };
    await page.screenshot({ path: join(outDir, node.shot) });
    nodes.push(node); byKey.set(key, node);
    return { node, fresh: true };
  };
  try {
    await visit([]);
    const queue = [(await record([], 0)).node];
    while (queue.length && nodes.length < maxScreens) {
      const from = queue.shift();
      if (from.depth >= maxDepth) continue;
      try { await visit(from.path, from); } catch { continue; } // couldn't get back to this screen; skip its branch
      const labels = [...new Set(await targets(page))].slice(0, maxTaps);
      for (const label of labels) {
        if (nodes.length >= maxScreens) break;
        try {
          await visit(from.path, from);
          await tap(page, label);
        } catch { continue; } // target vanished or not tappable on replay
        const { node, fresh } = await record([...from.path, label], from.depth + 1);
        if (node.id === from.id) continue; // tap changed nothing visible
        edges.push({ from: from.id, to: node.id, label, back: !fresh && node.depth <= from.depth });
        if (fresh) queue.push(node);
      }
    }
    // Which screens open from their URL in a fresh phone (no saved app state)? Those run live on the dashboard;
    // the rest (e.g. home, which needs onboarding done) show their screenshot. Fresh contexts, checked in parallel.
    await Promise.all(nodes.map(async (n) => {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } }), p = await ctx.newPage();
      await p.goto(new URL(n.route, url).href).catch(() => {}); await settle(p);
      const u = new URL(p.url()); n.direct = `${u.pathname}${u.search}${u.hash}` === n.route;
      await ctx.close();
    }));
    for (const n of nodes) delete n.jump;
  } finally { await browser.close(); }
  for (const n of nodes) n.deadEnd = !edges.some((e) => e.from === n.id);
  return { url, nodes, edges };
}

// node crawl.mjs <url> <outDir>   |   node crawl.mjs test
if (import.meta.url === `file://${process.argv[1]}`) {
  const [a, b] = process.argv.slice(2);
  if (a === 'test') {
    const g = await crawl(new URL('./test/onboarding.html', import.meta.url).href, new URL('./test/out/', import.meta.url).pathname);
    const titles = g.nodes.map((n) => n.title);
    const ok = g.nodes.length >= 6 && g.edges.some((e) => e.back) && titles.includes('Home');
    console.log(titles, `${g.edges.length} edges, ${g.edges.filter((e) => e.back).length} loops`);
    if (!ok) { console.error('FAIL', JSON.stringify(g, null, 2)); process.exit(1); }
    console.log('ok');
  } else console.log(JSON.stringify(await crawl(a, b), null, 2));
}
