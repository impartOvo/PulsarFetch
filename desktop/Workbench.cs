using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows;
using System.Windows.Controls;

namespace ProductDiagnosis
{
    internal sealed partial class NativeWindow
    {
        internal const int MaxPreviewBytes = 256 * 1024;
        private bool updatingDates;
        private List<AutomationTaskRow> workbenchTasks = new List<AutomationTaskRow>();

        private void InitializeWorkbench()
        {
            Get<ComboBox>("CollectPeriodBox").ItemsSource = automationPeriods;
            Get<ComboBox>("CollectPeriodBox").SelectedValue = "prev30";
            SetText("AutoTimezoneText", "本机时区 · " + TimeZoneInfo.Local.DisplayName);
            UpdateQueryPreview();
        }

        private void WireWorkbenchEvents()
        {
            foreach (string name in new[] { "SourceBox", "CurrencyBox", "TypeBox", "MatchBox", "CountryBox" })
                Get<ComboBox>(name).SelectionChanged += delegate { Window.Dispatcher.BeginInvoke(new Action(UpdateQueryPreview)); };
            foreach (string name in new[] { "ValueBox" }) Get<TextBox>(name).TextChanged += delegate { UpdateQueryPreview(); };
            foreach (string name in new[] { "CountryBox", "CurrencyBox", "ShopBox" })
                Get<ComboBox>(name).AddHandler(TextBox.TextChangedEvent, new TextChangedEventHandler(delegate { UpdateQueryPreview(); }));
            Get<ComboBox>("CollectPeriodBox").SelectionChanged += delegate { if (!updatingDates) ApplyCollectPeriod(); };
            foreach (string name in new[] { "FromPicker", "ToPicker" }) Get<DatePicker>(name).SelectedDateChanged += delegate {
                if (!updatingDates) { Get<ComboBox>("CollectPeriodBox").SelectedValue = "custom"; UpdateQueryPreview(); }
            };
            Click("CollectScheduleButton", () => {
                ShowPage("automation"); NewAutomationTask();
                Get<Button>("AutoUseCurrentButton").RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
                string period = Get<ComboBox>("CollectPeriodBox").SelectedValue as string;
                if (period != null) Get<ComboBox>("AutoPeriodBox").SelectedValue = period;
                string product = Get<TextBox>("ValueBox").Text.Trim();
                Get<TextBox>("AutoNameBox").Text = product.Length > 0 ? product : "全店商品";
                RevealAutomationEditor();
            });
            Click("BrowserCollectButton", () => { Get<ComboBox>("SourceBox").SelectedIndex = 0; ShowPage("collect"); });
            Click("AutoEditButton", () => {
                var row = SelectedAutomationTask(); if (row == null) return;
                if (ReportData.Value(row.Raw, "inspection") != null) { OpenInspection(presetId: row.Id); return; }
                FillAutomationTask(row.Raw); RevealAutomationEditor();
            });
            Click("AutoCloseEditorButton", () => Get<UIElement>("AutoEditorCard").Visibility = Visibility.Collapsed);
            Click("AutoDetailResultButton", () => {
                var task = SelectedAutomationTask(); if (task == null) return;
                string inspectionId = ReportData.TextAt(task.Raw, "latest", "inspectionId");
                if (inspectionId.Length > 0) { OpenInspection(inspectionId); return; }
                string name = ReportData.TextAt(task.Raw, "latest", "resultName");
                if (ReportData.TextAt(task.Raw, "latest", "status") != "ok" || name.Length == 0 || Path.GetFileName(name) != name) return;
                OpenCollection(Path.Combine(resultsDirectory, name), true); ShowPage("results");
            });
            Click("AutoDetailLogButton", () => { var task = SelectedAutomationTask(); if (task != null) OpenAutomationLog(ReportData.TextAt(task.Raw, "latest", "id")); });
            foreach (string name in new[] { "AutoFilterAll", "AutoFilterEnabled", "AutoFilterPaused" }) Get<RadioButton>(name).Checked += delegate { RenderTaskFilter(); };
            Get<RadioButton>("ResultRecordsTab").Checked += delegate { ShowResultTab("records"); };
            Get<RadioButton>("ResultInfoTab").Checked += delegate { ShowResultTab("info"); };
            Get<RadioButton>("ResultJsonTab").Checked += delegate { ShowResultTab("json"); };
            Click("OpenFullJsonButton", () => { if (current != null && File.Exists(current.DataPath)) ShellOpen(current.DataPath); });
        }

