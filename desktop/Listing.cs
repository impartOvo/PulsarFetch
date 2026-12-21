using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Win32;

namespace ProductDiagnosis
{
    internal sealed partial class NativeWindow
    {
        private bool listingRunning;
        private string listingRunId;

        private void WireListing()
        {
            Get<RadioButton>("NavListing").Checked += delegate { ShowPage("listing"); if (Window.IsLoaded) RefreshListing(); };
            Window.Loaded += delegate { if (initialPage == "listing") RefreshListing(); };
            Get<Button>("ListingRun").Click += async delegate { await RunListing(Text("ListingUrl"), Text("ListingLimit"), null); };
            Get<Button>("ListingResume").Click += async delegate { await RunListing(null, null, null, listingRunId); };
            Get<Button>("ListingImport").Click += async delegate {
                try {
                    var picker = new OpenFileDialog { Title = "导入亚马逊榜单", Filter = "榜单 JSON (*.json)|*.json", CheckFileExists = true };
                    if (picker.ShowDialog(Window) == true) await RunListing(null, null, picker.FileName);
                } catch (Exception error) { SetText("ListingNotice", error.Message); }
            };
            Click("ListingOpen", OpenListingResult);
        }

        private async void RefreshListing()
        {
            if (listingRunning || SessionIsEnding) return;
            try {
                var state = await Task.Run(() => FeatureCall("listing", new { action = "snapshot" }));
                if (!listingRunning && listingRunId == null) RenderListing(ReportData.Value(state, "latest"));
            } catch (Exception error) { SetText("ListingNotice", error.Message); }
        }

        private async Task RunListing(string url, string limit, string boardFile, string resumeId = null)
        {
            if (listingRunning || SessionIsEnding) return;
            var boardLimit = Get<ComboBox>("ListingBoardLimit").SelectedIndex == 0 ? "50" : "100";
            var visibleBrowser = Get<CheckBox>("ListingVisibleBrowser").IsChecked == true;
            listingRunning = true;
            Get<FrameworkElement>("ListingForm").IsEnabled = false;
            Get<Button>("ListingResume").IsEnabled = false;
            SetText("ListingNotice", resumeId != null ? "正在继续采集。如 Chrome 显示网站验证，请在浏览器中手动处理。" :
                boardFile != null ? "正在导入榜单…" : visibleBrowser ? "正在采集竞品。如有网站验证，请在 Chrome 中手动处理。" : "正在采集竞品…");
            try {
                var result = await Task.Run(() => {
                    EnsureSessionActive();
                    return MonitoringRunner.Call(root, automationDataRoot, new {
                        module = "listing", request = new { action = resumeId == null ? "run" : "resume", step = "competitor-collection",
                            id = resumeId, url, limit, boardLimit, boardFile, visibleBrowser, authorizedOnline = boardFile == null }
                    }, 3600000);
                });
                RenderListing(result);
                SetText("ListingNotice", "");
            } catch (Exception error) {
                SetText("ListingNotice", error.Message);
                Get<Button>("ListingResume").IsEnabled = resumeId != null;
            }
            finally {
                listingRunning = false;
                Get<FrameworkElement>("ListingForm").IsEnabled = true;
            }
        }

        private void RenderListing(object run)
        {
            listingRunId = run == null ? null : ReportData.TextAt(run, "id");
            Get<Button>("ListingOpen").IsEnabled = !String.IsNullOrEmpty(listingRunId);
            Get<Button>("ListingResume").IsEnabled = run != null &&
                (ReportData.Value(run, "canResume") is bool ? (bool)ReportData.Value(run, "canResume") : ReportData.TextAt(run, "status") == "blocked");
            if (run == null) { SetText("ListingSummary", "暂无运行记录。"); return; }
            var status = ReportData.TextAt(run, "status");
            var label = status == "complete" ? "采集完成" : status == "partial" ? "数据有缺口" :
                status == "blocked" ? "已暂停，网站要求验证或限流" : "运行失败";
            var summary = AutomationTime(ReportData.TextAt(run, "finishedAt")) + " · " +
                ReportData.TextAt(run, "marketplace") + " · " + ReportData.TextAt(run, "node") + " · " + label;
            if (status == "failed") summary += "\n" + ReportData.TextAt(run, "error");
            else summary += "\n榜单覆盖 " + ReportData.TextAt(run, "phases", "board", "observedRanks") +
                "/" + (String.IsNullOrEmpty(ReportData.TextAt(run, "phases", "board", "expectedRanks")) ? "100" :
                    ReportData.TextAt(run, "phases", "board", "expectedRanks")) + " · 详情可用 " + ReportData.TextAt(run, "phases", "pdp", "ok") + "/" +
                ReportData.TextAt(run, "phases", "pdp", "requested") + " · 待筛选 " +
                ReportData.TextAt(run, "phases", "comparison", "pending") + " 个";
            var details = ReportData.TextAt(run, "phases", "pdp", "withBullets");
            if (!String.IsNullOrEmpty(details)) summary += "\n有商品要点 " + details + " 款 · 普通描述 " +
                ReportData.TextAt(run, "phases", "pdp", "withDescription") + " 款 · A+ 摘录 " +
                ReportData.TextAt(run, "phases", "pdp", "withAplusText") + " 款 · 关联变体 " +
                ReportData.TextAt(run, "phases", "pdp", "relatedVariants") + " 款";
            var retryAt = ReportData.TextAt(run, "retryAt");
            if (!String.IsNullOrEmpty(retryAt)) summary += "\n限流，" + AutomationTime(retryAt) + " 后可继续。";
            else if (ReportData.TextAt(run, "blockKind") == "verification")
                summary += "\n点击继续采集，将打开 Chrome 供手动验证。";
            SetText("ListingSummary", summary);
        }

        private void OpenListingResult()
        {
            if (String.IsNullOrEmpty(listingRunId)) return;
            var result = FeatureCall("listing", new { action = "folder", id = listingRunId });
            ShellOpen(ReportData.TextAt(result, "folder"));
        }

        private async Task ListingSmokeCheck()
        {
            Get<RadioButton>("NavListing").IsChecked = true;
            Require(Get<UIElement>("ListingPage").IsVisible && !Get<UIElement>("InspectionPage").IsVisible, "新品栏目切换失败。");
            Directory.CreateDirectory(automationDataRoot);
            var board = Path.Combine(automationDataRoot, "listing-fixture.json");
            File.WriteAllText(board, ReportData.Serializer().Serialize(new {
                marketplace = "德国", node = "1981861031",
                cards = Enumerable.Range(1, 100).Select(rank => new { rank, asin = "B" + rank.ToString("D9") }).ToArray()
            }));
            await RunListing(null, null, board);
            Require(Get<Button>("ListingOpen").IsEnabled && Get<TextBlock>("ListingSummary").Text.Contains("100/100"),
                "新品榜单导入失败：" + Get<TextBlock>("ListingNotice").Text);
            var folder = FeatureCall("listing", new { action = "folder", id = listingRunId });
            Require(File.Exists(Path.Combine(ReportData.TextAt(folder, "folder"), "run.log")), "新品运行日志未保存。");
        }
    }
}
