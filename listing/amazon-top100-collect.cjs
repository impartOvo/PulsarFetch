'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { plan, setLocation, summarize } = require('./delivery.cjs');
const {
  ASIN, unique, byId, readNumber, priceFrom, normalizeDate, responseState,
  safeImage, parsePdp, ranksForPages, analyzeBoard, screen, imageType, toTsv
} = require('./parser.cjs');
const {
  write, readJson, writeJson, readCheckpoint,
  launchChrome, waitForManualVerification, crawlBoard, readOnline, readFixture, crawlPdp, downloadImages
} = require('./browser-fetch.cjs');

const markets = {
  德国: ['www.amazon.de', 'de-DE'], 英国: ['www.amazon.co.uk', 'en-GB'],
  法国: ['www.amazon.fr', 'fr-FR'], 意大利: ['www.amazon.it', 'it-IT'],
  西班牙: ['www.amazon.es', 'es-ES'], 荷兰: ['www.amazon.nl', 'nl-NL'],
  比利时: ['www.amazon.com.be', 'fr-BE'], 美国: ['www.amazon.com', 'en-US'],
  波兰: ['www.amazon.pl', 'pl-PL'], 瑞典: ['www.amazon.se', 'sv-SE'],
  加拿大: ['www.amazon.ca', 'en-CA'], 墨西哥: ['www.amazon.com.mx', 'es-MX']
};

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
