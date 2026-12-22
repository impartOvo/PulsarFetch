using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Controls;

namespace ProductDiagnosis
{
    internal sealed partial class NativeWindow
    {
        private bool closeToTray, returnsByOrderDate, sidebarCollapsed, exitRequested;
        private string appTheme = ThemeManager.DefaultTheme;
        private volatile bool sessionEnding;
        private const int SmShuttingDown = 0x2000;
        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int index);

        private static bool WindowsSessionIsEnding { get { return GetSystemMetrics(SmShuttingDown) != 0; } }
        private bool SessionIsEnding { get { return sessionEnding || WindowsSessionIsEnding; } }
        private bool CanRefreshVisibleWindow { get { return Window.IsVisible && Window.WindowState != WindowState.Minimized && !SessionIsEnding; } }

        private void UpdateRefreshTimers()
        {
            bool enabled = CanRefreshVisibleWindow;
            automationTimer.IsEnabled = enabled;
            featureTimer.IsEnabled = enabled;
        }

        private void BeginSessionEnd()
        {
            sessionEnding = true;
            UpdateRefreshTimers();
        }

        private void EnsureSessionActive()
        {
            if (SessionIsEnding) throw new OperationCanceledException("Windows 正在结束会话。");
        }

        private System.Windows.Forms.NotifyIcon trayIcon;
        private string SettingsPath { get { return Path.Combine(automationDataRoot, ".private", "app-settings.json"); } }
        private Dictionary<string, object> ReadAppPreferences()
        {
            return File.Exists(SettingsPath) ? CopyObject(ReportData.Serializer().DeserializeObject(File.ReadAllText(SettingsPath, Encoding.UTF8))) : new Dictionary<string, object>();
        }
        private void InitializeSettings()
        {
            try {
                object value; var settings = ReadAppPreferences();
                closeToTray = settings.TryGetValue("closeToTray", out value) && value is bool && (bool)value;
                returnsByOrderDate = settings.TryGetValue("returnsByOrderDate", out value) && value is bool && (bool)value;
                sidebarCollapsed = settings.TryGetValue("sidebarCollapsed", out value) && value is bool && (bool)value;
                string savedTheme = settings.TryGetValue("theme", out value) ? ReportData.Text(value) : "";
                appTheme = ThemeManager.Normalize(!string.IsNullOrEmpty(options.Theme) ? options.Theme : savedTheme);
                EnsureTray();
            } catch (Exception error) { closeToTray = false; sidebarCollapsed = false; appTheme = ThemeManager.Normalize(options.Theme); SetText("SettingsNotice", "设置读取失败：" + error.Message); }
            ThemeManager.Apply(appTheme);
            SyncThemeSelection();
            ApplySidebarState(sidebarCollapsed);
            RefreshThemeVisuals();
            Get<CheckBox>("CloseToTrayBox").IsChecked = closeToTray;
            Get<CheckBox>("ReturnsByOrderDateBox").IsChecked = returnsByOrderDate;
            Window.IsVisibleChanged += delegate { UpdateRefreshTimers(); };
            Window.StateChanged += delegate { UpdateRefreshTimers(); };
            if (Application.Current != null) Application.Current.SessionEnding += delegate { BeginSessionEnd(); };
        }
        private void SyncThemeSelection()
        {
            var obsidian = Window.FindName("ThemeObsidianRadio") as RadioButton;
            var warm = Window.FindName("ThemeWarmRadio") as RadioButton;
            if (obsidian != null) obsidian.IsChecked = appTheme != ThemeManager.WarmAtelierTheme;
            if (warm != null) warm.IsChecked = appTheme == ThemeManager.WarmAtelierTheme;
        }
        private void ApplySidebarState(bool collapsed)
        {
            sidebarCollapsed = collapsed;
            var col = Window.FindName("SidebarColumn") as ColumnDefinition;
            if (col != null) col.Width = new GridLength(collapsed ? 64 : 212);
            Visibility textVis = collapsed ? Visibility.Collapsed : Visibility.Visible;
            Visibility sepVis = collapsed ? Visibility.Visible : Visibility.Collapsed;
            foreach (string name in new[] {
                "BrandTitleText", "BrandVersionPill", "WorkspaceStatusRow", "FolderButtonLabel",
                "NavGroup1", "NavGroup2", "NavGroup3",
                "NavLabelAutomation", "NavLabelInspection", "NavLabelListing", "NavLabelCollect",
                "NavLabelHistory", "NavLabelResults", "NavLabelMonitor",
                "NavLabelMcp", "NavLabelSettings", "NavLabelLogs"
            }) {
                var el = Window.FindName(name) as UIElement;
                if (el != null) el.Visibility = textVis;
            }
            foreach (string name in new[] { "NavSep1", "NavSep2" }) {
                var sep = Window.FindName(name) as UIElement;
                if (sep != null) sep.Visibility = sepVis;
            }
            foreach (string name in new[] {
                "NavAutomation", "NavInspection", "NavListing", "NavCollect",
                "NavHistory", "NavResults", "NavMonitor",
                "NavMcp", "NavSettings", "NavLogs"
            }) {
                var nav = Window.FindName(name) as RadioButton;
                if (nav != null) {
                    nav.Margin = collapsed ? new Thickness(7, 2, 7, 2) : new Thickness(10, 2, 10, 2);
                    nav.HorizontalContentAlignment = collapsed ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
                }
            }
            var brandGrid = Window.FindName("BrandHeaderGrid") as FrameworkElement;
            if (brandGrid != null) brandGrid.Margin = collapsed ? new Thickness(0, 20, 0, 18) : new Thickness(18, 20, 14, 18);
            var logoStack = Window.FindName("BrandLogoStack") as FrameworkElement;
            if (logoStack != null) logoStack.HorizontalAlignment = collapsed ? HorizontalAlignment.Center : HorizontalAlignment.Left;
            var logoIcon = Window.FindName("BrandLogoIcon") as FrameworkElement;
            if (logoIcon != null) logoIcon.Margin = collapsed ? new Thickness(0) : new Thickness(0, 0, 10, 0);
            var folderIcon = Window.FindName("FolderButtonIcon") as FrameworkElement;
            if (folderIcon != null) folderIcon.Margin = collapsed ? new Thickness(0) : new Thickness(0, 0, 8, 0);
            var footer = Window.FindName("SidebarFooter") as FrameworkElement;
            if (footer != null) footer.Margin = collapsed ? new Thickness(10, 12, 10, 16) : new Thickness(12, 12, 12, 16);
            var toggleBtn = Window.FindName("SidebarToggleButton") as Button;
            if (toggleBtn != null) {
                toggleBtn.Content = collapsed ? "\uE89F" : "\uE8A0";
                toggleBtn.ToolTip = collapsed ? "展开侧栏" : "收起侧栏";
            }
        }
        private void SaveAppPreferences(bool enabled, bool byOrderDate, string theme = null, bool? collapsed = null)
        {
            string targetTheme = ThemeManager.Normalize(theme ?? appTheme);
            bool targetCollapsed = collapsed ?? sidebarCollapsed;
            var settings = ReadAppPreferences(); settings["version"] = 1; settings["closeToTray"] = enabled;
            settings["returnsByOrderDate"] = byOrderDate;
            settings["theme"] = targetTheme;
            settings["sidebarCollapsed"] = targetCollapsed;
            // Create the recovery entry before enabling hide-on-close.
            bool previous = closeToTray; closeToTray = enabled;
            try {
                EnsureTray(); Directory.CreateDirectory(Path.GetDirectoryName(SettingsPath));
                string temporary = SettingsPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
                try { File.WriteAllText(temporary, ReportData.Serializer().Serialize(settings), new UTF8Encoding(false)); if (File.Exists(SettingsPath)) File.Replace(temporary, SettingsPath, null); else File.Move(temporary, SettingsPath); }
                finally { if (File.Exists(temporary)) File.Delete(temporary); }
                returnsByOrderDate = byOrderDate;
                appTheme = targetTheme;
                sidebarCollapsed = targetCollapsed;
            } catch { closeToTray = previous; EnsureTray(); throw; }
        }
        private void EnsureTray()
        {
            if (!closeToTray) { if (!Window.IsVisible && Window.IsLoaded) RestoreFromTray(); DisposeTray(); return; }
            if (trayIcon != null) return;
            var icon = new System.Windows.Forms.NotifyIcon();
            try {
                icon.Icon = System.Drawing.Icon.ExtractAssociatedIcon(System.Reflection.Assembly.GetExecutingAssembly().Location);
                icon.Text = "PulsarFetch · 后台运行";
                var menu = new System.Windows.Forms.ContextMenuStrip();
                menu.Items.Add("打开主界面", null, delegate { Window.Dispatcher.BeginInvoke(new Action(RestoreFromTray)); });
                menu.Items.Add("设置", null, delegate { Window.Dispatcher.BeginInvoke(new Action(delegate { RestoreFromTray(); ShowPage("settings"); })); });
                menu.Items.Add(new System.Windows.Forms.ToolStripSeparator());
                menu.Items.Add("退出软件", null, delegate { Window.Dispatcher.BeginInvoke(new Action(ExitFromTray)); });
                icon.ContextMenuStrip = menu;
                icon.DoubleClick += delegate { Window.Dispatcher.BeginInvoke(new Action(RestoreFromTray)); };
                icon.Visible = true; trayIcon = icon;
            } catch { icon.Dispose(); throw; }
        }
        private void DisposeTray() { if (trayIcon != null) { trayIcon.Visible = false; var menu = trayIcon.ContextMenuStrip; var icon = trayIcon.Icon; trayIcon.Dispose(); trayIcon = null; if (menu != null) menu.Dispose(); if (icon != null) icon.Dispose(); } }
        internal void RestoreFromTray() { if (SessionIsEnding) return; Window.Show(); Window.ShowInTaskbar = true; if (Window.WindowState == WindowState.Minimized) Window.WindowState = WindowState.Normal; Window.Activate(); }
        private void HideInTray() { EnsureTray(); if (trayIcon == null) throw new InvalidOperationException("托盘尚未就绪。"); Window.Hide(); Window.ShowInTaskbar = false; }
        private bool TryHideToTray(System.ComponentModel.CancelEventArgs closing)
        {
            if (!closeToTray || exitRequested || SessionIsEnding) return false;
            try { closing.Cancel = true; HideInTray(); return true; }
            catch (Exception error) { closing.Cancel = true; RestoreFromTray(); ShowError(error); return true; }
        }
        private void ExitFromTray()
        {
            if (inspectionRunning || listingRunning || (collector != null && !collector.HasExited)) RestoreFromTray();
            exitRequested = true; Window.Close(); exitRequested = false;
        }
        private void WireSettingsEvents()
        {
            Get<RadioButton>("NavSettings").Checked += delegate { ShowPage("settings"); };
            var toggle = Get<CheckBox>("CloseToTrayBox");
            var returnToggle = Get<CheckBox>("ReturnsByOrderDateBox");
            RoutedEventHandler save = delegate {
                try { SaveAppPreferences(toggle.IsChecked == true, returnToggle.IsChecked == true); SetText("SettingsNotice", ""); }
                catch (Exception error) {
                    toggle.IsChecked = closeToTray; returnToggle.IsChecked = returnsByOrderDate;
                    SetText("SettingsNotice", "设置保存失败：" + error.Message);
                }
            };
            toggle.Click += save;
            returnToggle.Click += save;
            Action<string> switchTheme = delegate(string target) {
                string previousTheme = appTheme;
                try {
                    ThemeManager.Apply(target);
                    SaveAppPreferences(closeToTray, returnsByOrderDate, target);
                    SyncThemeSelection();
                    RefreshThemeVisuals();
                    SetText("SettingsNotice", "");
                } catch (Exception error) {
                    appTheme = previousTheme;
                    ThemeManager.Apply(previousTheme);
                    SyncThemeSelection();
                    RefreshThemeVisuals();
                    SetText("SettingsNotice", "主题切换保存失败：" + error.Message);
                }
            };
            Get<RadioButton>("ThemeObsidianRadio").Click += delegate { switchTheme(ThemeManager.DefaultTheme); };
            Get<RadioButton>("ThemeWarmRadio").Click += delegate { switchTheme(ThemeManager.WarmAtelierTheme); };
            Click("SidebarToggleButton", () => {
                bool next = !sidebarCollapsed;
                ApplySidebarState(next);
                try { SaveAppPreferences(closeToTray, returnsByOrderDate, appTheme, next); }
                catch { }
            });
        }
        private void SettingsSmokeCheck()
        {
            ShowPage("settings");
            var toggle = Get<CheckBox>("CloseToTrayBox");
            var returnToggle = Get<CheckBox>("ReturnsByOrderDateBox");
            Require(returnToggle.IsChecked == false, "退货退款默认应按发生时间统计。");
            returnToggle.IsChecked = true;
            returnToggle.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Require((bool)ReadAppPreferences()["returnsByOrderDate"], "退货退款统计口径未保存。");
            toggle.IsChecked = true;
            toggle.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Require((bool)ReadAppPreferences()["closeToTray"] && trayIcon != null, "后台运行设置未保存或托盘未创建。");
            Require(automationTimer.IsEnabled && featureTimer.IsEnabled, "窗口可见时应刷新任务与监控。");
            var closing = new System.ComponentModel.CancelEventArgs();
            Require(TryHideToTray(closing) && closing.Cancel && !Window.IsVisible && !Window.ShowInTaskbar, "关闭窗口未被接管到托盘。");
            Require(!automationTimer.IsEnabled && !featureTimer.IsEnabled, "托盘隐藏后仍在轮询。");
            listingRunning = true;
            try
            {
                SetText("ListingNotice", "");
                ExitFromTray();
                Require(Window.IsVisible && Window.ShowInTaskbar, "竞品采集中托盘退出未恢复主窗口。");
                Require(Get<UIElement>("ListingPage").IsVisible && Get<TextBlock>("ListingNotice").Text.Contains("竞品采集正在运行"),
                    "竞品采集中托盘退出未切换到上新品页或缺少运行提示。");
                Require(!exitRequested && automationTimer.IsEnabled && featureTimer.IsEnabled, "竞品采集中托盘退出后状态未恢复。");
            }
            finally { listingRunning = false; SetText("ListingNotice", ""); }
            ShowPage("settings");
            var hideAgain = new System.ComponentModel.CancelEventArgs();
            Require(TryHideToTray(hideAgain) && hideAgain.Cancel && !Window.IsVisible, "再次隐藏到托盘失败。");
            bool idleExitAllowed = false;
            System.ComponentModel.CancelEventHandler idleExitProbe = delegate(object sender, System.ComponentModel.CancelEventArgs e)
            {
                idleExitAllowed = !e.Cancel;
                e.Cancel = true;
            };
            Window.Closing += idleExitProbe;
            try { ExitFromTray(); }
            finally { Window.Closing -= idleExitProbe; }
            Require(idleExitAllowed && !exitRequested, "空闲时托盘退出不应被拦截。");
            RestoreFromTray(); Require(Window.IsVisible && Window.ShowInTaskbar, "托盘窗口恢复失败。");
            Require(automationTimer.IsEnabled && featureTimer.IsEnabled, "恢复窗口后没有恢复刷新。");
            exitRequested = true; Require(!TryHideToTray(new System.ComponentModel.CancelEventArgs()), "显式退出不应再次隐藏窗口。"); exitRequested = false;
            BeginSessionEnd();
            try
            {
                Require(!automationTimer.IsEnabled && !featureTimer.IsEnabled, "系统结束会话后仍在轮询。");
                Require(!TryHideToTray(new System.ComponentModel.CancelEventArgs()), "系统结束会话时不应退回托盘。");
                bool blocked = false;
                try { CallAutomation(new { action = "snapshot" }); }
                catch (OperationCanceledException) { blocked = true; }
                Require(blocked, "系统结束会话后仍可启动 Node。");
            }
            finally { sessionEnding = false; UpdateRefreshTimers(); }
            toggle.IsChecked = false;
            toggle.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Require(!(bool)ReadAppPreferences()["closeToTray"] && trayIcon == null, "关闭后台运行后托盘未释放。");
            Require((bool)ReadAppPreferences()["returnsByOrderDate"], "托盘设置覆盖了退货退款统计口径。");
            returnToggle.IsChecked = false;
            returnToggle.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Require(!(bool)ReadAppPreferences()["returnsByOrderDate"], "未恢复按退货退款发生时间统计。");
            var warmRadio = Get<RadioButton>("ThemeWarmRadio");
            var obsidianRadio = Get<RadioButton>("ThemeObsidianRadio");
            warmRadio.IsChecked = true;
            warmRadio.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Require(ThemeManager.CurrentTheme == ThemeManager.WarmAtelierTheme && ReportData.Text(ReadAppPreferences()["theme"]) == ThemeManager.WarmAtelierTheme, "暖沙纸墨主题切换或保存失败。");
            obsidianRadio.IsChecked = true;
            obsidianRadio.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Require(ThemeManager.CurrentTheme == ThemeManager.DefaultTheme && ReportData.Text(ReadAppPreferences()["theme"]) == ThemeManager.DefaultTheme, "脉冲曜石默认主题恢复失败。");
            var sidebarToggle = Get<Button>("SidebarToggleButton");
            sidebarToggle.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Require(sidebarCollapsed && (bool)ReadAppPreferences()["sidebarCollapsed"], "侧栏收起状态未生效或未保存。");
            sidebarToggle.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Require(!sidebarCollapsed && !(bool)ReadAppPreferences()["sidebarCollapsed"], "侧栏展开状态未恢复。");
        }
    }
}
