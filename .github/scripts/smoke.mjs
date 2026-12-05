// Smoke test: open each page in Chromium, light and dark, switch language and theme with the
// page's own buttons, and fail on any of these: an uncaught error, a local or CDN file that does
// not load, a browser error such as a failed integrity (SRI) check, or visible text showing
// "undefined", "NaN" or "[object Object]". Requests to any other host (analytics, data APIs,
// Google Apps Script, map tiles) and all WebSockets are blocked, so a run is repeatable and
// leaves no trace on those services.
// Run: node .github/scripts/smoke.mjs [page.html ...]   (default: every .html in the repo root;
// needs the playwright package and its Chromium)
// SMOKE_FILES='{"<url>": "<path>"}' answers a CDN URL from a local file, for machines that
// cannot reach that CDN. CI does not set it.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';

const CDN = new Set(['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'cdn.sheetjs.com', 'fonts.googleapis.com', 'fonts.gstatic.com']);
const LANG = ['#langBtn', '#langToggle', '#lang-btn', '#lang']; // the language control each page uses
const THEME = '#themeToggle';
const BAD = /\bundefined\b|\bNaN\b|\[object Object\]/;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.gpx': 'application/gpx+xml',
};

const root = resolve('.');
const localFiles = JSON.parse(process.env.SMOKE_FILES || '{}');
const pages = process.argv.length > 2 ? process.argv.slice(2) : readdirSync(root).filter(f => f.endsWith('.html')).sort();

const server = createServer((req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = resolve(root, '.' + path);
    if (!file.startsWith(root + sep) || !statSync(file).isFile()) throw new Error('not a file');
    res.writeHead(200, { 'content-type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream' }).end(readFileSync(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

async function scan(page, errs, when) {
  let text = '';
  for (let i = 0; i < 3 && !text; i++) {
    try { text = await page.evaluate(() => (document.body ? document.body.innerText : '')); }
    catch { await page.waitForLoadState('load').catch(() => {}); }
  }
  const m = text.match(BAD);
  if (m) errs.push(`text ${when}: "…${text.slice(Math.max(0, m.index - 50), m.index + 50).replace(/\s+/g, ' ')}…"`);
}

let failedRuns = 0;
for (const name of pages) {
  for (const scheme of ['light', 'dark']) {
    const errs = [], blocked = new Set(), used = [];
    // errors that only say a blocked request failed (the page's own fetch error included)
    const isBlocked = s => blocked.size > 0 && (/Failed to fetch|ERR_BLOCKED_BY_CLIENT/.test(s) || [...blocked].some(h => s.includes('//' + h)));
    const ctx = await browser.newContext({ colorScheme: scheme, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
    await ctx.route('**/*', route => {
      const url = route.request().url(), host = new URL(url).hostname;
      if (localFiles[url]) {
        return route.fulfill({ body: readFileSync(localFiles[url]), headers: { 'content-type': 'text/javascript; charset=utf-8', 'access-control-allow-origin': '*' } });
      }
      if (url.startsWith(base + '/') || CDN.has(host)) return route.continue();
      blocked.add(host);
      return route.abort('blockedbyclient');
    });
    await ctx.routeWebSocket(/./, ws => { blocked.add(new URL(ws.url()).hostname); ws.close(); });
    const page = await ctx.newPage();
    page.on('pageerror', e => { if (!isBlocked(e.message)) errs.push(`uncaught: ${e.message}`); });
    page.on('console', m => {
      if (m.type() === 'error' && !isBlocked(m.location().url || '') && !isBlocked(m.text())) errs.push(`console: ${m.text()}`);
    });
    page.on('requestfailed', r => {
      if (!blocked.has(new URL(r.url()).hostname)) errs.push(`not loaded: ${r.url()} (${r.failure()?.errorText})`);
    });
    page.on('response', r => { if (r.status() >= 400) errs.push(`HTTP ${r.status()}: ${r.url()}`); });
    try {
      await page.goto(`${base}/${name}`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      await scan(page, errs, 'on load');
      for (const sel of LANG) {
        const el = page.locator(sel).first();
        if (!(await el.count()) || !(await el.isVisible())) continue;
        used.push(sel);
        if (await el.evaluate(e => e.tagName === 'SELECT')) {
          for (const v of await el.evaluate(e => [...e.options].map(o => o.value))) {
            await el.selectOption(v);
            await page.waitForTimeout(500);
            await scan(page, errs, `with language ${v}`);
          }
        } else {
          await el.click();
          await page.waitForTimeout(500);
          await scan(page, errs, 'after the language switch');
        }
        break;
      }
      const theme = page.locator(THEME).first();
      if ((await theme.count()) && (await theme.isVisible())) {
        used.push(THEME);
        await theme.click();
        await page.waitForTimeout(300);
        await scan(page, errs, 'after the theme switch');
      }
    } catch (e) { errs.push(`run: ${e.message.split('\n')[0]}`); }
    await ctx.close();
    const note = `  (switched: ${used.join(' ') || 'none'}${blocked.size ? `; blocked: ${[...blocked].sort().join(', ')}` : ''})`;
    if (errs.length) {
      failedRuns++;
      console.log(`✗ ${name} ${scheme}${note}`);
      for (const e of new Set(errs)) console.log(`    ${e}`);
    } else console.log(`✓ ${name} ${scheme}${note}`);
  }
}
await browser.close();
server.close();
console.log(failedRuns ? `${failedRuns} run(s) failed` : `${pages.length * 2} run(s) passed`);
process.exit(failedRuns ? 1 : 0);
