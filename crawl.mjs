// Walks an app's web build like a user: taps every button/link it can reach,
// screenshots each distinct screen, and returns the screen graph. The dashboard
// plays the screenshots on the phone frames and draws the graph (loops, dead ends).
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// System Chromium on the laptop; Playwright's bundled one in the sandbox.
const CHROME = process.env.CHROME_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
const CLICKABLE = 'button, a[href], [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"]';

// Visible, labelled tap targets in DOM order.
async function targets(page) {
  return page.$$eval(CLICKABLE, (els) => els.map((el) => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    const label = (el.getAttribute('aria-label') || el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    const onScreen = r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1 && r.bottom > 0 && r.top < innerHeight; // RN-web keeps old screens mounted off-screen
    return onScreen && s.visibility !== 'hidden' && !el.closest('[aria-hidden="true"]') && !el.disabled && label ? label : null;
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

// Ready when the screen shows text (the app renders nothing until fonts load), plus a beat for the transition.
// Waiting for network idle instead stalls on apps that keep connections open.
async function settle(page) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForFunction(() => document.body?.innerText.trim().length > 0, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(250);
}

// What the user can see: URL plus on-screen text (old stack screens stay mounted but off-screen).
const visibleState = (page) => page.evaluate(() => location.href + '|' + [...document.querySelectorAll('body *')]
  .filter((el) => { if (el.childElementCount || !el.innerText?.trim()) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1 && r.bottom > 0 && r.top < innerHeight; })
  .map((el) => el.innerText.trim()).join('|'));

// Tap, then wait for the screen to actually change (or ~1.5s for taps that don't), then let the slide-in finish.
async function tap(page, label) {
  await fillInputs(page);
  const before = await visibleState(page);
  const loc = page.locator(CLICKABLE).filter({ hasText: label }).or(page.locator(`[aria-label="${label.replace(/"/g, '\\"')}"]`)).first();
  await loc.click({ timeout: 2000 });
  for (const end = Date.now() + 1500; Date.now() < end; await page.waitForTimeout(80)) if ((await visibleState(page)) !== before) break;
  await page.waitForTimeout(350);
}

// Run fn over items with at most n in flight.
async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

// Depth-first in one phone: tap forward, come back with the browser's Back (client-side in Expo Router, no reload),
// and only reload + replay when Back doesn't land where expected.
export async function crawl(url, outDir, { maxScreens = 20, maxDepth = 8, maxTaps = 8 } = {}) {
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const opts = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
  const page = await (await browser.newContext(opts)).newPage();
  const routeOf = (p) => { const u = new URL(p.url()); return `${u.pathname}${u.search}${u.hash}`; };
  const nodes = [], edges = [], byKey = new Map();
  const record = async (path, depth) => {
    const { key, title } = await screenKey(page);
    if (byKey.has(key)) return { node: byKey.get(key), fresh: false };
    const node = { id: nodes.length, title, path, depth, route: routeOf(page), shot: `${nodes.length}.png` };
    await page.screenshot({ path: join(outDir, node.shot) });
    nodes.push(node); byKey.set(key, node);
    return { node, fresh: true };
  };
  const at = async (node) => (await screenKey(page)).key === [...byKey].find(([, n]) => n === node)[0];
  // Return to a screen: Back if the app handles it, else its own URL, else reload and replay the taps that led there.
  const backTo = async (node) => {
    await page.goBack({ waitUntil: 'commit', timeout: 1000 }).catch(() => {});
    for (const end = Date.now() + 500; Date.now() < end; await page.waitForTimeout(80)) if (await at(node)) return page.waitForTimeout(250);
    if (node.route) { await page.goto(new URL(node.route, url).href); await settle(page); if (await at(node)) return; }
    await page.goto(url); await settle(page);
    for (const label of node.path) await tap(page, label);
  };
  const explore = async (from) => {
    if (from.depth >= maxDepth) return;
    for (const label of [...new Set(await targets(page))].slice(0, maxTaps)) {
      if (nodes.length >= maxScreens) return;
      try { await tap(page, label); } catch { continue; } // not tappable here
      const { node, fresh } = await record([...from.path, label], from.depth + 1);
      if (node.id === from.id) continue; // tap changed nothing visible (e.g. a counter): still on this screen
      edges.push({ from: from.id, to: node.id, label, back: !fresh && node.depth <= from.depth });
      if (fresh) await explore(node);
      try { await backTo(from); } catch { return; } // can't get back here; stop exploring this screen
    }
  };
  try {
    await page.goto(url); await settle(page);
    await explore((await record([], 0)).node);
    // Which screens open from their URL in a fresh phone (no saved app state)? Those run live on the dashboard;
    // the rest (e.g. home, which needs onboarding done) show their screenshot.
    const fresh = await (await browser.newContext(opts)).newPage();
    await pool(nodes, 1, async (n) => { await fresh.goto(new URL(n.route, url).href).catch(() => {}); await settle(fresh); n.direct = routeOf(fresh) === n.route;
      await fresh.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} }); });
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
