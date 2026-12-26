'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const {
  ASIN, asinOf, imageType, parsePdp, priceFrom, ranksForPages, readNumber, responseState, safeImage
} = require('./parser.cjs');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const writeJson = (file, data) => write(file, JSON.stringify(data, null, 2) + '\n');

function readCheckpoint(file) {
  try { return readJson(file); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

const extractCards = () => [...document.querySelectorAll('#gridItemRoot')].map(card => {
  const q = selector => card.querySelector(selector);
  const text = selector => q(selector)?.textContent?.trim().replace(/\s+/g, ' ') ?? null;
  return {
    asin: card.getAttribute('data-asin') || q('[data-asin]')?.getAttribute('data-asin'),
    rankText: text('.zg-bdg-text'),
    title: text('[class*="line-clamp"]') ?? q('img')?.getAttribute('alt'),
    ratingText: text('.a-icon-alt'),
    reviewsText: text('a[href*="customerReviews"] .a-size-small, .a-icon-row .a-size-small, .a-size-small.s-underline-text'),
    priceText: text('.a-price .a-offscreen, [class*="p13n-sc-price"]'),
    href: q('a[href*="/dp/"]')?.getAttribute('href'),
    thumb: q('img')?.getAttribute('src') || q('img')?.getAttribute('data-src')
  };
});

function launchChrome(cfg) {
  const explicitRoot = process.env.PULSARFETCH_ROOT;
  const { chromium } = explicitRoot
    ? createRequire(path.join(path.resolve(explicitRoot), 'package.json'))('playwright')
    : require('playwright');
  return chromium.launch({ channel: 'chrome', headless: !cfg.visible });
}

async function waitForManualVerification(page, state, ready, cfg) {
  if (!cfg.visible || state.blockKind !== 'verification') return false;
  (cfg.log ?? console.log)('请在 Chrome 中手动完成亚马逊验证，采集将在页面恢复后继续（最多等待 2 分钟）。');
  try {
    await page.locator(ready).first().waitFor({ state: 'attached', timeout: 120000 });
    return new URL(page.url()).hostname === cfg.host;
  } catch {
    return false;
  }
}

async function crawlBoard(cfg, launch = launchChrome) {
  const browser = cfg.context ? null : await launch(cfg);
  const cards = [];
  const pages = [];
  try {
    const context = cfg.context ?? await browser.newContext({ locale: cfg.locale, viewport: { width: 1500, height: 900 } });
    const page = cfg.boardPage ?? await context.newPage();
    for (const number of cfg.pages) {
      const url = 'https://' + cfg.host + '/gp/bestsellers/' + cfg.department + '/' + cfg.node + '?pg=' + number;
      const pageResult = { page: number, url, status: 'unreadable', cards: 0 };
      pages.push(pageResult);
      try {
        (cfg.log ?? console.log)('读取榜单第 ' + number + ' 页');
        let response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        let state = responseState(response?.status(), await page.content(), response?.headers());
        if (await waitForManualVerification(page, state, '#gridItemRoot', cfg)) {
          response = null;
          state = responseState(200, await page.content());
        }
        if (state.status !== 'ok') {
          Object.assign(pageResult, state);
          if (cfg.args['keep-html']) write(path.join(cfg.outDir, 'raw', 'board-pg' + number + '.html'), await page.content());
          if (state.status === 'blocked') break;
          continue;
        }
        const finalUrl = new URL(page.url());
        if (finalUrl.hostname !== cfg.host ||
          !new RegExp('/(?:bestsellers|zgbs)(?:/[^/?]+)*/' + cfg.node + '(?:/|$)', 'i').test(finalUrl.pathname) ||
          Number(finalUrl.searchParams.get('pg') ?? 1) !== number) {
          pageResult.reason = '榜单最终页面与请求的站点、节点或页码不一致';
          continue;
        }
        await page.locator('#gridItemRoot').first().waitFor({ timeout: 15000 }).catch(() => {});
        const expected = ranksForPages([number]);
        const readRanks = () => page.locator('#gridItemRoot .zg-bdg-text').evaluateAll(nodes =>
          nodes.map(node => Number(node.textContent.match(/\d+/)?.[0])));
        if (await page.locator('#gridItemRoot').count()) {
          for (let round = 0; round < Math.min(cfg.maxRounds, 8); round++) {
            const current = new Set(await readRanks());
            const next = expected.find(rank => !current.has(rank));
            if (next === undefined) break;
            await page.locator('#gridItemRoot').last().evaluate(card => card.scrollIntoView({ block: 'center', behavior: 'instant' }));
            const waitForRank = timeout => page.waitForFunction(rank =>
              [...document.querySelectorAll('#gridItemRoot .zg-bdg-text')].some(node =>
                Number(node.textContent.match(/\d+/)?.[0]) === rank), next, { timeout });
            try {
              await waitForRank(4000);
            } catch (error) {
              if (error.name !== 'TimeoutError') throw error;
              await page.mouse.move(750, 450);
              await page.mouse.wheel(0, cfg.stepPx);
              try { await waitForRank(4500); }
              catch (retryError) { if (retryError.name !== 'TimeoutError') throw retryError; break; }
            }
          }
        }
        const html = await page.content();
        state = responseState(response?.status() ?? 200, html, response?.headers());
        if (cfg.args['keep-html']) write(path.join(cfg.outDir, 'raw', 'board-pg' + number + '.html'), html);
        if (state.status !== 'ok') {
          Object.assign(pageResult, state);
          if (state.status === 'blocked') break;
          continue;
        }
        const raw = await page.evaluate(extractCards);
        for (const card of raw) {
          const price = priceFrom(card.priceText, cfg.locale);
          const thumb = safeImage(card.thumb);
          cards.push({
            asin: ASIN.test(card.asin ?? '') ? card.asin : asinOf(card.href) ?? null,
            rank: readNumber(card.rankText, cfg.locale, 0, 100), title: card.title,
            rating: readNumber(card.ratingText, cfg.locale, 2, 5), ratingRaw: card.ratingText,
            ratingCount: readNumber(card.reviewsText, cfg.locale, 0), ratingCountRaw: card.reviewsText,
            price: price?.price ?? null, currency: price?.currency ?? null, priceRaw: card.priceText,
            thumb, thumbLarge: null, pdpPath: card.href?.split('/ref=')[0] ?? null, sourcePage: number
          });
        }
        pageResult.cards = raw.length;
        pageResult.status = raw.length === 50 ? 'ok' : raw.length ? 'partial' : 'unreadable';
        if (!raw.length) pageResult.reason = '未取到榜单卡片';
      } catch (error) {
        pageResult.reason = error.message.split('\n')[0];
      }
    }
  } finally {
    if (browser) await browser.close();
  }
  return { cards, pages };
}

async function readOnline(asin, cfg, page, productPath) {
  let candidate;
  try { if (productPath) candidate = new URL(productPath, 'https://' + cfg.host); }
  catch (error) { if (!(error instanceof TypeError)) throw error; }
  const url = candidate?.protocol === 'https:' && candidate.host === cfg.host && !candidate.username && !candidate.password &&
    asinOf(candidate.pathname) === asin ? candidate.href : 'https://' + cfg.host + '/dp/' + asin;
  const response = await page.goto(url, { waitUntil: 'commit', timeout: 30000 });
  let body = await response.text();
  const metadata = () => ({ locale: cfg.locale, httpStatus: response.status(), headers: response.headers(), finalUrl: page.url() });
  let meta = metadata();
  let parsed = parsePdp(body, asin, meta);
  let source = 'document-html';
  if (await waitForManualVerification(page, parsed, '#productTitle', cfg)) {
    body = await page.content();
    meta = { locale: cfg.locale, httpStatus: 200, finalUrl: page.url() };
    parsed = parsePdp(body, asin, meta);
    source = 'rendered-dom';
  } else if (!parsed.blockKind && (!parsed.bulletsPresent || !parsed.title)) {
    await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    const rendered = await page.content();
    const after = parsePdp(rendered, asin, meta);
    if (after.bulletsPresent || (after.status === 'ok' && parsed.status !== 'ok') || after.blockKind) {
      body = rendered;
      parsed = after;
      source = 'rendered-dom';
    }
  }
  return { ...meta, body, parsed: { ...parsed, source, url: page.url() } };
}

function readFixture(asin, cfg) {
  const root = path.resolve(cfg.args['pdp-fixtures']);
  const html = path.join(root, asin + '.html');
  const metadata = path.join(root, asin + '.response.json');
  const input = fs.existsSync(metadata) ? readJson(metadata) : {};
  return { httpStatus: 200, ...input, body: fs.existsSync(html) ? fs.readFileSync(html, 'utf8') : '' };
}

async function crawlPdp(asins, cfg, read, onItem = () => {}, concurrency = 1) {
  const items = [];
  let next = 0;
  let paused = false;
  async function worker(workerIndex) {
    while (!paused && next < asins.length) {
      const index = next++;
      const asin = asins[index];
      const t0 = Date.now();
      let item;
      try {
        const { body, parsed, ...meta } = await read(asin, workerIndex);
        item = parsed ?? parsePdp(body, asin, { locale: cfg.locale, ...meta });
        item.bytes = Buffer.byteLength(body);
        if (cfg.args['keep-html']) write(path.join(cfg.outDir, 'raw', asin + '.html'), body);
      } catch (error) {
        item = { asin, status: 'unreadable', httpStatus: null, warnings: [error.message] };
      }
      item.fetchedAt = new Date().toISOString();
      item.ms = Date.now() - t0;
      items[index] = item;
      if (item.status === 'blocked') paused = true;
      onItem(item);
      if (!paused && !cfg.args['pdp-fixtures'] && next < asins.length) await wait(1200);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, asins.length) }, (_, i) => worker(i)));
  return items.filter(Boolean);
}

