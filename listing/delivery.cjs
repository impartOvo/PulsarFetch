'use strict';

const currencies = { 德国:'EUR', 英国:'GBP', 法国:'EUR', 意大利:'EUR', 西班牙:'EUR', 荷兰:'EUR',
  比利时:'EUR', 美国:'USD', 波兰:'PLN', 瑞典:'SEK', 加拿大:'CAD', 墨西哥:'MXN' };

function plan(market, value, offline = false, legacy = false) {
  const result = { postalCode: null, observedLocation: null, status: 'unverified' };
  if (offline) return { ...result, status: 'offline' };
  if (value !== undefined && typeof value !== 'string') throw new Error('配送邮编必须是文本。');
  const code = value?.trim();
  if (market !== '德国') {
    if (code) throw new Error('当前站点暂不支持设置配送邮编，请留空。');
    return { ...result, status: 'unsupported' };
  }
  if (legacy) return result;
  if (code && !/^\d{5}$/.test(code)) throw new Error('德国配送邮编须为 5 位数字。');
  result.postalCode = code || '10115';
  return result;
}

// Only persist the matching postal token. Never store the full header or account name.
async function setLocation(page, cfg, responseState, manual) {
  const d = cfg.delivery;
  if (!d.postalCode) return;
  const origin = 'https://' + cfg.host;
  const correctSite = () => new URL(page.url()).origin === origin;
  const location = '#glow-ingress-line2';
  const matches = async () => {
    const label = await page.locator(location).first().innerText({ timeout: 3000 });
    const tokens = label.match(/\b\d{5}\b/g);
    return correctSite() && tokens?.length === 1 && tokens[0] === d.postalCode;
  };
  const open = async () => {
    const response = await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    if (response?.status() === 202) {
      // The storefront may replace its initial document before rendering the header.
      await page.locator(location).first().waitFor({ state: 'attached', timeout: 12000 }).catch(() => {});
    }
    let state = responseState(response?.status(), await page.content(), response?.headers());
    if (await manual(page, state, location, cfg)) state = responseState(200, await page.content());
    return state;
  };
  try {
    let state = await open();
    if (state.status !== 'ok' || !correctSite()) return state;
    if (!await matches()) {
      const click = selector => page.locator(selector).first().click({ timeout: 4000 });
      const decline = page.locator('#sp-cc-rejectall:visible, #sp-cc-rejectall-link:visible').first();
      await decline.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
      if (await decline.isVisible()) await decline.click({ timeout: 5000 });
      await click('#nav-global-location-popover-link');
      const input = page.locator('#GLUXZipUpdateInput').first();
      await input.waitFor({ state: 'visible', timeout: 4000 });
      if (!correctSite()) return;
      await input.fill(d.postalCode, { timeout: 3000 });
      await click('#GLUXZipUpdate input, #GLUXZipUpdate button, #GLUXZipUpdate > span');
      try { await click('#GLUXConfirmClose, #GLUXConfirmClose-announce, .a-popover-footer input[name="glowDoneButton"]'); }
      catch { /* Some layouts reload automatically. */ }
      state = responseState(200, await page.content());
      if (state.status === 'blocked' || !correctSite()) return state;
      // A fresh page must reflect the session, not just the value in the modal.
      state = await open();
      if (state.status !== 'ok' || !correctSite() || !await matches()) return state;
    }
    // The storefront can keep USD even after switching to a Berlin delivery address.
    // Use the guest menu only. The actual offer still determines the currency.
    const eur = page.locator('a[href="#switch-currency=EUR"]').first();
    if (cfg.marketplace === '德国') {
      try {
        // Menu entries can arrive after DOMContentLoaded and only on hover.
        await page.locator('#icp-nav-flyout').first().hover({ timeout: 4000 });
        if (await eur.getAttribute('aria-current', { timeout: 5000 }) !== 'true') {
          await eur.click({ timeout: 5000 });
          await page.locator('a[href="#switch-currency=EUR"][aria-current="true"]')
            .first().waitFor({ state: 'attached', timeout: 10000 });
        }
      } catch { cfg.log?.('无法确认访客币种切换，将按实际报价分类。'); }
      state = responseState(200, await page.content());
      if (state.status !== 'ok' || !correctSite() || !await matches()) return state;
    }
    d.status = 'verified';
    d.observedLocation = d.postalCode;
  } catch {
    const html = await page.content().catch(() => '');
    return responseState(200, html);
  }
}

function summarize(market, delivery, items) {
  const expectedCurrency = currencies[market] ?? null;
  const counts = { expectedCurrency, attempted: items.length, local: 0, foreign: 0, unverified: 0, missing: 0 };
  const aliases = new Map([['€','EUR'],['£','GBP'],['US$','USD'],['CA$','CAD'],['C$','CAD'],['AU$','AUD'],['MX$','MXN'],['ZŁ','PLN']]);
  for (const row of items) {
    if (!Number.isFinite(row.price)) { counts.missing++; continue; }
    const token = String(row.currency ?? '').toUpperCase();
    const iso = aliases.get(token) ?? (/^[A-Z]{3}$/.test(token) ? token : null);
    if (iso && expectedCurrency && iso !== expectedCurrency) counts.foreign++;
    else if (iso && iso === expectedCurrency && delivery.status === 'verified' &&
      row.verifiedPostalCode === delivery.postalCode) counts.local++;
    else counts.unverified++;
  }
  const warnings = [];
  if (delivery.status === 'unverified') warnings.push('未确认配送地区，报价不能作为已验证当地价。');
  if (delivery.status === 'unsupported') warnings.push('当前站点暂不支持设置配送地区。');
  if (counts.foreign) warnings.push(counts.foreign + ' 款详情报价为非预期币种。');
  if (counts.unverified) warnings.push(counts.unverified + ' 款详情报价的币种或地区待确认。');
  return { delivery, priceSummary: counts, warnings };
}

module.exports = { plan, setLocation, summarize };
