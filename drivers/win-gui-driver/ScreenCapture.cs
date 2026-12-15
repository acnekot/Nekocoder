using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace WinGuiDriver;

/// <summary>DXGI Desktop Duplication engine with automatic GDI fallback, plus crop/scale helpers.</summary>
internal sealed class ScreenCapture : IDisposable
{
    private const int DXGI_FORMAT_B8G8R8A8_UNORM = 87;
    private const int DXGI_FORMAT_B8G8R8X8_UNORM = 88;
    private const int DXGI_FORMAT_R8G8B8A8_UNORM = 28;
    private const int DXGI_FORMAT_R8G8B8X8_UNORM = 29;
    private const int D3D11_USAGE_STAGING = 3;
    private const uint D3D11_CPU_ACCESS_READ = 0x20000;
    private const int D3D11_MAP_READ = 1;
    private const uint D3D11_CREATE_DEVICE_BGRA_SUPPORT = 0x20;
    private const int D3D_DRIVER_TYPE_UNKNOWN = 0;
    private const uint D3D11_SDK_VERSION = 7;

    private const int DXGI_ERROR_NOT_FOUND = unchecked((int)0x887A0002);
    private const int DXGI_ERROR_WAIT_TIMEOUT = unchecked((int)0x887A0027);

    private readonly object _gate = new();
    private readonly object _dxgiGate = new();
    private string? _lastEngine;

    public ScreenCapture()
    {
        DebugValidateStructSizes();
    }

    private static void DebugValidateStructSizes()
    {
        if (Marshal.SizeOf<NativeMethods.INPUT>() != 40)
            Log.Diag($"unexpected INPUT size {Marshal.SizeOf<NativeMethods.INPUT>()} (expected 40 on x64)");
        if (Marshal.SizeOf<DXGI_OUTDUPL_DESC>() != 36)
            Log.Diag($"unexpected DXGI_OUTDUPL_DESC size {Marshal.SizeOf<DXGI_OUTDUPL_DESC>()}");
        if (Marshal.SizeOf<D3D11_TEXTURE2D_DESC>() != 44)
            Log.Diag($"unexpected D3D11_TEXTURE2D_DESC size {Marshal.SizeOf<D3D11_TEXTURE2D_DESC>()}");
    }

    // ------------------------------------------------------------------ engine state

    /// <summary>Engine used by the most recent capture; probes DXGI if no capture happened yet.</summary>
    public string GetEngine()
    {
        lock (_gate)
        {
            if (_lastEngine != null) return _lastEngine;
        }
        bool ok = false;
        try
        {
            lock (_dxgiGate)
            {
                var displays = Displays.Enumerate();
                if (displays.Count > 0) ok = ProbeDxgi(displays[0]);
            }
        }
        catch (Exception ex)
        {
            Log.Diag($"DXGI probe failed: {ex.Message}");
            ok = false;
        }
        lock (_gate)
        {
            _lastEngine ??= ok ? "dxgi" : "gdi";
            return _lastEngine;
        }
    }

    public string LastKnownEngine
    {
        get { lock (_gate) return _lastEngine ?? "dxgi"; }
    }

    // ------------------------------------------------------------------ public capture API

    /// <summary>Captures the whole display in physical pixels. Never throws for DXGI failures (falls back to GDI).</summary>
    public Bitmap CaptureFull(DisplayInfo display, out string engine)
    {
        lock (_dxgiGate)
        {
            try
            {
                var dxgi = TryCaptureDxgi(display);
                if (dxgi != null)
                {
                    lock (_gate) _lastEngine = "dxgi";
                    engine = "dxgi";
                    return dxgi;
                }
            }
            catch (Exception ex)
            {
                Log.Diag($"DXGI capture exception on display {display.Index}: {ex.GetType().Name}: {ex.Message}; falling back to GDI");
            }

            Bitmap gdi;
            try
            {
                gdi = CaptureGdi(display);
            }
            catch (Exception ex)
            {
                Log.Diag($"GDI capture failed on display {display.Index}: {ex.Message}");
                throw new InvalidOperationException("screen capture failed: " + ex.Message);
            }
            lock (_gate) _lastEngine = "gdi";
            engine = "gdi";
            return gdi;
        }
    }

