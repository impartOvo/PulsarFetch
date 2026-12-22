'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { plan, setLocation, summarize } = require('./delivery.cjs');

const markets = {
  德国: ['www.amazon.de', 'de-DE'], 英国: ['www.amazon.co.uk', 'en-GB'],
  法国: ['www.amazon.fr', 'fr-FR'], 意大利: ['www.amazon.it', 'it-IT'],
  西班牙: ['www.amazon.es', 'es-ES'], 荷兰: ['www.amazon.nl', 'nl-NL'],
  比利时: ['www.amazon.com.be', 'fr-BE'], 美国: ['www.amazon.com', 'en-US'],
  波兰: ['www.amazon.pl', 'pl-PL'], 瑞典: ['www.amazon.se', 'sv-SE'],
  加拿大: ['www.amazon.ca', 'en-CA'], 墨西哥: ['www.amazon.com.mx', 'es-MX']
};
const ASIN = /^[A-Z0-9]{10}$/;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const asinOf = url => String(url ?? '').match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?#]|$)/i)?.[1].toUpperCase();
const unique = values => [...new Set(values)];

function config(argv, board) {
  const flags = new Set(['authorized-online', 'keep-html', 'visible-browser']);
  const args = Object.create(null);
  const options = new Set(['marketplace', 'department', 'node', 'pages', 'pdp-limit', 'images', 'step', 'rounds',
    'out', 'dump', 'board-input', 'pdp-fixtures', 'screening', 'postal-code', ...flags]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].startsWith('--') && argv[i].slice(2);
    if (!options.has(key) || Object.hasOwn(args, key)) throw new Error('无法识别或重复的参数：' + argv[i]);
    if (flags.has(key)) {
      args[key] = true;
    } else {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('参数缺少值：--' + key);
      args[key] = argv[++i];
    }
  }
  const integer = (key, fallback, min, max) => {
    const value = args[key] ?? String(fallback);
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
      throw new Error('--' + key + ' 必须是 ' + min + ' 到 ' + max + ' 的整数');
    }
    return Number(value);
  };
  const marketplace = args.marketplace ?? board?.marketplace ?? '德国';
  if (!Object.hasOwn(markets, marketplace)) throw new Error('不支持的站点：' + marketplace);
  const node = String(args.node ?? board?.node ?? '1981861031');
  if (!/^\d+$/.test(node)) throw new Error('类目节点必须为数字');
  const department = args.department ?? board?.department ?? 'fashion';
  if (!/^[a-z0-9-]+$/.test(department)) throw new Error('--department 必须使用榜单 URL 中的类目路径段');
  if (board && (board.marketplace !== marketplace || String(board.node) !== node ||
    (board.department && board.department !== department))) {
    throw new Error('导入榜单的站点或类目节点与运行参数不一致');
  }
  const pageArg = args.pages ?? (Array.isArray(board?.requestedPages) ? board.requestedPages.join(',') : '1,2');
  if (!/^(1|2)(,(1|2))?$/.test(pageArg)) throw new Error('--pages 支持 1、2 或 1,2');
  if (args.dump && !ASIN.test(args.dump)) throw new Error('--dump 必须使用有效 ASIN');
  return {
    args, marketplace, department, node, host: markets[marketplace][0], locale: markets[marketplace][1],
    pages: unique(pageArg.split(',').map(Number)).sort(), visible: Boolean(args['visible-browser']),
    pdpLimit: integer('pdp-limit', args['board-input'] && !args['pdp-fixtures'] ? 0 : 30, 0, 100),
    imageCount: integer('images', 0, 0, 10), stepPx: integer('step', 700, 100, 900),
    maxRounds: integer('rounds', 40, 1, 100), outRoot: path.resolve(args.out ?? path.join(__dirname, 'out-top100'))
  };
}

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

