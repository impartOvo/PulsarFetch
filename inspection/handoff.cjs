'use strict';

const branches = { scope: '范围', sales: '销售与流量', ads: '广告活动', stock: 'FBA 库存', summary: '汇总' };
const states = { empty: '空表', denied: '无权限', unreadable: '未读出' };
const declineRules = { volume: 10, sessions_total: 30 };
const criticalSalesFields = ['volume', 'amount', 'sessions_total', 'page_views_total'];

function handoff(run) {
  const issues = [];
  for (const [id, label] of Object.entries(branches)) {
    const step = run.steps[id];
    if (states[step.status]) issues.push({ step: id, code: step.status, text: `${label}${states[step.status]}${step.message ? '，' + step.message : ''}` });
  }
  const sales = run.steps.sales.result;
  for (const metric of sales?.metrics ?? []) {
    if (criticalSalesFields.includes(metric.field) && (metric.prior == null || metric.current == null)) {
      issues.push({ step: 'sales', code: 'missing', text: `${metric.label}至少一期缺失，请核对报表同步和统计口径。` });
    } else if (Object.hasOwn(declineRules, metric.field) && metric.prior >= declineRules[metric.field] && metric.change <= -0.3) {
      issues.push({ step: 'sales', code: 'decline', text: `${metric.label}从 ${metric.prior} 降至 ${metric.current}，降幅 ${(-metric.change * 100).toFixed(1)}%。` });
    }
  }
  const stock = run.steps.stock.result;
  if (stock?.missingFulfillable > 0) issues.push({ step: 'stock', code: 'missing', text: `${stock.missingFulfillable} 条库存记录缺可售数量。` });
  if (run.preset.value && stock?.count > 0 && stock.outOfStock === stock.count) {
    issues.push({ step: 'stock', code: 'stockout', text: '指定商品返回的 FBA 库存记录均为零可售，请进一步核验购买状态。' });
  }
  if (!issues.length) return null;
  const lines = [
    '# 店铺巡检异常交接', '', `运行 ID ${run.id}`, '',
    '请先读异常和巡检摘要。按需核对下方分支文件，区分已确认事实、可能原因和待补证据，再给出复查建议。仅做只读取数和分析。',
    '', ...issues.map(issue => '- ' + issue.text),
    '', '## 巡检摘要', '', run.summary || `${run.preset.country} / ${run.preset.shop}`, '', '## 可追溯文件', ''
  ];
  for (const id of new Set(issues.map(issue => issue.step))) {
    for (const file of Object.values(run.steps[id].files ?? {})) lines.push(`- ${branches[id]} · ${file}`);
  }
  return { issues, text: lines.join('\n') };
}

module.exports = { handoff };
