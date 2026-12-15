using System.Runtime.InteropServices;
using System.Text;

namespace WinGuiDriver;

/// <summary>
/// Best-effort accessibility tree of the foreground window: raw UI Automation COM first,
/// child-window enumeration fallback so the "uia" field is never missing.
/// </summary>
internal static class UiaTree
{
    private const int MaxDepth = 4;
    private const int MaxNodes = 120;
    private const int MaxChars = 6000;
    private const int OutputSoftLimit = 5880; // reserve room for the truncation marker

    private static readonly Guid ClsidUiaAutomation = new("FF48DBA4-60EF-4201-AA87-54103EEF594E");

    public static string Build(IntPtr foregroundHwnd)
    {
        try
        {
            string? uia = TryBuildUia(foregroundHwnd);
            if (!string.IsNullOrEmpty(uia)) return uia;
        }
        catch (Exception ex)
        {
            Log.Diag("UIA tree failed: " + ex.GetType().Name + ": " + ex.Message + "; using child-window fallback");
        }
        try
        {
            string fallback = BuildFallback(foregroundHwnd);
            if (!string.IsNullOrEmpty(fallback)) return fallback;
        }
        catch (Exception ex)
        {
            Log.Diag("UIA fallback tree failed: " + ex.Message);
        }
        return "- Window \"\" [window] (0,0,0,0)";
    }

    // ------------------------------------------------------------------ real UI Automation

    private sealed class WalkState
    {
        public readonly StringBuilder Sb = new();
        public IUIAutomationTreeWalker? Walker;
        public int Nodes;
        public int DepthLimit = MaxDepth;
        public int NodeLimit = MaxNodes;
        public int CharLimit = OutputSoftLimit;
        public bool Truncated;
        public bool Stopped;
    }

    private static string? TryBuildUia(IntPtr foregroundHwnd)
    {
        Type? comType = Type.GetTypeFromCLSID(ClsidUiaAutomation);
        if (comType == null) return null;
        object? instance;
        try
        {
            instance = Activator.CreateInstance(comType);
        }
        catch (Exception ex)
        {
            Log.Diag("UIA COM activation failed: " + ex.Message);
            return null;
        }
        if (instance is not IUIAutomation uia)
        {
            return null;
        }

        IUIAutomationElement? root = null;
        IUIAutomationTreeWalker? walker = null;
        try
        {
            if (foregroundHwnd != IntPtr.Zero)
            {
                try
                {
                    if (uia.ElementFromHandle(foregroundHwnd, out root) != 0) root = null;
                }
                catch (Exception ex)
                {
                    Log.Diag("UIA ElementFromHandle failed: " + ex.Message);
                    root = null;
                }
            }
            if (root == null)
            {
                if (uia.GetRootElement(out root) != 0) root = null;
            }
            if (root == null) return null;

            if (uia.get_ControlViewWalker(out walker) != 0 || walker == null) return null;

            var state = new WalkState { Walker = walker };
            WalkElement(root, 0, state);
            if (state.Nodes == 0) return null;

            var sb = state.Sb;
            if (state.Truncated)
            {
                const string marker = "\n... (truncated)";
                if (sb.Length + marker.Length <= MaxChars) sb.Append(marker);
            }
            string result = sb.ToString().TrimEnd('\n');
            if (result.Length > MaxChars) result = result.Substring(0, MaxChars);
            return result;
        }
        finally
        {
            ReleaseCom(walker);
            ReleaseCom(root);
        }
    }

    private static void WalkElement(IUIAutomationElement element, int depth, WalkState state)
    {
        if (state.Stopped) return;
        if (state.Nodes >= state.NodeLimit)
        {
            state.Truncated = true;
            return;
        }

        string line = FormatUiaLine(element, depth);
        if (state.Sb.Length + line.Length + 1 > state.CharLimit)
        {
            state.Truncated = true;
            state.Stopped = true;
            return;
        }
        state.Sb.Append(line).Append('\n');
        state.Nodes++;

        if (depth >= state.DepthLimit) return;
        if (state.Walker == null) return;

        IUIAutomationElement? child = null;
        try
        {
            if (state.Walker.GetFirstChildElement(element, out child) != 0) child = null;
        }
        catch
        {
            child = null;
        }

        while (child != null && !state.Stopped)
        {
            IUIAutomationElement? current = child;
            IUIAutomationElement? next = null;
            try
            {
                WalkElement(current, depth + 1, state);
                if (!state.Stopped && state.Nodes < state.NodeLimit)
                {
                    try
                    {
                        if (state.Walker.GetNextSiblingElement(current, out next) != 0) next = null;
                    }
                    catch
                    {
                        next = null;
                    }
                }
            }
            finally
            {
                ReleaseCom(current);
            }
            child = next;
        }
    }

