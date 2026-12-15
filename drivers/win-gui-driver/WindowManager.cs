using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace WinGuiDriver;

internal sealed class WindowInfo
{
    public long Hwnd { get; init; }
    public string Title { get; init; } = "";
    public string ProcessName { get; init; } = "";
    public uint Pid { get; init; }
    public int X { get; init; }
    public int Y { get; init; }
    public int Width { get; init; }
    public int Height { get; init; }
    public bool Minimized { get; init; }
    public bool Elevated { get; init; }
    public bool Foreground { get; init; }

    public Dictionary<string, object?> ToObject(bool includeGeometry)
    {
        var d = new Dictionary<string, object?>
        {
            ["hwnd"] = Hwnd,
            ["title"] = Title,
            ["process"] = ProcessName,
            ["pid"] = Pid,
            ["x"] = X,
            ["y"] = Y,
            ["width"] = Width,
            ["height"] = Height,
            ["minimized"] = Minimized,
            ["elevated"] = Elevated,
            ["foreground"] = Foreground
        };
        return d;
    }

    public Dictionary<string, object?> ToForegroundObject()
    {
        return new Dictionary<string, object?>
        {
            ["hwnd"] = Hwnd,
            ["title"] = Title,
            ["process"] = ProcessName,
            ["elevated"] = Elevated
        };
    }
}

internal static class WindowManager
{
    public static List<WindowInfo> EnumerateWindows()
    {
        var list = new List<WindowInfo>();
        IntPtr foreground = NativeMethods.GetForegroundWindow();
        uint selfPid = NativeMethods.GetCurrentProcessId();

        NativeMethods.EnumWindowsProc callback = (IntPtr hwnd, IntPtr lParam) =>
        {
            try
            {
                if (!NativeMethods.IsWindowVisible(hwnd)) return true;
                int len = NativeMethods.GetWindowTextLengthW(hwnd);
                if (len <= 0) return true;

                _ = NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);
                if (pid == selfPid) return true;

                // Skip cloaked windows (other virtual desktops / suspended UWP shells).
                try
                {
                    if (NativeMethods.DwmGetWindowAttributeInt(hwnd, NativeMethods.DWMWA_CLOAKED, out int cloaked, sizeof(int)) == 0 &&
                        cloaked != 0)
                        return true;
                }
                catch
                {
                    // dwmapi unavailable; ignore.
                }

                var info = BuildInfo(hwnd, pid, foreground);
                if (!string.IsNullOrWhiteSpace(info.Title)) list.Add(info);
            }
            catch (Exception ex)
            {
                Log.Diag($"EnumWindows callback error: {ex.Message}");
            }
            return true;
        };

