'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { atomicJson, readJson, readConfig, nextRun } = require('../automation/core.cjs');
const { COUNTRIES, validate } = require('../shared');
const reports = require('./reports.cjs');
const { handoff } = require('./handoff.cjs');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DAY = 86400000;
const sites = Object.fromEntries([
  ['US', 'America/Los_Angeles'], ['CA', 'America/Vancouver'], ['DE', 'Europe/Berlin'], ['UK', 'Europe/London'],
  ['FR', 'Europe/Paris'], ['ES', 'Europe/Madrid'], ['IT', 'Europe/Rome'], ['NL', 'Europe/Amsterdam'],
  ['BE', 'Europe/Brussels'], ['PL', 'Europe/Warsaw'], ['SE', 'Europe/Stockholm'], ['IE', 'Europe/Dublin'],
  ['TR', 'Europe/Istanbul'], ['MX', 'America/Mexico_City'], ['BR', 'America/Cuiaba'], ['IN', 'Asia/Kolkata'],
  ['JP', 'Asia/Tokyo'], ['AU', 'Australia/Sydney'], ['AE', 'Asia/Dubai'], ['SG', 'Asia/Singapore'],
  ['SA', 'Asia/Riyadh'], ['EG', 'Africa/Cairo']
].flatMap(([code, timezone], index) => [[code, { code, timezone, country: COUNTRIES[index] }], [COUNTRIES[index], { code, timezone, country: COUNTRIES[index] }]]));
const labels = { scope: '确认范围', sales: '销售与流量', ads: '广告活动', stock: 'FBA 库存', summary: '巡检汇总' };
const statusText = { pending: '待执行', running: '执行中', ok: '完成', empty: '空表', denied: '无权限', unreadable: '未读出', skipped: '已关闭', partial: '有缺口' };
const branches = ['sales', 'ads', 'stock'];
const base = root => path.join(root, '.private', 'inspection');
const runDir = (root, id) => {
  if (!UUID.test(id || '')) throw new Error('巡检运行 ID 无效。');
  return path.join(base(root), 'runs', id);
};
const iso = time => new Date(time).toISOString().slice(0, 10);
function todayIn(timezone, now) {
  const format = new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const fields = Object.fromEntries(format.formatToParts(now).map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function ranges(preset, timezone, now) {
  const today = Date.parse(todayIn(timezone, now));
  const length = preset.period === 'prev30' ? 30 : 7;
  let end = today - DAY, start = end - (length - 1) * DAY;
  if (preset.period === 'custom') {
    ({ from: start, to: end } = { from: Date.parse(preset.from), to: Date.parse(preset.to) });
    if (end >= today) throw new Error('固定区间必须在站点今天之前结束。');
  }
  const span = end - start + DAY;
  if (span > 30 * DAY) throw new Error('巡检单期最多 30 天。');
  return { prior: { from: iso(start - span), to: iso(start - DAY) }, current: { from: iso(start), to: iso(end) } };
}
function normalize(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('请填写巡检范围。');
  const site = Object.hasOwn(sites, raw.country) && sites[raw.country];
  if (!site) throw new Error('请选择支持的亚马逊站点。');
  const shop = typeof raw.shop === 'string' ? raw.shop.trim() : '';
  if (!shop || shop.length > 160) throw new Error('请填写一个完整店铺名。');
  const period = raw.period || 'prev7';
  if (!['prev7', 'prev30', 'custom'].includes(period)) throw new Error('巡检日期范围无效。');
  const from = period === 'custom' ? raw.from : '', to = period === 'custom' ? raw.to : '';
  if (period === 'custom' && (!from || !to)) throw new Error('请填写固定开始和结束日期。');
  const type = raw.type || 'asin';
  if (!['asin', 'parent_asin', 'msku', 'ASIN', '父ASIN', 'MSKU'].includes(type)) throw new Error('巡检支持 ASIN、父 ASIN 和 MSKU。');
  const { source, value, type: grain } = validate({ type, value: raw.value, match: 'exact', country: site.country, shop,
    source: raw.source || 'mcp', ...(period === 'custom' ? { from, to } : {}) });
  return { country: site.country, shop, source, type: grain, value, period, from, to, ads: raw.ads === true, stock: raw.stock === true };
}

function utcNow() { return new Date().toISOString(); }
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function runView(run) {
  if (!run) throw new Error('未找到该巡检记录。');
  if (run.status !== 'running' || alive(run.pid)) return run;
  const interrupted = { ...run, status: 'partial', steps: Object.fromEntries(Object.entries(run.steps).map(([id, step]) => [
    id, ['pending', 'running'].includes(step.status) ? { ...step, status: 'unreadable', message: '进程已中断，可重跑本步骤。' } : step
  ])) };
  return { ...interrupted, handoff: handoff(interrupted) };
}
function listJson(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.json') &&
    UUID.test(path.basename(entry.name, '.json'))).map(entry => readJson(path.join(dir, entry.name)));
}
function snapshot(root) {
  const dir = path.join(base(root), 'runs');
  const runs = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && UUID.test(entry.name))
    .map(entry => readJson(path.join(dir, entry.name, 'run.json'), null)).filter(Boolean)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 40).map(runView) : [];
  const automation = readConfig(root);
  return { presets: listJson(path.join(base(root), 'presets')).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')), runs,
    scheduleEnabled: automation.enabled, schedules: automation.tasks.filter(task => task.inspection).map(task => ({
      id: task.id, time: task.time, days: task.days, enabled: task.enabled, nextAt: automation.enabled ? nextRun(task) : null
    })) };
}
function savePreset(root, request) {
  const preset = normalize(request.preset), name = String(request.name || '').trim();
  if (!name || name.length > 80) throw new Error('请输入预设名称（最多 80 字符）。');
  const existing = snapshot(root).presets.find(item => item.name === name);
  const saved = { id: existing?.id ?? randomUUID(), name, preset };
  atomicJson(path.join(base(root), 'presets', saved.id + '.json'), saved);
  return saved;
}
function schedulePreset(root, request, automation = require('../automation/cli.cjs').execute) {
  if (!UUID.test(request.id || '')) throw new Error('请先选择已保存的巡检预设。');
  const saved = readJson(path.join(base(root), 'presets', request.id + '.json'), null);
  if (!saved) throw new Error('指定的巡检预设不存在。');
  const existing = readConfig(root).tasks.find(task => task.id === saved.id);
  if (existing && !existing.inspection) throw new Error('该预设 ID 正被其他采集计划使用。');
  if (request.action === 'remove-schedule') {
    if (existing) automation({ action: 'delete-task', id: saved.id }, root);
  } else {
    const { ads, stock, ...preset } = saved.preset;
    automation({ action: 'save-task', task: {
      ...preset, id: saved.id, name: '巡检 · ' + saved.name, group: '店铺巡检',
      match: 'exact', enabled: true, days: request.days, time: request.time, inspection: { ads, stock }
    } }, root);
  }
  return { id: saved.id, scheduleEnabled: readConfig(root).enabled };
}

