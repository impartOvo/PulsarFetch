using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace ProductDiagnosis
{
    internal sealed partial class NativeWindow
    {
        private void OnLoaded(object sender, RoutedEventArgs args)
        {
            if (!options.SmokeTest && !options.CollectOnce && options.Preview == null) return;
            var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(500) };
            timer.Tick += async delegate {
                timer.Stop();
                try
                {
                    if (options.SmokeTest) { SmokeCheck(); await AutomationSmokeCheck(); await McpSmokeCheck(); await FeatureSmokeCheck(); await ListingSmokeCheck(); }
                    if (options.Preview != null) { if (initialPage == "automation") await WaitAutomationIdle(); SavePreview(options.Preview); }
                    if (options.CollectOnce)
                    {
                        if (current == null) throw new InvalidOperationException("没有可用于实测的历史查询条件。");
                        FillInputs(current.Summary); ShowPage("collect"); StartCollection();
                        if (collector == null) throw new InvalidOperationException(Get<TextBlock>("FormNotice").Text);
                    }
                }
                catch (Exception error) { TestFailure = error.ToString(); }
                if (options.SmokeTest || (options.Preview != null && !options.CollectOnce) || TestFailure != null) Window.Close();
            };
            timer.Start();
        }

        private static void Require(bool condition, string error) { if (!condition) throw new InvalidOperationException(error); }

        private void PreviewAndLogLimitSmokeCheck()
        {
            Require(Get<TextBlock>("BrandVersionText").Text == CurrentAppVersionLabel(), "侧栏版本号未与程序集版本元数据同步。");
            string previewDir = Path.Combine(automationDataRoot, "preview-limit-tests");
            Directory.CreateDirectory(previewDir);
            var utf8 = new UTF8Encoding(false);
            for (int shift = 0; shift < 3; shift++)
            {
                string boundaryFile = Path.Combine(previewDir, "utf8-boundary-" + shift + ".txt");
                var prefixBytes = Enumerable.Repeat((byte)'A', MaxPreviewBytes - 2 + shift).ToArray();
                var chineseBytes = utf8.GetBytes("中文边界安全截取验证");
                byte[] payload = new byte[prefixBytes.Length + chineseBytes.Length + 64];
                Buffer.BlockCopy(prefixBytes, 0, payload, 0, prefixBytes.Length);
                Buffer.BlockCopy(chineseBytes, 0, payload, prefixBytes.Length, chineseBytes.Length);
                for (int i = prefixBytes.Length + chineseBytes.Length; i < payload.Length; i++) payload[i] = (byte)'Z';
                File.WriteAllBytes(boundaryFile, payload);
                long total; bool truncated;
                string head = ReadUtf8HeadPreview(boundaryFile, MaxPreviewBytes, out total, out truncated);
                Require(truncated && total == payload.Length && head.IndexOf('\uFFFD') < 0,
                    "UTF-8 中文边界头部截取出现乱码或未标记截断（偏移 " + shift + "）。");
                Require(utf8.GetByteCount(head) <= MaxPreviewBytes, "UTF-8 截取结果超出 256 KiB 上限。");
                Require(new FileInfo(boundaryFile).Length == payload.Length, "预览读取不应改动原文件大小。");
            }

            string summaryJson = "{\"method\":\"browser\",\"status\":\"ok\",\"fetchedAt\":\"2026-12-18T12:00:00Z\",\"dates\":[\"2026-12-01\",\"2026-12-17\"],\"input\":{\"type\":\"ASIN\",\"value\":\"B0ASIN0001\",\"country\":\"德国\",\"shop\":\"示例店铺\"}}";
            string largeSummary = Path.Combine(previewDir, "browser-large.json");
            string largeData = Path.Combine(previewDir, "browser-data-large.json");
            File.WriteAllText(largeSummary, summaryJson, utf8);
            var largeBuilder = new StringBuilder("{\"data\":{\"list\":[{\"asin\":\"B0ASIN0001\",\"local_name\":\"");
            while (utf8.GetByteCount(largeBuilder.ToString()) < MaxPreviewBytes - 5) largeBuilder.Append("德国站中文长商品标题样本");
            largeBuilder.Append("跨边界中文尾部内容");
            while (utf8.GetByteCount(largeBuilder.ToString()) < MaxPreviewBytes + 40000) largeBuilder.Append("补充描述文本");
            largeBuilder.Append("\"}]}}");
            File.WriteAllText(largeData, largeBuilder.ToString(), utf8);
            long originalLargeBytes = new FileInfo(largeData).Length;

            string smallSummary = Path.Combine(previewDir, "browser-small.json");
            string smallData = Path.Combine(previewDir, "browser-data-small.json");
            File.WriteAllText(smallSummary, summaryJson, utf8);
            File.WriteAllText(smallData, "{\"data\":{\"list\":[{\"asin\":\"B0ASIN0002\",\"local_name\":\"短记录正常完整预览\"}]}}", utf8);

            OpenCollection(largeSummary, false);
            ShowPage("results");
            Get<RadioButton>("ResultJsonTab").IsChecked = true;
            ShowResultTab("json");
            string largePreviewText = Get<TextBox>("ResultJsonBox").Text;
            Require(Get<UIElement>("ResultJsonBar").Visibility == Visibility.Visible && Get<Button>("OpenFullJsonButton").IsEnabled,
                "原始 JSON 页缺少打开完整文件入口。");
            Require(Get<TextBlock>("ResultJsonNotice").Text.Contains("256 KiB") && largePreviewText.Contains("预览已截断") && largePreviewText.IndexOf('\uFFFD') < 0,
                "大 JSON 文件未按 256 KiB 安全截断或缺少提示。");
            Require(new FileInfo(largeData).Length == originalLargeBytes, "JSON 预览不应修改原数据文件。");

            OpenCollection(smallSummary, false);
            Get<RadioButton>("ResultJsonTab").IsChecked = true;
            ShowResultTab("json");
            string smallPreviewText = Get<TextBox>("ResultJsonBox").Text;
            Require(Get<TextBlock>("ResultJsonNotice").Text.Length == 0 && !smallPreviewText.Contains("预览已截断"),
                "切换回小结果记录后仍残留截断提示。");
            Require(ReportData.Value(ReportData.Serializer().DeserializeObject(smallPreviewText), "data", "list") != null,
                "切换记录后小 JSON 预览未能完整解析。");

            string autoLogDir = Path.Combine(automationDataRoot, ".private", "automation", "logs");
            Directory.CreateDirectory(autoLogDir);
            string largeLogFile = Path.Combine(autoLogDir, "large-log-check.log");
            var logBuilder = new StringBuilder();
            int lineIndex = 0;
            while (utf8.GetByteCount(logBuilder.ToString()) < MaxPreviewBytes + 32768)
                logBuilder.Append("日志行 ").Append(++lineIndex).Append(" · 中文编码边界与长日志保留校验\r\n");
            logBuilder.Append("TAIL-END-日志末尾锚点\r\n");
            File.WriteAllText(largeLogFile, logBuilder.ToString(), utf8);
            long originalLogBytes = new FileInfo(largeLogFile).Length;
            OpenAutomationLog("large-log-check");
            string loadedLog = Get<TextBox>("LogBox").Text;
            Require(loadedLog.Contains("仅展示末尾 256 KiB") && loadedLog.Contains("TAIL-END-日志末尾锚点") && loadedLog.IndexOf('\uFFFD') < 0,
                "大运行日志尾部截取失败或出现乱码。");
            Require(new FileInfo(largeLogFile).Length == originalLogBytes, "查看运行日志不应裁剪磁盘原日志文件。");

            Get<TextBox>("LogBox").Clear();
            string chunkLine = "连续追加日志压测 · 德国站配送地址与报价核查流水 " + new string('中', 240);
            for (int i = 0; i < 620; i++) AddLog(i + ": " + chunkLine);
            AddLog("FINAL-STREAM-MARKER-连续追加终点");
            string streamedLog = Get<TextBox>("LogBox").Text;
            Require(streamedLog.Length <= TrimUiLogTriggerChars && streamedLog.Contains(UiLogTrimHeader) &&
                streamedLog.Contains("FINAL-STREAM-MARKER-连续追加终点") && streamedLog.IndexOf('\uFFFD') < 0,
                "连续追加界面日志未按上限裁剪或丢失最新日志。");
            Get<TextBox>("LogBox").Clear();
        }

        private void SmokeCheck()
        {
            PreviewAndLogLimitSmokeCheck();
            if (history.Count > 0) OpenCollection(history[0].Path, true);
            else ResetPage();
            Get<RadioButton>("NavCollect").IsChecked = true;
            Require(Get<UIElement>("CollectPage").Visibility == Visibility.Visible, "采集页面切换失败。");
            if (current != null) Require(Get<TextBox>("ValueBox").Text == ReportData.TextAt(current.Summary, "input", "value"), "查询条件回填失败。");
            string original = Get<TextBox>("ValueBox").Text;
            string originalShop = Get<ComboBox>("ShopBox").Text;
            Get<TextBox>("ValueBox").Text = "";
            Get<ComboBox>("ShopBox").Text = "";
            Get<Button>("RunButton").RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
            Require(collector == null && Get<TextBlock>("FormNotice").Text.Contains("指定一个店铺"), "全店采集范围校验失败。");
            Get<ComboBox>("ShopBox").Text = "示例店铺";
            Require(Get<TextBlock>("QueryPreviewText").Text.Contains("全部商品"), "全店采集预览未显示全部商品。");
            Get<ComboBox>("ShopBox").Text = originalShop;
            Get<TextBox>("ValueBox").Text = original; Notice(""); Window.UpdateLayout();
            Get<ComboBox>("CollectPeriodBox").SelectedValue = "prev7";
            Require(DateString("FromPicker") == DateTime.Today.AddDays(-7).ToString("yyyy-MM-dd") && DateString("ToPicker") == DateTime.Today.AddDays(-1).ToString("yyyy-MM-dd"), "前七天的日期口径错误。");
            Get<Button>("CollectScheduleButton").RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
            Require(Get<UIElement>("AutoEditorCard").Visibility == Visibility.Visible && (string)Get<ComboBox>("AutoPeriodBox").SelectedValue == "prev7", "转为定时任务未保留动态日期范围。");
            ShowPage("collect");
            Get<ComboBox>("TypeBox").IsDropDownOpen = true; Get<ComboBox>("TypeBox").IsDropDownOpen = false;
            Get<DatePicker>("FromPicker").IsDropDownOpen = true; Get<DatePicker>("FromPicker").IsDropDownOpen = false;
            Get<RadioButton>("NavHistory").IsChecked = true;
            Require(Get<UIElement>("HistoryPage").Visibility == Visibility.Visible, "历史页面切换失败。");
            if (history.Count > 0)
            {
                Get<DataGrid>("HistoryGrid").SelectedIndex = 0;
                Get<Button>("LoadHistoryButton").RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
                Require(Get<UIElement>("ResultsPage").Visibility == Visibility.Visible, "历史数据打开失败。");
                if (current.Rows.Count > 0)
                {
                    object raw = current.Rows[0].Raw;
                    Require(Get<TextBlock>("ReturnValue").Text == ReportData.Rate(ReportData.Value(raw, "return_goods_rate")), "退货率字段显示错误。");
                    Require(Get<TextBlock>("RefundRateValue").Text == ReportData.Rate(ReportData.Value(raw, "return_rate")), "退款率字段显示错误。");
                    Require(Get<DataGrid>("VariantGrid").Items.Count == ReportData.Variants(raw, ReportData.TextAt(raw, "currency_code")).Count, "关联 MSKU 明细不完整。");
                }
            }
            Get<RadioButton>("NavLogs").IsChecked = true;
            Require(Get<UIElement>("LogsPage").Visibility == Visibility.Visible, "日志页面切换失败。");
            Get<TextBox>("ValueBox").Text = "RESET-CHECK";
            Get<Button>("ResetPageButton").RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
            Require(current == null && Get<ComboBox>("ResultRowBox").ItemsSource == null && Get<UIElement>("EmptyResults").Visibility == Visibility.Visible, "结果重置失败。");
            Require(Get<TextBox>("ValueBox").Text == "" && Get<DatePicker>("FromPicker").SelectedDate == null && Get<UIElement>("CollectPage").Visibility == Visibility.Visible, "采集条件重置失败。");
            if (history.Count > 0) OpenCollection(history[0].Path, true);
            ShowPage(initialPage); Window.UpdateLayout();
        }

        private void SavePreview(string path)
        {
            Window.UpdateLayout();
            var visual = (FrameworkElement)Window.Content;
            var bitmap = new RenderTargetBitmap((int)visual.ActualWidth, (int)visual.ActualHeight, 96, 96, PixelFormats.Pbgra32);
            bitmap.Render(visual);
            var encoder = new PngBitmapEncoder(); encoder.Frames.Add(BitmapFrame.Create(bitmap));
            using (Stream file = File.Create(path)) encoder.Save(file);
        }
    }
}
