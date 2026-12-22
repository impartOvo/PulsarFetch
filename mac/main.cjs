'use strict';
const { app, BrowserWindow, ipcMain, shell, utilityProcess, Menu, dialog, Notification, Tray, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const reports = require('./reports.cjs');
const automation = require('../automation/cli.cjs');
const mcp = require('../mcp/cli.cjs');
const workspace = require('../workspace.cjs');
const monitoring = require('../monitoring/cli.cjs');
const { safeError } = require('../mcp/settings.cjs');
const preferences = require('./preferences.cjs');
const { version: packageVersion } = require('../package.json');

const monitorTick = process.argv.includes('--monitor-tick');
const smoke = !monitorTick && process.argv.includes('--smoke-test');
const collectOnce = !monitorTick && process.argv.includes('--collect-once');
const smokeRoot = smoke ? fs.mkdtempSync(path.join(os.tmpdir(), 'lingxing-smoke-')) : null;
// Keep the established data directory across the product rename.
app.setPath('userData', path.join(app.getPath('appData'), 'Lingxing Search'));
app.setName('PulsarFetch');
if (smokeRoot) app.setPath('userData', smokeRoot);
let window, child, lastBundle, stage = '就绪', logs = [], smokeFinished = false;
let appPreferences = { closeToTray: false, returnsByOrderDate: false }, tray, quitting = false, inspectionActive = false, listingActive = false;
async function runListing(request) {
  if (listingActive) throw new Error('本窗口已有竞品采集正在运行。');
  listingActive = true;
  try { return await workspace.execute({ module: 'listing', request }, dataRoot()); }
  finally { listingActive = false; }
}
function restoreWindow(page) {
  if (!window || window.isDestroyed()) createWindow();
  else { if (window.isMinimized()) window.restore(); window.show(); window.focus(); }
  if (app.dock) app.dock.show();
  if (page) window.webContents.send('show-page', page);
}
function updateTray() {
  if (!appPreferences.closeToTray) { if (tray) { tray.destroy(); tray = null; } return; }
  if (tray) return;
  const image = nativeImage.createFromPath(path.join(__dirname, 'ui', 'trayTemplate.png'));
  if (image.isEmpty()) throw new Error('托盘图标缺失。');
  image.setTemplateImage(true);
  tray = new Tray(image); tray.setToolTip('PulsarFetch');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开主界面', click: () => restoreWindow() },
    { label: '设置', click: () => restoreWindow('settings') },
    { type: 'separator' }, { label: '退出软件', click: () => app.quit() }
  ]));
  tray.on('double-click', () => restoreWindow());
}
const dataRoot = () => app.getPath('userData');
const resultRoot = () => path.join(dataRoot(), 'results');
function send(channel, payload) { if (window && !window.isDestroyed()) window.webContents.send(channel, payload); }
function log(text) { logs.push(text); if (logs.length > 10000) logs.shift(); send('collector-log', text); }
function status(text) { stage = text; send('collector-status', { running: !!child, text }); }
function confinedExport(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || /[\0\r\n]/.test(file) || !/\.(xlsx|csv)$/i.test(file)) throw new Error('请选择有效的导出文件。');
  const base = path.resolve(dataRoot(), 'exports'), target = path.resolve(file);
  const inside = (folder, item) => { const relative = path.relative(folder, item); return relative !== '' && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative); };
  if (!inside(base, target)) throw new Error('只能打开当前数据目录的导出文件。');
  const actualBase = fs.realpathSync(base), actualTarget = fs.realpathSync(target);
  if (!inside(fs.realpathSync(dataRoot()), actualBase) || !inside(actualBase, actualTarget) || !fs.statSync(actualTarget).isFile()) throw new Error('导出文件路径无效。');
  return actualTarget;
}
function lingxingTarget(target) {
  const allowed = new Set(['https://xfg.lingxing.com/erp/EmailService', 'https://xfg.lingxing.com/erp/productExpressionNew']);
  if (typeof target !== 'string' || !allowed.has(target)) throw new Error('只能打开指定的领星业务页面。');
  return target;
}
async function openTarget(target) { await shell.openExternal(lingxingTarget(target)); }
function monitorLog(error) {
  const file = path.join(dataRoot(), '.private', 'monitoring', 'host.log');
  try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.appendFileSync(file, new Date().toISOString() + ' ' + safeError(error) + '\n', { mode: 0o600 }); }
  catch { console.error('后台监控日志写入失败。'); }
}
let monitorNotification;
async function deliverNotifications(state) {
  const pending = state.pendingNotifications || [];
  if (!pending.length) return;
  if (!Notification.isSupported()) { monitorLog(new Error('系统不支持桌面通知；待投递提醒已保留。')); return; }
  const counts = ['inventory', 'mail', 'error'].map(kind => pending.filter(event => event.kind === kind).length);
  const body = [`库存 ${counts[0]} 项`, `站内信 ${counts[1]} 项`, `检查错误 ${counts[2]} 项`].join('，') + '。请在工作台查看详情。';
  monitorNotification = new Notification({ title: `PulsarFetch · ${pending.length} 项监控提醒`, body });
  monitorNotification.on('click', () => {
    const targets = [...new Set(pending.map(event => event.target).filter(Boolean))];
    if (targets.length === 1) openTarget(targets[0]).catch(monitorLog);
  });
  const shown = await new Promise(resolve => {
    const timer = setTimeout(() => { monitorLog(new Error('桌面通知未确认显示，请检查系统通知权限或应用签名；待投递提醒已保留。')); resolve(false); }, 10000);
    const finish = delivered => { clearTimeout(timer); resolve(delivered); };
    monitorNotification.once('show', () => finish(true));
    monitorNotification.once('failed', () => { monitorLog(new Error('桌面通知显示失败，请检查系统通知权限或应用签名；待投递提醒已保留。')); finish(false); });
    try { monitorNotification.show(); } catch { monitorLog(new Error('桌面通知不可用；待投递提醒已保留。')); finish(false); }
  });
  if (!shown) return;
  await monitoring.execute({ action: 'ack-notifications', ids: pending.map(event => event.id), versions: Object.fromEntries(pending.map(event => [event.id, event.notifyVersion])) }, dataRoot());
  // Keep the Notification alive briefly so the banner can finish displaying.
  await new Promise(resolve => setTimeout(resolve, 5000));
}
async function runMonitorTick() {
  const index = process.argv.indexOf('--data'), root = index >= 0 ? process.argv[index + 1] : null;
  if (typeof root !== 'string' || !path.isAbsolute(root) || /[\0\r\n]/.test(root)) throw new Error('后台监控必须指定有效的绝对数据目录。');
  app.setPath('userData', path.resolve(root));
  if (app.dock) app.dock.hide();
  await deliverNotifications(await monitoring.execute({ action: 'tick' }, dataRoot()));
}