async function withClient(root, operation, dependencies) {
  const settings = require('../mcp/settings.cjs'), { LingxingClient } = require('../mcp/client.cjs');
  const config = dependencies.config || settings.read(root);
  const client = dependencies.client ? dependencies.client() : new LingxingClient(config);
  try { await client.connect(); return await operation(client, config); }
  catch (error) { throw new Error(settings.safeError(error, config)); }
  finally { await client.close(); }
}
async function resolveScope(root, preset, dependencies) {
  const site = sites[preset.country];
  if (preset.source === 'browser' && !preset.ads && !preset.stock) return { ...site, shop: preset.shop };
  const resolve = () => withClient(root, async client => {
    const choices = await client.call('customer_review_country_sellers', {});
    const market = choices.markets?.find(row => row.country === site.country || row.code === site.code);
    const sellers = choices.sellers?.filter(row => market && String(row.country_id) === String(market.country_id) && row.seller_simple_name === preset.shop);
    if (!market || sellers?.length !== 1 || !sellers[0].sid || !sellers[0].currency_code) throw new Error('无法确认唯一授权店铺，请核对站点和完整店铺名。');
    return { ...site, timezone: market.timezone || site.timezone, shop: preset.shop, sid: String(sellers[0].sid),
      mid: String(market.country_id), currency: sellers[0].currency_code };
  }, dependencies);
  if (preset.source === 'mcp') return resolve();
  try { return await resolve(); } catch { return { ...site, shop: preset.shop }; }
}

