'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const mainSource = fs.readFileSync(path.join(__dirname, '../mac/main.cjs'), 'utf8');

async function host(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsarfetch-mac-host-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = { locks: 0, windows: 0, dialogs: 0, collector: 0, monitoring: [], features: [], paths: [], targets: [], notifications: [], sent: [], exit: null };
  const userData = path.join(root, 'Lingxing Search'); fs.mkdirSync(userData);
  const paths = { appData: root, userData }, handlers = new Map(), app = new EventEmitter();
  Object.assign(app, { getPath: key => paths[key], setPath: (key, value) => { paths[key] = value; }, setName() {},
    whenReady: () => Promise.resolve(), requestSingleInstanceLock: () => { calls.locks++; return true; },
    exit: code => { calls.exit = code; }, quit: () => { calls.exit = 0; }, dock: { hide: () => { calls.dockHidden = true; } }, isPackaged: false });
  const instances = [], trays = [];
  class BrowserWindow extends EventEmitter {
    constructor() { super(); calls.windows++; instances.push(this); this.visible = true; this.webContents = new EventEmitter(); this.webContents.setWindowOpenHandler = () => {}; this.webContents.send = (...args) => { calls.sent.push(args); }; }
    hide() { this.visible = false; } show() { this.visible = true; } focus() {} isMinimized() { return false; } restore() {}
    loadFile() {} isDestroyed() { return false; }
    static getAllWindows() { return []; }
  }
  class Notification extends EventEmitter {
    constructor(input) { super(); this.input = input; calls.notifications.push(input); }
    static isSupported() { return options.supported !== false; }
    show() {
      if (options.delivery === 'throw') throw new Error('synthetic notification failure');
      if (options.delivery !== 'timeout') queueMicrotask(() => this.emit(options.delivery === 'failed' ? 'failed' : 'show'));
    }
  }
  class Tray extends EventEmitter { constructor() { super(); if(options.trayFailure) throw new Error('Tray unavailable'); trays.push(this); } setToolTip() {} setContextMenu(menu) { this.menu = menu; } destroy() { this.destroyed = true; } }
  app.dock.show = () => {};
  const electron = { app, BrowserWindow, Notification, Tray, nativeImage:{createFromPath:()=>({isEmpty:()=>false,setTemplateImage(){}})}, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    shell: { openPath: async file => { calls.paths.push(file); return ''; }, openExternal: async target => { calls.targets.push(target); } },
    utilityProcess: { fork: () => { calls.collector++; throw new Error('collector must not launch'); } },
    Menu: { setApplicationMenu() {}, buildFromTemplate: value => value }, dialog: { showErrorBox: () => { calls.dialogs++; }, showOpenDialog: async () => options.openDialog || { canceled: true, filePaths: [] } } };
  const monitoring = { execute: async (packet, dataRoot) => {
    calls.monitoring.push({ packet: JSON.parse(JSON.stringify(packet)), root: dataRoot });
    if (options.tickError) throw new Error('synthetic tick failure');
    return { pendingNotifications: options.pending || [] };
  } };
  const mocks = { electron, './preferences.cjs': require('../mac/preferences.cjs'), './reports.cjs': { history: () => [], COUNTRIES: ['德国', '加拿大'] }, '../automation/cli.cjs': { execute() { throw new Error('must not register schedules'); } }, '../mcp/cli.cjs': {},
    '../workspace.cjs': { execute: async (packet, dataRoot) => { calls.features.push({ packet, root: dataRoot }); return options.workspaceExecute ? await options.workspaceExecute(packet, dataRoot) : { ok: true }; } },
    '../monitoring/cli.cjs': monitoring, '../mcp/settings.cjs': { safeError: error => error.message } };
  const argv = ['electron', 'mac/main.cjs', ...(options.args || [])].map(value => value === '$ROOT' ? root : value);
  vm.runInNewContext(mainSource, { require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name), __dirname: path.join(__dirname, '../mac'),
    process: { argv, env: {}, platform: 'darwin', arch: 'x64' }, console, URL,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 10)), clearTimeout }, { filename: 'mac/main.cjs' });
  await new Promise(resolve => setImmediate(resolve));
  return { root, userData, calls, handlers, paths, app, instances, trays, wait: async () => {
    const until = Date.now() + 1000;
    while (calls.exit === null && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
    assert.notEqual(calls.exit, null, 'background host must exit');
  } };
}

