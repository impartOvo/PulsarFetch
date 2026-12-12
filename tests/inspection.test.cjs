'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execute, normalize, ranges } = require('../inspection/core.cjs');
const { atomicJson } = require('../automation/core.cjs');

const preset = { country: 'CA', shop: 'Sample store', type: 'asin', source: 'mcp', ads: true, stock: true };
const now = () => new Date('2026-11-21T02:00:00Z');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsarfetch-test-inspection-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const calls = [], captures = [];
  let failCurrent = true;
  const client = () => ({
    connect: async () => {}, close: async () => {}, async call(id, params) {
      calls.push(id);
      if (id === 'customer_review_country_sellers') return {
        markets: [{ code: 'CA', country: '加拿大', country_id: 2, timezone: 'America/Vancouver' }],
        sellers: [{ country_id: 2, sid: 4, currency_code: 'CAD', seller_simple_name: preset.shop }]
      };
      if (id === 'ad_auth_shops') return { data: [{ sid: 4, profile_id: '123' }] };
      if (id === 'ad_campaign_report') {
        const [type] = params.ads_type[0];
        if (type === 'sd') return { recordsFiltered: 0, data: [] };
        return { recordsFiltered: 1, data: [
          { campaign_id: null, spends: '10.50', sales: type === 'sp' ? '22.00' : '0' },
          { campaign_id: '5', profile_id: '123', sponsored_type: type === 'sb' ? 'hsa' : type, spends: '10.50', sales: '0' }
        ] };
      }
      if (id === 'get_fba_stock_list') return { total: 1, list: [
        { sid: 4, seller_sku: 'DEMO', fnsku: 'DEMO-FNSKU', afn_fulfillable_quantity: 0, afn_reserved_quantity: null, afn_inbound_shipped_quantity: 7 }
      ] };
      throw new Error('Unexpected fixture query');
    }
  });
  const capture = async (options, overrides) => {
    captures.push(options.from);
    assert.equal(overrides.expectedSid, '4');
    if (options.from === '2026-11-13' && failCurrent) throw new Error('报表暂时无法读取');
    const suffix = randomUUID() + '.json';
    const filename = path.join(root, 'results', 'mcp-' + suffix);
    const volume = options.from === '2026-11-13' ? 6 : 2;
    const rows = [{ asin: 'DEMO-ASIN', currency_code: 'CAD', volume: String(volume), amount: '20', order_items: volume, sessions_total: null, page_views_total: '11' }];
    atomicJson(path.join(root, 'results', 'mcp-data-' + suffix), { data: { list: rows } });
    atomicJson(filename, { method: 'mcp', status: 'ok', input: options, query: { tab: 'ASIN' }, dates: [options.from, options.to],
      requestFilters: { sids: '4', mids: '2' }, fetchedAt: now().toISOString() });
    return filename;
  };
  return { root, calls, captures, dependencies: { now, client, capture, config: {} }, recover: () => { failCurrent = false; } };
}

test('inspection freezes equal complete windows in the marketplace timezone', () => {
  const normalized = normalize(preset);
  assert.deepEqual(ranges(normalized, 'America/Vancouver', now()), {
    prior: { from: '2026-11-06', to: '2026-11-12' }, current: { from: '2026-11-13', to: '2026-11-19' }
  });
  const invalid = normalize({ ...preset, period: 'custom', from: '2026-11-13', to: '2026-11-20' });
  assert.throws(() => ranges(invalid, 'America/Vancouver', now()), /站点今天/);
});

test('an interrupted sales period can be retried without recomputing completed ads and stock', async t => {
  const { root, calls, captures, dependencies, recover } = fixture(t);
  const saved = await execute({ action: 'save-preset', name: '周检', preset }, root);
  assert.equal(saved.preset.country, '加拿大');
  const initial = await execute({ action: 'run', preset }, root, dependencies);
  assert.equal(initial.status, 'partial');
  assert.equal(initial.steps.sales.status, 'unreadable');
  assert.equal(initial.steps.stock.result.outOfStock, 1);
  assert.equal(initial.steps.ads.result.periods.prior.sd.status, 'empty');
  assert.equal(initial.steps.ads.result.periods.current.sb.acos, null);
  assert.equal(initial.steps.ads.result.periods.prior.sp.spend, 10.5);
  const stock = JSON.parse(fs.readFileSync(path.join(root, initial.steps.stock.files.stock)));
  assert.equal(stock.items[0].reserved, null); assert.equal(stock.items[0].inboundShipped, 7);
  const adCalls = calls.filter(id => id === 'ad_campaign_report').length;
  recover();
  const retried = await execute({ action: 'retry', id: initial.id, step: 'sales' }, root, dependencies);
  assert.equal(retried.parentId, initial.id);
  assert.equal(retried.status, 'ok');
  assert.deepEqual(captures, ['2026-11-06', '2026-11-13', '2026-11-13']);
  assert.deepEqual(retried.dates, initial.dates);
  assert.deepEqual(retried.steps.stock.files, initial.steps.stock.files);
  assert.equal(calls.filter(id => id === 'ad_campaign_report').length, adCalls);
  assert.equal(retried.steps.sales.result.metrics.find(x => x.field === 'volume').change, 2);
  assert.equal(retried.steps.sales.result.metrics.find(x => x.field === 'sessions_total').current, null);
  assert.ok(fs.existsSync(path.join(root, retried.steps.summary.files.summary)));
  const log = fs.readFileSync(path.join(root, '.private', 'inspection', 'runs', retried.id, 'events.jsonl'), 'utf8');
  assert.deepEqual(log.trim().split('\n').map(line => JSON.parse(line).step), ['sales', 'sales', 'summary', 'summary', 'handoff']);
});