function failure(error) {
  const message = require('../mcp/settings.cjs').safeError(error);
  return { status: /无权限|没有权限|暂无.{0,100}权限|未授权|没有授权|授权广告|403|401|access denied|forbidden/i.test(message) ? 'denied' : 'unreadable', message };
}
const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');
const fmt = value => value == null ? '—' : value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
function renderSummary(run) {
  const { steps, dates, scope } = run;
  const lines = [`巡检 ${run.id}`, `${run.preset.country} / ${run.preset.shop} · ${run.preset.value || '全店商品'}`];
  if (dates) lines.push(`本期 ${dates.current.from} 至 ${dates.current.to}；对照 ${dates.prior.from} 至 ${dates.prior.to}（${scope.timezone}）`, '指标顺序为对照期 → 本期。');
  for (const id of ['scope', ...branches]) {
    const step = steps[id], result = step.result;
    lines.push('', `${labels[id]} · ${statusText[step.status]}${step.message ? ' · ' + step.message : ''}`);
    if (!result) continue;
    if (id === 'sales' && result.metrics) {
      for (const metric of result.metrics) lines.push(`${metric.label}${metric.field === 'amount' ? ' (' + result.currency + ')' : ''}  ${fmt(metric.prior)} → ${fmt(metric.current)}  (${metric.change == null ? '—' : fmt(metric.change * 100) + '%'})`);
      if (result.topChanges.length) lines.push('销量变动较大的商品  ' + result.topChanges.map(row => `${row.product} (${fmt(row.delta)})`).join(' / '));
      if (result.warnings.length) lines.push(...result.warnings);
    }
    if (id === 'ads' && result.periods) {
      for (const [type, name] of Object.entries(result.adTypes)) {
        const p = result.periods.prior[type], c = result.periods.current[type];
        const ratio = value => value == null ? '—' : fmt(value * 100) + '%';
        lines.push(`${name} 店铺活动  花费 ${fmt(p.spend)} → ${fmt(c.spend)}；归因销售 ${fmt(p.sales)} → ${fmt(c.sales)}（${result.currency}）；ACOS ${ratio(p.acos)} → ${ratio(c.acos)}`);
      }
      if (run.preset.value) lines.push('活动报告为店铺范围，未按指定商品过滤。');
    }
    if (id === 'stock') lines.push(`快照 ${result.observedAt}；缺货 ${result.outOfStock} / ${result.count} 条；可售未知 ${result.missingFulfillable} 条`);
  }
  return lines.join('\n');
}