test('renderer bridge preserves existing APIs and forwards exact feature/export/target arguments', async t => {
  const h = await host(t);
  assert.equal(h.calls.locks, 1); assert.equal(h.calls.windows, 1);
  assert.equal(h.paths.userData, h.userData);
  for (const key of ['mcp', 'automation', 'automation-log', 'app-state', 'read-result', 'collect', 'open-folder', 'open-json', 'feature', 'open-export', 'open-target']) assert.ok(h.handlers.has(key), key);
  const packet = { module: 'data', request: { action: 'history', filters: { search: '合成' } } };
  assert.equal((await h.handlers.get('feature')(null, packet)).ok, true);
  assert.deepEqual(h.calls.features, [{ packet, root: h.userData }]);
  let exposed; const invokes = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../mac/preload.cjs'), 'utf8'), { require: () => ({ contextBridge: { exposeInMainWorld: (_, api) => { exposed = api; } }, ipcRenderer: { invoke: (...args) => invokes.push(args), on() {} } }) });
  exposed.feature(packet); exposed.openExport('/synthetic/export.xlsx'); exposed.openTarget('https://xfg.lingxing.com/erp/EmailService');
  assert.deepEqual(invokes, [['feature', packet], ['open-export', '/synthetic/export.xlsx'], ['open-target', 'https://xfg.lingxing.com/erp/EmailService']]);
  for (const key of ['state', 'readResult', 'collect', 'mcp', 'automation', 'automationLog', 'openFolder', 'openJSON', 'onLog', 'onStatus', 'onResult', 'onError']) assert.equal(typeof exposed[key], 'function', key);
});

test('export opening confines real files to exports and target opening only permits exact Lingxing pages', async t => {
  const h = await host(t), exports = path.join(h.userData, 'exports'), outside = path.join(h.root, 'outside');
  fs.mkdirSync(exports); fs.mkdirSync(outside);
  const file = path.join(exports, '合成.xlsx'); fs.writeFileSync(file, 'synthetic');
  await h.handlers.get('open-export')(null, file); assert.deepEqual(h.calls.paths, [fs.realpathSync(file)]);
  const escaped = path.join(outside, 'escape.csv'); fs.writeFileSync(escaped, 'synthetic');
  for (const target of [escaped, '../escape.csv', path.join(exports, '..', 'escape.csv'), path.join(exports, 'not-an-export.exe')]) await assert.rejects(h.handlers.get('open-export')(null, target));
  fs.symlinkSync(outside, path.join(exports, 'jump'), 'junction');
  await assert.rejects(h.handlers.get('open-export')(null, path.join(exports, 'jump', 'escape.csv')));
  fs.renameSync(exports, exports + '-original'); fs.symlinkSync(outside, exports, 'junction');
  await assert.rejects(h.handlers.get('open-export')(null, path.join(exports, 'escape.csv')));
  for (const target of ['https://xfg.lingxing.com/erp/EmailService', 'https://xfg.lingxing.com/erp/productExpressionNew']) await h.handlers.get('open-target')(null, target);
  for (const target of ['file:///tmp/test', 'https://evil.example/erp/EmailService', 'https://xfg.lingxing.com@localhost/erp/EmailService', 'https://xfg.lingxing.com/erp/EmailService?redirect=https://evil.example', 'https://xfg.lingxing.com/erp/EmailService#x', 'javascript:alert(1)']) await assert.rejects(h.handlers.get('open-target')(null, target));
  assert.equal(h.calls.paths.length, 1); assert.equal(h.calls.targets.length, 2);
});

test('independent background monitor skips GUI lock/window/dialog/collector and acknowledges only shown versions', async t => {
  const pending = [{ id: 'synthetic-stock', kind: 'inventory', notifyVersion: 2 }, { id: 'synthetic-mail', kind: 'mail', notifyVersion: 4 }];
  const h = await host(t, { args: ['--monitor-tick', '--data', '$ROOT'], pending }); await h.wait();
  assert.deepEqual([h.calls.locks, h.calls.windows, h.calls.dialogs, h.calls.collector, h.calls.exit], [0, 0, 0, 0, 0]);
  assert.equal(h.calls.dockHidden, true); assert.equal(h.calls.monitoring[0].root, h.root);
  assert.deepEqual(h.calls.monitoring.map(call => call.packet), [{ action: 'tick' }, { action: 'ack-notifications', ids: ['synthetic-stock', 'synthetic-mail'], versions: { 'synthetic-stock': 2, 'synthetic-mail': 4 } }]);
  assert.equal(h.calls.notifications.length, 1);
  assert.match(h.calls.notifications[0].body, /库存 1 项，站内信 1 项/);
});

