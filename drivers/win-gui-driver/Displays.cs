using System.Runtime.InteropServices;

namespace WinGuiDriver;

/// <summary>Physical + logical geometry for one monitor. Index 0 is always the primary display.</summary>
internal sealed class DisplayInfo
{
    public int Index { get; init; }
    public int X { get; init; }
    public int Y { get; init; }
    public int Width { get; init; }
    public int Height { get; init; }
    public double Scale { get; init; }
    public bool Primary { get; init; }
    public double LogicalWidth => Width / Scale;
    public double LogicalHeight => Height / Scale;
    public string DeviceName { get; init; } = "";
    public IntPtr MonitorHandle { get; init; }
    public NativeMethods.RECT WorkArea { get; init; }
}

internal static class Displays
{
    /// <summary>Enumerate monitors with the primary display first, remaining ordered left-to-right, top-to-bottom.</summary>
    public static List<DisplayInfo> Enumerate()
    {
        var raw = new List<DisplayInfo>();

        NativeMethods.MonitorEnumProc callback = (IntPtr hMonitor, IntPtr hdc, ref NativeMethods.RECT rect, IntPtr data) =>
        {
            try
            {
                var info = new NativeMethods.MONITORINFOEX
                {
                    cbSize = Marshal.SizeOf<NativeMethods.MONITORINFOEX>(),
                    szDevice = ""
                };
                if (NativeMethods.GetMonitorInfoW(hMonitor, ref info))
                {
                    uint dpiX = 0, dpiY = 0;
                    bool gotDpi = false;
                    try
                    {
                        if (NativeMethods.GetDpiForMonitor(hMonitor, NativeMethods.MDT_EFFECTIVE_DPI, out dpiX, out dpiY) == 0 &&
                            dpiX > 0)
                        {
                            gotDpi = true;
                        }
                    }
                    catch
                    {
                        // shcore unavailable (very old Windows) - fall through.
                    }

                    if (!gotDpi)
                    {
                        try
                        {
                            uint dpi = NativeMethods.GetDpiForWindow(NativeMethods.GetDesktopWindow());
                            if (dpi > 0)
                            {
                                dpiX = dpi;
                                gotDpi = true;
                            }
                        }
                        catch
                        {
                            // ignore
                        }
                    }

                    if (!gotDpi || dpiX == 0) dpiX = 96;

                    double scale = Math.Round(dpiX / 96.0, 4);
                    if (scale <= 0) scale = 1.0;

                    var m = info.rcMonitor;
                    raw.Add(new DisplayInfo
                    {
                        X = m.left,
                        Y = m.top,
                        Width = m.Width,
                        Height = m.Height,
                        Scale = scale,
                        Primary = (info.dwFlags & 1) != 0,
                        DeviceName = info.szDevice ?? "",
                        MonitorHandle = hMonitor,
                        WorkArea = info.rcWork
                    });
                }
            }
            catch (Exception ex)
            {
                Log.Diag($"monitor enumeration callback failed: {ex.Message}");
            }
            return true;
        };

        if (!NativeMethods.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, callback, IntPtr.Zero))
            Log.Diag("EnumDisplayMonitors failed");

        GC.KeepAlive(callback);

        if (raw.Count == 0)
        {
            // Extremely defensive fallback: virtual screen as a single 96 DPI display.
            int vx = NativeMethods.GetSystemMetrics(NativeMethods.SM_XVIRTUALSCREEN);
            int vy = NativeMethods.GetSystemMetrics(NativeMethods.SM_YVIRTUALSCREEN);
            int vw = NativeMethods.GetSystemMetrics(NativeMethods.SM_CXVIRTUALSCREEN);
            int vh = NativeMethods.GetSystemMetrics(NativeMethods.SM_CYVIRTUALSCREEN);
            if (vw <= 0) vw = 1024;
            if (vh <= 0) vh = 768;
            raw.Add(new DisplayInfo
            {
                X = vx, Y = vy, Width = vw, Height = vh, Scale = 1.0, Primary = true,
                DeviceName = "DISPLAY", MonitorHandle = IntPtr.Zero,
                WorkArea = new NativeMethods.RECT { left = vx, top = vy, right = vx + vw, bottom = vy + vh }
            });
        }

