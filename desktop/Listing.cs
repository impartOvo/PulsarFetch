using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using Microsoft.Win32;

namespace ProductDiagnosis
{
    internal sealed partial class NativeWindow
    {
        private bool listingRunning;
        private string listingRunId;
        private object currentListingRun;
        private DispatcherTimer listingCooldownTimer;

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

        private static Dictionary<string, object> BuildListingRequest(string url, string limit, string boardLimit,
            string postalCode, string boardFile, bool visibleBrowser, string resumeId)
        {
            var request = new Dictionary<string, object> {
                { "action", resumeId == null ? "run" : "resume" },
                { "step", "competitor-collection" }
            };
            if (resumeId != null)
            {
                request["id"] = resumeId;
                request["visibleBrowser"] = visibleBrowser;
                return request;
            }
            if (boardFile != null)
            {
                request["boardFile"] = boardFile;
                request["authorizedOnline"] = false;
                return request;
            }
            request["url"] = url;
            request["limit"] = limit;
            request["boardLimit"] = boardLimit;
            request["visibleBrowser"] = visibleBrowser;
            request["authorizedOnline"] = true;
            string trimmedPostal = (postalCode ?? "").Trim();
            if (trimmedPostal.Length > 0) request["postalCode"] = trimmedPostal;
            return request;
        }

        private static bool EvaluateListingResume(object run, out bool coolingDown, out DateTimeOffset retryUntil)
        {
            coolingDown = false;
            retryUntil = default(DateTimeOffset);
            if (run == null) return false;
            object rawCanResume = ReportData.Value(run, "canResume");
            bool canResume = rawCanResume is bool ? (bool)rawCanResume : ReportData.TextAt(run, "status") == "blocked";
            string retryAt = ReportData.TextAt(run, "retryAt");
            if (retryAt.Length > 0 && DateTimeOffset.TryParse(retryAt, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out retryUntil))
            {
                coolingDown = retryUntil > DateTimeOffset.UtcNow;
            }
            return canResume;
        }

        private void UpdateListingActionButtons(object run)
        {
            listingRunId = run == null ? null : ReportData.TextAt(run, "id");
            Get<Button>("ListingOpen").IsEnabled = !String.IsNullOrEmpty(listingRunId);
            bool coolingDown;
            DateTimeOffset retryUntil;
            bool canResume = EvaluateListingResume(run, out coolingDown, out retryUntil);
            Get<Button>("ListingResume").IsEnabled = !listingRunning && canResume && !coolingDown;
            if (listingCooldownTimer != null) listingCooldownTimer.Stop();
            if (canResume && coolingDown)
            {
                TimeSpan remaining = retryUntil - DateTimeOffset.UtcNow;
                if (remaining < TimeSpan.FromMilliseconds(200)) remaining = TimeSpan.FromMilliseconds(200);
                if (remaining > TimeSpan.FromHours(24)) remaining = TimeSpan.FromHours(24);
                if (listingCooldownTimer == null)
                {
                    listingCooldownTimer = new DispatcherTimer();
                    listingCooldownTimer.Tick += delegate {
                        listingCooldownTimer.Stop();
                        if (!listingRunning && currentListingRun != null) RenderListing(currentListingRun);
                    };
                }
                listingCooldownTimer.Interval = remaining.Add(TimeSpan.FromMilliseconds(150));
                listingCooldownTimer.Start();
            }
        }

        private async Task RunListing(string url, string limit, string boardFile, string resumeId = null)
        {
            if (listingRunning || SessionIsEnding) return;
            var boardLimit = Get<ComboBox>("ListingBoardLimit").SelectedIndex == 0 ? "50" : "100";
            var visibleBrowser = Get<CheckBox>("ListingVisibleBrowser").IsChecked == true;
            var postalCode = Get<TextBox>("ListingPostalCode").Text;
            var request = BuildListingRequest(url, limit, boardLimit, postalCode, boardFile, visibleBrowser, resumeId);
            listingRunning = true;
            Get<FrameworkElement>("ListingForm").IsEnabled = false;
            Get<Button>("ListingResume").IsEnabled = false;
            SetText("ListingNotice", resumeId != null ? "正在继续采集（沿用原批次锁定配置）。如 Chrome 显示网站验证，请在浏览器中手动处理。" :
                boardFile != null ? "正在导入榜单…" : visibleBrowser ? "正在采集竞品。如有网站验证，请在 Chrome 中手动处理。" : "正在采集竞品…");
            try {
                var result = await Task.Run(() => {
                    EnsureSessionActive();
                    return MonitoringRunner.Call(root, automationDataRoot, new {
                        module = "listing", request
                    }, 3600000);
                });
                RenderListing(result);
                SetText("ListingNotice", "");
            } catch (Exception error) {
                SetText("ListingNotice", error.Message);
            }
            finally {
                listingRunning = false;
                Get<FrameworkElement>("ListingForm").IsEnabled = true;
                UpdateListingActionButtons(currentListingRun);
            }
        }