test('unsupported, failed, throwing and permission-timeout notifications keep events pending without fake acknowledgment', async t => {
  for (const options of [{ supported: false }, { delivery: 'failed' }, { delivery: 'throw' }, { delivery: 'timeout' }]) {
    const h = await host(t, { args: ['--monitor-tick', '--data', '$ROOT'], pending: [{ id: 'synthetic', kind: 'mail', notifyVersion: 1 }], ...options }); await h.wait();
    assert.deepEqual(h.calls.monitoring.map(call => call.packet.action), ['tick']);
    assert.equal(h.calls.windows, 0); assert.equal(h.calls.dialogs, 0); assert.equal(h.calls.exit, 0);
    assert.match(fs.readFileSync(path.join(h.root, '.private/monitoring/host.log'), 'utf8'), /待投递提醒已保留/);
  }
});

test('background errors are logged without dialogs or GUI lock; empty state exits without notifications', async t => {
  for (const options of [{ tickError: true }, { args: ['--monitor-tick', '--data', 'relative'] }]) {
    const h = await host(t, { args: ['--monitor-tick', '--data', '$ROOT'], ...options }); await h.wait();
    assert.deepEqual([h.calls.locks, h.calls.windows, h.calls.dialogs, h.calls.collector, h.calls.exit], [0, 0, 0, 0, 1]);
    assert.ok(fs.existsSync(path.join(h.paths.userData, '.private/monitoring/host.log')));
  }
  const empty = await host(t, { args: ['--monitor-tick', '--data', '$ROOT'] }); await empty.wait();
  assert.equal(empty.calls.exit, 0); assert.equal(empty.calls.notifications.length, 0); assert.equal(empty.calls.monitoring.length, 1);
});

test('background preference persists, hides/restores window, disables tray and allows explicit quit', async t => {
  const h=await host(t), request=h.handlers.get('preferences'), win=h.instances[0];
  assert.equal(request(null,{action:'read'}).closeToTray,false);
  const close=()=>{let cancelled=false;win.emit('close',{preventDefault(){cancelled=true;}});return cancelled;};
  assert.equal(close(),false);
  request(null,{action:'save',closeToTray:true});
  assert.equal(require('../mac/preferences.cjs').read(h.userData).closeToTray,true);
  assert.equal(close(),true);assert.equal(win.visible,false);
  h.trays[0].menu[0].click();assert.equal(win.visible,true);
  h.app.emit('before-quit',{preventDefault(){throw new Error('idle quit must be allowed');}});
  assert.equal(close(),false);h.app.emit('will-quit');assert.equal(h.trays[0].destroyed,true);
  const other=await host(t);other.handlers.get('preferences')(null,{action:'save',closeToTray:true});
  other.handlers.get('preferences')(null,{action:'save',closeToTray:false});assert.equal(other.trays[0].destroyed,true);
  assert.throws(()=>other.handlers.get('preferences')(null,{action:'save',closeToTray:'yes'}));
});

test('tray creation failure never persists a hidden-window preference', async t => {
  const h=await host(t,{trayFailure:true});
  assert.throws(()=>h.handlers.get('preferences')(null,{action:'save',closeToTray:true}),/Tray unavailable/);
  assert.equal(h.handlers.get('preferences')(null,{action:'read'}).closeToTray,false);
  assert.equal(require('../mac/preferences.cjs').read(h.userData).closeToTray,false);
});

test('return attribution preference defaults off and persists independently of tray', async t => {
  const h = await host(t), request = h.handlers.get('preferences');
  assert.equal(request(null, { action: 'read' }).returnsByOrderDate, false);
  request(null, { action: 'save', closeToTray: false, returnsByOrderDate: true });
  request(null, { action: 'save', closeToTray: true });
  assert.equal(require('../mac/preferences.cjs').read(h.userData).returnsByOrderDate, true);
  assert.throws(() => request(null, { action: 'save', closeToTray: true, returnsByOrderDate: 'yes' }));
  request(null, { action: 'save', closeToTray: true, returnsByOrderDate: false });
  assert.equal(require('../mac/preferences.cjs').read(h.userData).returnsByOrderDate, false);
});