        var ordered = raw
            .OrderByDescending(d => d.Primary)
            .ThenBy(d => d.X)
            .ThenBy(d => d.Y)
            .ToList();

        var result = new List<DisplayInfo>(ordered.Count);
        for (int i = 0; i < ordered.Count; i++)
        {
            var d = ordered[i];
            result.Add(new DisplayInfo
            {
                Index = i,
                X = d.X,
                Y = d.Y,
                Width = d.Width,
                Height = d.Height,
                Scale = d.Scale,
                Primary = d.Primary,
                DeviceName = d.DeviceName,
                MonitorHandle = d.MonitorHandle,
                WorkArea = d.WorkArea
            });
        }
        return result;
    }

    public static DisplayInfo? FindByIndex(int index)
    {
        var all = Enumerate();
        if (index >= 0 && index < all.Count) return all[index];
        return null;
    }

    public static int FindIndexForPoint(int physX, int physY, List<DisplayInfo>? displays = null)
    {
        displays ??= Enumerate();
        foreach (var d in displays)
        {
            if (physX >= d.X && physX < d.X + d.Width && physY >= d.Y && physY < d.Y + d.Height)
                return d.Index;
        }
        return 0;
    }

    public static int FindIndexForRect(int x, int y, int w, int h, List<DisplayInfo>? displays = null)
    {
        displays ??= Enumerate();
        if (w <= 0 || h <= 0) return 0;
        // Prefer the display containing the center; fall back to the largest overlap.
        int cx = x + w / 2;
        int cy = y + h / 2;
        int center = -1;
        foreach (var d in displays)
        {
            if (cx >= d.X && cx < d.X + d.Width && cy >= d.Y && cy < d.Y + d.Height)
            {
                center = d.Index;
                break;
            }
        }
        if (center >= 0) return center;

        int best = 0;
        long bestArea = -1;
        foreach (var d in displays)
        {
            int ix = Math.Max(0, Math.Min(x + w, d.X + d.Width) - Math.Max(x, d.X));
            int iy = Math.Max(0, Math.Min(y + h, d.Y + d.Height) - Math.Max(y, d.Y));
            long area = (long)ix * iy;
            if (area > bestArea)
            {
                bestArea = area;
                best = d.Index;
            }
        }
        return best;
    }

    /// <summary>Union rectangle of all monitors in physical virtual-desktop coordinates.</summary>
    public static NativeMethods.RECT GetVirtualBounds(List<DisplayInfo>? displays = null)
    {
        displays ??= Enumerate();
        int l = int.MaxValue, t = int.MaxValue, r = int.MinValue, b = int.MinValue;
        foreach (var d in displays)
        {
            l = Math.Min(l, d.X);
            t = Math.Min(t, d.Y);
            r = Math.Max(r, d.X + d.Width);
            b = Math.Max(b, d.Y + d.Height);
        }
        if (l == int.MaxValue) return new NativeMethods.RECT { left = 0, top = 0, right = 1024, bottom = 768 };
        return new NativeMethods.RECT { left = l, top = t, right = r, bottom = b };
    }

    public static DisplayInfo? FindByMonitorHandle(IntPtr hmon, List<DisplayInfo>? displays = null)
    {
        displays ??= Enumerate();
        foreach (var d in displays)
        {
            if (d.MonitorHandle == hmon) return d;
        }
        return null;
    }
}

/// <summary>Coordinate-space conversion helpers shared by mouse / screenshot.</summary>
internal static class CoordUtil
{
    public static readonly string[] ValidSpaces = { "logical", "physical", "norm_1000" };

