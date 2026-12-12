'use strict';
const data = require('../data/core.cjs');
const { stockRows } = require('../monitoring/providers.cjs');

const number = value => (typeof value === 'number' || typeof value === 'string' && value.trim()) && Number.isFinite(Number(value)) ? Number(value) : null;
const difference = (prior, current) => ({
  prior, current, delta: prior === null || current === null ? null : current - prior,
  change: prior === null || current === null || prior === 0 ? null : (current - prior) / Math.abs(prior)
});
const salesFields = { volume: '销量', amount: '销售额', order_items: '订单量', sessions_total: '访客数', page_views_total: '浏览量' };
function total(rows, field) {
  if (!rows.length) return null;
  const values = rows.map(row => number(row[field]));
  return values.includes(null) ? null : values.reduce((sum, value) => sum + value, 0);
}
function salesSummary(root, priorName, currentName) {
  const prior = data.read(root, priorName), current = data.read(root, currentName);
  if (!prior.rows.length || !current.rows.length) return { status: 'empty', rows: [prior.rows.length, current.rows.length] };
  const comparison = data.compare(root, priorName, currentName);
  if (!comparison.comparable || prior.item.currency !== current.item.currency || !prior.item.currency) {
    throw new Error(comparison.warnings.join('；') || '两期统计币种不同，无法比较。');
  }
  const changes = comparison.items.map(row => ({ product: row.entity,
    ...difference(number(row.metrics.volume.left), number(row.metrics.volume.right)) }));
  return {
    status: 'ok', currency: current.item.currency, warnings: comparison.warnings,
    metrics: Object.entries(salesFields).map(([field, label]) => ({ field, label, ...difference(total(prior.rows, field), total(current.rows, field)) })),
    matched: comparison.items.length,
    topChanges: changes.filter(row => row.delta !== null && row.delta !== 0)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 5)
  };
}
const adTypes = { sp: 'SP', sb: 'SB', sd: 'SD' };
const actualTypes = { sp: ['sp'], sb: ['hsa', 'sb', 'sbv'], sd: ['sd'] };
async function advertising(client, scope, dates) {
  const authorized = await client.call('ad_auth_shops', {});
  if (!Array.isArray(authorized.data)) throw new Error('广告授权店铺响应缺少列表。');
  const profiles = [...new Set(authorized.data.filter(row => String(row.sid) === scope.sid && row.profile_id).map(row => String(row.profile_id)))];
  if (profiles.length !== 1) throw new Error('未找到唯一授权广告 Profile，请核对店铺的广告授权。');
  const profile = profiles[0], periods = {};
  for (const [period, range] of Object.entries(dates)) {
    periods[period] = {};
    for (const type of Object.keys(adTypes)) {
      const report = await client.call('ad_campaign_report', {
        report_date: `${range.from} - ${range.to}`, profile_ids: [profile], ads_type: [[type]],
        page: 1, length: 20, sort_field: 'spends', sort_type: 'desc'
      });
      const count = number(report.recordsFiltered);
      if (!Array.isArray(report.data) || !Number.isSafeInteger(count) || count < 0) throw new Error('广告活动响应缺少列表或总数。');
      const campaigns = report.data.filter(row => row.campaign_id != null && String(row.campaign_id).length > 0);
      if (campaigns.some(row => String(row.profile_id) !== profile || !actualTypes[type].includes(String(row.sponsored_type).toLowerCase()))) {
        throw new Error('广告活动响应的 Profile 或广告类型与请求不一致。');
      }
      if (campaigns.length !== Math.min(count, 20)) throw new Error('广告活动样本与报表总数不一致。');
      const sums = report.data.filter(row => row.campaign_id == null || row.campaign_id === '');
      if (count > 0 && sums.length !== 1) throw new Error('广告活动响应缺少唯一合计行，无法汇总。');
      const spend = count ? number(sums[0].spends) : null, sales = count ? number(sums[0].sales) : null;
      periods[period][type] = {
        status: count ? 'ok' : 'empty', total: count, spend, sales,
        acos: spend !== null && sales > 0 ? spend / sales : null,
        topCampaigns: campaigns.map(row => ({
          id: String(row.campaign_id), name: row.campaign_name ?? null, spend: number(row.spends), sales: number(row.sales), clicks: number(row.clicks)
        }))
      };
    }
  }
  return { status: Object.values(periods).some(types => Object.values(types).some(value => value.status === 'ok')) ? 'ok' : 'empty',
    profile, currency: scope.currency, adTypes, coverage: '全部活动合计及花费前 20 个活动。', periods };
}

async function inventory(client, scope, preset) {
  const rows = await stockRows(client, scope.sid, { type: preset.type, value: preset.value });
  const seen = new Set(), items = rows.map(row => {
    const key = JSON.stringify([row.sid, row.seller_sku, row.fnsku || row.asin]);
    if (!row.seller_sku || seen.has(key)) throw new Error('FBA 库存缺少唯一的商品标识。');
    seen.add(key);
    return {
      asin: row.asin ?? null, msku: row.seller_sku, fnsku: row.fnsku ?? null, shared: row.share_type ?? null,
      fulfillable: number(row.afn_fulfillable_quantity), reserved: number(row.afn_reserved_quantity),
      unsellable: number(row.afn_unsellable_quantity), inboundWorking: number(row.afn_inbound_working_quantity),
      inboundShipped: number(row.afn_inbound_shipped_quantity), inboundReceiving: number(row.afn_inbound_receiving_quantity)
    };
  });
  return {
    status: items.length ? 'ok' : 'empty', observedAt: new Date().toISOString(),
    count: items.length, outOfStock: items.filter(row => row.fulfillable === 0).length,
    missingFulfillable: items.filter(row => row.fulfillable === null).length, items
  };
}
module.exports = { salesSummary, advertising, inventory };