        private static string ListingCountText(object source, params string[] path)
        {
            string value = ReportData.TextAt(source, path);
            return value.Length > 0 ? value : "0";
        }

        private static string FormatListingDelivery(object run)
        {
            object delivery = ReportData.Value(run, "delivery");
            if (delivery == null) return "配送验证：未记录 · 目标邮编：未记录";
            string status = ReportData.TextAt(delivery, "status");
            string statusLabel = status == "verified" ? "已验证" : status == "unverified" ? "未确认" :
                status == "unsupported" ? "站点暂不支持" : status == "offline" ? "离线导入" : "未记录";
            string postal = ReportData.TextAt(delivery, "postalCode");
            string observed = ReportData.TextAt(delivery, "observedLocation");
            if (status == "offline") return "配送验证：" + statusLabel + " · 目标邮编：不设置";
            string postalLabel = postal.Length > 0 ? postal : "无默认邮编";
            return "配送验证：" + statusLabel + " · 目标邮编：" + postalLabel + " · 页面地区：" +
                (observed.Length > 0 ? observed : "未确认");
        }

        private static string FormatListingPriceSummary(object run)
        {
            object price = ReportData.Value(run, "priceSummary");
            if (price == null) return "预期币种：未记录 · 详情报价：未记录";
            string currency = ReportData.TextAt(price, "expectedCurrency");
            string currencyLabel = currency.Length > 0 ? currency : "无预期币种";
            return "预期币种：" + currencyLabel + " · 详情报价（已尝试 " + ListingCountText(price, "attempted") +
                "）：当地价 " + ListingCountText(price, "local") + " · 异币 " + ListingCountText(price, "foreign") +
                " · 待确认 " + ListingCountText(price, "unverified") + " · 缺价 " + ListingCountText(price, "missing");
        }

        private static string FormatListingLockedScope(object run)
        {
            string[] pages = ReportData.Items(ReportData.Value(run, "requestedPages")).Select(ReportData.Text).ToArray();
            string expectedRanks = ReportData.TextAt(run, "phases", "board", "expectedRanks");
            string boardRange = pages.Contains("2") || expectedRanks == "100" ? "Top 100" :
                (pages.Contains("1") || expectedRanks == "50" ? "Top 50" : "Top 100");
            string limit = ReportData.TextAt(run, "pdpLimit");
            if (limit.Length == 0) limit = ListingCountText(run, "phases", "pdp", "requested");
            object delivery = ReportData.Value(run, "delivery");
            string postal = delivery == null ? "未记录" :
                (ReportData.TextAt(delivery, "postalCode").Length > 0 ? ReportData.TextAt(delivery, "postalCode") : "未设置");
            return "续采锁定：" + ReportData.TextAt(run, "marketplace") + " / " + ReportData.TextAt(run, "node") +
                " · " + boardRange + " · 详情上限 " + limit + " · 邮编 " + postal + "（继续采集忽略表单修改）";
        }