        private void RevealAutomationEditor()
        {
            Get<UIElement>("AutoEditorCard").Visibility = Visibility.Visible;
            Get<FrameworkElement>("AutoEditorCard").BringIntoView();
            Get<TextBox>("AutoNameBox").Focus();
        }

        private void ApplyCollectPeriod()
        {
            // WPF can raise SelectionChanged before SelectedValue has caught up.
            var selected = Get<ComboBox>("CollectPeriodBox").SelectedItem as KeyValuePair<string, string>?;
            if (!selected.HasValue) return;
            string key = selected.Value.Key;
            updatingDates = true;
            try {
                if (key != "custom") {
                    DateTime today = DateTime.Today, from = today, to = today;
                    DateTime monday = today.AddDays(-(((int)today.DayOfWeek + 6) % 7));
                    DateTime month = new DateTime(today.Year, today.Month, 1);
                    switch (key) {
                        case "yesterday": from = to = today.AddDays(-1); break;
                        case "recent7": from = today.AddDays(-6); break;
                        case "prev7": from = today.AddDays(-7); to = today.AddDays(-1); break;
                        case "recent30": from = today.AddDays(-29); break;
                        case "prev30": from = today.AddDays(-30); to = today.AddDays(-1); break;
                        case "thisWeek": from = monday; break;
                        case "lastWeek": from = monday.AddDays(-7); to = monday.AddDays(-1); break;
                        case "thisMonth": from = month; break;
                        case "lastMonth": from = month.AddMonths(-1); to = month.AddDays(-1); break;
                    }
                    Get<DatePicker>("FromPicker").SelectedDate = from;
                    Get<DatePicker>("ToPicker").SelectedDate = to;
                }
            } finally { updatingDates = false; }
            Get<ContentControl>("CollectDateHelp").Content = key == "custom"
                ? "使用固定日期；定时任务会保留这个区间。"
                : (key == "prev7" || key == "prev30"
                    ? "截至昨天，不包含今天。定时任务每次自动更新日期。"
                    : "日期按本机时区计算；定时任务每次自动更新日期。");
            UpdateQueryPreview();
        }

        private void UpdateQueryPreview()
        {
            string country = Get<ComboBox>("CountryBox").Text;
            string shop = Get<ComboBox>("ShopBox").Text.Trim();
            string product = Get<TextBox>("ValueBox").Text.Trim();
            SetText("QueryPreviewText", "商品  " + (product.Length > 0 ? product : shop.Length > 0 ? "全部商品" : "全部商品（请选店铺）") +
                "\n国家  " + (country.Length > 0 ? country : "全部国家") + "\n店铺  " + (shop.Length > 0 ? shop : "全部店铺") +
                "\n日期  " + DateString("FromPicker") + "\n       — " + DateString("ToPicker") +
                "\n通道  " + (SourceValue("SourceBox") == "mcp" ? "MCP" : "浏览器") + "\n输出  JSON");
            Get<ComboBox>("CurrencyBox").IsEnabled = SourceValue("SourceBox") == "mcp" && collector == null;
        }