function imageType(mime, bytes) {
  if (mime === 'image/jpeg' && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (mime === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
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

async function collect(argv, { log = console.log, onStart = () => {}, resume, launch = launchChrome } = {}) {
  if (!argv.length || argv.length === 1 && argv[0] === '--help') {
    log([
      'Amazon Best Sellers Top100',
      '离线：node amazon-top100-collect.cjs --board-input <board.json> [--pdp-fixtures <目录>] [--screening <筛选记录.json>]',
      '单页离线：node amazon-top100-collect.cjs --pdp-fixtures <目录> --dump <ASIN>',
      '在线：确认平台授权后，使用 --authorized-online --marketplace <站点> --department <类目路径> --node <类目节点>',
      '可选：--postal-code <德国五位邮编> --pages <1 或 1,2> --pdp-limit <0-100> --images <0-10> --visible-browser --keep-html --out <目录>',
      '返回码：0 完成，1 参数或运行失败，2 数据不完整，3 页面要求中止'
    ].join('\n'));
    return { exitCode: 0 };
  }
  let cfg = config(argv);
  const oldBoard = resume?.run.phases?.board?.complete ? readCheckpoint(path.join(resume.folder, 'board.json')) : null;
  const imported = cfg.args['board-input'] ? readJson(cfg.args['board-input']) : oldBoard;
  if (cfg.args['board-input'] && (!imported || !Array.isArray(imported.cards))) throw new Error('榜单 JSON 缺少 cards 数组');
  if (imported) cfg = config(argv, imported);
  const offline = Boolean(cfg.args['pdp-fixtures']);
  const needsNetwork = (cfg.args.dump ? !offline : !imported || cfg.pdpLimit > 0 && !offline) || cfg.imageCount > 0;
  if (offline && (!cfg.args.dump && !imported || cfg.imageCount > 0)) throw new Error('离线详情页模式需导入榜单，图片下载设为 0');
  if (needsNetwork && !cfg.args['authorized-online']) throw new Error('联网采集需要 --authorized-online');
  const locked = resume?.run.delivery?.postalCode;
  cfg.delivery = plan(cfg.marketplace, resume ? locked ?? undefined : cfg.args['postal-code'],
    offline || Boolean(cfg.args['board-input']), Boolean(resume && !locked));
  const review = cfg.args.screening ? readJson(cfg.args.screening) : [];
  screen([], review);
  const startedAt = new Date().toISOString();
  cfg.outDir = path.join(cfg.outRoot, startedAt.replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8));
  fs.mkdirSync(cfg.outDir, { recursive: true });
  cfg.log = log;
  onStart({ folder: cfg.outDir, startedAt, marketplace: cfg.marketplace, department: cfg.department, node: cfg.node });
  let browser;
  try {
    if (!offline && (cfg.args.dump || !imported || cfg.pdpLimit > 0)) {
      browser = await launch(cfg);
      cfg.context = await browser.newContext({ locale: cfg.locale, viewport: { width: 1500, height: 900 } });
      cfg.boardPage = await cfg.context.newPage();
      if (!cfg.args.dump) {
        const state = await setLocation(cfg.boardPage, cfg, responseState, waitForManualVerification);
        if (state?.status === 'blocked') cfg.deliveryBlock = state;
        log('配送地区校验：' + cfg.delivery.status);
      }
    }
    return await collectRun(cfg, { imported, offline, review, startedAt, resume, log });
  } finally {
    if (browser) await browser.close();
  }
}

async function collectRun(cfg, { imported, offline, review, startedAt, resume, log }) {
  const save = (file, value) => writeJson(path.join(cfg.outDir, file), value);
  if (cfg.args.dump) {
    let source = '';
    const [item] = await crawlPdp([cfg.args.dump], cfg, async asin => {
      const response = offline ? readFixture(asin, cfg) : await readOnline(asin, cfg, cfg.boardPage);
      source = response.body;
      return response;
    });
    save('dump.json', item);
    if (['ok', 'incomplete'].includes(item.status)) {
      const structuralIds = ['feature-bullets', 'productFactsDesktopExpander', 'pqv-feature-bullets', 'altImages',
        'corePriceDisplay_desktop_feature_div', 'twister', 'aplus_feature_div'];
      const dump = structuralIds.map(id => '## ' + id + '\n' + (byId(source, id)[0]?.slice(0, 4000) ?? '未找到'));
      write(path.join(cfg.outDir, 'dump.txt'), dump.join('\n\n') + '\n');
    }
    log(cfg.outDir);
    return { folder: cfg.outDir, exitCode: item.status === 'blocked' ? 3 : item.status === 'ok' ? 0 : 2 };
  }

  const board = imported ?? (cfg.deliveryBlock ? { cards: [], pages: [] } : await crawlBoard(cfg));
  const boardReadyAt = Date.now();
  if (board.rawCards != null && !Array.isArray(board.rawCards)) throw new Error('榜单 rawCards 必须为数组');
  const result = analyzeBoard(board.rawCards ?? board.cards, ranksForPages(cfg.pages));
  // Old reports have already deduplicated their source. Their visible ranks are verifiable,
  // but they cannot attest to how many repeated cards the original collection saw.
  const coverage = { ...result.coverage, source: imported ? 'imported' : 'live',
    rawSnapshotAvailable: !imported || Array.isArray(board.rawCards) };
  const normalized = result.cards.map(card => {
    const price = priceFrom(card.priceRaw, cfg.locale);
    return { ...card, price: price?.price ?? null, currency: price?.currency ?? null,
      thumb: safeImage(card.thumb), thumbLarge: null };
  });
  const screened = screen(normalized, review);
  const included = screened.filter(card => card.decision === 'included');
  const pending = screened.filter(card => card.decision === 'pending');
  const comparison = {
    included: included.length, pending: pending.length,
    excluded: screened.length - included.length - pending.length
  };
  const pages = Array.isArray(board.pages) ? board.pages : [];
  save('board.json', { marketplace: cfg.marketplace, department: cfg.department, node: cfg.node,
    requestedPages: cfg.pages, pages, coverage,
    rawCards: coverage.rawSnapshotAvailable ? board.rawCards ?? board.cards : undefined, cards: screened });
  write(path.join(cfg.outDir, 'board.tsv'), toTsv(screened, [
    'rank', 'asin', 'title', 'rating', 'ratingCount', 'price', 'thumbLarge', 'pdpPath',
    'currency', 'thumb', 'seller', 'relevance', 'decision', 'evidence'
  ]));

  let blocked = Boolean(cfg.deliveryBlock) || pages.some(page => page.status === 'blocked');
  const targets = [...included, ...pending].slice(0, cfg.pdpLimit).map(card => card.asin);
  const completed = new Map();
  const saveItem = item => {
    if (cfg.delivery.status === 'verified') item.verifiedPostalCode = cfg.delivery.postalCode;
    save(path.join('pdp', item.asin + '.json'), item);
    log('详情页 ' + item.asin + ' ' + item.status);
  };
  if (resume) for (const asin of targets) {
    const previous = readCheckpoint(path.join(resume.folder, 'pdp', asin + '.json'));
    if (previous?.asin === asin && previous.status === 'ok') {
      completed.set(asin, previous);
      save(path.join('pdp', asin + '.json'), previous);
    }
  }
  const pendingAsins = targets.filter(asin => !completed.has(asin));
  const urls = new Map(screened.map(card => [card.asin, card.pdpPath]));
  const concurrency = offline || cfg.visible ? 1 : 2;
  const tabs = blocked || offline || !pendingAsins.length ? [] : [cfg.boardPage];
  if (tabs.length && concurrency === 2 && pendingAsins.length > 1) tabs.push(await cfg.context.newPage());
  const read = (asin, worker) => offline ? readFixture(asin, cfg) : readOnline(asin, cfg, tabs[worker], urls.get(asin));
  const detailStart = Date.now();
  const fetched = blocked ? [] : await crawlPdp(pendingAsins, cfg, read, saveItem, concurrency);
  const detailMs = Date.now() - detailStart;
  for (const item of fetched) completed.set(item.asin, item);
  const pdp = targets.flatMap(asin => completed.has(asin) ? [completed.get(asin)] : []);
  blocked ||= pdp.some(item => item.status === 'blocked');
  let images = null;
  if (!blocked && cfg.imageCount > 0) {
    images = await downloadImages(pdp, cfg);
    for (const item of pdp) save(path.join('pdp', item.asin + '.json'), item);
    blocked ||= images.blocked;
  }
  const screenedRanks = new Map(screened.map(card => [card.asin, card.rank]));
  const columns = [
    'asin', 'resolvedAsin', 'status', 'title', 'titleLen', 'layout', ['blocks', item => item.blocks?.length],
    ['facts', item => item.facts?.length], ['images', item => item.images?.length],
    'price', 'currency', 'rating', 'ratingCount', ['bsrCategoryRank', item => item.bsr?.categoryRank],
    ['bsrSubRank', item => item.bsr?.subRank], ['bsrSubCategory', item => item.bsr?.subCategory],
    'dateFirstAvailable', ['aplusState', item => item.aplus?.state], ['warnings', item => item.warnings?.join(' / ')],
    'bulletsSource', ['rank', item => screenedRanks.get(item.asin)], 'url', 'source',
    ...Array.from({ length: 5 }, (_, i) => ['bullet' + (i + 1), item => item.blocks?.[i]?.text]),
    ['bulletText', item => item.blocks?.map(block => block.text).join(' | ')],
    'description', ['aplusExcerpt', item => item.aplus?.excerpt]
  ];
  write(path.join(cfg.outDir, 'pdp.tsv'), toTsv(pdp, columns));
  const pdpByAsin = new Map(pdp.map(item => [item.asin, item]));
  const validated = included.filter(card => pdpByAsin.get(card.asin)?.status === 'ok');
  save('comparison.json', validated.map(card => ({ ...pdpByAsin.get(card.asin), rank: card.rank, screeningEvidence: card.evidence })));
  comparison.ready = validated.length;
  const stats = { requested: targets.length, attempted: pdp.length,
    fetched: fetched.length, reused: pdp.length - fetched.length, elapsedMs: detailMs,
    exactAsins: pdp.filter(item => item.status === 'ok' && !item.resolvedAsin).length,
    relatedVariants: pdp.filter(item => item.status === 'ok' && item.resolvedAsin).length,
    withDescription: pdp.filter(item => item.description).length,
    withAplusText: pdp.filter(item => item.aplus?.excerpt).length,
    notAttempted: targets.filter(asin => !pdpByAsin.has(asin)),
    withBullets: pdp.filter(item => item.bulletsPresent).length,
    bulletCount: pdp.reduce((count, item) => count + (item.blocks?.length ?? 0), 0),
    ...Object.fromEntries(['ok', 'blocked', 'unreadable', 'incomplete'].map(status => [
      status, pdp.filter(item => item.status === status).length
    ])) };
  const partial = !coverage.complete || pages.some(page => page.status === 'unreadable' || page.status === 'partial') ||
    stats.ok !== targets.length || Boolean(images?.failed);
  const status = blocked ? 'blocked' : partial ? 'partial' : 'complete';
  const finishedAt = new Date().toISOString();
  const interruptions = [cfg.deliveryBlock, ...pages, ...fetched].filter(item => item?.status === 'blocked');
  const rateLimits = interruptions.filter(item => item.blockKind === 'rate-limit');
  const dateForRetry = value => {
    const header = String(value ?? '').trim();
    const seconds = /^\d+$/.test(header) ? Number(header) : null;
    const timestamp = seconds === null ? Date.parse(header) : Date.now() + Math.min(seconds, 2147483647) * 1000;
    return Number.isFinite(timestamp) ? Math.max(timestamp, Date.now()) :
      Date.now() + Math.min(300, 60 * 2 ** (resume?.run.rateLimitCount ?? 0)) * 1000;
  };
  const retryAt = rateLimits.length ? new Date(Math.max(...rateLimits.map(item => dateForRetry(item.retryAfter)))).toISOString() : null;
  const run = { startedAt, finishedAt, status, marketplace: cfg.marketplace, department: cfg.department, node: cfg.node,
    ...summarize(cfg.marketplace, cfg.delivery, pdp),
    requestedPages: cfg.pages, pdpLimit: cfg.pdpLimit, visibleBrowser: cfg.visible,
    canResume: !offline && (blocked || stats.ok < targets.length || (!imported && !coverage.complete)),
    resumedFrom: resume?.run.id, blockKind: rateLimits.length ? 'rate-limit' : interruptions.find(item => item.blockKind)?.blockKind,
    retryAt, rateLimitCount: rateLimits.length ? 1 + (resume?.run.rateLimitCount ?? 0) : 0,
    boardElapsedMs: boardReadyAt - Date.parse(startedAt),
    phases: { board: coverage, pdp: stats, images, comparison } };
  save('run.json', run);
  const summary = [
    '状态：' + status, '站点及类目：' + cfg.marketplace + ' / ' + cfg.node,
    '配送地区：' + run.delivery.status + '，已确认当地价：' + run.priceSummary.local + '/' + run.priceSummary.attempted,
    ...run.warnings,
    '榜单：' + coverage.uniqueAsins + ' 个唯一 ASIN，覆盖 ' + coverage.observedRanks + '/' + coverage.expectedRanks + ' 个名次',
    '详情：' + stats.ok + '/' + stats.requested + ' 解析成功',
    '商品要点：' + stats.withBullets + '/' + stats.attempted + ' 个商品，共 ' + stats.bulletCount + ' 条',
    'ASIN 一致：' + stats.exactAsins + '；关联变体：' + stats.relatedVariants + '；普通描述：' +
      stats.withDescription + '；A+ 摘录：' + stats.withAplusText,
    '竞品交付：' + comparison.ready + ' 个，待筛选 ' + comparison.pending + ' 个，排除 ' + comparison.excluded + ' 个'
  ].join('\n');
  write(path.join(cfg.outDir, 'summary.txt'), summary + '\n');
  log(summary);
  return { folder: cfg.outDir, exitCode: blocked ? 3 : partial ? 2 : 0, run };
}

module.exports = { analyzeBoard, collect, crawlBoard, crawlPdp, imageType, markets, normalizeDate, parsePdp, priceFrom,
  readNumber, responseState, screen, toTsv };
if (require.main === module) {
  collect(process.argv.slice(2)).then(result => { process.exitCode = result.exitCode; }).catch(error => {
    console.error('失败：' + error.message);
    process.exitCode = 1;
  });
}
