using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;

namespace WinGuiDriver;

/// <summary>Click-through per-pixel-alpha layered overlay window. Cosmetic only; never activates.</summary>
internal sealed class OverlayForm : Form
{
    private const string ActiveText = "nekocoder GUI · ACTIVE  (Ctrl+Alt+Pause to stop)";
    private const string PausedText = "nekocoder GUI · PAUSED — human take over";
    private const string IdleText = "nekocoder GUI · IDLE";

    public OverlayForm()
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        TopMost = true;
        ControlBox = false;
        MaximizeBox = false;
        MinimizeBox = false;
        Text = "";
        BackColor = Color.Black;
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.Opaque, true);
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= NativeMethods.WS_EX_TOPMOST | NativeMethods.WS_EX_LAYERED |
                          NativeMethods.WS_EX_TRANSPARENT | NativeMethods.WS_EX_TOOLWINDOW |
                          NativeMethods.WS_EX_NOACTIVATE;
            return cp;
        }
    }

    protected override void OnPaintBackground(PaintEventArgs e)
    {
        // Layered surface is supplied via UpdateLayeredWindow; never paint with GDI.
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        // See OnPaintBackground.
    }

    /// <summary>Shows/updates the overlay on the given physical display rectangle with the requested mode.</summary>
    public void Present(DisplayInfo display, string mode)
    {
        Bounds = new Rectangle(display.X, display.Y, display.Width, display.Height);
        if (!Visible) Show();
        try
        {
            NativeMethods.SetWindowPos(Handle, NativeMethods.HWND_TOPMOST, display.X, display.Y,
                display.Width, display.Height, NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW);
        }
        catch
        {
            // best effort; UpdateLayeredWindow also carries the destination position/size
        }
        RenderLayered(display, mode);
    }

    public void HideOverlay()
    {
        if (Visible) Hide();
    }

    private void RenderLayered(DisplayInfo display, string mode)
    {
        int w = Math.Max(1, display.Width);
        int h = Math.Max(1, display.Height);
        float scale = (float)Math.Max(1.0, display.Scale);

        Color accent, border, capsuleFill, capsuleBorder, textColor;
        string text;
        switch (mode)
        {
            case "paused":
                accent = Color.FromArgb(255, 196, 92);
                border = Color.FromArgb(228, 255, 178, 44);
                capsuleFill = Color.FromArgb(232, 28, 20, 8);
                capsuleBorder = Color.FromArgb(238, 255, 190, 56);
                textColor = Color.FromArgb(255, 255, 204, 96);
                text = PausedText;
                break;
            case "idle":
                accent = Color.FromArgb(230, 200, 214, 240);
                border = Color.FromArgb(170, 140, 160, 200);
                capsuleFill = Color.FromArgb(220, 18, 20, 26);
                capsuleBorder = Color.FromArgb(225, 170, 186, 214);
                textColor = Color.FromArgb(242, 224, 230, 242);
                text = IdleText;
                break;
            case "active":
            default:
                accent = Color.FromArgb(255, 86, 86);
                border = Color.FromArgb(226, 255, 60, 60);
                capsuleFill = Color.FromArgb(232, 24, 14, 16);
                capsuleBorder = Color.FromArgb(238, 255, 92, 92);
                textColor = Color.FromArgb(255, 255, 116, 116);
                text = ActiveText;
                break;
        }

        using var bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb);
        using (var g = Graphics.FromImage(bmp))
        {
            g.Clear(Color.FromArgb(0, 0, 0, 0));
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.TextRenderingHint = TextRenderingHint.AntiAlias;

            // Rounded border frame around the display, inset so the stroke stays fully visible.
            float penWidth = 4f * scale;
            float inset = 5f * scale + penWidth / 2f;
            var frame = new RectangleF(inset, inset, w - 2f * inset, h - 2f * inset);
            if (frame.Width > 4f && frame.Height > 4f)
            {
                float radius = 18f * scale;
                using (var glowPen = new Pen(Color.FromArgb(55, border.R, border.G, border.B), penWidth * 3.2f))
                using (var glowPath = RoundedRect(frame, radius))
                {
                    g.DrawPath(glowPen, glowPath);
                }
                using (var pen = new Pen(border, penWidth))
                using (var path = RoundedRect(frame, radius))
                {
                    g.DrawPath(pen, path);
                }
            }

            // Top-center status capsule.
            float fontSize = 15f * scale;
            float maxTextWidth = Math.Max(40f, w - 110f * scale);
            Font font = new Font("Segoe UI", fontSize, FontStyle.Bold, GraphicsUnit.Pixel);
            SizeF measured = g.MeasureString(text, font);
            for (int attempt = 0; attempt < 4 && measured.Width > maxTextWidth; attempt++)
            {
                float factor = maxTextWidth / measured.Width;
                fontSize = Math.Max(8f, fontSize * Math.Max(0.5f, factor * 0.97f));
                font.Dispose();
                font = new Font("Segoe UI", fontSize, FontStyle.Bold, GraphicsUnit.Pixel);
                measured = g.MeasureString(text, font);
            }
            using (font)
            using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center, FormatFlags = StringFormatFlags.NoWrap })
            {
                float padX = 20f * scale;
                float padY = 9f * scale;
                float capsuleH = measured.Height + padY * 2f;
                float capsuleW = Math.Min(w - 16f * scale, measured.Width + padX * 2f);
                float capsuleX = (w - capsuleW) / 2f;
                float capsuleY = Math.Max(inset + 12f * scale, frame.Top + 18f * scale);
                var capsule = new RectangleF(capsuleX, capsuleY, capsuleW, capsuleH);
                float capRadius = capsuleH / 2f;

                using (var fillPath = RoundedRect(capsule, capRadius))
                using (var fill = new SolidBrush(capsuleFill))
                    g.FillPath(fill, fillPath);
                using (var capPath = RoundedRect(capsule, capRadius))
                using (var capPen = new Pen(capsuleBorder, 1.6f * scale))
                    g.DrawPath(capPen, capPath);

                // Small status dot on the left of the text.
                float dotR = 3.6f * scale;
                float dotX = capsule.X + 12f * scale + dotR;
                float dotY = capsule.Y + capsule.Height / 2f;
                using (var dotBrush = new SolidBrush(accent))
                    g.FillEllipse(dotBrush, dotX - dotR, dotY - dotR, dotR * 2f, dotR * 2f);

                var textRect = new RectangleF(capsule.X + 8f * scale, capsule.Y, capsule.Width - 16f * scale, capsule.Height);
                using var textBrush = new SolidBrush(textColor);
                g.DrawString(text, font, textBrush, textRect, sf);
            }
        }

        PushLayeredBitmap(display, bmp);
    }

    private unsafe void PushLayeredBitmap(DisplayInfo display, Bitmap bmp)
    {
        IntPtr screenDc = IntPtr.Zero, memDc = IntPtr.Zero, hbmp = IntPtr.Zero, oldObj = IntPtr.Zero;
        try
        {
            int w = bmp.Width, h = bmp.Height;
            var bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
            try
            {
                screenDc = NativeMethods.GetDC(IntPtr.Zero);
                if (screenDc == IntPtr.Zero) return;
                memDc = NativeMethods.CreateCompatibleDC(screenDc);
                if (memDc == IntPtr.Zero) return;

                var bmi = new NativeMethods.BITMAPINFOHEADER
                {
                    biSize = (uint)Marshal.SizeOf<NativeMethods.BITMAPINFOHEADER>(),
                    biWidth = w,
                    biHeight = -h, // top-down
                    biPlanes = 1,
                    biBitCount = 32,
                    biCompression = NativeMethods.BI_RGB
                };
                hbmp = NativeMethods.CreateDIBSection(memDc, ref bmi, NativeMethods.DIB_RGB_COLORS, out IntPtr bits, IntPtr.Zero, 0);
                if (hbmp == IntPtr.Zero || bits == IntPtr.Zero) return;
                oldObj = NativeMethods.SelectObject(memDc, hbmp);

                int srcStride = bd.Stride;
                int dstStride = w * 4;
                if (srcStride == dstStride)
                {
                    Buffer.MemoryCopy((void*)bd.Scan0, (void*)bits, (long)dstStride * h, (long)dstStride * h);
                }
                else
                {
                    byte* src = (byte*)bd.Scan0;
                    byte* dst = (byte*)bits;
                    int rowBytes = w * 4;
                    for (int y = 0; y < h; y++)
                    {
                        Buffer.MemoryCopy(src + (long)y * srcStride, dst + (long)y * dstStride, rowBytes, rowBytes);
                    }
                }

                var pptDst = new NativeMethods.POINT { x = display.X, y = display.Y };
                var psize = new NativeMethods.SIZE { cx = w, cy = h };
                var pptSrc = new NativeMethods.POINT { x = 0, y = 0 };
                var blend = new NativeMethods.BLENDFUNCTION
                {
                    BlendOp = NativeMethods.AC_SRC_OVER,
                    BlendFlags = 0,
                    SourceConstantAlpha = 255,
                    AlphaFormat = NativeMethods.AC_SRC_ALPHA
                };

                NativeMethods.UpdateLayeredWindow(Handle, screenDc, ref pptDst, ref psize, memDc, ref pptSrc,
                    0, ref blend, NativeMethods.ULW_ALPHA);
            }
            finally
            {
                bmp.UnlockBits(bd);
            }
        }
        catch (Exception ex)
        {
            Log.Diag("overlay render failed: " + ex.Message);
        }
        finally
        {
            if (memDc != IntPtr.Zero && oldObj != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldObj);
            if (hbmp != IntPtr.Zero) NativeMethods.DeleteObject(hbmp);
            if (memDc != IntPtr.Zero) NativeMethods.DeleteDC(memDc);
            if (screenDc != IntPtr.Zero) NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    private static GraphicsPath RoundedRect(RectangleF r, float radius)
    {
        var path = new GraphicsPath();
        float d = Math.Min(radius * 2f, Math.Min(r.Width, r.Height));
        if (d <= 0.5f)
        {
            path.AddRectangle(r);
            return path;
        }
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }
}

/// <summary>UI-thread-only overlay policy: explicit show/hide, action auto-show with 1.5 s auto-hide, paused mode.</summary>
internal sealed class OverlayController : IDisposable
{
    private const int AutoHideMs = 1500;
    private readonly HumanGuard _guard;
    private OverlayForm? _form;
    private System.Windows.Forms.Timer? _timer;
    private bool _visible;
    private bool _pinned;
    private string _mode = "idle";
    private int _displayIndex;
    private DateTime _autoHideAt;
    private bool _disposed;

    public OverlayController(HumanGuard guard)
    {
        _guard = guard;
        _timer = new System.Windows.Forms.Timer { Interval = 100 };
        _timer.Tick += OnTimerTick;
        _timer.Start();
    }

    public bool Visible => _visible;
    public string Mode => _mode;

    private DisplayInfo ResolveDisplay()
    {
        var all = Displays.Enumerate();
        if (_displayIndex >= 0 && _displayIndex < all.Count) return all[_displayIndex];
        return all[0];
    }

    private void EnsureForm()
    {
        _form ??= new OverlayForm();
    }

    /// <summary>Explicit overlay request. requestedMode null = auto (paused if paused else active).</summary>
    public (bool visible, string mode) ShowExplicit(bool show, string? requestedMode)
    {
        if (_disposed) return (false, "idle");
        if (!show)
        {
            _pinned = false;
            _visible = false;
            _mode = "idle";
            _form?.HideOverlay();
            _guard.SetOverlayState(false, "idle");
            return (false, "idle");
        }

        _pinned = true;
        string mode = requestedMode ?? (_guard.Paused ? "paused" : "active");
        if (!IsValidMode(mode)) mode = "active";
        _mode = mode;
        _visible = true;
        EnsureForm();
        try
        {
            _form!.Present(ResolveDisplay(), _mode);
        }
        catch (Exception ex)
        {
            Log.Diag("overlay show failed: " + ex.Message);
            _visible = false;
            _mode = "idle";
            _guard.SetOverlayState(false, "idle");
            return (false, "idle");
        }
        _guard.SetOverlayState(true, _mode);
        return (true, _mode);
    }

    public static bool IsValidMode(string mode) => mode is "active" or "paused" or "idle";

    /// <summary>Called when a mouse/keyboard/window-focus action executes on displayIndex.</summary>
    public void TouchAuto(int displayIndex)
    {
        if (_disposed || _pinned) return;
        _displayIndex = displayIndex;
        _mode = _guard.Paused ? "paused" : "active";
        _autoHideAt = DateTime.UtcNow.AddMilliseconds(AutoHideMs);
        _visible = true;
        try
        {
            EnsureForm();
            _form!.Present(ResolveDisplay(), _mode);
        }
        catch (Exception ex)
        {
            Log.Diag("overlay auto-show failed: " + ex.Message);
            _visible = false;
            _mode = "idle";
            _guard.SetOverlayState(false, "idle");
            return;
        }
        _guard.SetOverlayState(true, _mode);
    }

    /// <summary>Called on the UI thread when HumanGuard paused state changes.</summary>
    public void OnPausedChanged(bool paused)
    {
        if (_disposed) return;
        if (!_visible)
        {
            _guard.SetOverlayState(false, "idle");
            return;
        }
        string previous = _mode;
        if (paused)
        {
            _mode = "paused";
        }
        else if (_mode == "paused")
        {
            _mode = "active";
        }
        if (_mode != previous)
        {
            try
            {
                EnsureForm();
                _form!.Present(ResolveDisplay(), _mode);
            }
            catch (Exception ex)
            {
                Log.Diag("overlay mode update failed: " + ex.Message);
            }
        }
        _guard.SetOverlayState(_visible, _mode);
    }

    private void OnTimerTick(object? sender, EventArgs e)
    {
        if (_disposed || !_visible || _pinned) return;
        if (DateTime.UtcNow >= _autoHideAt)
        {
            _visible = false;
            _mode = "idle";
            try { _form?.HideOverlay(); } catch { }
            _guard.SetOverlayState(false, "idle");
        }
    }

    public void HideNow()
    {
        if (_disposed) return;
        _visible = false;
        _pinned = false;
        _mode = "idle";
        try { _form?.HideOverlay(); } catch { }
        _guard.SetOverlayState(false, "idle");
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        try
        {
            if (_timer != null)
            {
                _timer.Stop();
                _timer.Tick -= OnTimerTick;
                _timer.Dispose();
                _timer = null;
            }
        }
        catch { }
        try { _form?.HideOverlay(); _form?.Dispose(); } catch { }
        _form = null;
        _visible = false;
        _mode = "idle";
    }
}
