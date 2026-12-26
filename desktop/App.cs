using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Windows;
using System.Windows.Controls;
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

        public void Dispose() { DisposeTray(); runTimer.Stop(); if (automationTimer != null) automationTimer.Stop(); if (featureTimer != null) featureTimer.Stop(); if (listingCooldownTimer != null) listingCooldownTimer.Stop(); CloseWriters(); if (collector != null) collector.Dispose(); }
    }
}
