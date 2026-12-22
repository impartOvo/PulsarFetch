'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collect, markets } = require('./amazon-top100-collect.cjs');
const { plan } = require('./delivery.cjs');

const step = 'competitor-collection';
const runsRoot = root => path.join(root, '.private', 'listing', 'runs');
const runId = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}$/;

function scope(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请输入完整的 Amazon Best Sellers 类目链接。'); }
  const host = url.hostname.replace(/^www\./, '');
  const market = Object.entries(markets).find(([, [domain]]) => domain === 'www.' + host);
  const category = url.pathname.match(/(?:^\/gp\/bestsellers|\/zgbs)\/([a-z\d-]+)\/(\d+)(?:\/|$)/i);
  if (!market || !category || url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('请输入支持站点下、带数字节点的 Amazon Best Sellers 类目链接。');
  }
  return { marketplace: market[0], department: category[1].toLowerCase(), node: category[2] };
}

function readRun(root, id) {
  if (typeof id !== 'string' || !runId.test(id)) return null;
  const folder = path.join(runsRoot(root), id);
  try {
    if (!fs.lstatSync(folder).isDirectory()) return null;
    const run = JSON.parse(fs.readFileSync(path.join(folder, 'run.json'), 'utf8'));
    return { ...run, id, step };
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function snapshot(root) {
  const folder = runsRoot(root);
  const entries = fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : [];
  const runs = entries.filter(entry => entry.isDirectory() && runId.test(entry.name))
    .map(entry => entry.name).sort().reverse();
  for (const id of runs) {
    const run = readRun(root, id);
    if (run) return { step, latest: run };
  }
  return { step, latest: null };
}

async function execute(request, root) {
  if (request.action === 'snapshot') return snapshot(root);
  if (request.action === 'folder') {
    if (!readRun(root, request.id)) throw new Error('未找到这次新品采集结果。');
    return { folder: path.join(runsRoot(root), request.id) };
  }
  if (!['run', 'resume'].includes(request.action) || request.step !== step) throw new Error('无效的新品工作流操作。');
  const args = ['--out', runsRoot(root)];
  let resume;
  if (request.action === 'resume') {
    const previous = readRun(root, request.id);
    if (!(previous?.canResume ?? (previous?.status === 'blocked'))) throw new Error('这次采集没有可继续的任务。');
    if (Date.parse(previous.retryAt) > Date.now()) {
      throw new Error('亚马逊限流，稍后继续。可恢复时间：' + new Date(previous.retryAt).toLocaleString('zh-CN'));
    }
    resume = { run: previous, folder: path.join(runsRoot(root), previous.id) };
    args.push('--authorized-online', '--marketplace', previous.marketplace, '--department', previous.department,
      '--node', String(previous.node), '--pages', (previous.requestedPages ?? [1, 2]).join(','),
      '--pdp-limit', String(previous.pdpLimit ?? previous.phases.pdp.requested));
    if (request.visibleBrowser === true || previous.blockKind === 'verification') args.push('--visible-browser');
  } else if (request.boardFile) {
    if (typeof request.boardFile !== 'string' || !path.isAbsolute(request.boardFile) || path.extname(request.boardFile).toLowerCase() !== '.json') {
      throw new Error('请选择本机的 board.json 榜单文件。');
    }
    args.push('--board-input', request.boardFile, '--pdp-limit', '0');
  } else {
    const selection = scope(request.url);
    const limit = String(request.limit ?? 30);
    const boardLimit = String(request.boardLimit ?? 100);
    if (!/^(?:100|[1-9]?\d)$/.test(limit)) throw new Error('详情页数量须为 0 到 100 的整数。');
    if (!['50', '100'].includes(boardLimit)) throw new Error('榜单范围须为 Top 50 或 Top 100。');
    if (Number(limit) > Number(boardLimit)) throw new Error('详情页数量不能超过榜单范围。');
    if (request.authorizedOnline !== true) throw new Error('请从新品栏目启动在线采集。');
    const delivery = plan(selection.marketplace, request.postalCode);
    if (delivery.postalCode) args.push('--postal-code', delivery.postalCode);
    args.push('--authorized-online', '--marketplace', selection.marketplace, '--department',
      selection.department, '--node', selection.node, '--pages', boardLimit === '50' ? '1' : '1,2', '--pdp-limit', limit);
    if (request.visibleBrowser === true) args.push('--visible-browser');
  }

  let launched;
  const log = message => {
    if (launched) fs.appendFileSync(path.join(launched.folder, 'run.log'), new Date().toISOString() + ' ' + message + '\n');
  };
  try {
    const result = await collect(args, { log, resume, onStart: state => {
      launched = state;
      log(resume ? '继续采集，来源 ' + resume.run.id : '开始竞品采集');
    } });
    return { ...result.run, step, id: path.basename(result.folder) };
  } catch (error) {
    if (!launched) throw error;
    const { folder, ...start } = launched;
    log(error.message);
    const run = { ...start, finishedAt: new Date().toISOString(), status: 'failed', error: error.message };
    fs.writeFileSync(path.join(folder, 'run.json'), JSON.stringify(run, null, 2) + '\n');
    return { ...run, step, id: path.basename(folder) };
  }
}

module.exports = { execute, scope };
