using System;
using System.Collections.Generic;
using System.Diagnostics;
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
        private void FillInputs(object summary)
        {
            Get<ComboBox>("SourceBox").SelectedIndex = ReportData.TextAt(summary, "method") == "mcp" ? 1 : 0;
            string currency = ReportData.TextAt(summary, "input", "currency"); Get<ComboBox>("CurrencyBox").Text = currency.Length > 0 ? currency : "自动";
            string kind = ReportData.TextAt(summary, "input", "type").Replace(" ", "");
            for (int index = 0; index < typeLabels.Length; index++)
                if (typeValues[index] == kind || typeLabels[index].Replace(" ", "") == kind) { Get<ComboBox>("TypeBox").SelectedIndex = index; break; }
            Get<TextBox>("ValueBox").Text = ReportData.TextAt(summary, "input", "value");
            string match = ReportData.TextAt(summary, "input", "match");
            Get<ComboBox>("MatchBox").SelectedIndex = match == "精确" || match == "exact" ? 1 : 0;
            string country = ReportData.TextAt(summary, "input", "country");
            Get<ComboBox>("CountryBox").Text = country.Length > 0 ? country : "全部国家";
            Get<ComboBox>("ShopBox").Text = ReportData.TextAt(summary, "input", "shop");
            string[] dates = ReportData.Items(ReportData.Value(summary, "dates")).Select(ReportData.Text).ToArray();
            if (dates.Length == 2)
            {
                Get<DatePicker>("FromPicker").SelectedDate = DateTime.ParseExact(dates[0], "yyyy-MM-dd", CultureInfo.InvariantCulture);
                Get<DatePicker>("ToPicker").SelectedDate = DateTime.ParseExact(dates[1], "yyyy-MM-dd", CultureInfo.InvariantCulture);
            }
        }

        private void OpenCollection(string path, bool fillInputs)
        {
            CollectionBundle bundle = ReportData.ReadBundle(path);
            current = bundle;
            Get<ComboBox>("ResultRowBox").ItemsSource = bundle.Rows;
            Get<UIElement>("EmptyResults").Visibility = bundle.Rows.Count > 0 ? Visibility.Collapsed : Visibility.Visible;
            Get<UIElement>("ResultScroll").Visibility = bundle.Rows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
            SetText("EmptyResultsText", bundle.Rows.Count > 0 ? "还没有采集结果" : "本次查询没有匹配的商品");
            string dates = string.Join(" — ", ReportData.Items(ReportData.Value(bundle.Summary, "dates")).Select(ReportData.Text));
            SetText("ResultDatesText", dates + "   ·   " + bundle.Rows.Count + " 条商品记录");
            string savedAt = DateTimeOffset.Parse(ReportData.TextAt(bundle.Summary, "fetchedAt"), CultureInfo.InvariantCulture).ToLocalTime().ToString("yyyy-MM-dd HH:mm");
            double? milliseconds = ReportData.Number(ReportData.Value(bundle.Summary, "elapsedMs"));
            SetText("SourceSavedText", (ReportData.TextAt(bundle.Summary, "method") == "mcp" ? "MCP 直接采集" : "浏览器采集") + "\n采集于 " + savedAt + "\n耗时 " + (milliseconds.HasValue ? (milliseconds.Value / 1000).ToString("0.0", ReportData.DisplayCulture) : "—") + " 秒");
            Get<ComboBox>("ResultRowBox").SelectedIndex = bundle.Rows.Count > 0 ? 0 : -1;
            if (fillInputs) FillInputs(bundle.Summary);
            LastResultPath = bundle.SummaryPath;
            UpdateResultInformation();
        }

        private void UpdateSelectedReport()
        {
            ReportRecord record = Get<ComboBox>("ResultRowBox").SelectedItem as ReportRecord;
            if (record == null) return;
            object row = record.Raw;
            string currency = ReportData.TextAt(row, "currency_code");
            if (currency.Length == 0) currency = ReportData.TextAt(row, "currency_icon");
            SetText("AmountLabel", "销售额" + (currency.Length > 0 ? " · " + currency : ""));
            SetText("AdAmountLabel", "广告销售额" + (currency.Length > 0 ? " · " + currency : ""));
            SetText("SalesValue", ReportData.Format(ReportData.Value(row, "volume")));
            SetText("AmountValue", ReportData.Format(ReportData.Value(row, "amount"), "N2"));
            SetText("ReturnValue", ReportData.Rate(ReportData.Value(row, "return_goods_rate")));
            SetText("ReturnCountText", "退货量 " + ReportData.Format(ReportData.Value(row, "return_goods_count")));
            SetText("AdAmountValue", ReportData.Format(ReportData.Value(row, "ad_sales_amount"), "N2"));
            SetText("SessionsValue", ReportData.Format(ReportData.Value(row, "sessions_total")));
            SetText("ViewsValue", ReportData.Format(ReportData.Value(row, "page_views_total")));
            SetText("ConversionText", "转化率 " + ReportData.Rate(ReportData.Value(row, "cvr")));
            SetText("FbaValue", ReportData.Format(ReportData.Value(row, "afn_fulfillable_quantity")));
            SetText("AvailableDaysValue", ReportData.Format(ReportData.Value(row, "available_days")));
            SetText("RefundCountValue", ReportData.Format(ReportData.Value(row, "return_count")));
            SetText("RefundRateValue", ReportData.Rate(ReportData.Value(row, "return_rate")));
            SetText("SourceNameText", record.ProductName); SetText("SourceScopeText", record.Scope);
            double? total = ReportData.Number(ReportData.Value(row, "sessions_total"));
            string[] devices = { "Browser", "Mobile" };
            string[] fields = { "sessions", "sessions_mobile" };
            for (int index = 0; index < 2; index++)
            {
                double? number = ReportData.Number(ReportData.Value(row, fields[index]));
                double? ratio = total.HasValue && total.Value > 0 && number.HasValue ? number.Value / total.Value : (double?)null;
                SetText(devices[index] + "SessionsText", ReportData.Format(number) + (ratio.HasValue ? " · " + ReportData.Rate(ratio) : ""));
                Get<ProgressBar>(devices[index] + "SessionsBar").Value = ratio.HasValue ? Math.Max(0, Math.Min(100, ratio.Value * 100)) : 0;
            }
            List<VariantRecord> variants = ReportData.Variants(row, currency);
            Get<DataGrid>("VariantGrid").ItemsSource = variants;
            SetText("VariantCount", variants.Count + " 条");
            SetText("VariantNote", variants.Count > 0 ? "售价币种：" + currency + "。点击列名排序，左右滚动查看完整字段。" : "本次响应没有提供关联 MSKU 明细。");
        }

        private void RefreshHistory()
        {
            history = ReportData.History(resultsDirectory);
            SetComparisonChoices(history);
            Get<DataGrid>("HistoryGrid").ItemsSource = history;
            SetText("HistoryCountText", history.Count + " 次成功采集 · 每次对应一组结果文件");
            Get<Button>("LoadHistoryButton").IsEnabled = history.Count > 0;
            if (history.Count > 0) Get<DataGrid>("HistoryGrid").SelectedIndex = 0;
        }

        private void OpenHistorySelection()
        {
            HistoryRecord selected = Get<DataGrid>("HistoryGrid").SelectedItem as HistoryRecord;
            if (selected == null) return;
            OpenCollection(selected.Path, true);
            ShowPage("results");
        }

        internal static string QuoteArgument(string value)
        {
            var quoted = new StringBuilder("\"");
            int slashes = 0;
            foreach (char letter in value)
            {
                if (letter == '\\') { slashes++; continue; }
                if (letter == '"') { quoted.Append('\\', slashes * 2 + 1); quoted.Append('"'); }
                else { quoted.Append('\\', slashes); quoted.Append(letter); }
                slashes = 0;
            }
            quoted.Append('\\', slashes * 2);
            return quoted.Append('"').ToString();
        }

        internal static ProcessStartInfo NodeStartInfo(string directory, IEnumerable<string> arguments)
        {
            if (WindowsSessionIsEnding) throw new OperationCanceledException("Windows 正在结束会话。");
            return new ProcessStartInfo {
                FileName = Path.Combine(directory, "runtime", "node.exe"),
                Arguments = string.Join(" ", arguments.Select(QuoteArgument)), WorkingDirectory = directory,
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
                RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
        }

        private void StartCollection()
        {
            if (collector != null || SessionIsEnding) return;
            Notice("");
            string value = Get<TextBox>("ValueBox").Text.Trim();
            if (value.Length > 160 || value.IndexOfAny(new[] { '"', '\r', '\n' }) >= 0) { Notice("商品标识或品名格式无效（最多 160 字符）。"); Get<TextBox>("ValueBox").Focus(); return; }
            DateTime from, to;
            if (!DateTime.TryParse(Get<DatePicker>("FromPicker").Text, out from) || !DateTime.TryParse(Get<DatePicker>("ToPicker").Text, out to)) { Notice("请输入有效的开始和结束日期。"); return; }
            if (from.Date > to.Date) { Notice("开始日期不能晚于结束日期。"); return; }
            string country = Get<ComboBox>("CountryBox").Text.Trim();
            if (country == "全部国家") country = "";
            string shop = Get<ComboBox>("ShopBox").Text.Trim();
            if (value.Length == 0 && shop.Length == 0) { Notice("商品标识或品名留空时，请指定一个店铺。"); Get<ComboBox>("ShopBox").Focus(); return; }
            if (country.Length > 120 || shop.Length > 120 || (country + shop).IndexOfAny(new[] { '"', '\r', '\n' }) >= 0) { Notice("国家或店铺名称无效（最多 120 字符）。"); return; }
            string script = Path.Combine(root, "collector.cjs");
            if (!File.Exists(Path.Combine(root, "runtime", "node.exe")) || !File.Exists(script) || !Directory.Exists(Path.Combine(root, "node_modules", "playwright"))) { Notice("采集文件不完整，请保留完整的 PulsarFetch 应用文件夹。"); return; }
            string kind = typeValues[Math.Max(0, Get<ComboBox>("TypeBox").SelectedIndex)];
            string match = Get<ComboBox>("MatchBox").SelectedIndex == 1 ? "exact" : "fuzzy";
            var arguments = new List<string> { script, "--type", kind, "--match", match, "--from", from.ToString("yyyy-MM-dd"), "--to", to.ToString("yyyy-MM-dd") };
            if (value.Length > 0) arguments.AddRange(new[] { "--value", value });
            arguments.AddRange(new[] { "--source", SourceValue("SourceBox") });
            string selectedCurrency = CurrencyValue("CurrencyBox"); if (selectedCurrency.Length > 0) arguments.AddRange(new[] { "--currency", selectedCurrency });
            if (country.Length > 0) arguments.AddRange(new[] { "--country", country });
            if (shop.Length > 0) arguments.AddRange(new[] { "--shop", shop });
            string logDirectory = Path.Combine(root, ".private", "launcher-logs");
            Directory.CreateDirectory(logDirectory);
            string stamp = "exe-" + DateTime.Now.ToString("yyyyMMdd-HHmmss-fff");
            outputWriter = new StreamWriter(Path.Combine(logDirectory, stamp + "-out.log"), false, new UTF8Encoding(false)) { AutoFlush = true };
            errorWriter = new StreamWriter(Path.Combine(logDirectory, stamp + "-error.log"), false, new UTF8Encoding(false)) { AutoFlush = true };
            capturedResultPath = null;
            var info = NodeStartInfo(root, arguments);
            if (options.CollectOnce) info.EnvironmentVariables["LINGXING_LOGIN_TIMEOUT_MS"] = "20000";
            collector = new Process { StartInfo = info };
            collector.OutputDataReceived += (sender, data) => ReceiveOutput(data.Data, false);
            collector.ErrorDataReceived += (sender, data) => ReceiveOutput(data.Data, true);
            try
            {
                collector.Start();
                collector.BeginOutputReadLine(); collector.BeginErrorReadLine();
                Get<Button>("RunButton").IsEnabled = false; Get<Grid>("QueryFields").IsEnabled = false;
                Get<ComboBox>("SourceBox").IsEnabled = false; Get<ComboBox>("CurrencyBox").IsEnabled = false;
                Get<Button>("ResetPageButton").IsEnabled = false;
                Get<ProgressBar>("RunProgress").Visibility = Visibility.Visible;
                Stage(1); Status(SourceValue("SourceBox") == "mcp" ? "正在连接 MCP" : "正在打开领星");
                AddLog("\n开始采集：" + Get<ComboBox>("TypeBox").SelectedItem + " " + value + "，" + (country.Length > 0 ? country : "全部国家") + (shop.Length > 0 ? " / " + shop : "") + "，" + from.ToString("yyyy-MM-dd") + " 至 " + to.ToString("yyyy-MM-dd"));
                runTimer.Start();
            }
            catch (Exception error)
            {
                collector.Dispose(); collector = null; CloseWriters();
                Notice("启动失败：" + error.Message); Status("启动失败", "#F3A38F");
            }
        }

        private void ReceiveOutput(string text, bool isError)
        {
            if (text == null) return;
            lock (logLock) { StreamWriter writer = isError ? errorWriter : outputWriter; if (writer != null) writer.WriteLine(text); }
            if (!isError && text.StartsWith("结果：", StringComparison.Ordinal)) capturedResultPath = text.Substring(3).Trim();
            Window.Dispatcher.BeginInvoke(new Action(delegate {
                AddLog(text);
                if (text.Contains("尚未登录领星")) Status("等待浏览器登录");
                if (text.Contains("阶段：筛选与采集")) { Stage(2); Status("筛选与采集中"); }
                if (text.Contains("阶段：保存结果")) { Stage(3); Status("正在保存结果"); }
            }));
        }

        private void FinishCollection(object sender, EventArgs args)
        {
            if (collector == null || !collector.HasExited) return;
            collector.WaitForExit();
            int exitCode = collector.ExitCode;
            collector.Dispose(); collector = null;
            runTimer.Stop(); CloseWriters();
            Get<Button>("RunButton").IsEnabled = true; Get<Grid>("QueryFields").IsEnabled = true;
            Get<ComboBox>("SourceBox").IsEnabled = true; Get<ComboBox>("CurrencyBox").IsEnabled = true;
            UpdateQueryPreview();
            Get<Button>("ResetPageButton").IsEnabled = true;
            Get<ProgressBar>("RunProgress").Visibility = Visibility.Collapsed;
            try
            {
                if (string.IsNullOrEmpty(capturedResultPath) || !File.Exists(capturedResultPath)) throw new InvalidOperationException("采集未完成（退出码：" + exitCode + "），请查看运行日志。");
                OpenCollection(capturedResultPath, false);
                RefreshHistory(); Stage(3); Status("采集完成");
                AddLog("\n采集完成，结果已保存并显示。");
                ShowPage("results");
            }
            catch (Exception error)
            {
                Status("采集失败", "#F3A38F"); Notice(error.Message); AddLog(error.Message); ShowPage("logs");
                if (options.CollectOnce) TestFailure = error.Message;
            }
            if (options.CollectOnce) Window.Close();
        }

        private void CloseWriters()
        {
            lock (logLock) { if (outputWriter != null) outputWriter.Dispose(); if (errorWriter != null) errorWriter.Dispose(); outputWriter = errorWriter = null; }
        }
    }
}
