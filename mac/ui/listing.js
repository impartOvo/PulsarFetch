'use strict';

titles.listing = ['上新品', '从目标类目的畅销榜收集竞品 Listing。'];
const listingCall = request => api.feature({ module: 'listing', request });
let listingRunId, listingBusy = false;

function renderListing(run) {
  listingRunId = run?.id;
  $('listing-open').disabled = !listingRunId;
  if (!run) { set('listing-summary', '暂无运行记录。'); return; }
  const labels = { complete: '采集完成', partial: '数据有缺口', blocked: '已中止，网站要求验证或限流', failed: '运行失败' };
  const header = [new Date(run.finishedAt).toLocaleString('zh-CN'), run.marketplace, run.node, labels[run.status]].join(' · ');
  if (run.status === 'failed') { set('listing-summary', header + ' · ' + run.error); return; }
  const { board, pdp, comparison } = run.phases;
  set('listing-summary', header + ' · 榜单覆盖 ' + board.observedRanks + '/100 · 详情可用 ' + pdp.ok + '/' +
    pdp.requested + ' · 待筛选 ' + comparison.pending + ' 个');
}

async function refreshListing() {
  if (listingBusy) return;
  const { latest } = await listingCall({ action: 'snapshot' });
  if (!listingBusy && !listingRunId) renderListing(latest);
}

async function runListing(progress, action) {
  if (listingBusy) return;
  listingBusy = true;
  $('listing-fields').disabled = true;
  set('listing-notice', progress);
  try {
    const run = await action();
    if (run) renderListing(run);
    set('listing-notice', '');
  } catch (error) { set('listing-notice', error.message); }
  finally { listingBusy = false; $('listing-fields').disabled = false; }
}

document.querySelector('[data-page=listing]').addEventListener('click', guarded(refreshListing));
$('listing-form').addEventListener('submit', event => {
  event.preventDefault();
  runListing('正在采集竞品…', () => listingCall({ action: 'run', step: 'competitor-collection',
    url: $('listing-url').value.trim(), limit: $('listing-limit').value, authorizedOnline: true }));
});
$('listing-import').addEventListener('click', () => runListing('正在导入榜单…', api.importListingBoard));
$('listing-open').addEventListener('click', guarded(() => api.openListing(listingRunId)));