    private static string FormatUiaLine(IUIAutomationElement element, int depth)
    {
        string name = "";
        int controlType = 0;
        NativeMethods.RECT rect = default;

        try
        {
            if (element.get_CurrentName(out string? n) == 0 && n != null) name = n;
        }
        catch { }
        try
        {
            if (element.get_CurrentControlType(out int ct) == 0) controlType = ct;
        }
        catch { }
        try
        {
            if (element.get_CurrentBoundingRectangle(out NativeMethods.RECT r) == 0) rect = r;
        }
        catch { }

        name = Sanitize(name, 80);
        string typeName = ControlTypeName(controlType);
        string role = typeName.ToLowerInvariant();
        string indent = new(' ', Math.Clamp(depth, 0, 10) * 2);
        return $"{indent}- {typeName} \"{name}\" [{role}] ({rect.left},{rect.top},{rect.Width},{rect.Height})";
    }

    private static string ControlTypeName(int controlType) => controlType switch
    {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        50039 => "SemanticZoom",
        50040 => "AppBar",
        _ => "Custom"
    };

    // ------------------------------------------------------------------ fallback: child window enumeration

    private static string BuildFallback(IntPtr foregroundHwnd)
    {
        IntPtr root = foregroundHwnd;
        if (root == IntPtr.Zero || !NativeMethods.IsWindow(root))
            root = NativeMethods.GetForegroundWindow();
        if (root == IntPtr.Zero || !NativeMethods.IsWindow(root))
            root = NativeMethods.GetDesktopWindow();
        if (root == IntPtr.Zero) return "";

        var descendants = new List<IntPtr>();
        NativeMethods.EnumWindowsProc callback = (IntPtr hwnd, IntPtr lParam) =>
        {
            if (descendants.Count < 2000) descendants.Add(hwnd);
            return true;
        };
        NativeMethods.EnumChildWindows(root, callback, IntPtr.Zero);
        GC.KeepAlive(callback);

        var sb = new StringBuilder();
        int lines = 0;
        bool truncated = false;

        string rootTitle = Sanitize(WindowManager.GetWindowTitle(root), 100);
        WindowManager.GetBounds(root, out int rx, out int ry, out int rw, out int rh);
        sb.Append($"- Window \"{rootTitle}\" [window] ({rx},{ry},{rw},{rh})\n");
        lines++;

        foreach (var hwnd in descendants)
        {
            if (lines >= MaxNodes)
            {
                truncated = true;
                break;
            }
            if (!NativeMethods.IsWindowVisible(hwnd)) continue;
            string cls = WindowManager.GetWindowClass(hwnd);
            string title = Sanitize(WindowManager.GetWindowTitle(hwnd), 80);
            if (cls.Length == 0 && title.Length == 0) continue;

            // Compute depth relative to root (capped at MaxDepth).
            int depth = 1;
            IntPtr p = NativeMethods.GetParent(hwnd);
            int guard = 0;
            while (p != IntPtr.Zero && p != root && depth <= MaxDepth + 1 && guard++ < 64)
            {
                depth++;
                p = NativeMethods.GetParent(p);
            }
            if (p == IntPtr.Zero) depth = 1;
            depth = Math.Clamp(depth, 1, MaxDepth);

            WindowManager.GetBounds(hwnd, out int x, out int y, out int w, out int h);
            string label = title.Length > 0 ? title : cls;
            string role = cls.Length > 0 ? cls.ToLowerInvariant() : "control";
            string indent = new(' ', depth * 2);
            string line = $"{indent}- Control \"{label}\" [{role}] ({x},{y},{w},{h})\n";
            if (sb.Length + line.Length > MaxChars)
            {
                truncated = true;
                break;
            }
            sb.Append(line);
            lines++;
        }

        if (truncated)
        {
            const string marker = "... (truncated)";
            if (sb.Length + marker.Length <= MaxChars) sb.Append(marker).Append('\n');
        }
        string result = sb.ToString().TrimEnd('\n');
        if (result.Length > MaxChars) result = result.Substring(0, MaxChars);
        return result;
    }