async function runInspection(root, request, dependencies = {}) {
  let parent;
  if (request.action === 'retry') {
    parent = runView(readJson(path.join(runDir(root, request.id), 'run.json')));
    if (parent.status === 'running') throw new Error('此轮巡检仍在运行。');
  }
  const preset = parent?.preset ?? normalize(request.preset);
  const selected = branches.filter(id => id === 'sales' || preset[id]);
  const retries = selected.filter(id => (!request.step || id === request.step) && parent?.steps[id].status !== 'ok');
  if (parent && !retries.length && parent.steps.scope.status === 'ok') throw new Error('没有可重跑的分支。');
  const run = {
    id: randomUUID(), parentId: parent?.id ?? null, createdAt: utcNow(), pid: process.pid, status: 'running',
    preset, scope: parent?.scope ?? null, dates: parent?.dates ?? null,
    steps: Object.fromEntries(Object.keys(labels).map(id => [id,
      parent?.steps[id].status === 'ok' && id !== 'summary' ? parent.steps[id] :
        { status: ['ads', 'stock'].includes(id) && !preset[id] ? 'skipped' : 'pending' }]))
  };
  if (UUID.test(request.automationRunId || '')) run.automationRunId = request.automationRunId;
  if (parent) for (const id of selected) if (!retries.includes(id)) run.steps[id] = parent.steps[id];
  const dir = runDir(root, run.id), file = path.join(dir, 'run.json');
  const persist = () => atomicJson(file, run);
  const log = (id, step) => fs.appendFileSync(path.join(dir, 'events.jsonl'),
    JSON.stringify({ at: utcNow(), step: id, status: step.status, message: step.message ?? null, files: step.files ?? null }) + '\n', { encoding: 'utf8', mode: 0o600 });
  persist();
  async function step(id, perform) {
    run.steps[id] = { status: 'running', startedAt: utcNow(), files: {} };
    const state = run.steps[id];
    const attach = (key, filename) => { state.files[key] = relative(root, filename); persist(); };
    persist(); log(id, state);
    try { Object.assign(state, await perform(attach)); }
    catch (error) { Object.assign(state, failure(error)); }
    state.finishedAt = utcNow(); persist(); log(id, state);
  }
  const capture = dependencies.capture || require('../collector.cjs').capture;
  const save = (id, value, attach) => { const file = path.join(dir, id + '.json'); atomicJson(file, value); attach(id, file); };
  if (run.steps.scope.status !== 'ok') await step('scope', async () => {
    run.scope = await resolveScope(root, preset, dependencies);
    run.dates = ranges(preset, run.scope.timezone, dependencies.now?.() ?? new Date());
    return { status: 'ok', message: '已确定店铺与两期日期。' };
  });
  const tasks = {
    sales: async attach => {
      const execute = async (client, config, choices) => {
        const names = {};
        for (const [period, range] of Object.entries(run.dates)) {
          const priorFile = parent?.steps.sales.files?.[period];
          if (parent?.steps.sales.status === 'unreadable' && priorFile && !parent.steps.sales.files?.current) {
            const bundle = require('../data/core.cjs').read(root, path.basename(priorFile));
            if (bundle.rows.length) { names[period] = bundle.name; attach(period, path.join(root, 'results', bundle.name)); continue; }
          }
          const result = await capture({
            type: preset.type, value: preset.value, match: 'exact', country: preset.country, shop: preset.shop, source: preset.source,
            ...(client ? { currency: run.scope.currency } : {}), ...range
          }, { root, isolated: true, singleShop: true, allowEmpty: true, expectedSid: run.scope.sid, expectedMid: run.scope.mid,
            ...(client ? { client, config, choices, connected: true } : {}) });
          names[period] = path.basename(result); attach(period, result);
        }
        return reports.salesSummary(root, names.prior, names.current);
      };
      const result = preset.source === 'mcp' ? await withClient(root, async (client, config) =>
        execute(client, config, await client.call('customer_review_country_sellers', {})), dependencies) : await execute();
      save('sales', result, attach);
      return { status: result.status, result, ...(result.status === 'empty' ? { message: '至少一期无匹配记录，未生成变动结论。' } : {}) };
    },
    ads: async attach => {
      if (!run.scope.sid) throw new Error('广告分支需要唯一的 MCP 授权店铺。');
      const result = await withClient(root, client => reports.advertising(client, run.scope, run.dates), dependencies);
      save('ads', result, attach);
      const summary = { ...result, periods: Object.fromEntries(Object.entries(result.periods).map(([period, types]) => [
        period, Object.fromEntries(Object.entries(types).map(([type, { topCampaigns, ...value }]) => [type, value]))
      ])) };
      return { status: result.status, result: summary };
    },
    stock: async attach => {
      if (!run.scope.sid) throw new Error('库存分支需要唯一的 MCP 授权店铺。');
      const result = await withClient(root, client => reports.inventory(client, run.scope, preset), dependencies);
      save('stock', result, attach);
      const { items, ...summary } = result;
      return { status: result.status, result: summary };
    }
  };
  if (run.steps.scope.status === 'ok') {
    await Promise.all(selected.filter(id => run.steps[id].status === 'pending').map(id => step(id, tasks[id])));
  } else {
    for (const id of selected) if (run.steps[id].status === 'pending') run.steps[id] = { status: 'unreadable', message: '取数范围未确认。' };
  }
  await step('summary', async attach => {
    const status = run.steps.scope.status === 'ok' && selected.every(id => run.steps[id].status === 'ok') ? 'ok' : 'partial';
    run.summary = renderSummary(run);
    const summaryFile = path.join(dir, 'summary.txt');
    fs.writeFileSync(summaryFile, run.summary, { encoding: 'utf8', mode: 0o600 }); attach('summary', summaryFile);
    return { status };
  });
  run.status = run.steps.summary.status === 'ok' ? 'ok' : 'partial'; run.finishedAt = utcNow();
  run.handoff = handoff(run);
  if (run.handoff) {
    const file = path.join(dir, 'handoff.md');
    fs.writeFileSync(file, run.handoff.text, { encoding: 'utf8', mode: 0o600 });
    run.handoff.file = relative(root, file);
    log('handoff', { status: 'ok', files: { handoff: run.handoff.file } });
  }
  persist();
  return run;
}

async function execute(request, root, dependencies = {}) {
  switch (request.action) {
    case 'snapshot': return snapshot(root);
    case 'save-preset': return savePreset(root, request);
    case 'save-schedule':
    case 'remove-schedule': return schedulePreset(root, request, dependencies.automation);
    case 'handoffs': {
      const { runs } = snapshot(root);
      const superseded = new Set(runs.filter(run => run.status !== 'running').map(run => run.parentId));
      return runs.filter(run => run.handoff && !superseded.has(run.id)).map(run => ({
        id: run.id, createdAt: run.createdAt, status: run.status, ...run.handoff
      }));
    }
    case 'run':
    case 'retry': return runInspection(root, request, dependencies);
    default: throw new Error('未知的巡检操作。');
  }
}
module.exports = { execute, normalize, ranges, labels, statusText };