    public static bool IsValidSpace(string space) => space is "logical" or "physical" or "norm_1000";

    private static int ToPixels(double v)
    {
        if (double.IsNaN(v) || double.IsInfinity(v)) return 0;
        double r = Math.Round(v, MidpointRounding.AwayFromZero);
        if (r > int.MaxValue) return int.MaxValue;
        if (r < int.MinValue) return int.MinValue;
        return (int)r;
    }

    /// <summary>
    /// Converts a point in the given coord space into virtual-desktop physical pixels.
    /// norm_1000: 0..999 maps inclusively across the display's logical canvas (values &gt; 999 clamp to the far edge).
    /// logical: logical pixels relative to the display's physical top-left.
    /// physical: virtual-desktop physical pixels.
    /// </summary>
    public static (int X, int Y) PointToPhysical(DisplayInfo display, double x, double y, string coordSpace)
    {
        switch (coordSpace)
        {
            case "physical":
                return (ToPixels(x), ToPixels(y));

            case "norm_1000":
            {
                double fx = Math.Clamp(x, 0.0, 1000.0);
                double fy = Math.Clamp(y, 0.0, 1000.0);
                // 0..999 maps to the full range inclusively; 1000 clamps to the far edge as well.
                fx = Math.Min(fx, 999.0) / 999.0;
                fy = Math.Min(fy, 999.0) / 999.0;
                double logicalX = fx * display.LogicalWidth;
                double logicalY = fy * display.LogicalHeight;
                int relX = Math.Clamp(ToPixels(logicalX * display.Scale), 0, Math.Max(0, display.Width - 1));
                int relY = Math.Clamp(ToPixels(logicalY * display.Scale), 0, Math.Max(0, display.Height - 1));
                return (display.X + relX, display.Y + relY);
            }

            case "logical":
            default:
            {
                int relX = Math.Clamp(ToPixels(x * display.Scale), 0, Math.Max(0, display.Width - 1));
                int relY = Math.Clamp(ToPixels(y * display.Scale), 0, Math.Max(0, display.Height - 1));
                return (display.X + relX, display.Y + relY);
            }
        }
    }

    /// <summary>
    /// Converts a screenshot region (relative to the display) to a clamped physical pixel rectangle
    /// inside the display. Returns null when the rectangle is empty/invalid.
    /// </summary>
    public static (int X, int Y, int W, int H)? RegionToPhysical(DisplayInfo display, double x, double y,
        double width, double height, string coordSpace)
    {
        if (width <= 0 || height <= 0 || double.IsNaN(width) || double.IsNaN(height) ||
            double.IsNaN(x) || double.IsNaN(y) || double.IsInfinity(x) || double.IsInfinity(y) ||
            double.IsInfinity(width) || double.IsInfinity(height))
            return null;

        double sx = 1, sy = 1;
        switch (coordSpace)
        {
            case "physical":
                sx = sy = 1;
                break;
            case "norm_1000":
                // Region normalized over the display: 1000 units == full canvas.
                sx = display.Width / 1000.0;
                sy = display.Height / 1000.0;
                break;
            case "logical":
            default:
                sx = sy = display.Scale;
                break;
        }

        // Compute edges in floating physical pixels, round once, then clamp to the display.
        double fx0 = x * sx;
        double fy0 = y * sy;
        double fx1 = (x + width) * sx;
        double fy1 = (y + height) * sy;

        int x0 = Math.Clamp(ToPixels(fx0), 0, display.Width);
        int y0 = Math.Clamp(ToPixels(fy0), 0, display.Height);
        int x1 = Math.Clamp(ToPixels(fx1), 0, display.Width);
        int y1 = Math.Clamp(ToPixels(fy1), 0, display.Height);
        int w = x1 - x0;
        int h = y1 - y0;
        if (w <= 0 || h <= 0) return null;
        return (x0, y0, w, h);
    }
}