    private static string Sanitize(string? s, int maxLen)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder(Math.Min(s.Length, maxLen + 4));
        bool lastSpace = false;
        foreach (char c in s)
        {
            char ch = c is '\r' or '\n' or '\t' or '\0' ? ' ' : c;
            if (ch == ' ')
            {
                if (lastSpace) continue;
                lastSpace = true;
            }
            else
            {
                lastSpace = false;
            }
            if (char.IsControl(ch)) continue;
            sb.Append(ch);
            if (sb.Length >= maxLen + 3) break;
        }
        string result = sb.ToString().Trim();
        if (result.Length > maxLen) result = result.Substring(0, maxLen - 3) + "...";
        return result;
    }

    private static void ReleaseCom(object? o)
    {
        if (o == null) return;
        try
        {
            if (Marshal.IsComObject(o)) Marshal.FinalReleaseComObject(o);
        }
        catch { }
    }

    // ------------------------------------------------------------------ UIA COM interop

    [StructLayout(LayoutKind.Sequential)]
    private struct UiaRect
    {
        public int left;
        public int top;
        public int right;
        public int bottom;
    }

    // IUIAutomation: IUnknown + slots 1..12 (GetRootElement=3, ElementFromHandle=4, get_ControlViewWalker=12).
    [ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomation
    {
        [PreserveSig] int S01_CompareElements();
        [PreserveSig] int S02_CompareRuntimeIds();
        [PreserveSig] int GetRootElement([MarshalAs(UnmanagedType.Interface)] out IUIAutomationElement? root);
        [PreserveSig] int ElementFromHandle(IntPtr hwnd, [MarshalAs(UnmanagedType.Interface)] out IUIAutomationElement? element);
        [PreserveSig] int S05_ElementFromPoint();
        [PreserveSig] int S06_GetFocusedElement();
        [PreserveSig] int S07_GetRootElementBuildCache();
        [PreserveSig] int S08_ElementFromHandleBuildCache();
        [PreserveSig] int S09_ElementFromPointBuildCache();
        [PreserveSig] int S10_GetFocusedElementBuildCache();
        [PreserveSig] int S11_CreateTreeWalker();
        [PreserveSig] int get_ControlViewWalker([MarshalAs(UnmanagedType.Interface)] out IUIAutomationTreeWalker? walker);
    }

    // IUIAutomationTreeWalker: IUnknown + slots 1..4 (GetFirstChildElement=2, GetNextSiblingElement=4).
    [ComImport, Guid("4042c624-389c-4afc-a630-9df854a541fc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationTreeWalker
    {
        [PreserveSig] int GetParentElement([MarshalAs(UnmanagedType.Interface)] IUIAutomationElement element,
            [MarshalAs(UnmanagedType.Interface)] out IUIAutomationElement? parent);
        [PreserveSig] int GetFirstChildElement([MarshalAs(UnmanagedType.Interface)] IUIAutomationElement element,
            [MarshalAs(UnmanagedType.Interface)] out IUIAutomationElement? first);
        [PreserveSig] int S03_GetLastChildElement();
        [PreserveSig] int GetNextSiblingElement([MarshalAs(UnmanagedType.Interface)] IUIAutomationElement element,
            [MarshalAs(UnmanagedType.Interface)] out IUIAutomationElement? next);
    }

    // IUIAutomationElement: get_CurrentControlType=19, get_CurrentName=21, get_CurrentBoundingRectangle=41.
    [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationElement
    {
        [PreserveSig] int S01_SetFocus();
        [PreserveSig] int S02_GetRuntimeId();
        [PreserveSig] int S03_FindFirst();
        [PreserveSig] int S04_FindAll();
        [PreserveSig] int S05_FindFirstBuildCache();
        [PreserveSig] int S06_FindAllBuildCache();
        [PreserveSig] int S07_BuildUpdatedCache();
        [PreserveSig] int S08_GetCurrentPropertyValue();
        [PreserveSig] int S09_GetCurrentPropertyValueEx();
        [PreserveSig] int S10_GetCachedPropertyValue();
        [PreserveSig] int S11_GetCachedPropertyValueEx();
        [PreserveSig] int S12_GetCurrentPatternAs();
        [PreserveSig] int S13_GetCachedPatternAs();
        [PreserveSig] int S14_GetCurrentPattern();
        [PreserveSig] int S15_GetCachedPattern();
        [PreserveSig] int S16_GetCachedParent();
        [PreserveSig] int S17_GetCachedChildren();
        [PreserveSig] int S18_get_CurrentProcessId();
        [PreserveSig] int get_CurrentControlType(out int retVal);
        [PreserveSig] int S20_get_CurrentLocalizedControlType();
        [PreserveSig] int get_CurrentName([MarshalAs(UnmanagedType.BStr)] out string? retVal);
        [PreserveSig] int S22_get_CurrentAcceleratorKey();
        [PreserveSig] int S23_get_CurrentAccessKey();
        [PreserveSig] int S24_get_CurrentHasKeyboardFocus();
        [PreserveSig] int S25_get_CurrentIsKeyboardFocusable();
        [PreserveSig] int S26_get_CurrentIsEnabled();
        [PreserveSig] int S27_get_CurrentAutomationId();
        [PreserveSig] int S28_get_CurrentClassName();
        [PreserveSig] int S29_get_CurrentHelpText();
        [PreserveSig] int S30_get_CurrentCulture();
        [PreserveSig] int S31_get_CurrentIsControlElement();
        [PreserveSig] int S32_get_CurrentIsContentElement();
        [PreserveSig] int S33_get_CurrentIsPassword();
        [PreserveSig] int S34_get_CurrentNativeWindowHandle();
        [PreserveSig] int S35_get_CurrentItemType();
        [PreserveSig] int S36_get_CurrentIsOffscreen();
        [PreserveSig] int S37_get_CurrentOrientation();
        [PreserveSig] int S38_get_CurrentFrameworkId();
        [PreserveSig] int S39_get_CurrentIsRequiredForForm();
        [PreserveSig] int S40_get_CurrentItemStatus();
        [PreserveSig] int get_CurrentBoundingRectangle(out NativeMethods.RECT retVal);
    }
}
