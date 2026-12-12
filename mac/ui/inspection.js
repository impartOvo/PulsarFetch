'use strict';

const inspectSteps = { scope: '确认范围', sales: '销售与流量', ads: '广告活动', stock: 'FBA 库存', summary: '巡检汇总' };
const inspectStatuses = { pending: '待执行', running: '执行中', ok: '完成', empty: '空表', denied: '无权限', unreadable: '未读出', skipped: '已关闭', partial: '有缺口' };
const inspectFields = { country: 'country', shop: 'shop', type: 'type', value: 'product', period: 'period', source: 'source', from: 'from', to: 'to' };
let inspectionState = { presets: [], runs: [] }, inspectBusy = false, inspectLoading = false;
const inspectCall = request => api.feature({ module: 'inspection', request });
const inspectField = id => $(`inspect-${id}`);
const inspectDays = () => [...inspectField('days').querySelectorAll('input')];
titles.inspection = ['店铺巡检', '比较两期表现，汇总广告与库存。'];

function inspectDates() {
  const custom = inspectField('period').value === 'custom';
  inspectField('dates').hidden = !custom;
  for (const date of ['from', 'to']) inspectField(date).required = custom;
}
function inspectFill(choice) {
  if (!choice) return;
  inspectField('name').value = choice.name;
  for (const [key, field] of Object.entries(inspectFields)) inspectField(field).value = choice.preset[key] || '';
  for (const key of ['ads', 'stock']) inspectField(key).checked = choice.preset[key];
  inspectDates();
}
function inspectSelected() { return inspectionState.runs.find(run => run.id === inspectField('history').value); }
function inspectSchedule(fill) {
  const id = inspectField('preset').value, schedule = inspectionState.schedules?.find(value => value.id === id);
  if (fill) {
    inspectField('schedule-time').value = schedule?.time || '09:00';
    for (const box of inspectDays()) box.checked = (schedule?.days || [1]).includes(Number(box.value));
  }
  inspectField('schedule-save').disabled = !id;
  inspectField('schedule-remove').disabled = !schedule;
  inspectField('schedule-notice').textContent = !id ? '选择已保存的巡检预设。' : !schedule ? '整轮计划使用已保存预设中的范围。' :
    schedule.nextAt ? `下次运行 ${new Date(schedule.nextAt).toLocaleString('zh-CN')}` : '计划已保存。可在「采集任务」检查整轮计划与定时总开关。';
}
function inspectOptions(control, options, selection, emptyLabel) {
  control.replaceChildren(...(emptyLabel ? [new Option(emptyLabel, '')] : []), ...options.map(row => new Option(row.label, row.id)));
  if (options.some(row => row.id === selection)) control.value = selection;
}
function inspectRender() {
  const run = inspectSelected(), body = inspectField('stages').querySelector('tbody');
  inspectField('details').hidden = !run;
  body.replaceChildren();
  if (run) for (const [key, label] of Object.entries(inspectSteps)) {
    const row = document.createElement('tr'), step = run.steps[key];
    for (const value of [label, inspectStatuses[step.status], step.message || '']) {
      const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
    }
    body.append(row);
  }
  const retry = inspectField('retry-step');
  const choices = !run || run.status === 'running' ? [] : ['sales', 'ads', 'stock']
    .filter(id => ['empty', 'denied', 'unreadable'].includes(run.steps[id].status))
    .map(id => ({ id, label: inspectSteps[id] }));
  if (choices.length) choices.unshift({ id: '', label: '所有未完成分支' });
  inspectOptions(retry, choices, retry.value);
  retry.disabled = !choices.length || inspectBusy; inspectField('retry').disabled = retry.disabled;
  inspectField('summary').value = run?.summary || '';
  const issues = run?.handoff?.issues?.length || 0;
  inspectField('handoff').hidden = inspectField('handoff-notice').hidden = !issues;
  inspectField('handoff-notice').textContent = issues ? `有 ${issues} 项可交给 AI 核查。` : '';
  inspectField('copy').disabled = !run?.summary; inspectField('open').disabled = !run;
}
async function inspectRefresh(runId, presetId, fillPreset) {
  if (inspectLoading) return;
  inspectLoading = true;
  try {
    inspectionState = await inspectCall({ action: 'snapshot' });
    const preset = inspectField('preset'), history = inspectField('history');
    inspectOptions(preset, inspectionState.presets.map(row => ({ id: row.id, label: row.name })), presetId || preset.value, '选择预设');
    if (fillPreset) inspectFill(inspectionState.presets.find(row => row.id === preset.value));
    inspectOptions(history, inspectionState.runs.map(run => ({ id: run.id, label:
      `${new Date(run.createdAt).toLocaleString('zh-CN')} · ${run.preset.country} · ${run.preset.shop} · ${inspectStatuses[run.status]}`
    })), runId || history.value, inspectionState.runs.length ? undefined : '暂无巡检记录');
    inspectRender();
    inspectSchedule(Boolean(presetId));
  } catch (error) { inspectField('notice').textContent = error.message; }
  finally { inspectLoading = false; }
}
async function openInspection(runId, presetId) {
  show('inspection');
  while (inspectLoading) await new Promise(resolve => setTimeout(resolve, 30));
  await inspectRefresh(runId, presetId, Boolean(presetId));
}
async function inspectAction(action) {
  const scheduleAction = ['save-schedule', 'remove-schedule'].includes(action);
  if (inspectBusy || (!scheduleAction && action !== 'retry' && !inspectField('form').reportValidity())) return;
  const preset = Object.fromEntries(Object.entries(inspectFields).map(([key, id]) => [key, inspectField(id).value.trim()]));
  for (const key of ['ads', 'stock']) preset[key] = inspectField(key).checked;
  const request = { action, preset, id: scheduleAction ? inspectField('preset').value : inspectSelected()?.id,
    step: inspectField('retry-step').value, name: inspectField('name').value,
    time: inspectField('schedule-time').value.trim(), days: inspectDays().filter(box => box.checked).map(box => Number(box.value)) };
  inspectBusy = true; inspectField('fields').disabled = true; inspectField('retry').disabled = true;
  inspectField('notice').textContent = scheduleAction ? '正在更新整轮计划…' : action === 'save-preset' ? '正在保存预设…' : '巡检正在运行，可查看分支状态。';
  const timer = setInterval(inspectRefresh, 4000);
  let result;
  try {
    result = await inspectCall(request);
    inspectField('notice').textContent = scheduleAction ? (action === 'remove-schedule' ? '整轮计划已移除。' : '整轮计划已保存。') :
      action === 'save-preset' ? '预设已保存。' : `巡检${inspectStatuses[result.status]}。`;
  } catch (error) { inspectField('notice').textContent = error.message; }
  finally {
    clearInterval(timer); inspectBusy = false; inspectField('fields').disabled = false;
    while (inspectLoading) await new Promise(resolve => setTimeout(resolve, 30));
    const presetAction = action === 'save-preset' || scheduleAction;
    await inspectRefresh(presetAction ? null : result?.id, presetAction ? result?.id : null);
  }
}
document.querySelector('[data-page=inspection]').addEventListener('click', () => inspectRefresh());
inspectField('period').onchange = inspectDates;
inspectField('preset').onchange = () => { inspectFill(inspectionState.presets.find(row => row.id === inspectField('preset').value)); inspectSchedule(true); };
inspectField('history').onchange = inspectRender;
inspectField('form').onsubmit = event => { event.preventDefault(); inspectAction('run'); };
inspectField('save').onclick = () => inspectAction('save-preset');
inspectField('retry').onclick = () => inspectAction('retry');
inspectField('schedule-save').onclick = () => inspectAction('save-schedule');
inspectField('schedule-remove').onclick = () => inspectAction('remove-schedule');
inspectField('handoff').onclick = guarded(async () => {
  const text = inspectSelected().handoff.text;
  try {
    await navigator.clipboard.writeText(text);
    inspectField('notice').textContent = '已复制异常交接。';
  } catch {
    const summary = inspectField('summary');
    summary.value = text; summary.focus(); summary.select();
    inspectField('notice').textContent = '交接内容已选中，可按 ⌘C 复制。';
  }
});
inspectField('copy').onclick = async () => {
  const summary = inspectField('summary');
  try { await navigator.clipboard.writeText(summary.value); inspectField('notice').textContent = '已复制巡检摘要。'; }
  catch { summary.focus(); summary.select(); inspectField('notice').textContent = '摘要已选中，可按 ⌘C 复制。'; }
};
inspectField('open').onclick = guarded(() => api.openInspection(inspectSelected().id));
inspectDates();
setInterval(() => { if (!document.hidden && !$('inspection').hidden && !inspectBusy) inspectRefresh(); }, 15000);