        private void RenderTaskFilter()
        {
            var selected = SelectedAutomationTask();
            string id = selected == null ? automationEditId : selected.Id;
            string group = Get<ComboBox>("AutoGroupFilter").SelectedItem as string;
            var rows = workbenchTasks.Where(t => string.IsNullOrEmpty(group) || group == "全部任务组" || ReportData.TextAt(t.Raw, "group") == group).Where(t => Get<RadioButton>("AutoFilterAll").IsChecked == true ||
                (Get<RadioButton>("AutoFilterEnabled").IsChecked == true ? t.Enabled == "启用" : t.Enabled == "停用")).ToList();
            bool previous = automationUpdating; automationUpdating = true;
            try {
                Get<DataGrid>("AutoTasksGrid").ItemsSource = rows;
                Get<DataGrid>("AutoTasksGrid").SelectedItem = rows.FirstOrDefault(t => t.Id == id) ?? rows.FirstOrDefault();
            } finally { automationUpdating = previous; }
            SetText("AutoTaskCountText", rows.Count + " / " + workbenchTasks.Count + " 项任务 · 点击查看详情");
            UpdateTaskInspector();
        }

        private void UpdateTaskInspector()
        {
            var row = SelectedAutomationTask();
            Get<Button>("AutoDetailResultButton").IsEnabled = row != null && (ReportData.TextAt(row.Raw, "latest", "status") == "ok" ||
                ReportData.TextAt(row.Raw, "latest", "inspectionId").Length > 0);
            Get<Button>("AutoEditButton").IsEnabled = row != null;
            Get<Button>("AutoDetailLogButton").IsEnabled = row != null && ReportData.TextAt(row.Raw, "latest", "id").Length > 0;
            if (row == null) {
                SetText("AutoDetailName", "暂无所选任务"); SetText("AutoDetailState", "选择任务查看详情");
                foreach (string name in new[] { "AutoDetailScope", "AutoDetailMetadata", "AutoDetailRun", "AutoDetailError" }) SetText(name, "");
                return;
            }
            object task = row.Raw, run = ReportData.Value(task, "latest");
            string state = ReportData.TextAt(run, "status");
            SetText("AutoDetailName", row.Name);
            SetText("AutoDetailScope", ReportData.TextAt(task, "type") + " · " + ReportData.ProductFilterLabel(ReportData.TextAt(task, "value")) + "\n" + row.CompactScope);
            SetText("AutoDetailState", row.Enabled == "停用" ? "任务已停用 · 最近" + row.Last : row.Last);
            Get<TextBlock>("AutoDetailState").Foreground = ThemeManager.Brush(state == "error" ? "DangerBrush" : state == "ok" ? "SuccessBrush" : "AccentBrush");
            DateTimeOffset start, finish;
            string duration = DateTimeOffset.TryParse(ReportData.TextAt(run, "startedAt"), out start) && DateTimeOffset.TryParse(ReportData.TextAt(run, "finishedAt"), out finish) ?
                (finish - start).TotalSeconds.ToString("0.0", CultureInfo.InvariantCulture) + " 秒" : (state == "running" || state == "starting" ? "进行中" : "—");
            string next = row.Enabled == "停用" ? "任务已停用" : !scheduleEnabled ? "定时已暂停" : row.Next;
            SetText("AutoDetailMetadata", "数据日期  " + row.Period + "\n采集通道  " + row.Source + "\n最近耗时  " + duration + "\n下次运行  " + next);
            string dates = ReportData.TextAt(run, "dates", "from");
            SetText("AutoDetailRun", run == null ? "尚无运行记录。" : "开始  " + AutomationTime(ReportData.TextAt(run, "createdAt")) +
                (dates.Length > 0 ? "\n数据  " + dates + " — " + ReportData.TextAt(run, "dates", "to") : "") +
                "\n" + (state == "ok" ? "采集完成，结果已保存。" : state == "error" ? "采集失败，请查看下方原因。" : "后台采集中，可查看最近日志。"));
            SetText("AutoDetailError", ReportData.TextAt(run, "error"));
        }

