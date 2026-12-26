'use strict';

const ASIN = /^[A-Z0-9]{10}$/;
const asinOf = url => String(url ?? '').match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?#]|$)/i)?.[1].toUpperCase();
const unique = values => [...new Set(values)];

function entity(value = '') {
  const named = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", auml: 'ä', ouml: 'ö',
    uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', euro: '€', pound: '£', lrm: '', rlm: '' };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (Object.hasOwn(named, code)) return named[code];
    if (!code.startsWith('#')) return match;
    const point = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point <= 0x10FFFF ? String.fromCodePoint(point) : match;
  });
}

function plain(html = '') {
  return entity(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi, ' ')
    .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

const attr = (tag, name) => tag.match(new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i'))?.slice(1).find(v => v !== undefined);
const TAG = /<(\/?)([a-z][\w:-]*)(?:\s+(?:[^'"<>]|"[^"]*"|'[^']*')*)?\s*\/?>/gi;

// Locate the closing tag of the same element so neighboring offers cannot supply its fields.
function sections(html, accept) {
  const tags = [...html.matchAll(TAG)];
  const results = [];
  for (let i = 0; i < tags.length; i++) {
    const open = tags[i];
    if (open[1] || !accept(open[0])) continue;
    const name = open[2].toLowerCase();
    let depth = 1;
    for (let j = i + 1; j < tags.length; j++) {
      const tag = tags[j];
      if (tag[2].toLowerCase() !== name) continue;
      depth += tag[1] ? -1 : 1;
      if (depth === 0) {
        results.push(html.slice(open.index, tag.index + tag[0].length));
        i = j;
        break;
      }
    }
  }
  return results;
}

const byId = (html, ...ids) => sections(html, tag => ids.includes(attr(tag, 'id')));
const byClass = (html, name) => sections(html, tag => attr(tag, 'class')?.split(/\s+/).includes(name));

function readNumber(raw, locale, maxDecimals, max = Number.MAX_SAFE_INTEGER) {
  const match = entity(String(raw ?? '')).replace(/[\u00a0\u202f]/g, ' ')
    .match(/\d+(?:[., ]\d+)*/);
  if (!match || /-\s*$/.test(String(raw).slice(0, match.index))) return null;
  const parts = new Intl.NumberFormat(locale).formatToParts(1234.5);
  const group = parts.find(part => part.type === 'group')?.value.replace(/\s/g, ' ');
  const decimal = parts.find(part => part.type === 'decimal').value;
  // 价格常被拆成 <span>298</span><span>.</span><span>00</span> 多段，去标签后会多出空格，先归一化
  const token = match[0].replace(/\s*([.,])\s*/g, '$1');
  const [whole, fraction, extra] = token.split(decimal);
  if (extra !== undefined || (fraction !== undefined && (!/^\d+$/.test(fraction) || fraction.length > maxDecimals))) return null;
  const groups = group ? whole.split(group) : [whole];
  if (!/^\d+$/.test(groups[0]) || (groups.length > 1 &&
    (groups[0].length > 3 || groups.slice(1).some(g => !/^\d{3}$/.test(g))))) return null;
  const value = Number(groups.join('') + (fraction === undefined ? '' : '.' + fraction));
  return value <= max && (maxDecimals > 0 || Number.isSafeInteger(value)) ? value : null;
}

function priceFrom(raw, locale) {
  const value = entity(String(raw ?? '')).replace(/[\u200e\u200f]/g, '').trim().replace(/\s*([.,])\s*/g, '$1');
  const currency = '(?:USD|CAD|AUD|MXN|EUR|GBP|PLN|SEK|CHF|€|£|(?:US|CA|C|AU|MX)?\\$|zł|kr)';
  const amount = '(\\d+(?:[.,\\s]\\d+)*)';
  const match = value.match(new RegExp('^(?:(' + currency + ')\\s*' + amount + '|' + amount + '\\s*(' + currency + '))$','i'));
  if (!match) return null;
  const token = match[2] ?? match[3];
  if (/^\d{4,}$/.test(token)) return null;
  const grouped = token.replace(/[\u00a0\u202f]/g, ' ');
  if (/\s/.test(grouped) && !/^\d{1,3}(?: \d{3})+(?:[.,]\d{1,2})?$/.test(grouped)) return null;
  const price = readNumber(grouped.replace(/ /g, ''), locale, 2);
  return price === null ? null : { price, currency: match[1] ?? match[4] };
}

function normalizeDate(raw) {
  const value = String(raw ?? '').trim();
  const monthsDe = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];
  const monthsEn = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const monthsEs = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'setiembre', 'octubre', 'noviembre', 'diciembre'];
  const monthsFr = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
  const de = value.match(/^(\d{1,2})\.\s*([a-zà-ÿ]+)\s+(\d{4})$/i);
  const us = value.match(/^([a-zà-ÿ]+)\s+(\d{1,2}),\s*(\d{4})$/i);
  const uk = value.match(/^(\d{1,2})\s+([a-zà-ÿ]+)\s+(\d{4})$/i);
  if (!de && !us && !uk) return null;
  const year = Number((de ?? us ?? uk)[3]);
  const name = (de ? de[2] : us ? us[1] : uk[2]).toLowerCase();
  // 德/英/西/法四套月份名都认，站点扩展后少踩一次空日期
  const month = de ? monthsDe.indexOf(name.replace('maerz', 'märz')) + 1
    : monthsEn.indexOf(name) + 1 || monthsEs.indexOf(name) + 1 || monthsFr.indexOf(name) + 1;
  const day = Number(de?.[1] ?? us?.[2] ?? uk[1]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return month && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}

function responseState(status, html = '', headers = {}) {
  const challengePath = /\/(?:errors\/)?validateCaptcha\b/i;
  const challenge = /<form\b[^>]*\saction\s*=\s*["'][^"']*\/(?:errors\/)?validateCaptcha\b|<input\b[^>]*\bid\s*=\s*["']captchacharacters["']|<title[^>]*>\s*(?:Amazon\s+)?(?:Robot Check|CAPTCHA|Sind Sie ein Mensch)\b/i;
  const h = Object.fromEntries(Object.entries(headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  if (status === 429 || h['retry-after'] !== undefined) {
    return { status: 'blocked', blockKind: 'rate-limit', retryAfter: h['retry-after'] ?? null, reason: '亚马逊要求降低请求频率或稍后再试' };
  }
  if (challenge.test(html) || challengePath.test(h.location ?? '')) {
    return { status: 'blocked', blockKind: 'verification', reason: '亚马逊要求验证' };
  }
  if ([401, 403].includes(status)) return { status: 'blocked', blockKind: 'access', reason: '亚马逊拒绝访问' };
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    return { status: 'unreadable', reason: 'HTTP ' + (status ?? '请求失败') };
  }
  if (!html.trim()) return { status: 'unreadable', reason: '页面内容为空' };
  return { status: 'ok', reason: null };
}

function safeImage(raw) {
  if (!raw) return null;
  try {
    const url = new URL(entity(raw));
    const imageHosts = ['m.media-amazon.com', 'images-na.ssl-images-amazon.com', 'images-eu.ssl-images-amazon.com'];
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      imageHosts.includes(url.hostname) && /^\/images\/I\//.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

function addImage(images, raw, dimensions) {
  const url = safeImage(raw);
  if (!url) return;
  const key = new URL(url).pathname.split('._')[0].replace(/\.[a-z]+$/i, '');
  if (images.has(key)) return;
  const [width, height] = Array.isArray(dimensions) ? dimensions : [];
  images.set(key, { index: images.size + 1, url, hiRes: null,
    width: Number.isFinite(width) ? width : null, height: Number.isFinite(height) ? height : null });
}

const aboutThisItem = /^(?:Info(?:rmationen)? zu diesem Artikel|About this item|À propos de cet article|Informazioni su questo articolo|Acerca de este producto|Over dit item|Informacje o tym produkcie|Om denna artikel)$/iu;

function aboutList(fragment) {
  const headings = sections(fragment, tag => /^<h[2-5]\b/i.test(tag));
  for (const heading of headings) {
    if (!aboutThisItem.test(plain(heading))) continue;
    const end = fragment.indexOf(heading) + heading.length;
    const following = fragment.slice(end).trimStart();
    if (/^<ul\b/i.test(following)) return sections(following, tag => /^<ul\b/i.test(tag))[0] ?? '';
  }
  return '';
}

function readBullets(html, factsExpander) {
  const layouts = [
    ['feature-bullets', () => byId(html, 'feature-bullets')[0]],
    ['productFactsDesktopExpander', () => aboutList(factsExpander)],
    ['pqv-feature-bullets', () => byId(html, 'pqv-feature-bullets')[0]]
  ];
  for (const [source, find] of layouts) {
    const fragment = find() ?? '';
    const items = sections(fragment, tag => /^<li\b/i.test(tag));
    const points = unique(items.filter(item => !/\bid=["']seeMoreDetailsLink["']/i.test(item))
      .map(plain).filter(value => /[\p{L}\p{N}]/u.test(value)));
    if (points.length) {
      return { source, blocks: points.map((text, index) => ({ index: index + 1, text, source: 'bullet' })) };
    }
  }
  return { source: null, blocks: [] };
}

function parsePdp(html, asin, { locale = 'de-DE', httpStatus = 200, headers, finalUrl } = {}) {
  const out = {
    asin, httpStatus, status: 'unreadable', layout: 'unknown', title: null, titleLen: null,
    blocks: [], facts: [], price: null, priceRaw: null, listPrice: null, currency: null,
    rating: null, ratingCount: null, bsr: { categoryRank: null, category: null, subRank: null, subCategory: null },
    dateFirstAvailable: null, images: [], videoCount: 0, variations: { swatchCount: 0 },
    aplus: { present: false, state: 'not-observed', excerpt: null }, bulletsPresent: false, bulletsSource: null, warnings: []
  };
  const state = responseState(httpStatus, html, headers);
  if (state.status !== 'ok') return { ...out, status: state.status, blockKind: state.blockKind,
    retryAfter: state.retryAfter, warnings: [state.reason] };
  const clean = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi, '');
  out.title = plain(byId(clean, 'productTitle')[0]) || null;
  const hiddenAsin = [...clean.matchAll(/<input\b[^>]*>/gi)]
    .find(match => attr(match[0], 'id') === 'ASIN' || attr(match[0], 'name') === 'ASIN');
  const canonical = [...clean.matchAll(/<link\b[^>]*>/gi)].find(match => attr(match[0], 'rel') === 'canonical');
  const pageAsin = hiddenAsin && attr(hiddenAsin[0], 'value');
  const linkedAsin = canonical && asinOf(attr(canonical[0], 'href'));
  const redirectedAsin = asinOf(finalUrl);
  const identity = ASIN.test(pageAsin ?? '') ? pageAsin : linkedAsin;
  if ((redirectedAsin && redirectedAsin !== asin) || (identity && identity !== asin)) {
    const observed = redirectedAsin && redirectedAsin !== asin ? redirectedAsin : identity;
    // 服装/鞋类的子体 ASIN 会跳到同族默认子体页，页面数据仍属同一产品族：
    // 保留解析结果并显式标注解析到的 ASIN，而不是整条丢弃。
    if (!ASIN.test(observed ?? '')) {
      return { ...out, title: null, warnings: ['商品页 ASIN 与请求不一致：' + observed] };
    }
    out.resolvedAsin = observed;
    out.identity = 'variant';
    out.warnings.push('变体页：请求 ' + asin + ' 实际解析 ' + observed);
  }
  if (!out.title) return { ...out, warnings: ['未取到商品标题'] };
  out.titleLen = [...out.title].length;

  const factsExpander = byId(clean, 'productFactsDesktopExpander')[0] ?? '';
  const bullets = readBullets(clean, factsExpander);
  out.blocks = bullets.blocks;
  out.bulletsPresent = out.blocks.length > 0;
  out.bulletsSource = bullets.source;
  if (!out.bulletsPresent) out.warnings.push('未取到「关于此商品」要点');

  const factsAreas = byId(clean, 'productFactsDesktopExpander', 'detailBullets_feature_div',
    'productDetails_detailBullets_sections1', 'productDetails_techSpec_section_1', 'productOverview_feature_div');
  const factKeys = new Set();
  const addFact = (label, value) => {
    const key = plain(label).replace(/[\u200e\u200f：:]+\s*$/g, '').trim();
    value = plain(value);
    if (!key || !value || key === value || factKeys.has(key)) return;
    factKeys.add(key);
    out.facts.push({ key, value });
  };
  for (const area of factsAreas) {
    for (const row of area.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>\s*<td\b[^>]*>([\s\S]*?)<\/td>/gi)) addFact(row[2], row[3]);
    for (const row of area.matchAll(/<span\b[^>]*class="[^"]*\ba-text-bold\b[^"]*"[^>]*>([\s\S]{1,180}?)<\/span>\s*<span\b[^>]*>([\s\S]{1,800}?)<\/span>/gi)) addFact(row[1], row[2]);
  }
  if (!out.facts.length) {
    for (const row of clean.matchAll(/<th\b[^>]*class="[^"]*voyager-ns-desktop-table-label[^"]*"[^>]*>([\s\S]{1,200}?)<\/th>\s*<td\b[^>]*>([\s\S]{1,1200}?)<\/td>/gi)) addFact(row[1], row[2]);
  }
  out.layout = out.blocks.length ? 'bullets' : out.facts.length ? 'facts-only' : 'unknown';
  out.description = plain(byId(clean, 'productDescription')[0]) || null;
  out.sellerText = plain(byId(clean, 'sellerProfileTriggerId')[0]) || null;

  // These regions describe the selected product's offer. Strike-through prices are read separately.
  const offer = byId(clean, 'corePriceDisplay_desktop_feature_div', 'corePrice_feature_div',
    'corePrice_desktop', 'tp_price_block_total_price_ww')[0] ?? '';
  const strike = sections(offer, tag => /\b(?:basisPrice|a-text-price)\b/.test(attr(tag, 'class') ?? ''));
  const regular = strike.reduce((value, section) => value.replace(section, ''), offer);
  const observed = unique(byClass(regular, 'a-offscreen').map(plain).filter(Boolean));
  out.priceRaw = observed.length === 1 ? observed[0] : null;
  const current = priceFrom(out.priceRaw, locale);
  if (current) Object.assign(out, current);
  if (!current && observed.length <= 1) {
    const split = byClass(regular, 'a-price');
    if (split.length === 1) {
      const whole = plain(byClass(split[0], 'a-price-whole')[0]).replace(/[.,]$/, '').trim();
      const fraction = plain(byClass(split[0], 'a-price-fraction')[0]);
      const currency = plain(byClass(split[0], 'a-price-symbol')[0]);
      if (whole && currency && /^\d{2}$/.test(fraction)) {
        const decimal = new Intl.NumberFormat(locale).formatToParts(1.2).find(part => part.type === 'decimal').value;
        const splitRaw = currency + whole + decimal + fraction;
        const parsed = priceFrom(splitRaw, locale);
        const compact = s => s.replace(/[.,\s\u200e\u200f]/g, '').toUpperCase();
        const consistent = !out.priceRaw || [splitRaw, whole + fraction + currency]
          .some(s => compact(s) === compact(out.priceRaw));
        if (parsed && consistent) {
          out.priceRaw ??= splitRaw;
          Object.assign(out, parsed);
        }
      }
    }
  }
  if (strike.length === 1) out.listPrice = priceFrom(plain(byClass(strike[0], 'a-offscreen')[0]), locale)?.price ?? null;
  if (out.price === null) out.warnings.push(observed.length > 1 ? '同一报价区出现多个价格' : '当前商品价格未确认');

  const rating = byId(clean, 'acrPopover')[0] ?? '';
  out.rating = readNumber(attr(rating.match(TAG)?.[0] ?? '', 'title') ?? plain(rating), locale, 2, 5);
  out.ratingCount = readNumber(plain(byId(clean, 'acrCustomerReviewText')[0]), locale, 0);

  const bsr = out.facts.find(f => /Bestseller-Rang|Best Sellers Rank|Clasificación en los más vendidos|Classement des meilleures ventes|Classifica dei più venduti|Bestverkochte/i.test(f.key))?.value ??
    plain(byId(clean, 'SalesRank', 'detailBulletsWrapper_feature_div', 'detailBullets_feature_div')[0]);
  const ranks = [...bsr.matchAll(/(?:Nr\.\s*|n[º°]\.?\s*|#)\s*([\d.,\u00a0\u202f]+)\s+(?:in|en|chez)\s+([^#]+?)(?=\s*(?:\(|Nr\.|n[º°]|#|Opiniones|Customer reviews|Rezensionen|Fabricante|Manufacturer|Hersteller|ASIN|Número|Modelo|Dimensiones|$))/gi)];
  if (ranks[0]) [out.bsr.categoryRank, out.bsr.category] = [readNumber(ranks[0][1], locale, 0), ranks[0][2].trim()];
  if (ranks[1]) [out.bsr.subRank, out.bsr.subCategory] = [readNumber(ranks[1][1], locale, 0), ranks[1][2].trim()];
  const date = out.facts.find(f => /Im Angebot von|Date First Available|Erstverfügbar|Producto en Amazon|Fecha de disponibilidad|Disponible desde|Date de mise en ligne|Data di disponibilità|Beschikbaar sinds/i.test(f.key))?.value ??
    plain(factsAreas.join(' ')).match(/(?:Im Angebot von|Date First Available|Erstverfügbar|Producto en Amazon[^:：]*|Fecha de disponibilidad|Disponible desde|Date de mise en ligne|Data di disponibilità|Beschikbaar sinds)\s*[:：]?\s*([\wäöüáéíóúñ., ]{1,32}?\d{4})/i)?.[1];
  out.dateFirstAvailable = normalizeDate(date);

  const images = new Map();
  const main = [...clean.matchAll(/<img\b[^>]*>/gi)].find(match => attr(match[0], 'id') === 'landingImage')?.[0];
  if (main) {
    const dynamic = attr(main, 'data-a-dynamic-image');
    if (dynamic) {
      try {
        const entries = Object.entries(JSON.parse(entity(dynamic))).filter(([url, size]) => safeImage(url) &&
          Array.isArray(size) && size.length === 2 && size.every(x => Number.isFinite(x) && x > 0));
        entries.sort((a, b) => b[1][0] * b[1][1] - a[1][0] * a[1][1]);
        if (entries[0]) addImage(images, ...entries[0]);
      } catch { out.warnings.push('主图尺寸数据无法解析'); }
    }
    if (!images.size) addImage(images, attr(main, 'src'));
  }
  const gallery = byId(clean, 'altImages')[0] ?? '';
  for (const img of gallery.matchAll(/<img\b[^>]*>/gi)) {
    const url = attr(img[0], 'src');
    if (url && !/sprite|play-icon|play-button|video|grey-pixel/i.test(url)) addImage(images, url);
  }
  out.images = [...images.values()].slice(0, 10);
  out.videoCount = /videoThumbnail|vse-player/i.test(gallery) ? 1 : 0;
  const twister = byId(clean, 'twister', 'twister_feature_div')[0] ?? '';
  out.variations.swatchCount = (twister.match(/class="[^"]*\bswatchInput\b/g) ?? []).length;

  const aplus = byId(clean, 'aplus', 'aplus_feature_div')[0];
  if (aplus) {
    const excerpt = plain(aplus);
    const hasMedia = [...aplus.matchAll(/<img\b[^>]*>/gi)].some(img => safeImage(attr(img[0], 'src') ?? attr(img[0], 'data-src')));
    const modules = /(?:id|class)="[^"]*\b(?:aplus-module|apm-[\w-]+|premium-aplus)\b/i.test(aplus);
    const present = modules && (excerpt.length > 0 || hasMedia);
    out.aplus = { present, state: present ? 'observed' : 'unconfirmed', excerpt: present ? excerpt.slice(0, 500) || null : null };
  }
  if (!out.images.length) out.warnings.push('商品图未确认');
  if (!identity) out.warnings.push('页面 ASIN 未确认');
  const hasListing = out.bulletsPresent || out.facts.length > 0 || Boolean(out.description) || out.aplus.present;
  if (!hasListing) out.warnings.push('Listing 正文区块未确认');
  out.status = hasListing && identity ? 'ok' : 'incomplete';
  return out;
}

function ranksForPages(pages) {
  return pages.flatMap(page => Array.from({ length: 50 }, (_, index) => (page - 1) * 50 + index + 1));
}

function analyzeBoard(cards, expectedRanks = ranksForPages([1, 2])) {
  const ranks = new Map();
  const expected = new Set(expectedRanks);
  const asins = new Map();
  const valid = [];
  let invalid = 0;
  for (const card of cards) {
    if (!card || !ASIN.test(card.asin ?? '') || !expected.has(card.rank)) {
      invalid++;
      continue;
    }
    ranks.set(card.rank, (ranks.get(card.rank) ?? 0) + 1);
    asins.set(card.asin, (asins.get(card.asin) ?? 0) + 1);
    valid.push(card);
  }
  const missingRanks = expectedRanks.filter(rank => !ranks.has(rank));
  const duplicateRanks = [...ranks].filter(([, count]) => count > 1).map(([rank]) => rank).sort((a, b) => a - b);
  const duplicateAsins = [...asins].filter(([, count]) => count > 1).map(([asin]) => asin);
  const seen = new Set();
  const uniqueCards = valid.sort((a, b) => a.rank - b.rank).filter(card => {
    if (seen.has(card.asin)) return false;
    seen.add(card.asin);
    return true;
  });
  return { cards: uniqueCards, coverage: {
    rawCount: cards.length, uniqueAsins: asins.size, observedRanks: ranks.size, expectedRanks: expected.size, missingRanks, invalid,
    duplicateRanks, duplicateAsins,
    complete: !missingRanks.length && !duplicateRanks.length && !duplicateAsins.length && !invalid
  } };
}

function screen(cards, reviews = []) {
  if (!Array.isArray(reviews)) throw new Error('筛选文件必须是 JSON 数组');
  const byAsin = new Map();
  for (const review of reviews) {
    if (!review || !ASIN.test(review.asin ?? '') || byAsin.has(review.asin) ||
      !['amazon', 'third-party', 'unknown'].includes(review.seller) ||
      !['relevant', 'unrelated', 'unknown'].includes(review.relevance) ||
      (review.seller !== 'unknown' || review.relevance !== 'unknown') &&
      (typeof review.evidence !== 'string' || !review.evidence.trim())) {
      throw new Error('筛选记录需包含唯一 ASIN、seller、relevance 和判断依据');
    }
    byAsin.set(review.asin, review);
  }
  return cards.map(card => {
    const { seller = 'unknown', relevance = 'unknown', evidence = null } = byAsin.get(card.asin) ?? {};
    const decision = seller === 'amazon' || relevance === 'unrelated' ? 'excluded'
      : seller === 'third-party' && relevance === 'relevant' ? 'included' : 'pending';
    return { ...card, seller, relevance, evidence, decision };
  });
}

function imageType(mime, bytes) {
  if (mime === 'image/jpeg' && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (mime === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function toTsv(rows, columns) {
  const cell = value => {
    if (value == null) return '';
    const string = String(value).replace(/[\t\r\n]+/g, ' ');
    return typeof value === 'string' && /^[\s\p{Cf}"]*[=+@-]/u.test(string) ? "'" + string : string;
  };
  const names = columns.map(entry => Array.isArray(entry) ? entry[0] : entry);
  const lines = rows.map(row => columns.map(entry => cell(Array.isArray(entry) ? entry[1](row) : row[entry])).join('\t'));
  return [names.join('\t'), ...lines].join('\n') + '\n';
}

module.exports = {
  ASIN, asinOf, unique, byId, readNumber, priceFrom, normalizeDate, responseState,
  safeImage, parsePdp, ranksForPages, analyzeBoard, screen, imageType, toTsv
};
