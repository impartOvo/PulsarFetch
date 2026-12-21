using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;

namespace ProductDiagnosis
{
    internal sealed partial class NativeWindow
    {
        private bool inspectionRunning, inspectionLoading, applyingInspection;
        private DispatcherTimer inspectionTimer;
        private object inspectionScheduleState;
        private static readonly string[] InspectionKeys = { "scope", "sales", "ads", "stock", "summary" };
        private static readonly string[] InspectionNames = { "确认范围", "销售与流量", "广告活动", "FBA 库存", "巡检汇总" };
        private static readonly Dictionary<string, string> InspectionStatuses = new Dictionary<string, string> {
            { "pending", "待执行" }, { "running", "执行中" }, { "ok", "完成" }, { "empty", "空表" },
            { "denied", "无权限" }, { "unreadable", "未读出" }, { "skipped", "已关闭" }, { "partial", "有缺口" }
        };
        private static string InspectStatus(string status) { string label; return InspectionStatuses.TryGetValue(status, out label) ? label : "—"; }

        private void InitializeInspection()
        {
            Get<ComboBox>("InspectCountry").ItemsSource = CountryOptions();
            foreach (string name in new[] { "InspectSource", "InspectType", "InspectPeriod" }) Get<ComboBox>(name).SelectedIndex = 0;
            Get<CheckBox>("InspectDay1").IsChecked = true;
            inspectionTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(5) };
            inspectionTimer.Tick += delegate { if (inspectionRunning && CanRefreshVisibleWindow && Get<UIElement>("InspectionPage").IsVisible) RefreshInspection(); };
        }
        private void WireInspection()
        {
            Get<RadioButton>("NavInspection").Checked += delegate { ShowPage("inspection"); if (Window.IsLoaded) RefreshInspection(); };
            Window.Loaded += delegate { if (initialPage == "inspection") RefreshInspection(); };
            Get<ComboBox>("InspectPreset").SelectionChanged += delegate {
                var selected = Get<ComboBox>("InspectPreset").SelectedItem as InspectionChoice;
                if (!applyingInspection) {
                    if (selected != null) FillInspection(selected);
                    RenderInspectionSchedule(true);
                }
            };
            Get<ComboBox>("InspectPeriod").SelectionChanged += delegate {
                Get<UIElement>("InspectDates").Visibility = InspectChoiceValue("InspectPeriod") == "custom" ? Visibility.Visible : Visibility.Collapsed;
            };
            Get<ComboBox>("InspectHistory").SelectionChanged += delegate { if (!applyingInspection) RenderInspection(); };
            Get<ComboBox>("InspectRetryStep").SelectionChanged += delegate {
                Get<Button>("InspectRetry").IsEnabled = !inspectionRunning && Get<ComboBox>("InspectRetryStep").SelectedItem != null;
            };
            Click("InspectSave", () => InspectAction("save-preset"));
            Click("InspectRun", () => InspectAction("run"));
            Click("InspectRetry", () => InspectAction("retry"));
            Click("InspectScheduleSave", () => InspectAction("save-schedule"));
            Click("InspectScheduleRemove", () => InspectAction("remove-schedule"));
            Click("InspectHandoff", () => {
                var row = Get<ComboBox>("InspectHistory").SelectedItem as InspectionChoice;
                string text = row == null ? "" : ReportData.TextAt(row.Raw, "handoff", "text");
                if (text.Length > 0) { Clipboard.SetText(text); SetText("InspectNotice", "已复制异常交接。"); }
            });
            Click("InspectCopy", () => {
                var summary = Get<TextBox>("InspectSummary").Text;
                if (summary.Length > 0) { Clipboard.SetText(summary); SetText("InspectNotice", "已复制巡检摘要。"); }
            });
            Click("InspectOpen", () => {
                var row = Get<ComboBox>("InspectHistory").SelectedItem as InspectionChoice;
                Guid id;
                if (row == null || !Guid.TryParseExact(row.Id, "D", out id)) return;
                var folder = Path.Combine(automationDataRoot, ".private", "inspection", "runs", id.ToString("D"));
                if (Directory.Exists(folder)) ShellOpen(folder);
            });
        }
        private string InspectChoiceValue(string name)
        {
            var item = Get<ComboBox>(name).SelectedItem as ComboBoxItem;
            return item == null ? "" : Convert.ToString(item.Tag, CultureInfo.InvariantCulture);
        }
        private void SelectInspectChoice(string name, string value)
        {
            var box = Get<ComboBox>(name);
            box.SelectedItem = box.Items.OfType<ComboBoxItem>().FirstOrDefault(item => (string)item.Tag == value);
        }
        private void FillInspection(InspectionChoice choice)
        {
            var preset = ReportData.Value(choice.Raw, "preset");
            Get<TextBox>("InspectPresetName").Text = choice.Display;
            Get<ComboBox>("InspectCountry").Text = ReportData.TextAt(preset, "country");
            Get<TextBox>("InspectShop").Text = ReportData.TextAt(preset, "shop");
            Get<TextBox>("InspectProduct").Text = ReportData.TextAt(preset, "value");
            SelectInspectChoice("InspectSource", ReportData.TextAt(preset, "source"));
            SelectInspectChoice("InspectType", ReportData.TextAt(preset, "type"));
            SelectInspectChoice("InspectPeriod", ReportData.TextAt(preset, "period"));
            foreach (var field in new[] { "From", "To" }) {
                DateTime date;
                Get<DatePicker>("Inspect" + field).SelectedDate = DateTime.TryParseExact(ReportData.TextAt(preset, field.ToLowerInvariant()),
                    "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out date) ? (DateTime?)date : null;
            }
            Get<CheckBox>("InspectAds").IsChecked = ReportData.Value(preset, "ads") is bool && (bool)ReportData.Value(preset, "ads");
            Get<CheckBox>("InspectStock").IsChecked = ReportData.Value(preset, "stock") is bool && (bool)ReportData.Value(preset, "stock");
        }
        private async void RefreshInspection(string runId = null, string presetId = null, bool fillPreset = false)
        {
            if (inspectionLoading || SessionIsEnding) return;
            inspectionLoading = true;
            try {
                object state = await Task.Run(() => FeatureCall("inspection", new { action = "snapshot" }));
                inspectionScheduleState = state;
                var presets = ReportData.Items(ReportData.Value(state, "presets")).Select(row => new InspectionChoice(row, ReportData.TextAt(row, "name"))).ToList();
                var runs = ReportData.Items(ReportData.Value(state, "runs")).Select(row => new InspectionChoice(row,
                    AutomationTime(ReportData.TextAt(row, "createdAt")) + " · " + ReportData.TextAt(row, "preset", "country") + " · " +
                    ReportData.TextAt(row, "preset", "shop") + " · " + InspectStatus(ReportData.TextAt(row, "status")))).ToList();
                applyingInspection = true;
                try {
                    SelectInspectionRow("InspectPreset", presets, presetId, false);
                    SelectInspectionRow("InspectHistory", runs, runId, true);
                } finally { applyingInspection = false; }
                var selected = Get<ComboBox>("InspectPreset").SelectedItem as InspectionChoice;
                if (fillPreset && selected != null) FillInspection(selected);
                RenderInspectionSchedule(presetId != null);
                RenderInspection();
            } catch (Exception error) { SetText("InspectNotice", error.Message); }
            finally { inspectionLoading = false; }
        }
        private async void OpenInspection(string runId = null, string presetId = null)
        {
            ShowPage("inspection");
            while (inspectionLoading) await Task.Delay(30);
            RefreshInspection(runId, presetId, presetId != null);
        }
        private void RenderInspectionSchedule(bool fill)
        {
            var selected = Get<ComboBox>("InspectPreset").SelectedItem as InspectionChoice;
            var schedule = ReportData.Items(ReportData.Value(inspectionScheduleState, "schedules"))
                .FirstOrDefault(value => selected != null && ReportData.TextAt(value, "id") == selected.Id);
            if (fill) {
                string time = schedule == null ? "09:00" : ReportData.TextAt(schedule, "time");
                var days = schedule == null ? new[] { 1 } : ReportData.Items(ReportData.Value(schedule, "days")).Select(day => Convert.ToInt32(day)).ToArray();
                Get<TextBox>("InspectScheduleTime").Text = time;
                for (int day = 0; day < 7; day++) Get<CheckBox>("InspectDay" + day).IsChecked = days.Contains(day);
            }
            Get<Button>("InspectScheduleSave").IsEnabled = selected != null;
            Get<Button>("InspectScheduleRemove").IsEnabled = schedule != null;
            string next = ReportData.TextAt(schedule, "nextAt");
            SetText("InspectScheduleNotice", selected == null ? "选择已保存的巡检预设。" :
                schedule == null ? "整轮计划使用已保存预设中的范围。" :
                next.Length > 0 ? "下次运行 " + AutomationTime(next) :
                "计划已保存。可在「采集自动化」检查整轮计划与定时总开关。");
        }
        private void SelectInspectionRow(string name, List<InspectionChoice> items, string selected, bool first)
        {
            var box = Get<ComboBox>(name);
            var current = box.SelectedItem as InspectionChoice;
            selected = selected ?? (current == null ? null : current.Id);
            box.ItemsSource = items;
            box.SelectedItem = items.FirstOrDefault(row => row.Id == selected) ?? (first ? items.FirstOrDefault() : null);
        }
        private void RenderInspection()
        {
            var row = Get<ComboBox>("InspectHistory").SelectedItem as InspectionChoice;
            Get<UIElement>("InspectRunDetails").Visibility = row == null ? Visibility.Collapsed : Visibility.Visible;
            Get<UIElement>("InspectEmpty").Visibility = row == null ? Visibility.Visible : Visibility.Collapsed;
            var steps = row == null ? null : ReportData.Value(row.Raw, "steps");
            var stages = InspectionKeys.Select((key, i) => new {
                Name = InspectionNames[i], Status = ReportData.TextAt(steps, key, "status"),
                Note = ReportData.TextAt(steps, key, "message"), Key = key }).ToList();
            Get<DataGrid>("InspectStages").ItemsSource = steps == null ? null : stages.Select(s => new { s.Name, Status = InspectStatus(s.Status), s.Note }).ToList();
            var oldRetry = Get<ComboBox>("InspectRetryStep").SelectedItem as InspectionChoice;
            var previousRetry = oldRetry == null ? null : oldRetry.Id;
            var retries = steps == null || ReportData.TextAt(row.Raw, "status") == "running" ? new List<InspectionChoice>() :
                stages.Where(s => s.Key != "scope" && s.Key != "summary" && (s.Status == "empty" || s.Status == "denied" || s.Status == "unreadable"))
                    .Select(s => new InspectionChoice(s.Key, s.Name)).ToList();
            if (retries.Count > 0) retries.Insert(0, new InspectionChoice("", "所有未完成分支"));
            var retryBox = Get<ComboBox>("InspectRetryStep");
            retryBox.ItemsSource = retries; retryBox.SelectedItem = retries.FirstOrDefault(x => x.Id == previousRetry) ?? retries.FirstOrDefault();
            Get<Button>("InspectRetry").IsEnabled = !inspectionRunning && retries.Count > 0;
            string summary = row == null ? "" : ReportData.TextAt(row.Raw, "summary");
            Get<TextBox>("InspectSummary").Text = summary;
            Get<Button>("InspectCopy").IsEnabled = summary.Length > 0;
            Get<Button>("InspectOpen").IsEnabled = row != null;
            int issueCount = row == null ? 0 : ReportData.Items(ReportData.Value(row.Raw, "handoff", "issues")).Count();
            Get<Button>("InspectHandoff").Visibility = issueCount == 0 ? Visibility.Collapsed : Visibility.Visible;
            Get<UIElement>("InspectHandoffNotice").Visibility = issueCount == 0 ? Visibility.Collapsed : Visibility.Visible;
            SetText("InspectHandoffNotice", issueCount > 0 ? "有 " + issueCount + " 项可交给 AI 核查。" : "");
        }
        private async void InspectAction(string action)
        {
            if (inspectionRunning || SessionIsEnding) return;
            var selected = Get<ComboBox>("InspectHistory").SelectedItem as InspectionChoice;
            var selectedPreset = Get<ComboBox>("InspectPreset").SelectedItem as InspectionChoice;
            var retryStep = Get<ComboBox>("InspectRetryStep").SelectedItem as InspectionChoice;
            bool scheduleAction = action == "save-schedule" || action == "remove-schedule";
            if (action == "retry" && (selected == null || retryStep == null)) return;
            if (scheduleAction && selectedPreset == null) return;
            var preset = new {
                country = Get<ComboBox>("InspectCountry").Text.Trim(), shop = Text("InspectShop"), value = Text("InspectProduct"),
                type = InspectChoiceValue("InspectType"), source = InspectChoiceValue("InspectSource"), period = InspectChoiceValue("InspectPeriod"),
                from = DateString("InspectFrom"), to = DateString("InspectTo"),
                ads = Get<CheckBox>("InspectAds").IsChecked == true, stock = Get<CheckBox>("InspectStock").IsChecked == true
            };
            var request = new { action, preset, name = Text("InspectPresetName"),
                id = scheduleAction ? selectedPreset.Id : selected == null ? null : selected.Id, step = retryStep == null ? null : retryStep.Id,
                time = Text("InspectScheduleTime"), days = Enumerable.Range(0, 7).Where(day => Get<CheckBox>("InspectDay" + day).IsChecked == true).ToArray() };
            inspectionRunning = true;
            Get<FrameworkElement>("InspectForm").IsEnabled = false; Get<Button>("InspectRetry").IsEnabled = false;
            SetText("InspectNotice", scheduleAction ? "正在更新整轮计划…" : action == "save-preset" ? "正在保存预设…" : "巡检正在运行，可查看分支状态。");
            inspectionTimer.Start();
            string id = null;
            try {
                object result = await Task.Run(() => {
                    EnsureSessionActive();
                    return MonitoringRunner.Call(root, automationDataRoot, new { module = "inspection", request }, 720000);
                });
                id = ReportData.TextAt(result, "id");
                SetText("InspectNotice", scheduleAction ? (action == "remove-schedule" ? "整轮计划已移除。" : "整轮计划已保存。") :
                    action == "save-preset" ? "预设已保存。" : "巡检" + InspectStatus(ReportData.TextAt(result, "status")) + "。");
            } catch (Exception error) { SetText("InspectNotice", error.Message); }
            finally {
                inspectionTimer.Stop(); inspectionRunning = false;
                Get<FrameworkElement>("InspectForm").IsEnabled = true;
            }
            while (inspectionLoading) await Task.Delay(30);
            bool presetAction = action == "save-preset" || scheduleAction;
            RefreshInspection(presetAction ? null : id, presetAction ? id : null);
        }
        private sealed class InspectionChoice
        {
            public string Id { get; private set; }
            public string Display { get; private set; }
            public object Raw { get; private set; }
            public InspectionChoice(object raw, string display) : this(ReportData.TextAt(raw, "id"), display) { Raw = raw; }
            public InspectionChoice(string id, string display) { Id = id; Display = display; }
        }
    }
}