function runCollector(input, helpOnly = false) {
  if (child) throw new Error('已有采集任务正在运行');
  const args = helpOnly ? ['--help'] : reports.collectionArgs(input);
  fs.mkdirSync(resultRoot(), { recursive: true });
  const logDir = path.join(dataRoot(), '.private', 'launcher-logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, `mac-${Date.now()}.log`);
  const worker = utilityProcess.fork(path.join(__dirname, 'collector-worker.cjs'), args, {
    cwd: dataRoot(), env: { ...process.env, LINGXING_DATA_DIR: dataRoot() },
    serviceName: 'Lingxing collector', stdio: 'pipe'
  });
  child = worker;
  let resultFile, buffers = { out: '', err: '' }, output = '';
  const line = text => {
    fs.appendFileSync(logFile, text + '\n', 'utf8');
    output += text + '\n';
    log(text);
    if (text.startsWith('结果：')) resultFile = text.slice(3).trim();
    if (text.includes('尚未登录领星')) status('等待 Chrome 中登录');
    if (text.includes('阶段：筛选与采集')) status('筛选与采集中');
    if (text.includes('阶段：保存结果')) status('正在保存结果');
  };
  const stream = (kind, chunk) => {
    buffers[kind] += chunk;
    const lines = buffers[kind].split(/\r?\n/);
    buffers[kind] = lines.pop();
    lines.forEach(line);
  };
  worker.stdout.setEncoding('utf8'); worker.stderr.setEncoding('utf8');
  worker.stdout.on('data', chunk => stream('out', chunk));
  worker.stderr.on('data', chunk => stream('err', chunk));
  status(helpOnly ? '检查采集模块' : input.source === 'mcp' ? '正在连接 MCP' : '正在打开领星');
  return new Promise((resolve, reject) => {
    worker.once('exit', async code => {
      await Promise.all([worker.stdout, worker.stderr].map(stream => stream.readableEnded || stream.destroyed ? Promise.resolve() : new Promise(resolve => { stream.once('end', resolve); stream.once('close', resolve); })));
      Object.values(buffers).filter(Boolean).forEach(line);
      child = null;
      try {
        if (helpOnly) {
          if (code !== 0 || !output.includes('--country')) throw new Error('内置采集模块加载失败');
          status('就绪'); resolve({ ok: true }); return;
        }
        if (code !== 0 || !resultFile || path.resolve(path.dirname(resultFile)) !== path.resolve(resultRoot())) {
          throw new Error(`采集未完成（退出码 ${code}），请查看运行日志`);
        }
        lastBundle = reports.readBundle(resultRoot(), path.basename(resultFile));
        status('采集完成'); send('collector-result', lastBundle); resolve(lastBundle);
      } catch (error) { status('采集失败'); send('collector-error', error.message); reject(error); }
    });
  });
}

function registerIPC() {
  ipcMain.handle('preferences', (_, request) => {
    if (request?.action === 'read') return appPreferences;
    if (request?.action !== 'save' || typeof request.closeToTray !== 'boolean' ||
        (request.returnsByOrderDate !== undefined && typeof request.returnsByOrderDate !== 'boolean')) throw new Error('设置操作无效。');
    const previous = appPreferences;
    try { appPreferences = { ...appPreferences, closeToTray: request.closeToTray }; updateTray(); appPreferences = preferences.save(dataRoot(), request); return appPreferences; }
    catch (error) { appPreferences = previous; updateTray(); throw error; }
  });
  ipcMain.handle('feature', async (_, packet) => {
    if (packet?.module === 'listing' && ['run', 'resume'].includes(packet.request?.action)) return runListing(packet.request);
    const run = packet?.module === 'inspection' && ['run', 'retry'].includes(packet.request?.action);
    if (!run) return workspace.execute(packet, dataRoot());
    if (inspectionActive) throw new Error('本窗口已有巡检正在运行。');
    inspectionActive = true;
    try { return await workspace.execute(packet, dataRoot()); } finally { inspectionActive = false; }
  });
  ipcMain.handle('import-listing-board', async () => {
    const selected = await dialog.showOpenDialog(window, { title: '导入亚马逊榜单',
      properties: ['openFile'], filters: [{ name: '榜单 JSON', extensions: ['json'] }] });
    if (selected.canceled || !selected.filePaths.length) return null;
    return runListing({ action: 'run', step: 'competitor-collection', boardFile: selected.filePaths[0] });
  });
  ipcMain.handle('open-listing', async (_, id) => {
    const { folder } = await workspace.execute({ module: 'listing', request: { action: 'folder', id } }, dataRoot());
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  });
  ipcMain.handle('open-inspection', async (_, id) => {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error('巡检运行 ID 无效。');
    const folder = path.join(dataRoot(), '.private', 'inspection', 'runs', id);
    if (!fs.existsSync(path.join(folder, 'run.json'))) throw new Error('未找到该巡检记录。');
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  });
  ipcMain.handle('open-export', async (_, file) => { const error = await shell.openPath(confinedExport(file)); if (error) throw new Error(error); });
  ipcMain.handle('open-target', (_, target) => openTarget(target));
  ipcMain.handle('mcp', (_, request) => mcp.execute(request, dataRoot()));
  ipcMain.handle('automation', (_, request) => automation.execute(request, dataRoot()));
  ipcMain.handle('automation-log', async (_, id) => {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('无效的运行标识');
    const file = path.join(dataRoot(), '.private', 'automation', 'logs', id + '.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '这次运行尚无日志。';
  });
  ipcMain.handle('app-state', () => ({ history: reports.history(resultRoot()), running: !!child, status: stage, logs, dataRoot: dataRoot(), countries: reports.COUNTRIES, version: packageVersion }));
  ipcMain.handle('read-result', (_, name) => { lastBundle = reports.readBundle(resultRoot(), name); return lastBundle; });
  ipcMain.handle('collect', (_, input) => {
    if (child) throw new Error('已有采集任务正在运行');
    reports.collectionArgs(input);
    runCollector(input).catch(error => log(error.message));
    return { started: true };
  });
  ipcMain.handle('open-folder', async (_, which) => {
    const folder = which === 'data' ? dataRoot() : resultRoot();
    fs.mkdirSync(folder, { recursive: true });
    const error = await shell.openPath(folder); if (error) throw new Error(error);
  });
  ipcMain.handle('open-json', async () => {
    if (!lastBundle) throw new Error('请先选择采集结果');
    const error = await shell.openPath(path.join(resultRoot(), lastBundle.dataName));
    if (error) throw new Error(error);
  });
}

function createWindow() {
  window = new BrowserWindow({
    width: 1380, height: 900, minWidth: 1060, minHeight: 720, backgroundColor: '#111315',
    title: 'PulsarFetch', titleBarStyle: 'hiddenInset', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('close', event => {
    if (!smoke && !collectOnce && !quitting && appPreferences.closeToTray && tray) { event.preventDefault(); window.hide(); if (app.dock) app.dock.hide(); return; }
    if (inspectionActive) { event.preventDefault(); send('show-page', 'inspection'); return; }
    if (listingActive) { event.preventDefault(); send('show-page', 'listing'); return; }
    if (child) { event.preventDefault(); status('采集正在进行，请等待完成后关闭'); }
  });
  window.on('closed', () => { window = null; if (!smoke && !collectOnce && !quitting && !appPreferences.closeToTray) app.quit(); });
  window.once('ready-to-show', () => window.show());
  if (smoke) {
    window.webContents.on('preload-error', (_, file, error) => console.error('Preload:', error.message));
    window.webContents.on('console-message', event => { if (event.level === 'error') console.error('Renderer:', event.message); });
    window.webContents.on('render-process-gone', (_, details) => console.error('Renderer process:', details.reason));
  }
  window.loadFile(path.join(__dirname, 'ui', 'index.html'));
  window.webContents.once('did-finish-load', () => {
    if (smoke) runSmoke().catch(finishSmoke);
    else if (collectOnce) runCollectionTest();
  });
}

async function runCollectionTest() {
  let bundle, failure;
  try {
    const launch = reports.collectionLaunch(process.argv);
    bundle = await runCollector(launch.input);
  } catch (error) { failure = error; }
  finishCollectionTest(failure, bundle);
}

function finishCollectionTest(error, bundle) {
  const index = process.argv.indexOf('--test-report');
  const file = index >= 0 && process.argv[index + 1] ? path.resolve(process.argv[index + 1]) : path.join(dataRoot(), '.private', 'collection-test.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ status: error ? 'error' : 'ok', mode: 'collection',
      error: error?.message || null, version: app.getVersion(), platform: process.platform, arch: process.arch,
      result: bundle ? path.join(resultRoot(), bundle.name) : null, rows: bundle?.rows.length ?? null,
      finishedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  } catch (writeError) { console.error(writeError.message); error = writeError; }
  if (error) console.error(error.message);
  app.exit(error ? 1 : 0);
}

async function runSmoke() {
  const source = path.join(__dirname, '..', 'examples');
  fs.mkdirSync(resultRoot(), { recursive: true });
  for (const name of ['browser-demo.json', 'browser-data-demo.json']) fs.copyFileSync(path.join(source, name), path.join(resultRoot(), name));
  await runCollector(null, true);
  console.log('Smoke: bundled collection module loaded');
  const deadline = Date.now() + 15000;
  while (!(await Promise.race([window.webContents.executeJavaScript('Boolean(window.__uiReady)'), new Promise((_, reject) => setTimeout(() => reject(new Error('Renderer evaluation timed out')), 15000))]))) {
    if (Date.now() > deadline) throw new Error('界面初始化超时');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await window.webContents.executeJavaScript(`(async () => {
    document.querySelector('[data-page="history"]').click();
    await window.reloadHistory();
    document.querySelector('#history-list button').click();
    const until = Date.now() + 5000;
    while (document.querySelector('#sales').textContent !== '12') {
      if (Date.now() > until) throw new Error('History result did not load');
      await new Promise(r => setTimeout(r, 20));
    }
    if (document.querySelector('#sales').textContent !== '12') throw new Error('销量显示错误');
    if (document.querySelector('#return-rate').textContent !== '8.33%') throw new Error('退货率显示错误');
    if (document.querySelector('#refund-rate').textContent !== '16.67%') throw new Error('退款率显示错误');
    if (document.querySelectorAll('#variants tbody tr').length !== 2) throw new Error('关联明细缺失');
    if (document.querySelectorAll('#countries option').length !== 22) throw new Error('国家候选缺失');
    document.querySelector('#edit-query').click();
    if (document.querySelector('#value').value !== 'B0ASIN0001') throw new Error('查询回填失败');
    document.querySelector('[data-result-tab="info"]').click();
    if (!document.querySelector('#result-info').textContent.includes('浏览器')) throw new Error('采集信息缺少来源');
    document.querySelector('[data-result-tab="json"]').click();
    if (!JSON.parse(document.querySelector('#result-json').textContent).data.list.length) throw new Error('原始 JSON 缺少数据');
    document.querySelector('[data-result-tab="records"]').click();
    document.querySelector('#reset-page').click();
    if (document.querySelector('#value').value || document.querySelector('#from').value || !document.querySelector('#result-content').hidden || document.querySelector('#results').hidden === false) throw new Error('页面重置失败');
    if (document.querySelector('#empty').hidden) throw new Error('空结果提示未保留');
    const waitForAutomation = async (check, message) => {
      const deadline = Date.now() + 15000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(message);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    document.querySelector('[data-page="automation"]').click();
    await waitForAutomation(() => !document.querySelector('#automation').hidden && automationState && !automationBusy && !automationRefreshing, '自动化页面初始化失败');
    document.querySelector('#a-name').value = '示例自动化任务·中文';
    document.querySelector('#a-type').value = 'name';
    document.querySelector('#a-value').value = '示例中文商品';
    document.querySelector('#a-country').value = '加拿大';
    document.querySelector('#a-shop').value = '示例中文店铺';
    document.querySelector('#a-period').value = 'yesterday';
    document.querySelector('#a-enabled').checked = false;
    document.querySelector('#a-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitForAutomation(() => automationState.tasks.length === 1 && !automationBusy, '自动化任务保存失败');
    const task = automationState.tasks[0];
    if (task.country !== '加拿大' || task.value !== '示例中文商品' || task.type !== '品名' || task.shop !== '示例中文店铺') throw new Error('自动化中文条件损坏');
    document.querySelector('[data-task-filter="enabled"]').click();
    if (document.querySelectorAll('#a-tasks tr[data-id]').length) throw new Error('启用任务筛选错误');
    document.querySelector('[data-task-filter="paused"]').click();
    if (document.querySelectorAll('#a-tasks tr[data-id]').length !== 1 || document.querySelector('#a-detail-name').textContent !== task.name) throw new Error('停用任务与详情错误');
    document.querySelector('[data-task-filter="all"]').click();
    document.querySelector('#a-detail-edit').click();
    if (document.querySelector('#a-editor').hidden || document.querySelector('#a-value').value !== task.value) throw new Error('任务详情编辑失败');
    const firstRow = document.querySelector('#a-tasks tr');
    const refresh = automationRequest();
    if (document.querySelector('#a-save').disabled || document.querySelector('#a-schedule').disabled || document.querySelector('#a-run-all').disabled) throw new Error('后台刷新禁用了按钮');
    await refresh;
    if (document.querySelector('#a-tasks tr') !== firstRow) throw new Error('后台刷新重建了未变化的任务表');
    await automationRequest({ action: 'run', ids: [task.id] });
    await waitForAutomation(() => {
      const run = automationState.runs.find(run => run.taskId === task.id);
      return run && run.status === 'error';
    }, '独立自动化采集进程未报告预期失败');
    const run = automationState.runs.find(run => run.taskId === task.id);
    if (!run.error.includes('手动完成一次采集')) throw new Error('自动化未生成缺少登录态的提示：' + run.error);
    await automationRequest({ action: 'delete-task', id: task.id });
    if (automationState.tasks.length) throw new Error('自动化任务删除失败');
    return true;
  })()`);
  finishSmoke();
}
function finishSmoke(error) {
  if (smokeFinished) return;
  smokeFinished = true;
  const file = process.env.LINGXING_SMOKE_REPORT;
  if (file) fs.writeFileSync(file, JSON.stringify({ status: error ? 'error' : 'ok', error: error?.message || null, arch: process.arch, platform: process.platform, packaged: app.isPackaged, collector: 'utilityProcess', dataRootOutsideApp: !dataRoot().startsWith(app.getAppPath()) }, null, 2));
  if (error) console.error(error);
  app.exit(error ? 1 : 0);
}

if (monitorTick) {
  // A scheduler tick must stay independent of the GUI instance and never focus it.
  app.whenReady().then(runMonitorTick).then(() => app.exit(0)).catch(error => { monitorLog(error); app.exit(1); });
}
else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window && !window.isDestroyed()) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } else createWindow(); });
  app.whenReady().then(() => {
    try { appPreferences = preferences.read(dataRoot()); updateTray(); } catch (error) { appPreferences = { closeToTray: false, returnsByOrderDate: false }; updateTray(); log('设置读取失败：' + error.message); }
    registerIPC();
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'PulsarFetch', submenu: [{ role: 'about', label: '关于 PulsarFetch' }, { type: 'separator' }, { role: 'quit', label: '退出 PulsarFetch' }] },
      { role: 'editMenu', label: '编辑' }, { role: 'windowMenu', label: '窗口' }
    ]));
    createWindow();
    // Rebind existing schedules to the renamed executable while keeping the data root and task IDs.
    if (app.isPackaged && !smoke && !collectOnce) {
      try { automation.execute({ action: 'sync-schedule' }, dataRoot()); }
      catch (error) { log('系统定时计划更新失败：' + error.message); }
    }
    app.on('activate', () => restoreWindow());
  }).catch(error => { if (smoke) finishSmoke(error); else if (collectOnce) finishCollectionTest(error); else dialog.showErrorBox('启动失败', error.message); });
  app.on('before-quit', event => {
    if (inspectionActive) { event.preventDefault(); quitting = false; restoreWindow('inspection'); }
    else if (listingActive) { event.preventDefault(); quitting = false; restoreWindow('listing'); }
    else if (child) { event.preventDefault(); quitting = false; restoreWindow(); status('采集正在进行，请等待完成后退出'); }
    else quitting = true;
  });
  app.on('will-quit', () => { if (tray) { tray.destroy(); tray = null; } });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
if (smoke) setTimeout(() => finishSmoke(new Error('macOS 应用自检超时')), 60000).unref();