async function downloadImages(items, cfg) {
  const stats = { requested: 0, saved: 0, failed: 0, bytes: 0, blocked: false };
  for (const item of items.filter(item => item.status === 'ok')) {
    for (const image of item.images.slice(0, cfg.imageCount)) {
      stats.requested++;
      try {
        const response = await fetch(image.url, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
        if ([401, 403, 429].includes(response.status) || response.headers.has('retry-after')) {
          await response.body?.cancel();
          image.downloadError = 'HTTP ' + response.status + '，已停止';
          stats.blocked = true;
          return stats;
        }
        const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (!response.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
          await response.body?.cancel();
          throw new Error('图片响应不可用，HTTP ' + response.status);
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        const extension = imageType(mime, bytes);
        if (!extension) throw new Error('图片格式与响应声明不一致');
        const relative = 'images/' + item.asin + '/' + String(image.index).padStart(2, '0') + '.' + extension;
        write(path.join(cfg.outDir, relative), bytes);
        image.file = relative;
        image.bytes = bytes.length;
        stats.saved++;
        stats.bytes += bytes.length;
      } catch (error) {
        image.downloadError = error.message;
        stats.failed++;
      }
    }
  }
  return stats;
}

module.exports = {
  write, readJson, writeJson, readCheckpoint,
  launchChrome, waitForManualVerification, crawlBoard, readOnline, readFixture, crawlPdp, downloadImages
};