        internal static string FormatByteSize(long bytes)
        {
            if (bytes < 1024) return bytes.ToString(CultureInfo.InvariantCulture) + " B";
            if (bytes < 1024 * 1024) return (bytes / 1024.0).ToString("0.0", CultureInfo.InvariantCulture) + " KiB";
            return (bytes / (1024.0 * 1024.0)).ToString("0.00", CultureInfo.InvariantCulture) + " MiB";
        }

        internal static int FindUtf8SafeEnd(byte[] buffer, int start, int end)
        {
            if (end <= start) return start;
            if ((buffer[end - 1] & 0x80) == 0) return end;
            int lead = end - 1;
            while (lead >= start && (end - 1 - lead) < 4 && (buffer[lead] & 0xC0) == 0x80) lead--;
            if (lead < start) return start;
            byte head = buffer[lead];
            if ((head & 0xC0) == 0x80) return lead;
            int expected = (head & 0xE0) == 0xC0 ? 2 : (head & 0xF0) == 0xE0 ? 3 : (head & 0xF8) == 0xF0 ? 4 : 0;
            if (expected == 0) return lead;
            int available = end - lead;
            if (available < expected) return lead;
            return available == expected ? end : lead + expected;
        }

        internal static int FindUtf8SafeStart(byte[] buffer, int start, int end)
        {
            int index = start;
            while (index < end && (buffer[index] & 0xC0) == 0x80) index++;
            return index;
        }

        internal static string ReadUtf8HeadPreview(string path, int maxBytes, out long totalBytes, out bool truncated)
        {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                totalBytes = stream.Length;
                byte[] buffer = new byte[maxBytes + 1];
                int read = 0;
                while (read < buffer.Length)
                {
                    int chunk = stream.Read(buffer, read, buffer.Length - read);
                    if (chunk <= 0) break;
                    read += chunk;
                }
                int start = (read >= 3 && buffer[0] == 0xEF && buffer[1] == 0xBB && buffer[2] == 0xBF) ? 3 : 0;
                truncated = read > maxBytes || totalBytes > maxBytes;
                int limit = truncated ? Math.Min(read, maxBytes) : read;
                int safeEnd = truncated ? FindUtf8SafeEnd(buffer, start, limit) : limit;
                return new UTF8Encoding(false, false).GetString(buffer, start, Math.Max(0, safeEnd - start));
            }
        }

