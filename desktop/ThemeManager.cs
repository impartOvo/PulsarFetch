using System;
using System.IO;
using System.Reflection;
using System.Windows;
using System.Windows.Markup;
using System.Windows.Media;

namespace ProductDiagnosis
{
    internal static class ThemeManager
    {
        internal const string DefaultTheme = "obsidian";
        internal const string WarmAtelierTheme = "warm-atelier";

        private static ResourceDictionary activeTheme;
        private static ResourceDictionary controlStyles;
        internal static string CurrentTheme { get; private set; }

        internal static string Normalize(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return DefaultTheme;
            string value = name.Trim().ToLowerInvariant();
            if (value == WarmAtelierTheme || value == "warm" || value == "c") return WarmAtelierTheme;
            return DefaultTheme;
        }

        internal static void Initialize(string themeName)
        {
            string normalized = Normalize(themeName);
            var resources = EnsureAppResources();
            if (controlStyles == null) controlStyles = LoadDictionary("ProductDiagnosis.styles.controls.xaml");
            ApplyInternal(resources, normalized);
            if (!resources.MergedDictionaries.Contains(controlStyles)) resources.MergedDictionaries.Add(controlStyles);
        }

        internal static void Apply(string themeName)
        {
            string normalized = Normalize(themeName);
            var resources = EnsureAppResources();
            ApplyInternal(resources, normalized);
        }

        internal static Brush Brush(string key, string fallback = "#38BDF8")
        {
            if (Application.Current != null)
            {
                var found = Application.Current.TryFindResource(key) as Brush;
                if (found != null) return found;
            }
            return (Brush)new BrushConverter().ConvertFromString(fallback);
        }

        private static ResourceDictionary EnsureAppResources()
        {
            if (Application.Current == null) throw new InvalidOperationException("WPF 应用上下文尚未初始化。");
            if (Application.Current.Resources == null) Application.Current.Resources = new ResourceDictionary();
            return Application.Current.Resources;
        }

        private static void ApplyInternal(ResourceDictionary resources, string normalized)
        {
            string resourceName = normalized == WarmAtelierTheme
                ? "ProductDiagnosis.theme.warm-atelier.xaml"
                : "ProductDiagnosis.theme.obsidian.xaml";
            var nextTheme = LoadDictionary(resourceName);
            if (activeTheme != null)
            {
                int index = resources.MergedDictionaries.IndexOf(activeTheme);
                if (index >= 0) resources.MergedDictionaries[index] = nextTheme;
                else resources.MergedDictionaries.Insert(0, nextTheme);
            }
            else
            {
                resources.MergedDictionaries.Insert(0, nextTheme);
            }
            activeTheme = nextTheme;
            CurrentTheme = normalized;
        }

        private static ResourceDictionary LoadDictionary(string manifestName)
        {
            var assembly = Assembly.GetExecutingAssembly();
            using (Stream stream = assembly.GetManifestResourceStream(manifestName))
            {
                if (stream == null) throw new InvalidOperationException("缺少主题样式资源：" + manifestName);
                return (ResourceDictionary)XamlReader.Load(stream);
            }
        }
    }
}
