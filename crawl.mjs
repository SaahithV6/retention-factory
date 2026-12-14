// Walks an app's web build like a user: taps every button/link it can reach,
// screenshots each distinct screen, and returns the screen graph. The dashboard
// plays the screenshots on the phone frames and draws the graph (loops, dead ends).
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// System Chromium on the laptop; Playwright's bundled one in the sandbox.
const CHROME = process.env.CHROME_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
const CLICKABLE = 'button, a[href], [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"]';

// In-page helpers, installed on every page load. "On screen" matters because RN-web keeps earlier stack
// screens mounted (off to the side or aria-hidden); those must never be tapped, titled or counted.
const HELPERS = () => {
  const norm = (s) => (s || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const onScreen = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1 && r.bottom > 0 && r.top < innerHeight
      && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[aria-hidden="true"]');
  };
  const label = (el) => norm(el.getAttribute('aria-label') || el.innerText);
  const leafText = () => [...document.querySelectorAll('body *')].filter((el) => !el.childElementCount && el.innerText?.trim() && onScreen(el));
  window.__rf = {
    targets: (sel) => [...document.querySelectorAll(sel)].filter((el) => onScreen(el) && !el.disabled && label(el)),
    label,
    text: () => leafText().map((el) => el.innerText.trim()),
    heading: () => norm([...document.querySelectorAll('h1, h2, [role="heading"]')].find(onScreen)?.innerText
      || leafText().sort((a, b) => parseFloat(getComputedStyle(b).fontSize) - parseFloat(getComputedStyle(a).fontSize))[0]?.innerText), // else the biggest text
  };
};

// Visible, labelled tap targets in DOM order.
const targets = (page) => page.evaluate((sel) => window.__rf.targets(sel).map(window.__rf.label), CLICKABLE);