test('listing run, resume and board import share runListing mutex, guard quit/close, and app-state syncs version', async t => {
  let releaseActive;
  const h = await host(t, {
    openDialog: { canceled: false, filePaths: ['/tmp/board.json'] },
    workspaceExecute: async packet => {
      if (packet.module === 'listing' && ['run', 'resume'].includes(packet.request?.action)) {
        await new Promise(resolve => { releaseActive = resolve; });
        return { id: '2026-12-18T12-00-00-000Z-00000000', status: 'complete' };
      }
      return { ok: true };
    }
  });
  const feature = h.handlers.get('feature');
  const importBoard = h.handlers.get('import-listing-board');
  const win = h.instances[0];

  const appState = h.handlers.get('app-state')();
  assert.equal(appState.version, require('../package.json').version);

  // Active 'resume' must block concurrent 'run', 'resume' and 'import-listing-board', and block quit/close.
  const activeResume = feature(null, { module: 'listing', request: { action: 'resume', step: 'competitor-collection', id: '2026-12-18T12-00-04-000Z-00000004', visibleBrowser: true } });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(feature(null, { module: 'listing', request: { action: 'run', step: 'competitor-collection', url: 'https://www.amazon.de/gp/bestsellers/fashion/12345' } }), /本窗口已有竞品采集正在运行/);
  await assert.rejects(feature(null, { module: 'listing', request: { action: 'resume', step: 'competitor-collection', id: '2026-12-18T12-00-04-000Z-00000004' } }), /本窗口已有竞品采集正在运行/);
  await assert.rejects(importBoard(), /本窗口已有竞品采集正在运行/);
  assert.equal((await feature(null, { module: 'listing', request: { action: 'snapshot' } })).ok, true);

  let closeCancelled = false;
  win.emit('close', { preventDefault() { closeCancelled = true; } });
  assert.equal(closeCancelled, true);
  assert.deepEqual(h.calls.sent.at(-1), ['show-page', 'listing']);

  h.handlers.get('preferences')(null, { action: 'save', closeToTray: true });
  win.hide();
  assert.equal(win.visible, false);
  let quitCancelled = false;
  h.app.emit('before-quit', { preventDefault() { quitCancelled = true; } });
  assert.equal(quitCancelled, true);
  assert.equal(win.visible, true);
  assert.deepEqual(h.calls.sent.at(-1), ['show-page', 'listing']);

  releaseActive();
  await activeResume;

  // After resume finishes, 'run' can acquire the mutex and also blocks concurrent 'resume'.
  const activeRun = feature(null, { module: 'listing', request: { action: 'run', step: 'competitor-collection', url: 'https://www.amazon.de/gp/bestsellers/fashion/12345', postalCode: '10115', authorizedOnline: true } });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(feature(null, { module: 'listing', request: { action: 'resume', step: 'competitor-collection', id: '2026-12-18T12-00-04-000Z-00000004' } }), /本窗口已有竞品采集正在运行/);
  releaseActive();
  await activeRun;

  // Once idle, quit is allowed.
  let idleQuitBlocked = false;
  h.app.emit('before-quit', { preventDefault() { idleQuitBlocked = true; } });
  assert.equal(idleQuitBlocked, false);
});