        NativeMethods.EnumWindows(callback, IntPtr.Zero);
        GC.KeepAlive(callback);
        return list;
    }

    public static WindowInfo? GetWindowInfo(IntPtr hwnd, bool requireVisibleAndTitle = false)
    {
        if (hwnd == IntPtr.Zero || !NativeMethods.IsWindow(hwnd)) return null;
        if (requireVisibleAndTitle)
        {
            if (!NativeMethods.IsWindowVisible(hwnd) || NativeMethods.GetWindowTextLengthW(hwnd) <= 0) return null;
        }
        _ = NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);
        return BuildInfo(hwnd, pid, NativeMethods.GetForegroundWindow());
    }

    private static WindowInfo BuildInfo(IntPtr hwnd, uint pid, IntPtr foreground)
    {
        string title = GetWindowTitle(hwnd);
        GetBounds(hwnd, out int x, out int y, out int w, out int h);
        return new WindowInfo
        {
            Hwnd = hwnd.ToInt64(),
            Title = title,
            ProcessName = GetProcessName(pid),
            Pid = pid,
            X = x,
            Y = y,
            Width = w,
            Height = h,
            Minimized = NativeMethods.IsIconic(hwnd),
            Elevated = Integrity.IsWindowElevated(hwnd),
            Foreground = hwnd == foreground
        };
    }

    public static string GetWindowTitle(IntPtr hwnd)
    {
        int len = NativeMethods.GetWindowTextLengthW(hwnd);
        if (len <= 0) return "";
        var sb = new StringBuilder(Math.Min(len + 2, 2048));
        int copied = NativeMethods.GetWindowTextW(hwnd, sb, sb.Capacity);
        return copied > 0 ? sb.ToString() : "";
    }

    public static string GetWindowClass(IntPtr hwnd)
    {
        var sb = new StringBuilder(256);
        int n = NativeMethods.GetClassNameW(hwnd, sb, sb.Capacity);
        return n > 0 ? sb.ToString() : "";
    }

    public static void GetBounds(IntPtr hwnd, out int x, out int y, out int width, out int height)
    {
        var rect = default(NativeMethods.RECT);
        bool got = false;
        try
        {
            if (NativeMethods.DwmGetWindowAttribute(hwnd, NativeMethods.DWMWA_EXTENDED_FRAME_BOUNDS,
                    out rect, Marshal.SizeOf<NativeMethods.RECT>()) == 0 &&
                rect.Width > 0 && rect.Height > 0)
            {
                got = true;
            }
        }
        catch
        {
            // dwmapi unavailable; fall back to GetWindowRect.
        }
        if (!got)
        {
            if (!NativeMethods.GetWindowRect(hwnd, out rect))
                rect = default;
        }
        x = rect.left;
        y = rect.top;
        width = Math.Max(0, rect.Width);
        height = Math.Max(0, rect.Height);
    }

    public static string GetProcessName(uint pid)
    {
        if (pid == 0) return "";
        IntPtr hProcess = NativeMethods.OpenProcess(NativeMethods.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (hProcess != IntPtr.Zero)
        {
            try
            {
                var sb = new StringBuilder(1024);
                uint size = (uint)sb.Capacity;
                if (NativeMethods.QueryFullProcessImageNameW(hProcess, 0, sb, ref size) && size > 0)
                {
                    string name = Path.GetFileNameWithoutExtension(sb.ToString());
                    if (!string.IsNullOrEmpty(name)) return name;
                }
            }
            catch
            {
                // ignore, try Process fallback
            }
            finally
            {
                NativeMethods.CloseHandle(hProcess);
            }
        }
        try
        {
            using var p = Process.GetProcessById((int)pid);
            return p.ProcessName;
        }
        catch
        {
            return "";
        }
    }

    public static WindowInfo? GetForegroundWindowInfo()
    {
        IntPtr fg = NativeMethods.GetForegroundWindow();
        if (fg == IntPtr.Zero || !NativeMethods.IsWindow(fg))
        {
            return new WindowInfo
            {
                Hwnd = 0, Title = "", ProcessName = "", Pid = 0,
                X = 0, Y = 0, Width = 0, Height = 0,
                Minimized = false, Elevated = false, Foreground = true
            };
        }
        return GetWindowInfo(fg);
    }

    /// <summary>Root (top-level) ancestor for a window returned by WindowFromPoint etc.</summary>
    public static IntPtr GetRootWindow(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return IntPtr.Zero;
        IntPtr root = NativeMethods.GetAncestor(hwnd, NativeMethods.GA_ROOT);
        return root != IntPtr.Zero ? root : hwnd;
    }

    /// <summary>Top-level window under a physical screen point (root ancestor); zero if none.</summary>
    public static IntPtr WindowAtPoint(int physX, int physY)
    {
        var pt = new NativeMethods.POINT { x = physX, y = physY };
        uint selfPid = NativeMethods.GetCurrentProcessId();
        IntPtr h = NativeMethods.WindowFromPoint(pt);
        if (h != IntPtr.Zero)
        {
            IntPtr root = GetRootWindow(h);
            _ = NativeMethods.GetWindowThreadProcessId(root, out uint pid);
            if (pid != selfPid) return root;
        }

        // WindowFromPoint can land on our own click-through overlay (topmost layered window);
        // walk the top-level Z-order for the first visible window of another process containing the point.
        IntPtr best = IntPtr.Zero;
        NativeMethods.EnumWindowsProc callback = (IntPtr hwnd, IntPtr lParam) =>
        {
            try
            {
                if (!NativeMethods.IsWindowVisible(hwnd) || NativeMethods.IsIconic(hwnd)) return true;
                _ = NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);
                if (pid == selfPid) return true;
                if (!NativeMethods.GetWindowRect(hwnd, out var r)) return true;
                if (physX < r.left || physX >= r.right || physY < r.top || physY >= r.bottom) return true;
                best = hwnd;
                return false;
            }
            catch
            {
                return true;
            }
        };
        NativeMethods.EnumWindows(callback, IntPtr.Zero);
        GC.KeepAlive(callback);
        return best;
    }

    /// <summary>
    /// Finds the first visible, titled top-level window (Z-order) whose title matches the regex.
    /// Returns IntPtr.Zero when nothing matches. Caller validates the regex.
    /// </summary>
    public static IntPtr FindWindowByTitle(Regex regex)
    {
        IntPtr found = IntPtr.Zero;
        uint selfPid = NativeMethods.GetCurrentProcessId();

        NativeMethods.EnumWindowsProc callback = (IntPtr hwnd, IntPtr lParam) =>
        {
            if (!NativeMethods.IsWindowVisible(hwnd)) return true;
            if (NativeMethods.GetWindowTextLengthW(hwnd) <= 0) return true;
            _ = NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);
            if (pid == selfPid) return true;
            string title = GetWindowTitle(hwnd);
            if (title.Length == 0) return true;
            try
            {
                if (regex.IsMatch(title))
                {
                    found = hwnd;
                    return false;
                }
            }
            catch
            {
                // ignore regex runtime errors for individual titles
            }
            return true;
        };

        NativeMethods.EnumWindows(callback, IntPtr.Zero);
        GC.KeepAlive(callback);
        return found;
    }

    public static IntPtr ResolveWindow(IntPtr? hwnd, Regex? titleRegex)
    {
        if (hwnd is { } h && h != IntPtr.Zero)
        {
            if (!NativeMethods.IsWindow(h)) return IntPtr.Zero;
            IntPtr root = GetRootWindow(h);
            return NativeMethods.IsWindow(root) ? root : h;
        }
        if (titleRegex != null) return FindWindowByTitle(titleRegex);
        return IntPtr.Zero;
    }

    /// <summary>
    /// Brings a window to the foreground using AttachThreadInput + BringWindowToTop + SetForegroundWindow,
    /// with an Alt-tap fallback (invoked through altTap, may be null).
    /// </summary>
    public static bool BringToForeground(IntPtr hwnd, Action? altTap, CancellationToken ct)
    {
        if (hwnd == IntPtr.Zero) return false;
        if (NativeMethods.GetForegroundWindow() == hwnd) return true;

        try { NativeMethods.AllowSetForegroundWindow(NativeMethods.ASFW_ANY); } catch { }

        for (int attempt = 0; attempt < 3; attempt++)
        {
            ct.ThrowIfCancellationRequested();
            if (TryForceForeground(hwnd)) return true;
            if (attempt == 0)
            {
                if (altTap != null)
                {
                    try { altTap(); } catch (Exception ex) { Log.Diag("alt-tap failed: " + ex.Message); }
                }
                else
                {
                    break;
                }
            }
            else
            {
                Thread.Sleep(25);
            }
        }
        return NativeMethods.GetForegroundWindow() == hwnd;
    }

    private static bool TryForceForeground(IntPtr hwnd)
    {
        uint curThread = NativeMethods.GetCurrentThreadId();
        IntPtr fg = NativeMethods.GetForegroundWindow();
        uint fgThread = fg != IntPtr.Zero ? NativeMethods.GetWindowThreadProcessId(fg, out _) : 0;
        uint tgtThread = NativeMethods.GetWindowThreadProcessId(hwnd, out _);
        var attached = new List<uint>(2);
        try
        {
            if (fgThread != 0 && fgThread != curThread)
            {
                if (NativeMethods.AttachThreadInput(curThread, fgThread, true)) attached.Add(fgThread);
            }
            if (tgtThread != 0 && tgtThread != curThread && tgtThread != fgThread)
            {
                if (NativeMethods.AttachThreadInput(curThread, tgtThread, true)) attached.Add(tgtThread);
            }

            NativeMethods.BringWindowToTop(hwnd);
            NativeMethods.SetForegroundWindow(hwnd);
            if (NativeMethods.GetForegroundWindow() == hwnd) return true;

            NativeMethods.SetWindowPos(hwnd, NativeMethods.HWND_TOP, 0, 0, 0, 0,
                NativeMethods.SWP_NOMOVE | NativeMethods.SWP_NOSIZE | NativeMethods.SWP_SHOWWINDOW);
            NativeMethods.BringWindowToTop(hwnd);
            NativeMethods.SetForegroundWindow(hwnd);
            return NativeMethods.GetForegroundWindow() == hwnd;
        }
        finally
        {
            for (int i = attached.Count - 1; i >= 0; i--)
            {
                try { NativeMethods.AttachThreadInput(curThread, attached[i], false); } catch { }
            }
        }
    }
}