// A screen is its route plus the set of things you can tap on it. Digits are ignored, so a counter going up is
// the same screen, while a modal or a wizard step at the same URL is a new one.
async function screenKey(page) {
  const { labels, heading } = await page.evaluate((sel) => ({ labels: window.__rf.targets(sel).map(window.__rf.label), heading: window.__rf.heading() }), CLICKABLE);
  const u = new URL(page.url()), route = `${u.pathname}${u.search}${u.hash}`;
  return { key: `${route}|${[...new Set(labels.map((l) => l.replace(/\d+/g, '#')))].sort().join('|')}`, route, title: heading || u.pathname };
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

// What the user can see right now: URL plus on-screen text.
const visibleState = (page) => page.evaluate(() => `${location.href}|${window.__rf.text().join('|')}`);

// Tap the on-screen target with exactly this label, then wait for the screen to change (or ~1.5s for taps that
// change nothing), then let the slide-in finish.
async function tap(page, label) {
  await fillInputs(page);
  const el = (await page.evaluateHandle(({ sel, label }) => window.__rf.targets(sel).find((e) => window.__rf.label(e) === label) ?? null, { sel: CLICKABLE, label })).asElement();
  if (!el) throw new Error(`no on-screen target "${label}"`);
  const before = await visibleState(page);
  await el.click({ timeout: 2000 });
  for (const end = Date.now() + 1500; Date.now() < end; await page.waitForTimeout(80)) if ((await visibleState(page)) !== before) break;
  await page.waitForTimeout(350);
}

// The picture of a screen: fonts and images loaded, then two identical frames in a row. Screens that never stop
// moving (a GIF, a spinner) are taken as they are after ~2s.
async function capture(page) {
  await page.evaluate(() => Promise.race([
    Promise.all([document.fonts?.ready, ...[...document.images].filter((i) => !i.complete).map((i) => new Promise((ok) => {
      i.addEventListener('load', ok, { once: true }); i.addEventListener('error', ok, { once: true }); }))]),
    new Promise((ok) => setTimeout(ok, 3000)),
  ])).catch(() => {});
  let prev = await page.screenshot();
  for (const end = Date.now() + 2000; Date.now() < end;) {
    await page.waitForTimeout(150);
    const next = await page.screenshot();
    if (next.equals(prev)) return next;
    prev = next;
  }
  return prev;
}

// Depth-first in one phone: tap forward, come back with the browser's Back (client-side in Expo Router, no reload),
// and only reload + replay when Back doesn't land where expected. Stops at budgetMs with what it has (partial: true).
export async function crawl(url, outDir, { maxScreens = 20, maxDepth = 8, maxTaps = 8, budgetMs = 60000 } = {}) {
  mkdirSync(outDir, { recursive: true });
  const deadline = Date.now() + budgetMs, over = () => Date.now() > deadline;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const hardStop = setTimeout(() => browser.close().catch(() => {}), budgetMs + 20000); // a hung page can't hold the walk forever
  const phone = async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    ctx.setDefaultTimeout(8000); ctx.setDefaultNavigationTimeout(12000);
    await ctx.addInitScript(HELPERS);
    return ctx.newPage();
  };
  const nodes = [], edges = [], byKey = new Map(), keyOf = new Map();
  let partial = false;
  try {
    const page = await phone();
    const record = async (path, depth) => {
      const { key, route, title } = await screenKey(page);
      if (byKey.has(key)) return { node: byKey.get(key), fresh: false };
      const node = { id: nodes.length, title, path, depth, route, shot: `${nodes.length}.png` };
      writeFileSync(join(outDir, node.shot), await capture(page));
      nodes.push(node); byKey.set(key, node); keyOf.set(node, key);
      return { node, fresh: true };
    };
    const at = async (node) => (await screenKey(page)).key === keyOf.get(node);
    // Return to a screen: Back if the app handles it, else its own URL, else reload and replay the taps that led there.
    const backTo = async (node) => {
      await page.goBack({ waitUntil: 'commit', timeout: 1000 }).catch(() => {});
      for (const end = Date.now() + 500; Date.now() < end; await page.waitForTimeout(80)) if (await at(node)) return page.waitForTimeout(250);
      await page.goto(new URL(node.route, url).href); await settle(page);
      if (await at(node)) return;
      await page.goto(url); await settle(page);
      for (const label of node.path) await tap(page, label);
      if (!(await at(node))) throw new Error(`can't get back to "${node.title}"`);
    };
    const explore = async (from) => {
      if (from.depth >= maxDepth) return;
      for (const label of [...new Set(await targets(page))].slice(0, maxTaps)) {
        if (nodes.length >= maxScreens) return;
        if (over()) { partial = true; return; }
        try { await tap(page, label); } catch { continue; } // not tappable here
        const { node, fresh } = await record([...from.path, label], from.depth + 1);
        if (node.id === from.id) continue; // tap changed nothing that matters (e.g. a counter): still on this screen
        edges.push({ from: from.id, to: node.id, label, back: !fresh && node.depth <= from.depth });
        if (fresh) await explore(node);
        try { await backTo(from); } catch { return; } // can't get back here; stop exploring this screen
      }
    };
    await page.goto(url); await settle(page);
    await explore((await record([], 0)).node);
    // Which screens open from their URL in a fresh phone (no saved app state)? Those can run live on the dashboard;
    // the rest (e.g. home, which needs onboarding done) show their screenshot.
    for (const n of nodes) {
      if (over()) { partial = true; break; }
      const fresh = await phone();
      try { await fresh.goto(new URL(n.route, url).href); await settle(fresh); n.direct = (await screenKey(fresh)).key === keyOf.get(n); }
      catch { n.direct = false; }
      finally { await fresh.context().close().catch(() => {}); }
    }
  } catch (e) {
    if (!nodes.length) throw e; // nothing usable
    partial = true;
  } finally { clearTimeout(hardStop); await browser.close().catch(() => {}); }
  for (const n of nodes) { n.direct ??= false; n.deadEnd = !edges.some((e) => e.from === n.id); }
  return { nodes, edges, ...(partial && { partial: true }) };
}

// node crawl.mjs <url> <outDir>   |   node crawl.mjs test
if (import.meta.url === `file://${process.argv[1]}`) {
  const [a, b] = process.argv.slice(2);
  if (a === 'test') {
    const t = Date.now();
    const g = await crawl(new URL('./test/onboarding.html', import.meta.url).href, new URL('./test/out/', import.meta.url).pathname);
    const titles = g.nodes.map((n) => n.title), edge = (from, label) => g.edges.find((e) => g.nodes[e.from].title === from && e.label === label);
    const ok = g.nodes.length === 6 && !g.partial && titles.includes('Home') && g.edges.filter((e) => e.back).length === 2
      && g.nodes[edge('Create account', 'Continue')?.to]?.title === 'Pick interests'   // exact label, on the visible screen
      && g.nodes.every((n) => existsSync(new URL(`./test/out/${n.shot}`, import.meta.url)));
    console.log(titles, `${g.edges.length} edges, ${g.edges.filter((e) => e.back).length} loops, ${Date.now() - t}ms`);
    if (!ok) { console.error('FAIL', JSON.stringify(g, null, 2)); process.exit(1); }
    console.log('ok');
  } else console.log(JSON.stringify(await crawl(a, b), null, 2));
}