    /// <summary>
    /// Captures display (or region relative to it, already in physical pixels), crops from the full-resolution
    /// frame and downscales only if the long edge exceeds maxLongEdge. Never upscales.
    /// </summary>
    public Bitmap CaptureScreenshot(DisplayInfo display, (int X, int Y, int W, int H)? physicalRegion,
        int maxLongEdge, out string engine)
    {
        Bitmap full = CaptureFull(display, out engine);
        Bitmap current = full;
        try
        {
            if (physicalRegion is { } r)
            {
                var cropRect = new Rectangle(
                    Math.Clamp(r.X, 0, Math.Max(0, full.Width - 1)),
                    Math.Clamp(r.Y, 0, Math.Max(0, full.Height - 1)),
                    Math.Max(1, Math.Min(r.W, full.Width - Math.Clamp(r.X, 0, full.Width))),
                    Math.Max(1, Math.Min(r.H, full.Height - Math.Clamp(r.Y, 0, full.Height))));
                var cropped = full.Clone(cropRect, PixelFormat.Format32bppRgb);
                current = cropped;
                full.Dispose();
                full = null!;
            }

            int longEdge = Math.Max(current.Width, current.Height);
            if (longEdge > maxLongEdge)
            {
                var old = current;
                var scaled = ResizeDown(old, maxLongEdge);
                old.Dispose();
                current = scaled;
            }

            return current;
        }
        catch
        {
            if (full != null) full.Dispose();
            if (!ReferenceEquals(current, full)) current.Dispose();
            throw;
        }
    }

    private static Bitmap ResizeDown(Bitmap src, int maxLongEdge)
    {
        int w = src.Width, h = src.Height;
        double ratio = (double)maxLongEdge / Math.Max(w, h);
        int nw = Math.Max(1, (int)Math.Round(w * ratio, MidpointRounding.AwayFromZero));
        int nh = Math.Max(1, (int)Math.Round(h * ratio, MidpointRounding.AwayFromZero));
        if (nw > maxLongEdge) nw = maxLongEdge;
        if (nh > maxLongEdge) nh = maxLongEdge;

        var dst = new Bitmap(nw, nh, PixelFormat.Format32bppRgb);
        try
        {
            using var g = Graphics.FromImage(dst);
            g.CompositingMode = CompositingMode.SourceCopy;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            using var attrs = new ImageAttributes();
            attrs.SetWrapMode(WrapMode.TileFlipXY);
            g.DrawImage(src, new Rectangle(0, 0, nw, nh), 0, 0, w, h, GraphicsUnit.Pixel, attrs);
            return dst;
        }
        catch
        {
            dst.Dispose();
            throw;
        }
    }

    public static byte[] EncodePng(Bitmap bitmap)
    {
        using var ms = new MemoryStream();
        bitmap.Save(ms, ImageFormat.Png);
        return ms.ToArray();
    }

    // ------------------------------------------------------------------ cheap frame hash (GDI)

    private const int SampleW = 160;
    private const int SampleH = 90;