        private void RenderListing(object run)
        {
            currentListingRun = run;
            UpdateListingActionButtons(run);
            if (run == null) { SetText("ListingSummary", "暂无运行记录。"); return; }
            var status = ReportData.TextAt(run, "status");
            var label = status == "complete" ? "采集完成" : status == "partial" ? "数据有缺口" :
                status == "blocked" ? "已暂停，网站要求验证或限流" : "运行失败";
            string timeText = ReportData.TextAt(run, "finishedAt");
            if (timeText.Length == 0) timeText = ReportData.TextAt(run, "startedAt");
            var summary = AutomationTime(timeText) + " · " +
                ReportData.TextAt(run, "marketplace") + " · " + ReportData.TextAt(run, "node") + " · " + label;
            if (status == "failed")
            {
                summary += "\n" + ReportData.TextAt(run, "error");
            }
            else
            {
                string expectedRanks = ReportData.TextAt(run, "phases", "board", "expectedRanks");
                summary += "\n榜单覆盖 " + ListingCountText(run, "phases", "board", "observedRanks") +
                    "/" + (String.IsNullOrEmpty(expectedRanks) ? "100" : expectedRanks) +
                    " · 详情可用 " + ListingCountText(run, "phases", "pdp", "ok") + "/" +
                    ListingCountText(run, "phases", "pdp", "requested") + " · 待筛选 " +
                    ListingCountText(run, "phases", "comparison", "pending") + " 个";
                var details = ReportData.TextAt(run, "phases", "pdp", "withBullets");
                if (!String.IsNullOrEmpty(details)) summary += "\n有商品要点 " + details + " 款 · 普通描述 " +
                    ListingCountText(run, "phases", "pdp", "withDescription") + " 款 · A+ 摘录 " +
                    ListingCountText(run, "phases", "pdp", "withAplusText") + " 款 · 关联变体 " +
                    ListingCountText(run, "phases", "pdp", "relatedVariants") + " 款";
                summary += "\n" + FormatListingDelivery(run);
                summary += "\n" + FormatListingPriceSummary(run);
            }
            string[] warnings = ReportData.Items(ReportData.Value(run, "warnings")).Select(ReportData.Text).Where(w => w.Length > 0).ToArray();
            if (warnings.Length > 0) summary += "\n警告：" + String.Join("；", warnings);
            bool coolingDown;
            DateTimeOffset retryUntil;
            bool canResume = EvaluateListingResume(run, out coolingDown, out retryUntil);
            if (canResume) summary += "\n" + FormatListingLockedScope(run);
            var retryAt = ReportData.TextAt(run, "retryAt");
            if (!String.IsNullOrEmpty(retryAt))
            {
                summary += coolingDown
                    ? ("\n限流冷却中，" + AutomationTime(retryAt) + " 后可继续。")
                    : ("\n限流冷却已结束（" + AutomationTime(retryAt) + "），可点击继续采集。");
            }
            else if (canResume && ReportData.TextAt(run, "blockKind") == "verification")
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
            var importedRun = currentListingRun;
            Require(Get<Button>("ListingOpen").IsEnabled && Get<TextBlock>("ListingSummary").Text.Contains("100/100"),
                "新品榜单导入失败：" + Get<TextBlock>("ListingNotice").Text);
            var folder = FeatureCall("listing", new { action = "folder", id = listingRunId });
            Require(File.Exists(Path.Combine(ReportData.TextAt(folder, "folder"), "run.log")), "新品运行日志未保存。");

            var onlineReq = BuildListingRequest("https://www.amazon.de/gp/bestsellers/fashion/12345", "30", "50", "  01067 ", null, false, null);
            Require(ReportData.Text(onlineReq["postalCode"]) == "01067", "配送邮编未保留前导零或未去除首尾空白。");
            var alphaReq = BuildListingRequest("https://www.amazon.co.uk/gp/bestsellers/fashion/12345", "30", "100", " SW1A 1AA ", null, false, null);
            Require(ReportData.Text(alphaReq["postalCode"]) == "SW1A 1AA", "配送邮编未保留字母或内部空格。");
            var emptyReq = BuildListingRequest("https://www.amazon.de/gp/bestsellers/fashion/12345", "30", "100", "   ", null, false, null);
            Require(!emptyReq.ContainsKey("postalCode"), "空白配送邮编应等同省略。");
            var resumeReq = BuildListingRequest("https://www.amazon.de/gp/bestsellers/fashion/999", "99", "100", "99999", null, true, "2026-12-18T12-00-04-000Z-00000004");
            Require(!resumeReq.ContainsKey("postalCode") && !resumeReq.ContainsKey("url") && !resumeReq.ContainsKey("limit") &&
                !resumeReq.ContainsKey("boardLimit") && (bool)resumeReq["visibleBrowser"], "继续采集请求未锁定原任务配置。");
            var offlineReq = BuildListingRequest(null, null, "100", "10115", board, false, null);
            Require(!offlineReq.ContainsKey("postalCode"), "离线导入不应发送配送邮编。");

            RenderListing(CopyObject(new {
                id = "2026-12-18T12-00-03-000Z-00000003", marketplace = "德国", node = "12345", status = "complete", canResume = false,
                phases = new { board = new { expectedRanks = 50, observedRanks = 50 }, pdp = new { requested = 5, ok = 5, withBullets = 5, withDescription = 5, withAplusText = 5, relatedVariants = 0 }, comparison = new { ready = 0 } }
            }));
            string legacyText = Get<TextBlock>("ListingSummary").Text;
            Require(legacyText.Contains("50/50") && legacyText.Contains("配送验证：未记录 · 目标邮编：未记录") &&
                legacyText.Contains("预期币种：未记录 · 详情报价：未记录") && !Get<Button>("ListingResume").IsEnabled,
                "旧记录缺少字段时未显示未记录。");

            RenderListing(CopyObject(new {
                id = "2026-12-18T12-00-02-000Z-00000002", marketplace = "德国", node = "12345", status = "complete", canResume = false,
                phases = new { board = new { expectedRanks = 50, observedRanks = 50 }, pdp = new { requested = 5, ok = 5, withBullets = 5, withDescription = 5, withAplusText = 5, relatedVariants = 0 }, comparison = new { ready = 0 } },
                delivery = new { postalCode = "10115", observedLocation = "Berlin 10115", status = "verified" },
                priceSummary = new { expectedCurrency = "EUR", attempted = 5, local = 4, foreign = 1, unverified = 0, missing = 0 },
                warnings = new[] { "1 款详情报价为非预期币种" }
            }));
            string foreignText = Get<TextBlock>("ListingSummary").Text;
            Require(foreignText.Contains("采集完成") && foreignText.Contains("配送验证：已验证 · 目标邮编：10115 · 页面地区：Berlin 10115") &&
                foreignText.Contains("预期币种：EUR · 详情报价（已尝试 5）：当地价 4 · 异币 1 · 待确认 0 · 缺价 0") &&
                foreignText.Contains("警告：1 款详情报价为非预期币种"),
                "异币与配送验证摘要展示错误，或警告覆盖了任务状态。");

            RenderListing(CopyObject(new {
                id = "2026-12-18T12-00-01-000Z-00000001", marketplace = "德国", node = "12345", status = "complete", canResume = false,
                phases = new { board = new { expectedRanks = 50, observedRanks = 50 }, pdp = new { requested = 5, ok = 5 }, comparison = new { ready = 0 } },
                delivery = new { postalCode = "10115", observedLocation = (string)null, status = "unverified" },
                priceSummary = new { expectedCurrency = "EUR", attempted = 5, local = 0, foreign = 0, unverified = 5, missing = 0 },
                warnings = new[] { "未确认配送地区" }
            }));
            string unverifiedText = Get<TextBlock>("ListingSummary").Text;
            Require(unverifiedText.Contains("配送验证：未确认 · 目标邮编：10115 · 页面地区：未确认") &&
                unverifiedText.Contains("待确认 5") && unverifiedText.Contains("警告：未确认配送地区"),
                "地区未确认状态展示错误。");

            RenderListing(CopyObject(new {
                id = "2026-12-18T12-00-04-000Z-00000004", marketplace = "德国", node = "12345", status = "blocked", canResume = false,
                phases = new { board = new { expectedRanks = 50, observedRanks = 50 }, pdp = new { requested = 5, ok = 1 }, comparison = new { ready = 0 } }
            }));
            Require(!Get<Button>("ListingResume").IsEnabled, "canResume 显式为 false 时不应回退为可继续。");

            string futureRetry = DateTimeOffset.UtcNow.AddMinutes(5).ToString("o", CultureInfo.InvariantCulture);
            RenderListing(CopyObject(new {
                id = "2026-12-18T12-00-04-000Z-00000004", marketplace = "德国", node = "12345", requestedPages = new[] { 1 }, pdpLimit = 5,
                status = "blocked", canResume = true, retryAt = futureRetry, blockKind = "rate-limit",
                phases = new { board = new { expectedRanks = 50, observedRanks = 50 }, pdp = new { requested = 5, ok = 1 }, comparison = new { ready = 0 } },
                delivery = new { postalCode = "10115", observedLocation = "Berlin 10115", status = "verified" }
            }));
            string cooldownText = Get<TextBlock>("ListingSummary").Text;
            Require(!Get<Button>("ListingResume").IsEnabled && cooldownText.Contains("限流冷却中") &&
                cooldownText.Contains("续采锁定：德国 / 12345 · Top 50 · 详情上限 5 · 邮编 10115"),
                "限流冷却期未锁定继续采集按钮或未展示续采锁定配置。");

            string pastRetry = DateTimeOffset.UtcNow.AddMinutes(-1).ToString("o", CultureInfo.InvariantCulture);
            RenderListing(CopyObject(new {
                id = "2026-12-18T12-00-04-000Z-00000004", marketplace = "德国", node = "12345", requestedPages = new[] { 1 }, pdpLimit = 5,
                status = "blocked", canResume = true, retryAt = pastRetry, blockKind = "rate-limit",
                phases = new { board = new { expectedRanks = 50, observedRanks = 50 }, pdp = new { requested = 5, ok = 1 }, comparison = new { ready = 0 } },
                delivery = new { postalCode = "10115", observedLocation = "Berlin 10115", status = "verified" }
            }));
            Require(Get<Button>("ListingResume").IsEnabled && Get<TextBlock>("ListingSummary").Text.Contains("限流冷却已结束"),
                "限流冷却结束后未允许继续采集。");

            RenderListing(importedRun);
        }
    }
}
