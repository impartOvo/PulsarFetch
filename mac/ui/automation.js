'use strict';
titles.automation = ['采集任务', '让重复查询，按计划完成。'];
let automationState, automationId = null, automationBusy = false;
let automationRefreshing = false, automationRevision = 0, automationTasksJSON, automationRunsJSON;
const automationPeriods = { today: '今天', yesterday: '昨天', recent7: '近 7 天（含今天）', prev7: '前 7 天（截至昨天）', thisWeek: '本周（周一至今天）', lastWeek: '上周（周一至周日）', recent30: '近 30 天（含今天）', prev30: '前 30 天（截至昨天）', thisMonth: '本月（1 日至今天）', lastMonth: '上月（完整自然月）', custom: '固定日期区间' };
const automationLabel = state => ({ starting: '启动中', running: '运行中', ok: '成功', error: '失败' }[state] || '尚未运行');
const automationTime = value => value ? new Date(value).toLocaleString('zh-CN') : '—';
function automationCells(body, values) {
  const tr = document.createElement('tr');
  for (const value of values) { const td = document.createElement('td'); td.textContent = value; tr.append(td); }
  body.append(tr); return tr;
}
function automationButton(cell, label, action) { const button = document.createElement('button'); button.textContent = label; button.onclick = guarded(action); cell.append(button); }
function automationFill(task) {
  automationId = task?.id || null;
  $('a-form').reset(); set('a-editor-heading', task ? '编辑任务' : '新建任务');
  $('a-source').value = task?.source || 'browser'; $('a-currency').value = task?.currency || '';
  for (const key of ['name', 'group', 'value', 'country', 'shop', 'from', 'to']) $(`a-${key}`).value = task?.[key] || '';
  const types = { ASIN: 'asin', 父ASIN: 'parent_asin', SKU: 'sku', MSKU: 'msku', FNSKU: 'fnsku', SPU: 'spu', 品名: 'name' };
  $('a-type').value = types[task?.type] || 'asin'; $('a-match').value = ['exact', '精确'].includes(task?.match) ? 'exact' : 'fuzzy';
  $('a-time').value = task?.time || '09:00'; $('a-enabled').checked = task?.enabled !== false;
  $('a-period').value = task?.period || 'prev30'; $('a-fixed').hidden = $('a-period').value !== 'custom';
  $('a-form').querySelectorAll('[name=weekday]').forEach(node => { node.checked = (task?.days || [1, 2, 3, 4, 5, 6]).includes(Number(node.value)); });
}
function automationRender(state) {
  automationState = state;
  set('a-status', `${state.enabled ? '定时运行已启用' : '定时已暂停'} · 当前运行 ${state.running} 项`);
  set('a-schedule', state.enabled ? '暂停定时运行' : '启用定时运行');
  const tasksJSON = JSON.stringify(state.tasks), runsJSON = JSON.stringify(state.runs);
  renderTaskWorkbench(state);
  if (automationRunsJSON !== runsJSON) {
    $('a-runs').replaceChildren();
    for (const run of state.runs) {
      const row = automationCells($('a-runs'), [run.taskName, automationLabel(run.status), automationTime(run.createdAt), run.task?.inspection ? '见巡检记录' : `${run.dates.from} — ${run.dates.to}`, run.error || (run.trigger === 'backfill' ? '原计划日期补采' : run.trigger === 'schedule' ? '定时触发' : '手动触发')]);
      const cell = document.createElement('td'); row.append(cell);
      if (run.inspectionId) automationButton(cell, '查看巡检', () => openInspection(run.inspectionId));
      else if (run.status === 'ok') automationButton(cell, '查看结果', async () => renderResult(await api.readResult(run.resultName)));
      automationButton(cell, '日志', () => showAutomationLog(run.id));
    }
    automationRunsJSON = runsJSON;
  }
}
async function automationRequest(request = { action: 'snapshot' }) {
  const refreshing = request.action === 'snapshot';
  if (refreshing && (automationRefreshing || automationBusy)) return;
  if (!refreshing && automationBusy) throw new Error('正在处理操作，请稍后重试');
  if (refreshing) automationRefreshing = true;
  else { automationBusy = true; automationRevision++; for (const id of ['a-save', 'a-schedule', 'a-run-all']) $(id).disabled = true; }
  const revision = automationRevision;
  try {
    const state = await api.automation(request);
    if (refreshing && (revision !== automationRevision || automationBusy)) return;
    automationRender(state);
    if (!refreshing) set('a-notice', '操作完成。任务按已保存的条件执行，可在下方查看运行记录。');
  } catch (error) { if (!refreshing || (revision === automationRevision && !automationBusy)) throw error; }
  finally {
    if (refreshing) automationRefreshing = false;
    else { automationBusy = false; for (const id of ['a-save', 'a-schedule', 'a-run-all']) $(id).disabled = false; }
  }
}
$('a-type').replaceChildren(...[...$('type').options].map(option => option.cloneNode(true)));
$('a-period').replaceChildren(...Object.entries(automationPeriods).map(([value, label]) => { const option = document.createElement('option'); option.value = value; option.textContent = label; return option; }));
automationFill();
$('a-period').onchange = () => { $('a-fixed').hidden = $('a-period').value !== 'custom'; };
$('a-new').onclick = () => automationFill();
$('a-refresh').onclick = guarded(() => automationRequest());
$('a-schedule').onclick = guarded(() => automationRequest({ action: 'schedule', enabled: !automationState?.enabled }));
$('a-run-all').onclick = guarded(() => automationRequest({ action: 'run' }));
$('a-form').onsubmit = event => {
  event.preventDefault();
  const task = Object.fromEntries(['name', 'group', 'type', 'value', 'match', 'country', 'shop', 'period', 'from', 'to', 'time', 'source', 'currency'].map(key => [key, $(`a-${key}`).value]));
  task.currency = task.currency.trim().toUpperCase();
  task.id = automationId || crypto.randomUUID();
  task.enabled = $('a-enabled').checked;
  task.days = [...$('a-form').querySelectorAll('[name=weekday]:checked')].map(node => Number(node.value));
  guarded(async () => {
    await automationRequest({ action: 'save-task', task });
    // Keep editing the saved task, including a newly assigned ID.
    const saved = automationState.tasks.find(t => t.id === task.id);
    if (saved) { automationFill(saved); selectedTaskId = saved.id; taskInspector(); }
  })();
};
$('a-use-current').onclick = () => {
  for (const key of ['type', 'value', 'match', 'country', 'shop', 'from', 'to', 'source', 'currency']) $(`a-${key}`).value = $(key).value;
  if ($('from').value && $('to').value) { $('a-period').value = 'custom'; $('a-fixed').hidden = false; }
};
document.querySelector('[data-page=automation]').addEventListener('click', guarded(() => automationRequest()));
setInterval(() => { if (!$('automation').hidden && !automationBusy) guarded(() => automationRequest())(); }, 4000);