test('a saved whole inspection schedule uses existing due slots, claim and worker', async t => {
  const { root } = fixture(t);
  const auto = require('../automation/core.cjs');
  const { dispatch } = require('../automation/dispatch.cjs');
  const cli = require('../automation/cli.cjs');
  const saved = await execute({ action: 'save-preset', name: '周检', preset }, root);
  const slots = [], automation = (request, root) => cli.execute(request, root, (_, enabled, tasks) => slots.push(enabled && auto.scheduleSlots(tasks)));
  await execute({ action: 'save-schedule', id: saved.id, days: [1, 4], time: '09:30' }, root, { automation });
  assert.equal((await execute({ action: 'snapshot' }, root)).scheduleEnabled, false);
  const when = new Date(2026, 10, 23, 9, 30);
  assert.deepEqual(dispatch(root, { scheduled: true, now: when }), []);
  automation({ action: 'schedule', enabled: true }, root);
  assert.deepEqual(slots, [[{ time: '09:30', days: [1, 4] }]]);
  const [run] = dispatch(root, { scheduled: true, now: when });
  assert.deepEqual(run.task.inspection, { ads: true, stock: true });
  assert.deepEqual(dispatch(root, { scheduled: true, now: when }), []);
  const file = path.join(auto.paths(root).runs, run.id + '.json'), deadline = Date.now() + 8000;
  let terminal;
  while (Date.now() < deadline) {
    terminal = auto.readJson(file);
    if (terminal.finishedAt) break;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.ok(terminal.inspectionId, terminal.error);
  assert.equal(terminal.status, 'error'); // No account is configured in this isolated test.
  const exception = (await execute({ action: 'handoffs' }, root))[0];
  assert.equal(exception.id, terminal.inspectionId);
  assert.ok(fs.existsSync(path.join(root, exception.file)));
  await execute({ action: 'remove-schedule', id: saved.id }, root, { automation });
  assert.equal(auto.readConfig(root).tasks.length, 0);
  assert.deepEqual(slots.at(-1), []);
});

test('normal summaries produce no handoff; hollow or material changes produce actionable evidence', () => {
  const { handoff } = require('../inspection/handoff.cjs');
  const run = { id: 'sample-run', preset: { value: 'DEMO' }, summary: '巡检摘要', steps: {
    scope: { status: 'ok' }, sales: { status: 'ok', result: { metrics: [
      { field: 'volume', label: '销量', prior: 40, current: 38, change: -0.05 },
      { field: 'sessions_total', label: '访客数', prior: 100, current: 106, change: 0.06 }
    ] }, files: { sales: 'sales.json' } }, ads: { status: 'skipped' },
    stock: { status: 'ok', result: { count: 2, outOfStock: 1, missingFulfillable: 0 } }, summary: { status: 'ok' }
  } };
  assert.equal(handoff(run), null);
  Object.assign(run.steps.sales.result.metrics[0], { current: 28, change: -0.3 });
  run.steps.stock.result.outOfStock = 2;
  const exception = handoff(run);
  assert.deepEqual(exception.issues.map(issue => issue.code), ['decline', 'stockout']);
  assert.match(exception.text, /sales\.json/);
});

test('a permission rejection is distinct from an empty report and one failed branch preserves the other results', async t => {
  const { root, dependencies, recover } = fixture(t);
  recover();
  const create = dependencies.client;
  dependencies.client = () => {
    const client = create(), call = client.call.bind(client);
    client.call = async (id, params) => {
      if (id === 'ad_campaign_report') throw new Error('暂无广告权限');
      return call(id, params);
    };
    return client;
  };
  const run = await execute({ action: 'run', preset }, root, dependencies);
  assert.equal(run.status, 'partial');
  assert.equal(run.steps.ads.status, 'denied');
  assert.equal(run.steps.stock.status, 'ok');
  assert.equal(run.steps.sales.status, 'ok');
});