    /// <summary>Fast downsampled screen hash for UI settle polling (GDI StretchBlt).</summary>
    public ulong CaptureSampleHash(DisplayInfo display)
    {
        int sw = SampleW, sh = SampleH;
        IntPtr screenDc = IntPtr.Zero, memDc = IntPtr.Zero, hbmp = IntPtr.Zero, oldObj = IntPtr.Zero;
        try
        {
            screenDc = NativeMethods.GetDC(IntPtr.Zero);
            if (screenDc == IntPtr.Zero) return 0;
            memDc = NativeMethods.CreateCompatibleDC(screenDc);
            if (memDc == IntPtr.Zero) return 0;

            var bmi = new NativeMethods.BITMAPINFOHEADER
            {
                biSize = (uint)Marshal.SizeOf<NativeMethods.BITMAPINFOHEADER>(),
                biWidth = sw,
                biHeight = -sh, // top-down
                biPlanes = 1,
                biBitCount = 32,
                biCompression = NativeMethods.BI_RGB
            };
            hbmp = NativeMethods.CreateDIBSection(memDc, ref bmi, NativeMethods.DIB_RGB_COLORS, out IntPtr bits, IntPtr.Zero, 0);
            if (hbmp == IntPtr.Zero || bits == IntPtr.Zero) return 0;
            oldObj = NativeMethods.SelectObject(memDc, hbmp);

            NativeMethods.SetStretchBltMode(memDc, NativeMethods.HALFTONE);
            bool ok = NativeMethods.StretchBlt(memDc, 0, 0, sw, sh, screenDc,
                display.X, display.Y, display.Width, display.Height,
                NativeMethods.SRCCOPY | NativeMethods.CAPTUREBLT);
            if (!ok)
            {
                ok = NativeMethods.StretchBlt(memDc, 0, 0, sw, sh, screenDc,
                    display.X, display.Y, display.Width, display.Height, NativeMethods.SRCCOPY);
            }
            if (!ok) return 0;

            var buf = new byte[sw * sh * 4];
            Marshal.Copy(bits, buf, 0, buf.Length);
            ulong hash = 14695981039346656037UL;
            for (int i = 0; i < buf.Length; i++)
            {
                hash ^= buf[i];
                hash *= 1099511628211UL;
            }
            return hash;
        }
        catch (Exception ex)
        {
            Log.Diag("sample hash failed: " + ex.Message);
            return 0;
        }
        finally
        {
            if (memDc != IntPtr.Zero && oldObj != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldObj);
            if (hbmp != IntPtr.Zero) NativeMethods.DeleteObject(hbmp);
            if (memDc != IntPtr.Zero) NativeMethods.DeleteDC(memDc);
            if (screenDc != IntPtr.Zero) NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    // ------------------------------------------------------------------ GDI fallback

    private static Bitmap CaptureGdi(DisplayInfo d)
    {
        try
        {
            var bmp = new Bitmap(d.Width, d.Height, PixelFormat.Format32bppRgb);
            try
            {
                using var g = Graphics.FromImage(bmp);
                g.CopyFromScreen(d.X, d.Y, 0, 0, new Size(d.Width, d.Height), CopyPixelOperation.SourceCopy);
                return bmp;
            }
            catch
            {
                bmp.Dispose();
                throw;
            }
        }
        catch (Exception first)
        {
            Log.Diag($"CopyFromScreen failed: {first.Message}; trying manual BitBlt");
            return CaptureGdiBitBlt(d);
        }
    }

    private static Bitmap CaptureGdiBitBlt(DisplayInfo d)
    {
        int w = d.Width, h = d.Height;
        IntPtr screenDc = IntPtr.Zero, memDc = IntPtr.Zero, hbmp = IntPtr.Zero, oldObj = IntPtr.Zero;
        try
        {
            screenDc = NativeMethods.GetDC(IntPtr.Zero);
            if (screenDc == IntPtr.Zero) throw new InvalidOperationException("GetDC failed");
            memDc = NativeMethods.CreateCompatibleDC(screenDc);
            if (memDc == IntPtr.Zero) throw new InvalidOperationException("CreateCompatibleDC failed");

            var bmi = new NativeMethods.BITMAPINFOHEADER
            {
                biSize = (uint)Marshal.SizeOf<NativeMethods.BITMAPINFOHEADER>(),
                biWidth = w,
                biHeight = -h,
                biPlanes = 1,
                biBitCount = 32,
                biCompression = NativeMethods.BI_RGB
            };
            hbmp = NativeMethods.CreateDIBSection(memDc, ref bmi, NativeMethods.DIB_RGB_COLORS, out IntPtr bits, IntPtr.Zero, 0);
            if (hbmp == IntPtr.Zero || bits == IntPtr.Zero) throw new InvalidOperationException("CreateDIBSection failed");
            oldObj = NativeMethods.SelectObject(memDc, hbmp);

            bool ok = NativeMethods.BitBlt(memDc, 0, 0, w, h, screenDc, d.X, d.Y,
                NativeMethods.SRCCOPY | NativeMethods.CAPTUREBLT);
            if (!ok)
                ok = NativeMethods.BitBlt(memDc, 0, 0, w, h, screenDc, d.X, d.Y, NativeMethods.SRCCOPY);
            if (!ok) throw new InvalidOperationException("BitBlt failed");

            int stride = w * 4;
            using var wrapped = new Bitmap(w, h, stride, PixelFormat.Format32bppRgb, bits);
            var copy = new Bitmap(w, h, PixelFormat.Format32bppRgb);
            try
            {
                using var g = Graphics.FromImage(copy);
                g.CompositingMode = CompositingMode.SourceCopy;
                g.DrawImageUnscaled(wrapped, 0, 0);
            }
            catch
            {
                copy.Dispose();
                throw;
            }
            return copy;
        }
        finally
        {
            if (memDc != IntPtr.Zero && oldObj != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldObj);
            if (hbmp != IntPtr.Zero) NativeMethods.DeleteObject(hbmp);
            if (memDc != IntPtr.Zero) NativeMethods.DeleteDC(memDc);
            if (screenDc != IntPtr.Zero) NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    // ------------------------------------------------------------------ DXGI Desktop Duplication

    private static bool ProbeDxgi(DisplayInfo display)
    {
        IDXGIAdapter? adapter = null;
        IDXGIOutput1? output1 = null;
        ID3D11Device? device = null;
        ID3D11DeviceContext? context = null;
        IDXGIOutputDuplication? duplication = null;
        try
        {
            if (!TryFindOutput(display, out adapter, out output1, out _)) return false;
            if (!TryCreateDevice(adapter!, out device, out context, out _)) return false;
            int hr = output1!.DuplicateOutput(device!, out duplication);
            return hr == 0 && duplication != null;
        }
        catch
        {
            return false;
        }
        finally
        {
            ReleaseCom(duplication);
            ReleaseCom(context);
            ReleaseCom(device);
            ReleaseCom(output1);
            ReleaseCom(adapter);
        }
    }

    private static bool TryCreateDevice(IDXGIAdapter adapter, out ID3D11Device? device,
        out ID3D11DeviceContext? context, out string error)
    {
        device = null;
        context = null;
        error = "";
        int[] levels = { 0xb100, 0xb000, 0xa100, 0xa000 }; // 11_1, 11_0, 10_1, 10_0
        int hr;
        try
        {
            hr = D3D11CreateDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, IntPtr.Zero,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, (uint)levels.Length, D3D11_SDK_VERSION,
                out device, out _, out context);
        }
        catch (Exception ex)
        {
            error = $"D3D11CreateDevice threw {ex.GetType().Name}: {ex.Message}";
            return false;
        }
        if (hr != 0 || device == null || context == null)
        {
            error = $"D3D11CreateDevice hr=0x{hr:X8}";
            ReleaseCom(context);
            ReleaseCom(device);
            context = null;
            device = null;
            return false;
        }
        return true;
    }

    private static bool TryFindOutput(DisplayInfo display, out IDXGIAdapter? adapter,
        out IDXGIOutput1? output1, out string error)
    {
        adapter = null;
        output1 = null;
        error = "";
        IDXGIFactory1? factory = null;
        try
        {
            Guid iid = IID_IDXGIFactory1;
            int hr = CreateDXGIFactory1(ref iid, out factory);
            if (hr != 0 || factory == null)
            {
                error = $"CreateDXGIFactory1 hr=0x{hr:X8}";
                return false;
            }

            for (uint ai = 0; ai < 64; ai++)
            {
                int ahr = factory.EnumAdapters(ai, out IDXGIAdapter? ad);
                if (ahr == DXGI_ERROR_NOT_FOUND) break;
                if (ahr != 0 || ad == null)
                {
                    if (ahr != 0) error = $"EnumAdapters({ai}) hr=0x{ahr:X8}";
                    break;
                }

                bool matched = false;
                try
                {
                    for (uint oi = 0; oi < 16; oi++)
                    {
                        int ohr = ad.EnumOutputs(oi, out IDXGIOutput? output);
                        if (ohr == DXGI_ERROR_NOT_FOUND) break;
                        if (ohr != 0 || output == null) break;

                        IDXGIOutput1? out1 = null;
                        try
                        {
                            out1 = (IDXGIOutput1)output;
                        }
                        catch
                        {
                            ReleaseCom(output);
                            continue;
                        }

                        bool keepOut1 = false;
                        try
                        {
                            var desc = new DXGI_OUTPUT_DESC { DeviceName = "" };
                            if (out1.GetDesc(out desc) == 0)
                            {
                                bool nameMatch = !string.IsNullOrWhiteSpace(desc.DeviceName) &&
                                                 string.Equals(desc.DeviceName, display.DeviceName, StringComparison.OrdinalIgnoreCase);
                                bool rectMatch = desc.DesktopCoordinates.left == display.X &&
                                                 desc.DesktopCoordinates.top == display.Y &&
                                                 desc.DesktopCoordinates.Width == display.Width &&
                                                 desc.DesktopCoordinates.Height == display.Height;
                                bool monMatch = desc.Monitor != IntPtr.Zero && desc.Monitor == display.MonitorHandle;
                                if (nameMatch || rectMatch || monMatch)
                                {
                                    adapter = ad;
                                    output1 = out1;
                                    keepOut1 = true;
                                    matched = true;
                                    break;
                                }
                            }
                        }
                        catch (Exception ex)
                        {
                            error = "GetDesc threw: " + ex.Message;
                        }
                        finally
                        {
                            if (!keepOut1) ReleaseCom(out1);
                        }
                    }
                }
                finally
                {
                    if (!matched) ReleaseCom(ad);
                }
                if (matched) break;
            }
        }
        catch (Exception ex)
        {
            error = $"DXGI output enumeration threw {ex.GetType().Name}: {ex.Message}";
        }
        finally
        {
            ReleaseCom(factory);
        }

        if (adapter == null || output1 == null)
        {
            if (string.IsNullOrEmpty(error)) error = "no matching DXGI output";
            ReleaseCom(output1);
            ReleaseCom(adapter);
            output1 = null;
            adapter = null;
            return false;
        }
        return true;
    }

    private unsafe Bitmap? TryCaptureDxgi(DisplayInfo display)
    {
        IDXGIAdapter? adapter = null;
        IDXGIOutput1? output1 = null;
        ID3D11Device? device = null;
        ID3D11DeviceContext? context = null;
        IDXGIOutputDuplication? duplication = null;
        IDXGIResource? desktopResource = null;
        ID3D11Texture2D? desktopTex = null;
        ID3D11Resource? desktopRes = null;
        ID3D11Texture2D? stagingTex = null;
        ID3D11Resource? stagingRes = null;
        IntPtr frameInfo = IntPtr.Zero;
        bool frameAcquired = false;
        bool mapped = false;

        try
        {
            if (!TryFindOutput(display, out adapter, out output1, out string findErr))
            {
                Log.Diag($"DXGI: display {display.Index}: {findErr}");
                return null;
            }

            if (!TryCreateDevice(adapter!, out device, out context, out string devErr))
            {
                Log.Diag($"DXGI: display {display.Index}: {devErr}");
                return null;
            }
            // The device keeps its own adapter reference.
            ReleaseCom(adapter);
            adapter = null;

            int hr = output1!.DuplicateOutput(device!, out duplication);
            if (hr != 0 || duplication == null)
            {
                Log.Diag($"DXGI: DuplicateOutput(display {display.Index}) failed hr=0x{hr:X8}");
                return null;
            }
            uint width = (uint)display.Width;
            uint height = (uint)display.Height;
            int format = DXGI_FORMAT_B8G8R8A8_UNORM;
            try
            {
                int dhr = duplication.GetDesc(out DXGI_OUTDUPL_DESC odesc);
                if (dhr == 0 && odesc.ModeDesc.Width > 0 && odesc.ModeDesc.Height > 0)
                {
                    width = odesc.ModeDesc.Width;
                    height = odesc.ModeDesc.Height;
                    format = odesc.ModeDesc.Format;
                }
            }
            catch (Exception ex)
            {
                Log.Diag("DXGI GetDesc failed: " + ex.Message);
            }

            bool bgra = format is DXGI_FORMAT_B8G8R8A8_UNORM or DXGI_FORMAT_B8G8R8X8_UNORM;
            bool rgba = format is DXGI_FORMAT_R8G8B8A8_UNORM or DXGI_FORMAT_R8G8B8X8_UNORM;
            if (!bgra && !rgba)
            {
                Log.Diag($"DXGI: unsupported desktop format {format}; using GDI");
                return null;
            }

            // Rotation is not handled by this simple readback; let GDI deal with it.
            if (width != (uint)display.Width || height != (uint)display.Height)
            {
                Log.Diag($"DXGI: mode {width}x{height} differs from display {display.Width}x{display.Height}; using GDI");
                return null;
            }

            frameInfo = Marshal.AllocHGlobal(128);
            for (int i = 0; i < 128; i++) Marshal.WriteByte(frameInfo, i, 0);

            int waited = 0;
            const int perWait = 250;
            const int maxWait = 1500;
            while (true)
            {
                hr = duplication.AcquireNextFrame((uint)perWait, frameInfo, out desktopResource);
                if (hr == 0 && desktopResource != null)
                {
                    long lastPresent = Marshal.ReadInt64(frameInfo, 0);
                    uint accum = (uint)Marshal.ReadInt32(frameInfo, 16);
                    if (accum > 0 || lastPresent != 0)
                    {
                        frameAcquired = true;
                        break;
                    }
                    // Pointer-only update: the returned texture has no desktop image yet.
                    // Release it and wait for an actual desktop present before copying.
                    duplication.ReleaseFrame();
                    ReleaseCom(desktopResource);
                    desktopResource = null;
                    waited += perWait;
                    if (waited >= maxWait)
                    {
                        // Screen is static and no present arrived: let GDI handle this capture.
                        return null;
                    }
                    continue;
                }
                if (hr == DXGI_ERROR_WAIT_TIMEOUT)
                {
                    if (waited + perWait <= maxWait)
                    {
                        waited += perWait;
                        continue;
                    }
                    return null; // static screen: no present arrived, let GDI handle this capture
                }
                Log.Diag($"DXGI: AcquireNextFrame(display {display.Index}) failed hr=0x{hr:X8}");
                return null;
            }

            desktopTex = (ID3D11Texture2D)desktopResource!;
            desktopRes = (ID3D11Resource)desktopTex;

            var desc = new D3D11_TEXTURE2D_DESC
            {
                Width = width,
                Height = height,
                MipLevels = 1,
                ArraySize = 1,
                Format = format,
                SampleDesc = new DXGI_SAMPLE_DESC { Count = 1, Quality = 0 },
                Usage = D3D11_USAGE_STAGING,
                BindFlags = 0,
                CPUAccessFlags = D3D11_CPU_ACCESS_READ,
                MiscFlags = 0
            };

            hr = device!.CreateTexture2D(ref desc, IntPtr.Zero, out stagingTex);
            if (hr != 0 || stagingTex == null)
            {
                Log.Diag($"DXGI: CreateTexture2D(staging) failed hr=0x{hr:X8}");
                return null;
            }
            stagingRes = (ID3D11Resource)stagingTex;

            context!.CopyResource(stagingRes, desktopRes);

            // The desktop texture is no longer needed once the copy is queued.
            hr = duplication.ReleaseFrame();
            frameAcquired = false;

            hr = context.Map(stagingRes, 0, D3D11_MAP_READ, 0, out D3D11_MAPPED_SUBRESOURCE mappedRes);
            if (hr != 0 || mappedRes.pData == IntPtr.Zero)
            {
                Log.Diag($"DXGI: Map(staging) failed hr=0x{hr:X8}");
                return null;
            }
            mapped = true;

            int iw = (int)width, ih = (int)height;
            var bitmap = new Bitmap(iw, ih, PixelFormat.Format32bppRgb);
            try
            {
                var bd = bitmap.LockBits(new Rectangle(0, 0, iw, ih), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
                try
                {
                    byte* srcBase = (byte*)mappedRes.pData;
                    byte* dstBase = (byte*)bd.Scan0;
                    int rowU32 = iw;
                    if (bgra)
                    {
                        for (int y = 0; y < ih; y++)
                        {
                            uint* src = (uint*)(srcBase + (long)y * mappedRes.RowPitch);
                            uint* dst = (uint*)(dstBase + (long)y * bd.Stride);
                            for (int x = 0; x < rowU32; x++)
                            {
                                uint v = src[x];
                                dst[x] = 0xFF000000u | (v & 0x00FFFFFFu);
                            }
                        }
                    }
                    else
                    {
                        // RGBA in memory -> BGRA words for GDI+.
                        for (int y = 0; y < ih; y++)
                        {
                            uint* src = (uint*)(srcBase + (long)y * mappedRes.RowPitch);
                            uint* dst = (uint*)(dstBase + (long)y * bd.Stride);
                            for (int x = 0; x < rowU32; x++)
                            {
                                uint v = src[x];
                                uint r = v & 0xFFu;
                                uint g = v & 0xFF00u;
                                uint b = (v >> 16) & 0xFFu;
                                dst[x] = 0xFF000000u | (r << 16) | g | b;
                            }
                        }
                    }
                }
                finally
                {
                    bitmap.UnlockBits(bd);
                }
            }
            catch
            {
                bitmap.Dispose();
                throw;
            }
            return bitmap;
        }
        catch (Exception ex)
        {
            Log.Diag($"DXGI capture exception on display {display.Index}: {ex.GetType().Name}: {ex.Message}; using GDI");
            return null;
        }
        finally
        {
            if (mapped && context != null && stagingRes != null)
            {
                try { context.Unmap(stagingRes, 0); } catch { }
            }
            if (duplication != null && frameAcquired)
            {
                try { duplication.ReleaseFrame(); } catch { }
            }
            if (frameInfo != IntPtr.Zero) Marshal.FreeHGlobal(frameInfo);

            // Release each distinct COM object once (interface casts share the same RCW).
            ReleaseCom(stagingTex);
            ReleaseCom(desktopResource);
            ReleaseCom(duplication);
            ReleaseCom(context);
            ReleaseCom(device);
            ReleaseCom(output1);
            ReleaseCom(adapter);
        }
    }

    private static void ReleaseCom(object? comObject)
    {
        if (comObject == null) return;
        try
        {
            if (Marshal.IsComObject(comObject)) Marshal.FinalReleaseComObject(comObject);
        }
        catch
        {
            // Already released (possibly the same RCW reached through two interface references).
        }
    }

    public void Dispose()
    {
        // Every capture releases its DXGI/D3D objects in finally blocks; nothing persistent to free here.
        lock (_gate) { _lastEngine = null; }
    }

    // ------------------------------------------------------------------ COM / D3D interop

    private static readonly Guid IID_IDXGIFactory1 = new("770aae78-f26f-4dba-a829-253c83d1b387");

    [DllImport("dxgi.dll", ExactSpelling = true, PreserveSig = true)]
    private static extern int CreateDXGIFactory1(ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out IDXGIFactory1? ppFactory);

    [DllImport("d3d11.dll", ExactSpelling = true, PreserveSig = true)]
    private static extern int D3D11CreateDevice(
        [MarshalAs(UnmanagedType.Interface)] IDXGIAdapter? pAdapter,
        int DriverType,
        IntPtr Software,
        uint Flags,
        [In] int[]? pFeatureLevels,
        uint FeatureLevels,
        uint SDKVersion,
        [MarshalAs(UnmanagedType.Interface)] out ID3D11Device? ppDevice,
        out int pFeatureLevel,
        [MarshalAs(UnmanagedType.Interface)] out ID3D11DeviceContext? ppImmediateContext);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DXGI_OUTPUT_DESC
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string DeviceName;
        public NativeMethods.RECT DesktopCoordinates;
        [MarshalAs(UnmanagedType.Bool)]
        public bool AttachedToDesktop;
        public int Rotation;
        public IntPtr Monitor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_RATIONAL
    {
        public uint Numerator;
        public uint Denominator;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_MODE_DESC
    {
        public uint Width;
        public uint Height;
        public DXGI_RATIONAL RefreshRate;
        public int Format;
        public int ScanlineOrdering;
        public int Scaling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_OUTDUPL_DESC
    {
        public DXGI_MODE_DESC ModeDesc;
        public int Rotation;
        [MarshalAs(UnmanagedType.Bool)]
        public bool DesktopImageInSystemMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_SAMPLE_DESC
    {
        public uint Count;
        public uint Quality;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_TEXTURE2D_DESC
    {
        public uint Width;
        public uint Height;
        public uint MipLevels;
        public uint ArraySize;
        public int Format;
        public DXGI_SAMPLE_DESC SampleDesc;
        public int Usage;
        public uint BindFlags;
        public uint CPUAccessFlags;
        public uint MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_MAPPED_SUBRESOURCE
    {
        public IntPtr pData;
        public uint RowPitch;
        public uint DepthPitch;
    }

    // IDXGIFactory1: IDXGIObject (4) + EnumAdapters (slot 5); only EnumAdapters is called.
    [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDXGIFactory1
    {
        [PreserveSig] int S01_SetPrivateData();
        [PreserveSig] int S02_SetPrivateDataInterface();
        [PreserveSig] int S03_GetPrivateData();
        [PreserveSig] int S04_GetParent();
        [PreserveSig] int EnumAdapters(uint Adapter, [MarshalAs(UnmanagedType.Interface)] out IDXGIAdapter? ppAdapter);
    }

    // IDXGIAdapter: IDXGIObject (4) + EnumOutputs (slot 5); only EnumOutputs is called.
    [ComImport, Guid("2411e7e1-12ac-4ccf-bd14-9798e8534dc0"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDXGIAdapter
    {
        [PreserveSig] int S01_SetPrivateData();
        [PreserveSig] int S02_SetPrivateDataInterface();
        [PreserveSig] int S03_GetPrivateData();
        [PreserveSig] int S04_GetParent();
        [PreserveSig] int EnumOutputs(uint Output, [MarshalAs(UnmanagedType.Interface)] out IDXGIOutput? ppOutput);
    }

    [ComImport, Guid("ae02eedb-c735-4690-8d52-5a8dc20213aa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDXGIOutput
    {
    }

    // IDXGIOutput1: IDXGIObject (4) + IDXGIOutput slots 5..16 + IDXGIOutput1 slots 17..20.
    // GetDesc = slot 5, DuplicateOutput = slot 20.
    [ComImport, Guid("00cddea8-939b-4b83-a340-a685226666cc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDXGIOutput1
    {
        [PreserveSig] int S01_SetPrivateData();
        [PreserveSig] int S02_SetPrivateDataInterface();
        [PreserveSig] int S03_GetPrivateData();
        [PreserveSig] int S04_GetParent();
        [PreserveSig] int GetDesc(out DXGI_OUTPUT_DESC pDesc);
        [PreserveSig] int S06_GetDisplayModeList();
        [PreserveSig] int S07_FindClosestMatchingMode();
        [PreserveSig] int S08_WaitForVBlank();
        [PreserveSig] int S09_TakeOwnership();
        [PreserveSig] int S10_ReleaseOwnership();
        [PreserveSig] int S11_GetGammaControlCapabilities();
        [PreserveSig] int S12_SetGammaControl();
        [PreserveSig] int S13_GetGammaControl();
        [PreserveSig] int S14_SetDisplaySurface();
        [PreserveSig] int S15_GetDisplaySurfaceData();
        [PreserveSig] int S16_GetFrameStatistics();
        [PreserveSig] int S17_GetDisplayModeList1();
        [PreserveSig] int S18_FindClosestMatchingMode1();
        [PreserveSig] int S19_GetDisplaySurfaceData1();
        [PreserveSig] int DuplicateOutput([MarshalAs(UnmanagedType.Interface)] ID3D11Device pDevice,
            [MarshalAs(UnmanagedType.Interface)] out IDXGIOutputDuplication? ppOutputDuplication);
    }

    // IDXGIOutputDuplication : IDXGIObject (slots 1..4) + GetDesc(5), AcquireNextFrame(6),
    // dirty/move/pointer/map/unmap (7..11), ReleaseFrame(12).
    [ComImport, Guid("191cfac3-a341-470d-b26e-a864f428319c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDXGIOutputDuplication
    {
        [PreserveSig] int S01_SetPrivateData();
        [PreserveSig] int S02_SetPrivateDataInterface();
        [PreserveSig] int S03_GetPrivateData();
        [PreserveSig] int S04_GetParent();
        [PreserveSig] int GetDesc(out DXGI_OUTDUPL_DESC pDesc);
        [PreserveSig] int AcquireNextFrame(uint TimeoutInMilliseconds, IntPtr pFrameInfo,
            [MarshalAs(UnmanagedType.Interface)] out IDXGIResource? ppDesktopResource);
        [PreserveSig] int S07_GetFrameDirtyRects();
        [PreserveSig] int S08_GetFrameMoveRects();
        [PreserveSig] int S09_GetFramePointerShape();
        [PreserveSig] int S10_MapDesktopSurface();
        [PreserveSig] int S11_UnMapDesktopSurface();
        [PreserveSig] int ReleaseFrame();
    }

    [ComImport, Guid("035f3ab4-482e-4e50-b41f-8a7f8bd8960b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDXGIResource
    {
    }

    [ComImport, Guid("dc8e63f3-d12b-4952-b47b-5e45026a862d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ID3D11Resource
    {
    }

    // ID3D11Texture2D: ID3D11DeviceChild (4) + ID3D11Resource (3) + GetDesc (slot 8).
    [ComImport, Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ID3D11Texture2D
    {
        [PreserveSig] int S01_GetDevice();
        [PreserveSig] int S02_GetPrivateData();
        [PreserveSig] int S03_SetPrivateData();
        [PreserveSig] int S04_SetPrivateDataInterface();
        [PreserveSig] int S05_GetType();
        [PreserveSig] int S06_SetEvictionPriority();
        [PreserveSig] int S07_GetEvictionPriority();
        [PreserveSig] int GetDesc(out D3D11_TEXTURE2D_DESC pDesc);
    }

    // ID3D11Device: CreateBuffer (slot 1), CreateTexture1D (slot 2), CreateTexture2D (slot 3).
    [ComImport, Guid("db6f6ddb-ac77-4e88-8253-819df9bbf140"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ID3D11Device
    {
        [PreserveSig] int S01_CreateBuffer();
        [PreserveSig] int S02_CreateTexture1D();
        [PreserveSig] int CreateTexture2D(ref D3D11_TEXTURE2D_DESC pDesc, IntPtr pInitialData,
            [MarshalAs(UnmanagedType.Interface)] out ID3D11Texture2D? ppTexture2D);
    }

    // ID3D11DeviceContext : ID3D11DeviceChild.
    // ID3D11DeviceChild (GetDevice, GetPrivateData, SetPrivateData, SetPrivateDataInterface) = declared 1..4.
    // ID3D11DeviceContext methods: Map=#8 (declared 12), Unmap=#9 (declared 13), CopyResource=#41 (declared 45).
    [ComImport, Guid("c0bfa96c-e089-44fb-8eaf-26f8796190da"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ID3D11DeviceContext
    {
        // ID3D11DeviceChild
        [PreserveSig] int S01_GetDevice();
        [PreserveSig] int S02_GetPrivateData();
        [PreserveSig] int S03_SetPrivateData();
        [PreserveSig] int S04_SetPrivateDataInterface();
        // ID3D11DeviceContext methods 1..7
        [PreserveSig] int S05_VSSetConstantBuffers();
        [PreserveSig] int S06_PSSetShaderResources();
        [PreserveSig] int S07_PSSetShader();
        [PreserveSig] int S08_PSSetSamplers();
        [PreserveSig] int S09_VSSetShader();
        [PreserveSig] int S10_DrawIndexed();
        [PreserveSig] int S11_Draw();
        // methods 8, 9
        [PreserveSig] int Map([MarshalAs(UnmanagedType.Interface)] ID3D11Resource pResource,
            uint Subresource, int MapType, uint MapFlags, out D3D11_MAPPED_SUBRESOURCE pMappedResource);
        [PreserveSig] void Unmap([MarshalAs(UnmanagedType.Interface)] ID3D11Resource pResource, uint Subresource);
        // methods 10..40
        [PreserveSig] int S14_PSSetConstantBuffers();
        [PreserveSig] int S15_IASetInputLayout();
        [PreserveSig] int S16_IASetVertexBuffers();
        [PreserveSig] int S17_IASetIndexBuffer();
        [PreserveSig] int S18_DrawIndexedInstanced();
        [PreserveSig] int S19_DrawInstanced();
        [PreserveSig] int S20_GSSetConstantBuffers();
        [PreserveSig] int S21_GSSetShader();
        [PreserveSig] int S22_IASetPrimitiveTopology();
        [PreserveSig] int S23_VSSetShaderResources();
        [PreserveSig] int S24_VSSetSamplers();
        [PreserveSig] int S25_Begin();
        [PreserveSig] int S26_End();
        [PreserveSig] int S27_GetData();
        [PreserveSig] int S28_SetPredication();
        [PreserveSig] int S29_GSSetShaderResources();
        [PreserveSig] int S30_GSSetSamplers();
        [PreserveSig] int S31_OMSetRenderTargets();
        [PreserveSig] int S32_OMSetRenderTargetsAndUnorderedAccessViews();
        [PreserveSig] int S33_OMSetBlendState();
        [PreserveSig] int S34_OMSetDepthStencilState();
        [PreserveSig] int S35_SOSetTargets();
        [PreserveSig] int S36_DrawAuto();
        [PreserveSig] int S37_DrawIndexedInstancedIndirect();
        [PreserveSig] int S38_DrawInstancedIndirect();
        [PreserveSig] int S39_Dispatch();
        [PreserveSig] int S40_DispatchIndirect();
        [PreserveSig] int S41_RSSetState();
        [PreserveSig] int S42_RSSetViewports();
        [PreserveSig] int S43_RSSetScissorRects();
        [PreserveSig] int S44_CopySubresourceRegion();
        // method 41
        [PreserveSig] void CopyResource([MarshalAs(UnmanagedType.Interface)] ID3D11Resource pDstResource,
            [MarshalAs(UnmanagedType.Interface)] ID3D11Resource pSrcResource);
    }
}
