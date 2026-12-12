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

        private async Task RunListing(string url, string limit, string boardFile)
        {
            if (listingRunning || SessionIsEnding) return;
            listingRunning = true;
            Get<FrameworkElement>("ListingForm").IsEnabled = false;
            SetText("ListingNotice", boardFile != null ? "正在导入榜单…" : "正在采集竞品…");
            try {
                var result = await Task.Run(() => {
                    EnsureSessionActive();
                    return MonitoringRunner.Call(root, automationDataRoot, new {
                        module = "listing", request = new { action = "run", step = "competitor-collection",
                            url, limit, boardFile, authorizedOnline = boardFile == null }
                    }, 3600000);
                });
                RenderListing(result);
                SetText("ListingNotice", "");
            } catch (Exception error) { SetText("ListingNotice", error.Message); }
            finally {
                listingRunning = false;
                Get<FrameworkElement>("ListingForm").IsEnabled = true;
            }
        }

        private void RenderListing(object run)
        {
            listingRunId = run == null ? null : ReportData.TextAt(run, "id");
            Get<Button>("ListingOpen").IsEnabled = !String.IsNullOrEmpty(listingRunId);
            if (run == null) { SetText("ListingSummary", "暂无运行记录。"); return; }
            var status = ReportData.TextAt(run, "status");
            var label = status == "complete" ? "采集完成" : status == "partial" ? "数据有缺口" :
                status == "blocked" ? "已中止，网站要求验证或限流" : "运行失败";
            var summary = AutomationTime(ReportData.TextAt(run, "finishedAt")) + " · " +
                ReportData.TextAt(run, "marketplace") + " · " + ReportData.TextAt(run, "node") + " · " + label;
            if (status == "failed") summary += "\n" + ReportData.TextAt(run, "error");
            else summary += "\n榜单覆盖 " + ReportData.TextAt(run, "phases", "board", "observedRanks") +
                "/100 · 详情可用 " + ReportData.TextAt(run, "phases", "pdp", "ok") + "/" +
                ReportData.TextAt(run, "phases", "pdp", "requested") + " · 待筛选 " +
                ReportData.TextAt(run, "phases", "comparison", "pending") + " 个";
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
