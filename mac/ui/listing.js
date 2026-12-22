'use strict';

titles.listing = ['上新品', '从目标类目的畅销榜收集竞品 Listing。'];
const listingCall = request => api.feature({ module: 'listing', request });
let listingRunId, currentListingRun = null, listingBusy = false, listingCooldownTimer = null;

function listingTime(value) {
  if (!value) return '—';
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString('zh-CN') : '—';
}

function evaluateListingResume(run) {
  if (!run) return { canResume: false, coolingDown: false, retryMs: null };
  const canResume = typeof run.canResume === 'boolean' ? run.canResume : run.status === 'blocked';
  const parsed = run.retryAt ? Date.parse(run.retryAt) : NaN;
  const retryMs = Number.isFinite(parsed) ? parsed : null;
  const coolingDown = retryMs !== null && retryMs > Date.now();
  return { canResume, coolingDown, retryMs };
}

function buildListingOnlineRequest() {
  const postalCode = $('listing-postal-code').value.trim();
  const request = {
    action: 'run',
    step: 'competitor-collection',
    url: $('listing-url').value.trim(),
    boardLimit: $('listing-board-limit').value,
    limit: $('listing-limit').value,
    visibleBrowser: $('listing-visible-browser').checked,
    authorizedOnline: true
  };
  if (postalCode) request.postalCode = postalCode;
  return request;
}

function buildListingResumeRequest(id) {
  return {
    action: 'resume',
    step: 'competitor-collection',
    id,
    visibleBrowser: $('listing-visible-browser').checked
  };
}

function formatListingDelivery(run) {
  const delivery = run?.delivery;
  if (!delivery || typeof delivery !== 'object') return '配送验证：未记录 · 目标邮编：未记录';
  const statusMap = { verified: '已验证', unverified: '未确认', unsupported: '站点暂不支持', offline: '离线导入' };
  const statusLabel = statusMap[delivery.status] || '未记录';
  if (delivery.status === 'offline') return `配送验证：${statusLabel} · 目标邮编：不设置`;
  const postalLabel = delivery.postalCode ? String(delivery.postalCode) : '无默认邮编';
  const observedLabel = delivery.observedLocation ? String(delivery.observedLocation) : '未确认';
  return `配送验证：${statusLabel} · 目标邮编：${postalLabel} · 页面地区：${observedLabel}`;
}

function formatListingPriceSummary(run) {
  const price = run?.priceSummary;
  if (!price || typeof price !== 'object') return '预期币种：未记录 · 详情报价：未记录';
  const currency = price.expectedCurrency ? String(price.expectedCurrency) : '无预期币种';
  return `预期币种：${currency} · 详情报价（已尝试 ${price.attempted ?? 0}）：当地价 ${price.local ?? 0} · 异币 ${price.foreign ?? 0} · 待确认 ${price.unverified ?? 0} · 缺价 ${price.missing ?? 0}`;
}

function formatListingLockedScope(run) {
  const pages = Array.isArray(run?.requestedPages) ? run.requestedPages.map(String) : [];
  const expected = String(run?.phases?.board?.expectedRanks ?? '');
  const boardRange = pages.includes('2') || expected === '100' ? 'Top 100' :
    (pages.includes('1') || expected === '50' ? 'Top 50' : 'Top 100');
  const limit = run?.pdpLimit ?? run?.phases?.pdp?.requested ?? 0;
  const postal = !run?.delivery ? '未记录' : (run.delivery.postalCode ? String(run.delivery.postalCode) : '未设置');
  return `续采锁定：${run?.marketplace || '—'} / ${run?.node || '—'} · ${boardRange} · 详情上限 ${limit} · 邮编 ${postal}（继续采集忽略表单修改）`;
}

function setListingSummaryLines(lines) {
  const node = $('listing-summary');
  node.replaceChildren();
  lines.forEach((line, index) => {
    if (index > 0) node.append('\n', document.createElement('br'));
    node.append(line);
  });
}

function updateListingActionButtons(run) {
  listingRunId = run?.id || null;
  $('listing-open').disabled = !listingRunId;
  const { canResume, coolingDown, retryMs } = evaluateListingResume(run);
  $('listing-resume').disabled = listingBusy || !canResume || coolingDown;
  if (listingCooldownTimer) {
    clearTimeout(listingCooldownTimer);
    listingCooldownTimer = null;
  }
  if (canResume && coolingDown && retryMs !== null) {
    const delay = Math.min(86400000, Math.max(200, retryMs - Date.now() + 150));
    listingCooldownTimer = setTimeout(() => {
      listingCooldownTimer = null;
      if (!listingBusy && currentListingRun) renderListing(currentListingRun);
    }, delay);
  }
}