test('mac listing UI enforces postalCode/resume contracts, delivery/price/warning/legacy display, canResume/retryAt and version sync', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../mac/ui/index.html'), 'utf8');
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'CSP forbids inline style attributes in index.html');
  for (const id of ['app-version', 'listing-url', 'listing-board-limit', 'listing-limit', 'listing-postal-code', 'listing-visible-browser', 'listing-submit', 'listing-import', 'listing-open', 'listing-resume']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id} in mac/ui/index.html`);
  }

  const makeNode = (id = '') => ({
    id, value: '', checked: false, disabled: false, hidden: false, textContent: '', children: [], listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    replaceChildren(...items) {
      this.children = items;
      this.textContent = items.map(item => typeof item === 'string' ? item : (item.textContent || '')).join('');
    },
    append(...items) {
      this.children.push(...items);
      this.textContent += items.map(item => typeof item === 'string' ? item : (item.textContent || '')).join('');
    }
  });
  const elements = new Map();
  const getEl = id => { if (!elements.has(id)) elements.set(id, makeNode(id)); return elements.get(id); };
  getEl('listing-board-limit').value = '100';
  getEl('listing-limit').value = '30';
  getEl('listing-open').disabled = true;
  getEl('listing-resume').disabled = true;
  getEl('app-version').textContent = 'v1.5.3';
  const navListing = makeNode('nav-listing');

  const sentPackets = [];
  let nextFeatureResponse = { latest: null };
  let showPageHandler = null;
  let shownPage = 'automation';

  const context = {
    titles: {},
    $: getEl,
    set: (id, value) => { getEl(id).textContent = String(value); },
    show: page => { shownPage = page; },
    guarded: fn => (...args) => Promise.resolve().then(() => fn(...args)),
    document: {
      querySelector: selector => selector === '[data-page=listing]' ? navListing : makeNode(selector),
      createElement: tag => makeNode(tag)
    },
    api: {
      feature: async packet => {
        sentPackets.push(JSON.parse(JSON.stringify(packet)));
        if (typeof nextFeatureResponse === 'function') return await nextFeatureResponse(packet);
        return nextFeatureResponse;
      },
      importListingBoard: async () => nextFeatureResponse,
      openListing: async () => {},
      onShowPage: fn => { showPageHandler = fn; },
      state: async () => ({ version: '1.5.4' })
    },
    Date, Number, String, Array, Object, Math, JSON, Promise,
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {}
  };

  const listingJs = fs.readFileSync(path.join(__dirname, '../mac/ui/listing.js'), 'utf8');
  vm.runInNewContext(listingJs, context, { filename: 'mac/ui/listing.js' });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(getEl('app-version').textContent, 'v1.5.4');
  assert.equal(typeof showPageHandler, 'function');
  showPageHandler('listing');
  assert.equal(shownPage, 'listing');

  // Online run trims postalCode while preserving leading zeros & internal spaces, and omits blank postalCode.
  getEl('listing-url').value = ' https://www.amazon.de/gp/bestsellers/fashion/12345 ';
  getEl('listing-board-limit').value = '50';
  getEl('listing-limit').value = '5';
  getEl('listing-postal-code').value = '  01067 ';
  getEl('listing-visible-browser').checked = true;
  nextFeatureResponse = {
    id: '2026-12-18T12-00-02-000Z-00000002', marketplace: '德国', department: 'fashion', node: '12345',
    requestedPages: [1], pdpLimit: 5, status: 'complete', canResume: false,
    phases: {
      board: { expectedRanks: 50, observedRanks: 50, uniqueAsins: 50, complete: true },
      pdp: { requested: 5, attempted: 5, ok: 5, blocked: 0, withBullets: 5, bulletCount: 25, withDescription: 4, withAplusText: 3, relatedVariants: 1 },
      comparison: { ready: 0 }
    },
    delivery: { postalCode: '01067', observedLocation: 'Dresden 01067', status: 'verified' },
    priceSummary: { expectedCurrency: 'EUR', attempted: 5, local: 4, foreign: 1, unverified: 0, missing: 0 },
    warnings: ['1 款详情报价为非预期币种']
  };
  getEl('listing-form').listeners.submit[0]({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sentPackets.at(-1), {
    module: 'listing',
    request: {
      action: 'run', step: 'competitor-collection',
      url: 'https://www.amazon.de/gp/bestsellers/fashion/12345',
      boardLimit: '50', limit: '5', postalCode: '01067', visibleBrowser: true, authorizedOnline: true
    }
  });
  const foreignSummary = getEl('listing-summary').textContent;
  assert.match(foreignSummary, /采集完成/);
  assert.match(foreignSummary, /榜单覆盖 50\/50 · 详情可用 5\/5/);
  assert.match(foreignSummary, /有商品要点 5 款 · 普通描述 4 款 · A\+ 摘录 3 款 · 关联变体 1 款/);
  assert.match(foreignSummary, /配送验证：已验证 · 目标邮编：01067 · 页面地区：Dresden 01067/);
  assert.match(foreignSummary, /预期币种：EUR · 详情报价（已尝试 5）：当地价 4 · 异币 1 · 待确认 0 · 缺价 0/);
  assert.match(foreignSummary, /警告：1 款详情报价为非预期币种/);
  assert.equal(getEl('listing-resume').disabled, true);

  // Blank postalCode is omitted; backend pre-run Chinese validation Error is shown in #listing-notice.
  getEl('listing-postal-code').value = '   ';
  nextFeatureResponse = async () => { throw new Error('德国站邮编格式无效。'); };
  getEl('listing-form').listeners.submit[0]({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(Object.hasOwn(sentPackets.at(-1).request, 'postalCode'), false);
  assert.equal(getEl('listing-notice').textContent, '德国站邮编格式无效。');

  // Legacy run missing delivery/priceSummary/warnings shows "未记录".
  context.renderListing({
    id: '2026-12-18T12-00-03-000Z-00000003', marketplace: '德国', node: '12345', status: 'complete', canResume: false,
    phases: { board: { expectedRanks: 50, observedRanks: 50 }, pdp: { requested: 5, ok: 5 }, comparison: { ready: 0 } }
  });
  assert.match(getEl('listing-summary').textContent, /配送验证：未记录 · 目标邮编：未记录/);
  assert.match(getEl('listing-summary').textContent, /预期币种：未记录 · 详情报价：未记录/);

  // Explicit canResume: false overrides status: 'blocked'.
  context.renderListing({
    id: '2026-12-18T12-00-04-000Z-00000004', marketplace: '德国', node: '12345', status: 'blocked', canResume: false,
    phases: { board: { expectedRanks: 50, observedRanks: 50 }, pdp: { requested: 5, ok: 1 }, comparison: { ready: 0 } }
  });
  assert.equal(getEl('listing-resume').disabled, true);

  // Active rateLimit cooldown (+5 min) disables resume button and shows locked config.
  const futureRetry = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  context.renderListing({
    id: '2026-12-18T12-00-04-000Z-00000004', marketplace: '德国', node: '12345', requestedPages: [1], pdpLimit: 5,
    status: 'blocked', canResume: true, retryAt: futureRetry, blockKind: 'rate-limit',
    phases: { board: { expectedRanks: 50, observedRanks: 50 }, pdp: { requested: 5, ok: 1 }, comparison: { ready: 0 } },
    delivery: { postalCode: '10115', observedLocation: 'Berlin 10115', status: 'verified' },
    priceSummary: { expectedCurrency: 'EUR', attempted: 2, local: 1, foreign: 0, unverified: 0, missing: 1 },
    warnings: []
  });
  assert.equal(getEl('listing-resume').disabled, true);
  assert.match(getEl('listing-summary').textContent, /限流冷却中/);
  assert.match(getEl('listing-summary').textContent, /续采锁定：德国 \/ 12345 · Top 50 · 详情上限 5 · 邮编 10115/);

  // Expired rateLimit enables resume, and clicking resume ignores edited form postalCode/url/limit/boardLimit.
  const pastRetry = new Date(Date.now() - 60 * 1000).toISOString();
  context.renderListing({
    id: '2026-12-18T12-00-04-000Z-00000004', marketplace: '德国', node: '12345', requestedPages: [1], pdpLimit: 5,
    status: 'blocked', canResume: true, retryAt: pastRetry, blockKind: 'rate-limit',
    phases: { board: { expectedRanks: 50, observedRanks: 50 }, pdp: { requested: 5, ok: 1 }, comparison: { ready: 0 } },
    delivery: { postalCode: '10115', observedLocation: 'Berlin 10115', status: 'verified' }
  });
  assert.equal(getEl('listing-resume').disabled, false);
  getEl('listing-postal-code').value = '99999';
  getEl('listing-board-limit').value = '100';
  getEl('listing-limit').value = '99';
  getEl('listing-visible-browser').checked = false;
  nextFeatureResponse = { id: '2026-12-18T12-06-00-000Z-00000009', marketplace: '德国', node: '12345', status: 'complete', canResume: false, phases: { board: { expectedRanks: 50, observedRanks: 50 }, pdp: { requested: 5, ok: 5 }, comparison: { ready: 5 } } };
  getEl('listing-resume').listeners.click[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sentPackets.at(-1), {
    module: 'listing',
    request: { action: 'resume', step: 'competitor-collection', id: '2026-12-18T12-00-04-000Z-00000004', visibleBrowser: false }
  });
});
