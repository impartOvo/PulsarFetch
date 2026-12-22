using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

[assembly: AssemblyTitle("PulsarFetch")]
[assembly: AssemblyDescription("领星商品数据采集与查看")]
[assembly: AssemblyProduct("PulsarFetch")]
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8", FrameworkDisplayName = ".NET Framework 4.8")]

namespace ProductDiagnosis
{
    internal static class Program
    {
        internal static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;

        [STAThread]
        private static int Main(string[] args)
        {
            // Task Scheduler must enter through the GUI-subsystem EXE, before any UI is created.
            if (args.Length > 0 && args[0] == "--automation-tick") return AutomationRunner.Run(Root, args);
            if (args.Length > 0 && args[0] == "--monitor-tick") return MonitoringRunner.Run(Root, args);
            var options = LaunchOptions.Parse(args);
            if (options.IsTest || options.Preview != null) return RunDesktop(options, null);
            using (var instance = new DesktopInstance(Root))
            {
                if (!instance.IsPrimary)
                {
                    instance.ActivatePrimary();
                    return 0;
                }
                return RunDesktop(options, instance);
            }
        }

        private static int RunDesktop(LaunchOptions options, DesktopInstance instance)
        {
            int exitCode = 0;
            string failure = null;
            NativeWindow desktop = null;
            try
            {
                if (options.SelfTest) NativeChecks.Run(Root);
                else
                {
                    var application = new Application { ShutdownMode = ShutdownMode.OnMainWindowClose };
                    desktop = new NativeWindow(Root, options);
                    if (instance != null) instance.Listen(application.Dispatcher, desktop.RestoreFromTray);
                    application.DispatcherUnhandledException += delegate(object sender, DispatcherUnhandledExceptionEventArgs error) {
                        if (options.IsTest) { desktop.TestFailure = error.Exception.Message; application.Shutdown(1); }
                        else desktop.ShowError(error.Exception);
                        error.Handled = true;
                    };
                    application.Run(desktop.Window);
                    if (desktop.TestFailure != null) throw new InvalidOperationException(desktop.TestFailure);
                }
            }
            catch (Exception error)
            {
                failure = error.Message;
                exitCode = 1;
                if (!options.IsTest)
                {
                    try { Directory.CreateDirectory(Path.Combine(Root, ".private")); File.AppendAllText(Path.Combine(Root, ".private", "desktop-errors.log"), DateTime.Now.ToString("s") + " " + error + Environment.NewLine, Encoding.UTF8); } catch (IOException) { }
                    MessageBox.Show("PulsarFetch 启动失败：" + failure, "PulsarFetch", MessageBoxButton.OK, MessageBoxImage.Error);
                }
            }
            finally { if (desktop != null) desktop.Dispose(); }
            if (options.IsTest)
            {
                string report = options.TestReport ?? Path.Combine(Root, ".private", "desktop-tests", "last-test.json");
                Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(report)));
                File.WriteAllText(report, ReportData.Serializer().Serialize(new {
                    status = exitCode == 0 ? "ok" : "error", error = failure,
                    mode = options.SelfTest ? "self-test" : (options.CollectOnce ? "collection" : "ui-smoke-test"),
                    result = desktop == null ? null : desktop.LastResultPath,
                    framework = Environment.Version.ToString(), finishedAt = DateTimeOffset.Now.ToString("o")
                }), new UTF8Encoding(false));
            }
            return exitCode;
        }
    }

    internal sealed class LaunchOptions
    {
        internal bool SelfTest, SmokeTest, CollectOnce;
        internal string Preview, TestReport, StartPage = "auto", Theme;
        internal bool IsTest { get { return SelfTest || SmokeTest || CollectOnce; } }
        internal static LaunchOptions Parse(string[] args)
        {
            var options = new LaunchOptions();
            for (int index = 0; index < args.Length; index++)
            {
                switch (args[index])
                {
                    case "--self-test": options.SelfTest = true; break;
                    case "--smoke-test": options.SmokeTest = true; break;
                    case "--collect-once": options.CollectOnce = true; break;
                    case "--preview": if (index + 1 < args.Length) options.Preview = args[++index]; break;
                    case "--test-report": if (index + 1 < args.Length) options.TestReport = args[++index]; break;
                    case "--start-page": if (index + 1 < args.Length) options.StartPage = args[++index]; break;
                    case "--theme": if (index + 1 < args.Length) options.Theme = args[++index]; break;
                }
            }
            return options;
        }
    }

    internal sealed partial class NativeWindow : IDisposable
    {
        internal readonly Window Window;
        internal string TestFailure, LastResultPath;
        private readonly string root, resultsDirectory;
        private readonly LaunchOptions options;
        private readonly DispatcherTimer runTimer;
        private CollectionBundle current;
        private List<HistoryRecord> history = new List<HistoryRecord>();
        private Process collector;
        private StreamWriter outputWriter, errorWriter;
        private volatile string capturedResultPath;
        private readonly object logLock = new object();
        private readonly string[] typeLabels = { "ASIN", "父 ASIN", "SKU", "MSKU", "FNSKU", "SPU", "品名" };
        private readonly string[] typeValues = { "asin", "parent_asin", "sku", "msku", "fnsku", "spu", "name" };
        private string initialPage;
        private string lastStatusText = "就绪";
        private bool lastStatusIsError;
        private int lastStageNumber;

        internal NativeWindow(string directory, LaunchOptions launch)
        {
            root = directory;
            resultsDirectory = Path.Combine(root, "results");
            options = launch;
            ThemeManager.Initialize(launch.Theme ?? ThemeManager.DefaultTheme);
            var assembly = Assembly.GetExecutingAssembly();
            using (Stream resource = assembly.GetManifestResourceStream("ProductDiagnosis.launcher.xaml"))
            {
                if (resource == null) throw new InvalidOperationException("应用界面资源缺失。");
                Window = (Window)XamlReader.Load(resource);
            }
            using (Stream icon = assembly.GetManifestResourceStream("ProductDiagnosis.app.ico"))
                if (icon != null) Window.Icon = BitmapFrame.Create(icon, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
            Window.Height = Math.Min(Window.Height, SystemParameters.WorkArea.Height - 20);
            Window.Width = Math.Min(Window.Width, SystemParameters.WorkArea.Width - 20);
            Window.MinHeight = Math.Min(Window.MinHeight, Window.Height);
            Window.MinWidth = Math.Min(Window.MinWidth, Window.Width);
            runTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(300) };
            runTimer.Tick += FinishCollection;
            InitializeControls();
            WireEvents();
            RefreshHistory();
            if (history.Count > 0)
            {
                try { OpenCollection(history[0].Path, true); }
                catch (Exception error) { AddLog("历史结果读取失败：" + error.Message); }
            }
            initialPage = launch.StartPage == "auto" ? "automation" : launch.StartPage;
            ShowPage(initialPage);
            Window.Loaded += OnLoaded;
        }

        private T Get<T>(string name) where T : class
        {
            T control = Window.FindName(name) as T;
            if (control == null) throw new InvalidOperationException("找不到界面控件：" + name);
            return control;
        }

        private static string CurrentAppVersionLabel()
        {
            var assembly = Assembly.GetExecutingAssembly();
            var info = assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>();
            string raw = info != null && !string.IsNullOrWhiteSpace(info.InformationalVersion)
                ? info.InformationalVersion.Trim()
                : assembly.GetName().Version.ToString(3);
            int metadata = raw.IndexOf('+');
            if (metadata > 0) raw = raw.Substring(0, metadata);
            return raw.StartsWith("v", StringComparison.OrdinalIgnoreCase) ? raw : "v" + raw;
        }

        private void InitializeControls()
        {
            var versionLabel = Window.FindName("BrandVersionText") as TextBlock;
            if (versionLabel != null) versionLabel.Text = CurrentAppVersionLabel();
            Get<ComboBox>("TypeBox").ItemsSource = typeLabels;
            Get<ComboBox>("TypeBox").SelectedIndex = 0;
            Get<ComboBox>("MatchBox").ItemsSource = new[] { "模糊", "精确" };
            Get<ComboBox>("MatchBox").SelectedIndex = 0;
            Get<ComboBox>("CountryBox").ItemsSource = new[] { "全部国家" }.Concat(CountryOptions()).ToArray();
            Get<ComboBox>("CountryBox").SelectedIndex = 0;
            SetDates(30);
            InitializeAutomation();
            InitializeMcp();
            InitializeWorkbench();
            InitializeFeatures();
            InitializeInspection();
            InitializeSettings();
        }

        internal static string[] CountryOptions()
        {
            using (var resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("ProductDiagnosis.countries.json"))
            using (var reader = new StreamReader(resource, Encoding.UTF8))
                return ReportData.Items(ReportData.Serializer().DeserializeObject(reader.ReadToEnd())).Select(ReportData.Text).ToArray();
        }

        private void Click(string name, Action action)
        {
            Get<Button>(name).Click += delegate { try { action(); } catch (Exception error) { ShowError(error); } };
        }

        private void WireEvents()
        {
            Get<RadioButton>("NavCollect").Checked += delegate { ShowPage("collect"); };
            Get<RadioButton>("NavResults").Checked += delegate { ShowPage("results"); };
            Get<RadioButton>("NavHistory").Checked += delegate { RefreshHistory(); ShowPage("history"); };
            Get<RadioButton>("NavLogs").Checked += delegate { ShowPage("logs"); };
            Get<RadioButton>("NavAutomation").Checked += delegate { ShowPage("automation"); if (Window.IsLoaded) RefreshAutomation(); };
            Get<RadioButton>("NavMcp").Checked += delegate { ShowPage("mcp"); if (Window.IsLoaded) RefreshMcp(); };
            Window.Loaded += delegate {
                if (!options.IsTest && options.Preview == null) AutomationAction(new { action = "sync-schedule" }, true);
                else if (initialPage == "automation") RefreshAutomation();
                if (initialPage == "mcp") RefreshMcp();
            };
            WireAutomationEvents();
            WireWorkbenchEvents();
            WireFeatureEvents();
            WireInspection();
            WireListing();
            WireSettingsEvents();
            Get<ComboBox>("ResultRowBox").SelectionChanged += delegate { UpdateSelectedReport(); };
            Click("GoCollectButton", () => ShowPage("collect"));
            Click("ShowRunLogButton", () => ShowPage("logs"));
            Click("RunButton", StartCollection);
            Click("Last7Button", () => SetDates(7));
            Click("Last30Button", () => SetDates(30));
            Click("EditQueryButton", () => { if (current != null) FillInputs(current.Summary); ShowPage("collect"); });
            Click("ResetPageButton", ResetPage);
            Click("FolderButton", () => { Directory.CreateDirectory(resultsDirectory); ShellOpen(resultsDirectory); });
            Click("OpenJsonButton", () => { if (current != null) ShellOpen(current.DataPath); });
            Click("RefreshHistoryButton", RefreshHistory);
            Click("LoadHistoryButton", OpenHistorySelection);
            Get<DataGrid>("HistoryGrid").MouseDoubleClick += delegate { try { OpenHistorySelection(); } catch (Exception error) { ShowError(error); } };
            Click("ClearLogButton", () => Get<TextBox>("LogBox").Clear());
            Click("MinimizeButton", () => Window.WindowState = WindowState.Minimized);
            Click("MaximizeButton", () => Window.WindowState = Window.WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized);
            Click("CloseButton", () => Window.Close());
            Window.Closing += delegate(object sender, System.ComponentModel.CancelEventArgs closing) {
                if (SessionIsEnding) return;
                if (!options.IsTest && options.Preview == null && TryHideToTray(closing)) return;
                if (inspectionRunning) { closing.Cancel = true; ShowPage("inspection"); SetText("InspectNotice", "巡检正在执行，请等待本次运行完成。"); return; }
                if (listingRunning) { closing.Cancel = true; ShowPage("listing"); SetText("ListingNotice", "竞品采集正在运行，请等待结果保存。"); return; }
                if (collector != null && !collector.HasExited) { closing.Cancel = true; Notice("采集正在进行，请等待结束后再关闭窗口。"); ShowPage("collect"); }
            };
        }

        private void ShellOpen(string path) { Process.Start(new ProcessStartInfo(path) { UseShellExecute = true }); }

        private void SetDates(int days)
        {
            updatingDates = true;
            Get<DatePicker>("FromPicker").SelectedDate = DateTime.Today.AddDays(-days);
            Get<DatePicker>("ToPicker").SelectedDate = DateTime.Today.AddDays(-1);
            Get<ComboBox>("CollectPeriodBox").SelectedValue = days == 7 ? "prev7" : "prev30";
            updatingDates = false;
            UpdateQueryPreview();
        }

        private void ResetPage()
        {
            if (collector != null) return;
            current = null;
            LastResultPath = null;
            Get<ComboBox>("TypeBox").SelectedIndex = 0;
            Get<ComboBox>("MatchBox").SelectedIndex = 0;
            Get<TextBox>("ValueBox").Clear();
            Get<ComboBox>("SourceBox").SelectedIndex = 0;
            Get<ComboBox>("CurrencyBox").SelectedIndex = 0;
            Get<ComboBox>("CountryBox").SelectedIndex = 0;
            Get<ComboBox>("ShopBox").Text = "";
            Get<DatePicker>("FromPicker").SelectedDate = null;
            Get<DatePicker>("ToPicker").SelectedDate = null;
            Get<ComboBox>("ResultRowBox").ItemsSource = null;
            Get<DataGrid>("VariantGrid").ItemsSource = null;
            Get<TextBox>("ResultInfoBox").Clear(); Get<TextBox>("ResultJsonBox").Clear();
            SetText("ResultJsonNotice", "");
            Get<UIElement>("ResultJsonBar").Visibility = Visibility.Collapsed;
            Get<RadioButton>("ResultRecordsTab").IsChecked = true;
            Get<UIElement>("ResultScroll").Visibility = Visibility.Collapsed;
            Get<UIElement>("EmptyResults").Visibility = Visibility.Visible;
            SetText("EmptyResultsText", "还没有采集结果");
            Get<TextBox>("LogBox").Clear();
            Notice(""); Stage(0); Status("就绪"); ShowPage("collect");
        }

        private void SetText(string name, string text) { Get<TextBlock>(name).Text = text; }
        private static Brush Color(string color) { return (Brush)new BrushConverter().ConvertFromString(color); }
        private void Status(string text, string color = null)
        {
            bool isError = color != null && (color.IndexOf("F3", StringComparison.OrdinalIgnoreCase) >= 0 || color.IndexOf("ED", StringComparison.OrdinalIgnoreCase) >= 0 || color == "error");
            lastStatusText = text;
            lastStatusIsError = isError;
            SetText("StatusText", text);
            var accent = ThemeManager.Brush(isError ? "DangerBrush" : "AccentBrush");
            var pillBg = ThemeManager.Brush(isError ? "DangerSoftBg" : "AccentSoftBg");
            var pillBorder = ThemeManager.Brush(isError ? "DangerBrush" : "AccentBorderBrush");
            Get<System.Windows.Shapes.Ellipse>("StatusDot").Fill = accent;
            Get<TextBlock>("StatusText").Foreground = accent;
            var pill = Window.FindName("StatusPill") as Border;
            if (pill != null) { pill.Background = pillBg; pill.BorderBrush = pillBorder; }
        }
        private void RefreshThemeVisuals()
        {
            Status(lastStatusText, lastStatusIsError ? "error" : null);
            Stage(lastStageNumber);
            UpdateTaskInspector();
        }
        private const int MaxUiLogChars = 131072;
        private const int TrimUiLogTriggerChars = 147456;
        private const int KeepUiLogChars = 114688;
        private const string UiLogTrimHeader = "[较早界面日志已裁剪，完整输出已保存在本地日志文件]";

        private static string TrimUiLogTail(string combined, int keepChars)
        {
            if (combined.Length <= keepChars) return combined;
            int cut = combined.Length - keepChars;
            if (cut < combined.Length && char.IsLowSurrogate(combined[cut])) cut++;
            int nextNewline = combined.IndexOf('\n', cut, Math.Min(512, combined.Length - cut));
            if (nextNewline >= 0 && nextNewline + 1 < combined.Length) cut = nextNewline + 1;
            return UiLogTrimHeader + Environment.NewLine + combined.Substring(cut);
        }

        private void Notice(string text) { SetText("FormNotice", text); Get<TextBlock>("FormNotice").Visibility = text.Length > 0 ? Visibility.Visible : Visibility.Collapsed; }
        private void AddLog(string text)
        {
            var box = Get<TextBox>("LogBox");
            string chunk = (text ?? "") + Environment.NewLine;
            if (chunk.Length > MaxUiLogChars || box.Text.Length + chunk.Length > TrimUiLogTriggerChars)
            {
                box.Text = TrimUiLogTail(box.Text + chunk, KeepUiLogChars);
            }
            else
            {
                box.AppendText(chunk);
            }
            box.ScrollToEnd();
        }
        internal void ShowError(Exception error) { Status("操作未完成", "#F3A38F"); AddLog(error.Message); ShowPage("logs"); }

        private void ShowPage(string page)
        {
            foreach (string name in new[] { "CollectPage", "ResultsPage", "HistoryPage", "LogsPage", "AutomationPage", "McpPage", "MonitorPage", "SettingsPage", "InspectionPage", "ListingPage" }) Get<UIElement>(name).Visibility = Visibility.Collapsed;
            string panel, nav, heading, subtitle;
            switch (page)
            {
                case "results": panel = "ResultsPage"; nav = "NavResults"; heading = "采集结果"; subtitle = "每次采集，都有清楚的来源与数据范围。"; break;
                case "history": panel = "HistoryPage"; nav = "NavHistory"; heading = "历史结果"; subtitle = "本机保存的采集批次，随时打开并核对。"; break;
                case "logs": panel = "LogsPage"; nav = "NavLogs"; heading = "运行日志"; subtitle = "查看本次采集进度与错误信息"; break;
                case "automation": panel = "AutomationPage"; nav = "NavAutomation"; heading = "采集自动化"; subtitle = "让重复查询，按计划完成。"; break;
                case "mcp": panel = "McpPage"; nav = "NavMcp"; heading = "连接设置"; subtitle = "同一个数据源，两种采集方式。"; break;
                case "settings": panel = "SettingsPage"; nav = "NavSettings"; heading = "设置"; subtitle = "管理采集统计口径与窗口后台运行。"; break;
                case "monitor": panel = "MonitorPage"; nav = "NavMonitor"; heading = "监控与提醒"; subtitle = "关注 FBA 可售库存与售后站内信，按设置的周期静默检查。"; break;
                case "inspection": panel = "InspectionPage"; nav = "NavInspection"; heading = "店铺巡检"; subtitle = "比较两期表现，汇总广告与库存。"; break;
                case "listing": panel = "ListingPage"; nav = "NavListing"; heading = "上新品"; subtitle = "从目标类目的畅销榜收集竞品 Listing。"; break;
                default: panel = "CollectPage"; nav = "NavCollect"; heading = "新建采集"; subtitle = "选定数据范围，立即获取或保存为定时任务。"; break;
            }
            Get<UIElement>(panel).Visibility = Visibility.Visible;
            SetText("PageHeading", heading); SetText("PageSubtitle", subtitle);
            SetText("BreadcrumbText", heading);
            Get<Button>("ResetPageButton").Visibility = page == "collect" || page == "results" ? Visibility.Visible : Visibility.Collapsed;
            if (Get<RadioButton>(nav).IsChecked != true) Get<RadioButton>(nav).IsChecked = true;
        }

        private void Stage(int number)
        {
            lastStageNumber = number;
            for (int index = 1; index <= 3; index++)
            {
                bool active = index <= number;
                var dot = Get<Border>("Step" + index + "Dot");
                dot.Background = ThemeManager.Brush(active ? "StepDoneBg" : "StepIdleBg");
                var label = dot.Child as TextBlock;
                if (label != null) label.Foreground = ThemeManager.Brush(active ? "StepDoneFg" : "StepIdleFg");
            }
        }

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

        public void Dispose() { DisposeTray(); runTimer.Stop(); if (automationTimer != null) automationTimer.Stop(); if (featureTimer != null) featureTimer.Stop(); if (listingCooldownTimer != null) listingCooldownTimer.Stop(); CloseWriters(); if (collector != null) collector.Dispose(); }
    }
}