function renderListing(run) {
  currentListingRun = run || null;
  updateListingActionButtons(currentListingRun);
  if (!run) {
    setListingSummaryLines(['暂无运行记录。']);
    return;
  }
  const labels = { complete: '采集完成', partial: '数据有缺口', blocked: '已暂停，网站要求验证或限流', failed: '运行失败' };
  const header = [listingTime(run.finishedAt || run.startedAt), run.marketplace || '—', run.node || '—', labels[run.status] || '运行失败'].join(' · ');
  const lines = [header];
  if (run.status === 'failed') {
    if (run.error) lines.push(String(run.error));
  } else {
    const board = run.phases?.board || {};
    const pdp = run.phases?.pdp || {};
    const comparison = run.phases?.comparison || {};
    const expectedRanks = board.expectedRanks || 100;
    lines.push(`榜单覆盖 ${board.observedRanks ?? 0}/${expectedRanks} · 详情可用 ${pdp.ok ?? 0}/${pdp.requested ?? 0} · 待筛选 ${comparison.pending ?? 0} 个`);
    if (pdp.withBullets !== undefined && pdp.withBullets !== null && pdp.withBullets !== '') {
      lines.push(`有商品要点 ${pdp.withBullets} 款 · 普通描述 ${pdp.withDescription ?? 0} 款 · A+ 摘录 ${pdp.withAplusText ?? 0} 款 · 关联变体 ${pdp.relatedVariants ?? 0} 款`);
    }
    lines.push(formatListingDelivery(run));
    lines.push(formatListingPriceSummary(run));
  }
  const warnings = Array.isArray(run.warnings) ? run.warnings.filter(Boolean) : [];
  if (warnings.length) lines.push(`警告：${warnings.join('；')}`);
  const { canResume, coolingDown } = evaluateListingResume(run);
  if (canResume) lines.push(formatListingLockedScope(run));
  if (run.retryAt) {
    lines.push(coolingDown
      ? `限流冷却中，${listingTime(run.retryAt)} 后可继续。`
      : `限流冷却已结束（${listingTime(run.retryAt)}），可点击继续采集。`);
  } else if (canResume && run.blockKind === 'verification') {
    lines.push('点击继续采集，将打开 Chrome 供手动验证。');
  }
  setListingSummaryLines(lines);
}

async function refreshListing() {
  if (listingBusy) return;
  const { latest } = await listingCall({ action: 'snapshot' });
  if (!listingBusy && !listingRunId) renderListing(latest);
}

async function executeListingAction(progress, action) {
  if (listingBusy) return;
  listingBusy = true;
  $('listing-fields').disabled = true;
  $('listing-resume').disabled = true;
  set('listing-notice', progress);
  try {
    const run = await action();
    if (run) renderListing(run);
    set('listing-notice', '');
  } catch (error) {
    set('listing-notice', error.message);
  } finally {
    listingBusy = false;
    $('listing-fields').disabled = false;
    updateListingActionButtons(currentListingRun);
  }
}

document.querySelector('[data-page=listing]').addEventListener('click', guarded(refreshListing));
$('listing-form').addEventListener('submit', event => {
  event.preventDefault();
  const visible = $('listing-visible-browser').checked;
  executeListingAction(visible ? '正在采集竞品。如有网站验证，请在 Chrome 中手动处理。' : '正在采集竞品…',
    () => listingCall(buildListingOnlineRequest()));
});
$('listing-resume').addEventListener('click', () => {
  if (!listingRunId) return;
  const { canResume, coolingDown } = evaluateListingResume(currentListingRun);
  if (!canResume) return;
  if (coolingDown) {
    set('listing-notice', `亚马逊限流冷却中，${listingTime(currentListingRun.retryAt)} 后可继续。`);
    updateListingActionButtons(currentListingRun);
    return;
  }
  executeListingAction('正在继续采集（沿用原批次锁定配置）。如 Chrome 显示网站验证，请在浏览器中手动处理。',
    () => listingCall(buildListingResumeRequest(listingRunId)));
});
$('listing-import').addEventListener('click', () => executeListingAction('正在导入榜单…', api.importListingBoard));
$('listing-open').addEventListener('click', guarded(() => api.openListing(listingRunId)));

if (api.onShowPage) {
  api.onShowPage(page => {
    if (page === 'listing') {
      show('listing');
      if (listingBusy) set('listing-notice', '竞品采集正在运行，请等待结果保存。');
      else guarded(refreshListing)();
    }
  });
}

if (typeof api.state === 'function' && $('app-version')) {
  api.state().then(state => {
    if (state?.version && $('app-version')) {
      const v = String(state.version).trim();
      set('app-version', v.startsWith('v') ? v : `v${v}`);
    }
  }).catch(() => {});
}