        internal static string ReadUtf8TailPreview(string path, int maxBytes, out long totalBytes, out bool truncated)
        {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                totalBytes = stream.Length;
                if (totalBytes <= maxBytes)
                {
                    truncated = false;
                    int length = (int)totalBytes;
                    byte[] all = new byte[length];
                    int read = 0;
                    while (read < length)
                    {
                        int chunk = stream.Read(all, read, length - read);
                        if (chunk <= 0) break;
                        read += chunk;
                    }
                    int start = (read >= 3 && all[0] == 0xEF && all[1] == 0xBB && all[2] == 0xBF) ? 3 : 0;
                    return new UTF8Encoding(false, false).GetString(all, start, Math.Max(0, read - start));
                }
                truncated = true;
                stream.Seek(totalBytes - maxBytes, SeekOrigin.Begin);
                byte[] buffer = new byte[maxBytes];
                int count = 0;
                while (count < maxBytes)
                {
                    int chunk = stream.Read(buffer, count, maxBytes - count);
                    if (chunk <= 0) break;
                    count += chunk;
                }
                int safeStart = FindUtf8SafeStart(buffer, 0, count);
                return new UTF8Encoding(false, false).GetString(buffer, safeStart, Math.Max(0, count - safeStart));
            }
        }

        private void OpenAutomationLog(string id)
        {
            if (id.Length == 0 || Path.GetFileName(id) != id) return;
            string file = Path.Combine(automationDataRoot, ".private", "automation", "logs", id + ".log");
            if (!File.Exists(file))
            {
                Get<TextBox>("LogBox").Text = "这次运行尚无日志。";
            }
            else
            {
                long totalBytes; bool truncated;
                string preview = ReadUtf8TailPreview(file, MaxPreviewBytes, out totalBytes, out truncated);
                Get<TextBox>("LogBox").Text = truncated
                    ? "[日志较长，界面仅展示末尾 256 KiB（完整文件 " + FormatByteSize(totalBytes) + "），原日志文件已完整保留：" + file + "]" + Environment.NewLine + preview
                    : preview;
            }
            ShowPage("logs");
        }

        private void ShowResultTab(string tab)
        {
            Get<UIElement>("ResultScroll").Visibility = tab == "records" && current != null && current.Rows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
            Get<UIElement>("EmptyResults").Visibility = tab == "records" && (current == null || current.Rows.Count == 0) ? Visibility.Visible : Visibility.Collapsed;
            Get<UIElement>("ResultInfoBox").Visibility = tab == "info" ? Visibility.Visible : Visibility.Collapsed;
            Get<UIElement>("ResultJsonBox").Visibility = tab == "json" ? Visibility.Visible : Visibility.Collapsed;
            bool hasFile = current != null && !string.IsNullOrEmpty(current.DataPath) && File.Exists(current.DataPath);
            Get<UIElement>("ResultJsonBar").Visibility = tab == "json" && current != null ? Visibility.Visible : Visibility.Collapsed;
            Get<Button>("OpenFullJsonButton").IsEnabled = hasFile;
            if (tab == "json")
            {
                if (current == null)
                {
                    SetText("ResultJsonNotice", "");
                    Get<TextBox>("ResultJsonBox").Text = "还没有采集结果。";
                }
                else
                {
                    long totalBytes; bool truncated;
                    string preview = ReadUtf8HeadPreview(current.DataPath, MaxPreviewBytes, out totalBytes, out truncated);
                    if (truncated)
                    {
                        string notice = "已截取前 256 KiB 预览（完整文件 " + FormatByteSize(totalBytes) + "）";
                        SetText("ResultJsonNotice", notice);
                        Get<TextBox>("ResultJsonBox").Text = preview + Environment.NewLine + Environment.NewLine +
                            "// [预览已截断：" + notice + "，请点击右上角“打开完整 JSON”查看原文件]";
                    }
                    else
                    {
                        SetText("ResultJsonNotice", "");
                        Get<TextBox>("ResultJsonBox").Text = preview;
                    }
                }
            }
        }

        private void UpdateResultInformation()
        {
            object summary = current.Summary;
            string currency = ReportData.TextAt(summary, "input", "currency");
            if (currency.Length == 0 && current.Rows.Count > 0) currency = ReportData.TextAt(current.Rows[0].Raw, "currency_code");
            Get<TextBox>("ResultInfoBox").Text = "查询条件  " + ReportData.TextAt(summary, "input", "type") + " / " + ReportData.TextAt(summary, "input", "value") +
                "\n\n国家 / 店铺  " + ReportData.TextAt(summary, "input", "country") + " / " + ReportData.TextAt(summary, "input", "shop") +
                "\n\n数据日期  " + string.Join(" — ", ReportData.Items(ReportData.Value(summary, "dates")).Select(ReportData.Text)) +
                "\n\n采集时间  " + AutomationTime(ReportData.TextAt(summary, "fetchedAt")) +
                "\n\n采集通道  " + (ReportData.TextAt(summary, "method") == "mcp" ? "MCP" : "浏览器") + "\n\n统计币种  " + (currency.Length > 0 ? currency : "见记录字段") +
                "\n\n商品记录  " + current.Rows.Count + "\n\n结果文件  " + current.SummaryPath + "\n\n数据文件  " + current.DataPath;
            Get<TextBox>("ResultJsonBox").Clear();
            SetText("ResultJsonNotice", "");
            Get<RadioButton>("ResultRecordsTab").IsChecked = true; ShowResultTab("records");
        }
    }
}
