using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WinGuiDriver;

internal static class Program
{
    public const string Version = "0.1.0";
    public static bool DpiAware { get; private set; }

    [STAThread]
    private static int Main(string[] args)
    {
        // DPI awareness must be configured before any window/handle is created.
        bool dpiAware = false;
        try
        {
            IntPtr pmv2 = new(-4); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
            if (NativeMethods.SetProcessDpiAwarenessContext(pmv2))
            {
                dpiAware = true;
            }
            else
            {
                try
                {
                    if (NativeMethods.AreDpiAwarenessContextsEqual(NativeMethods.GetThreadDpiAwarenessContext(), pmv2))
                        dpiAware = true;
                    else if (NativeMethods.SetProcessDPIAware())
                        dpiAware = true;
                }
                catch
                {
                    // fall through
                }
            }
        }
        catch
        {
            try { dpiAware = NativeMethods.SetProcessDPIAware(); } catch { }
        }
        DpiAware = dpiAware;

        try
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);
        }
        catch (Exception ex)
        {
            Log.Diag("console encoding setup failed: " + ex.Message);
        }

        int humanMovePx = 20;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--human-move-px" && i + 1 < args.Length && int.TryParse(args[i + 1], out int px))
            {
                humanMovePx = Math.Clamp(px, 1, 500);
                i++;
            }
            else if (args[i].StartsWith("--human-move-px=", StringComparison.Ordinal) &&
                     int.TryParse(args[i].Substring("--human-move-px=".Length), out int px2))
            {
                humanMovePx = Math.Clamp(px2, 1, 500);
            }
        }

        int exitCode = 0;
        ProtocolWriter? writer = null;
        Engine? engine = null;
        try
        {
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            writer = new ProtocolWriter(Console.OpenStandardOutput());
            engine = new Engine(writer, humanMovePx);
            engine.InitializeOnUiThread();

            Stream stdin = Console.OpenStandardInput();
            var readerThread = new Thread(() => engine.ReaderLoop(stdin))
            {
                IsBackground = true,
                Name = "jsonrpc-reader"
            };
            readerThread.Start();

            try
            {
                Application.Run(engine.Context);
            }
            catch (Exception ex)
            {
                Log.Diag("UI message loop exception: " + ex);
                exitCode = 1;
            }
        }
        catch (Exception ex)
        {
            Log.Diag("fatal error: " + ex);
            exitCode = 1;
        }
        finally
        {
            if (engine != null)
            {
                try { engine.CleanupOnUiThread(); }
                catch (Exception ex) { Log.Diag("cleanup error: " + ex.Message); }
            }
            try { writer?.Mute(); } catch { }
        }
        return exitCode;
    }
}

internal static class Log
{
    private static readonly object Sync = new();

    public static void Diag(string message)
    {
        try
        {
            lock (Sync)
            {
                Console.Error.WriteLine("[win-gui-driver] " + message);
                Console.Error.Flush();
            }
        }
        catch
        {
            // Diagnostics must never crash the driver.
        }
    }
}

internal sealed class RpcException : Exception
{
    public int Code { get; }

    public RpcException(int code, string message) : base(message)
    {
        Code = code;
    }
}

/// <summary>Serializes JSON-RPC responses/notifications as single UTF-8 NDJSON lines under one lock.</summary>
internal sealed class ProtocolWriter
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false
    };

    private static readonly JsonWriterOptions WriterOpts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented = false
    };

    private readonly Stream _out;
    private readonly object _lock = new();
    private bool _muted;

    public ProtocolWriter(Stream stdout)
    {
        _out = stdout;
    }

    private static byte[] BuildLine(Action<Utf8JsonWriter> writeAction)
    {
        using var ms = new MemoryStream(256);
        using (var w = new Utf8JsonWriter(ms, WriterOpts))
        {
            writeAction(w);
            w.Flush();
        }
        ms.WriteByte((byte)'\n');
        return ms.ToArray();
    }

    private void WriteLine(byte[] line)
    {
        lock (_lock)
        {
            if (_muted) return;
            try
            {
                _out.Write(line, 0, line.Length);
                _out.Flush();
            }
            catch (Exception ex)
            {
                Log.Diag("stdout write failed: " + ex.Message);
            }
        }
    }

    public void WriteResult(JsonElement? id, object result)
    {
        var line = BuildLine(w =>
        {
            w.WriteStartObject();
            w.WriteString("jsonrpc", "2.0");
            w.WritePropertyName("id");
            if (id.HasValue) id.Value.WriteTo(w); else w.WriteNullValue();
            w.WritePropertyName("result");
            JsonSerializer.Serialize(w, result, result.GetType(), JsonOpts);
            w.WriteEndObject();
        });
        WriteLine(line);
    }

    public void WriteError(JsonElement? id, int code, string message)
    {
        var line = BuildLine(w =>
        {
            w.WriteStartObject();
            w.WriteString("jsonrpc", "2.0");
            w.WritePropertyName("id");
            if (id.HasValue) id.Value.WriteTo(w); else w.WriteNullValue();
            w.WritePropertyName("error");
            w.WriteStartObject();
            w.WriteNumber("code", code);
            w.WriteString("message", message);
            w.WriteEndObject();
            w.WriteEndObject();
        });
        WriteLine(line);
    }

    public void WriteNotification(string method, object? paramsObj)
    {
        var line = BuildLine(w =>
        {
            w.WriteStartObject();
            w.WriteString("jsonrpc", "2.0");
            w.WriteString("method", method);
            if (paramsObj != null)
            {
                w.WritePropertyName("params");
                JsonSerializer.Serialize(w, paramsObj, paramsObj.GetType(), JsonOpts);
            }
            w.WriteEndObject();
        });
        WriteLine(line);
    }

    public void Mute()
    {
        lock (_lock) { _muted = true; }
    }
}

/// <summary>Hidden control whose handle receives WM_HOTKEY and marshals delegates to the STA UI thread.</summary>
internal sealed class UiHost : Control
{
    public event Action<int>? HotkeyReceived;

    public UiHost()
    {
        TabStop = false;
        SetStyle(ControlStyles.UserPaint | ControlStyles.Opaque, true);
    }

    protected override void SetVisibleCore(bool value)
    {
        // Never show this message-only control.
        base.SetVisibleCore(false);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == NativeMethods.WM_HOTKEY)
        {
            try { HotkeyReceived?.Invoke((int)m.WParam.ToInt64()); }
            catch (Exception ex) { Log.Diag("hotkey handler error: " + ex.Message); }
            return;
        }
        try
        {
            base.WndProc(ref m);
        }
        catch (Exception ex)
        {
            Log.Diag("UiHost WndProc error: " + ex.Message);
        }
    }
}

internal sealed class UiDispatcher
{
    private readonly UiHost _host;
    private readonly int _uiThreadId;

    public UiDispatcher()
    {
        _uiThreadId = (int)NativeMethods.GetCurrentThreadId();
        _host = new UiHost();
        _ = _host.Handle; // force handle creation on the UI thread without showing the control
    }

    public IntPtr Handle => _host.Handle;

    public bool IsUiThread => (int)NativeMethods.GetCurrentThreadId() == _uiThreadId;

    public event Action<int>? HotkeyReceived
    {
        add => _host.HotkeyReceived += value;
        remove => _host.HotkeyReceived -= value;
    }

    public bool Post(Action action)
    {
        if (IsUiThread)
        {
            try { action(); return true; }
            catch (Exception ex) { Log.Diag("UI action failed: " + ex.Message); return false; }
        }
        try
        {
            if (!_host.IsHandleCreated || _host.IsDisposed) return false;
            _host.BeginInvoke(action);
            return true;
        }
        catch (Exception ex)
        {
            Log.Diag("UI Post failed: " + ex.Message);
            return false;
        }
    }

    public bool Invoke(Action action, int timeoutMs = 5000)
    {
        if (IsUiThread)
        {
            try { action(); return true; }
            catch (Exception ex) { Log.Diag("UI action failed: " + ex.Message); return false; }
        }
        if (!_host.IsHandleCreated || _host.IsDisposed) return false;
        using var done = new ManualResetEventSlim(false);
        Exception? error = null;
        try
        {
            _host.BeginInvoke(new Action(() =>
            {
                try { action(); }
                catch (Exception ex) { error = ex; }
                finally { done.Set(); }
            }));
        }
        catch (Exception ex)
        {
            Log.Diag("UI Invoke failed: " + ex.Message);
            return false;
        }
        if (!done.Wait(timeoutMs))
        {
            Log.Diag("UI Invoke timed out");
            return false;
        }
        if (error != null)
        {
            Log.Diag("UI action failed: " + error.Message);
            return false;
        }
        return true;
    }

    public void Close()
    {
        try { _host.Dispose(); } catch { }
    }
}

internal sealed class Engine
{
    private const int ParseError = -32700;
    private const int InvalidRequest = -32600;
    private const int MethodNotFound = -32601;
    private const int InvalidParams = -32602;
    private const string ElevatedError = "target window is elevated (UIPI); hand over to the user";

    private readonly ProtocolWriter _writer;
    private readonly int _humanMovePx;
    private readonly ApplicationContext _context = new();
    private readonly SemaphoreSlim _inputGate = new(1, 1);

    private UiDispatcher _ui = null!;
    private HumanGuard _guard = null!;
    private InputSimulator _input = null!;
    private ScreenCapture _capture = null!;
    private OverlayController _overlay = null!;

    private volatile bool _shuttingDown;
    private int _exitRequested;

    private readonly object _tasksLock = new();
    private readonly Dictionary<long, Task> _tasks = new();
    private long _taskSeq;

    public Engine(ProtocolWriter writer, int humanMovePx = 20)
    {
        _writer = writer;
        _humanMovePx = Math.Clamp(humanMovePx, 1, 500);
    }

    public ApplicationContext Context => _context;

    // ------------------------------------------------------------------ lifecycle

    public void InitializeOnUiThread()
    {
        _guard = new HumanGuard((method, prms) => _writer.WriteNotification(method, prms), _humanMovePx);
        _input = new InputSimulator(_guard.NoteInjectedInput);
        _guard.EmergencyRelease += () =>
        {
            try { _input.ReleaseAllPressedInputs(); } catch { }
        };
        _ui = new UiDispatcher();
        _ui.HotkeyReceived += id => _guard.OnHotkeyMessage(id);
        _capture = new ScreenCapture();
        _overlay = new OverlayController(_guard);
        _guard.PausedChanged += paused =>
        {
            _ui.Post(() =>
            {
                try { _overlay?.OnPausedChanged(paused); }
                catch (Exception ex) { Log.Diag("overlay paused handler error: " + ex.Message); }
            });
        };
        _guard.InstallHooks(_ui.Handle);
    }

    public void CleanupOnUiThread()
    {
        _shuttingDown = true;
        try { _writer.Mute(); } catch { }
        try { _guard?.Stop(); } catch { }
        try { _input?.ReleaseAllPressedInputs(); } catch { }
        try { _overlay?.HideNow(); _overlay?.Dispose(); } catch { }
        try { _guard?.UninstallHooks(); } catch { }
        try { _guard?.Dispose(); } catch { }
        try { _capture?.Dispose(); } catch { }
        try { _ui?.Close(); } catch { }
    }

    public void RequestExit()
    {
        if (Interlocked.Exchange(ref _exitRequested, 1) != 0) return;
        _shuttingDown = true;
        bool posted = _ui.Post(() =>
        {
            try { _writer.Mute(); } catch { }
            try { _context.ExitThread(); }
            catch (Exception ex) { Log.Diag("ExitThread failed: " + ex.Message); }
        });
        if (!posted)
        {
            Log.Diag("unable to post exit to UI thread");
        }
    }

    // ------------------------------------------------------------------ stdin reader / dispatch

    public void ReaderLoop(Stream stdin)
    {
        try
        {
            using var reader = new StreamReader(stdin, new UTF8Encoding(false), detectEncodingFromByteOrderMarks: false, bufferSize: 65536, leaveOpen: true);
            bool first = true;
            while (!_shuttingDown)
            {
                string? line = reader.ReadLine();
                if (line == null) break;
                if (first)
                {
                    first = false;
                    if (line.Length > 0 && line[0] == '﻿') line = line.Substring(1);
                }
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    HandleLine(line);
                }
                catch (Exception ex)
                {
                    Log.Diag("HandleLine error: " + ex.Message);
                }
            }
        }
        catch (Exception ex)
        {
            Log.Diag("stdin reader error: " + ex.Message);
        }

        if (!_shuttingDown) HandleEof();
    }

    private void HandleEof()
    {
        // stdin closed without an explicit shutdown: let in-flight requests finish and flush responses.
        Task[] snapshot;
        lock (_tasksLock) snapshot = _tasks.Values.ToArray();
        if (snapshot.Length > 0)
        {
            try { Task.WaitAll(snapshot, 5000); } catch { }
            bool anyLeft = snapshot.Any(t => !t.IsCompleted);
            if (anyLeft)
            {
                try { _guard.Stop(); } catch { }
                try { Task.WaitAll(snapshot, 1000); } catch { }
            }
        }
        RequestExit();
    }

    private static bool IsSlowMethod(string method, JsonElement root)
    {
        if (method is "screenshot" or "mouse" or "keyboard" or "wait") return true;
        if (method == "window")
        {
            if (root.TryGetProperty("params", out var p) && p.ValueKind == JsonValueKind.Object &&
                p.TryGetProperty("action", out var a) && a.ValueKind == JsonValueKind.String &&
                a.GetString() == "list")
                return false;
            return true;
        }
        return false;
    }

    private void HandleLine(string line)
    {
        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(line);
        }
        catch (JsonException ex)
        {
            _writer.WriteError(null, ParseError, "parse error: " + ex.Message);
            return;
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                _writer.WriteError(null, InvalidRequest, "invalid request");
                return;
            }

            JsonElement? id = root.TryGetProperty("id", out var idEl) ? idEl.Clone() : null;
            string? methodName = null;
            if (root.TryGetProperty("jsonrpc", out var ver) && ver.ValueKind == JsonValueKind.String &&
                ver.GetString() == "2.0" &&
                root.TryGetProperty("method", out var meth) && meth.ValueKind == JsonValueKind.String)
            {
                methodName = meth.GetString();
            }
            if (string.IsNullOrEmpty(methodName))
            {
                _writer.WriteError(id, InvalidRequest, "invalid request");
                return;
            }

            string method = methodName;
            if (IsSlowMethod(method, root))
            {
                var cloned = root.Clone();
                TrackTask(Task.Run(() => ExecuteRequest(cloned)));
            }
            else
            {
                ExecuteRequest(root);
            }
        }
    }

    private void TrackTask(Task task)
    {
        long id = Interlocked.Increment(ref _taskSeq);
        lock (_tasksLock) { _tasks[id] = task; }
        task.ContinueWith(t =>
        {
            lock (_tasksLock) { _tasks.Remove(id); }
            if (t.IsFaulted)
                Log.Diag("request task faulted: " + t.Exception?.GetBaseException().Message);
        }, TaskScheduler.Default);
    }

    private void WaitOutstanding(int timeoutMs)
    {
        Task[] snapshot;
        lock (_tasksLock) snapshot = _tasks.Values.ToArray();
        if (snapshot.Length == 0) return;
        try { Task.WaitAll(snapshot, timeoutMs); } catch { }
    }

    private void ExecuteRequest(JsonElement request)
    {
        string method = request.GetProperty("method").GetString() ?? "";
        bool hasId = request.TryGetProperty("id", out var idEl);
        JsonElement? id = hasId ? idEl.Clone() : null;
        JsonElement paramsEl = request.TryGetProperty("params", out var p) ? p : default;

        Dictionary<string, object?> result;
        try
        {
            result = Dispatch(method, paramsEl);
            if (!result.ContainsKey("ok")) result["ok"] = true;
        }
        catch (RpcException rex)
        {
            if (hasId) _writer.WriteError(id, rex.Code, rex.Message);
            return;
        }
        catch (Exception ex)
        {
            Log.Diag($"method '{method}' failed: {ex.GetType().Name}: {ex.Message}");
            result = ErrorResult(ex.Message);
        }

        if (hasId) _writer.WriteResult(id, result);
        if (method == "shutdown") RequestExit();
    }

    private Dictionary<string, object?> Dispatch(string method, JsonElement paramsEl)
    {
        switch (method)
        {
            case "ping":
                _ = ParamsObject(paramsEl);
                return Ping();
            case "status":
                _ = ParamsObject(paramsEl);
                return Status();
            case "screenshot":
                return Screenshot(paramsEl);
            case "mouse":
                return Mouse(paramsEl);
            case "keyboard":
                return Keyboard(paramsEl);
            case "window":
                return WindowMethod(paramsEl);
            case "wait":
                return Wait(paramsEl);
            case "overlay":
                return Overlay(paramsEl);
            case "pause":
                _ = ParamsObject(paramsEl);
                return Dict(("ok", true), ("paused", _guard.Pause()));
            case "resume":
                _ = ParamsObject(paramsEl);
                return Dict(("ok", true), ("paused", _guard.Resume()));
            case "stop":
                _ = ParamsObject(paramsEl);
                _guard.Stop();
                return Dict(("ok", true));
            case "shutdown":
                _ = ParamsObject(paramsEl);
                _guard.Stop();
                WaitOutstanding(2500);
                return Dict(("ok", true));
            default:
                throw new RpcException(MethodNotFound, $"method not found: {method}");
        }
    }

    // ------------------------------------------------------------------ result helpers

    private static Dictionary<string, object?> Dict(params (string Key, object? Value)[] items)
    {
        var d = new Dictionary<string, object?>(items.Length);
        foreach (var (k, v) in items) d[k] = v;
        return d;
    }

    private static Dictionary<string, object?> ErrorResult(string error, bool elevated = false, bool interrupted = false)
    {
        var d = new Dictionary<string, object?> { ["ok"] = false, ["error"] = error };
        if (elevated) d["elevated_blocked"] = true;
        if (interrupted) d["interrupted"] = true;
        return d;
    }

    private static Dictionary<string, object?> ElevatedResult() => ErrorResult(ElevatedError, elevated: true);

    private static Dictionary<string, object?> InterruptedResult(string error) => ErrorResult(error, interrupted: true);

    private static double Round2(double v) => Math.Round(v, 2, MidpointRounding.AwayFromZero);

    // ------------------------------------------------------------------ methods: ping / status

    private static Dictionary<string, object?> Ping()
    {
        return Dict(
            ("ok", true),
            ("version", Program.Version),
            ("pid", Environment.ProcessId),
            ("dpiAware", Program.DpiAware));
    }

    private Dictionary<string, object?> Status()
    {
        var displays = Displays.Enumerate();
        var dispList = new List<Dictionary<string, object?>>(displays.Count);
        foreach (var d in displays)
        {
            dispList.Add(Dict(
                ("index", d.Index),
                ("x", d.X),
                ("y", d.Y),
                ("width", d.Width),
                ("height", d.Height),
                ("scale", d.Scale),
                ("primary", d.Primary),
                ("logical_width", Round2(d.LogicalWidth)),
                ("logical_height", Round2(d.LogicalHeight))));
        }

        int cx = 0, cy = 0;
        if (NativeMethods.GetCursorPos(out var pt))
        {
            cx = pt.x;
            cy = pt.y;
        }

        var fg = WindowManager.GetForegroundWindowInfo();
        Dictionary<string, object?> fgObj = fg != null
            ? fg.ToForegroundObject()
            : Dict(("hwnd", 0L), ("title", ""), ("process", ""), ("elevated", false));

        string engine;
        try { engine = _capture.GetEngine(); }
        catch { engine = _capture.LastKnownEngine; }

        return Dict(
            ("ok", true),
            ("version", Program.Version),
            ("paused", _guard.Paused),
            ("overlay_visible", _guard.OverlayVisible),
            ("human_move_threshold_px", _guard.HumanMoveThresholdPx),
            ("engine", engine),
            ("displays", dispList),
            ("cursor", Dict(("x", cx), ("y", cy))),
            ("foreground", fgObj));
    }

    // ------------------------------------------------------------------ params helpers

    private static JsonElement? ParamsObject(JsonElement paramsEl)
    {
        if (paramsEl.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null) return null;
        if (paramsEl.ValueKind != JsonValueKind.Object)
            throw new RpcException(InvalidParams, "params must be an object");
        return paramsEl;
    }

    private static JsonElement RequireParamsObject(JsonElement paramsEl)
    {
        return ParamsObject(paramsEl) ?? throw new RpcException(InvalidParams, "params object is required");
    }

    private static bool TryGetPresent(JsonElement obj, string name, out JsonElement val)
    {
        if (obj.TryGetProperty(name, out val) && val.ValueKind != JsonValueKind.Null) return true;
        val = default;
        return false;
    }

    private static string RequireString(JsonElement obj, string name)
    {
        if (!TryGetPresent(obj, name, out var val))
            throw new RpcException(InvalidParams, $"missing required param: {name}");
        if (val.ValueKind != JsonValueKind.String)
            throw new RpcException(InvalidParams, $"param '{name}' must be a string");
        return val.GetString() ?? "";
    }

    private static string? OptionalString(JsonElement obj, string name)
    {
        if (!TryGetPresent(obj, name, out var val)) return null;
        if (val.ValueKind != JsonValueKind.String)
            throw new RpcException(InvalidParams, $"param '{name}' must be a string");
        return val.GetString();
    }

    private static bool RequireBool(JsonElement obj, string name)
    {
        if (!TryGetPresent(obj, name, out var val))
            throw new RpcException(InvalidParams, $"missing required param: {name}");
        if (val.ValueKind == JsonValueKind.True) return true;
        if (val.ValueKind == JsonValueKind.False) return false;
        throw new RpcException(InvalidParams, $"param '{name}' must be a boolean");
    }

    private static bool OptionalBool(JsonElement obj, string name, bool defaultValue)
    {
        if (!TryGetPresent(obj, name, out var val)) return defaultValue;
        if (val.ValueKind == JsonValueKind.True) return true;
        if (val.ValueKind == JsonValueKind.False) return false;
        throw new RpcException(InvalidParams, $"param '{name}' must be a boolean");
    }

    private static int RequireInt(JsonElement obj, string name)
    {
        if (!TryGetPresent(obj, name, out var val))
            throw new RpcException(InvalidParams, $"missing required param: {name}");
        return JsonToInt(val, name);
    }

    private static int OptionalInt(JsonElement obj, string name, int defaultValue)
    {
        if (!TryGetPresent(obj, name, out var val)) return defaultValue;
        return JsonToInt(val, name);
    }

    private static int JsonToInt(JsonElement val, string name)
    {
        if (val.ValueKind != JsonValueKind.Number)
            throw new RpcException(InvalidParams, $"param '{name}' must be an integer");
        if (val.TryGetInt32(out int i)) return i;
        if (val.TryGetInt64(out long l) && l >= int.MinValue && l <= int.MaxValue) return (int)l;
        throw new RpcException(InvalidParams, $"param '{name}' must be a 32-bit integer");
    }

    private static double RequireDouble(JsonElement obj, string name)
    {
        if (!TryGetPresent(obj, name, out var val))
            throw new RpcException(InvalidParams, $"missing required param: {name}");
        return JsonToDouble(val, name);
    }

    private static double? OptionalDouble(JsonElement obj, string name)
    {
        if (!TryGetPresent(obj, name, out var val)) return null;
        return JsonToDouble(val, name);
    }

    private static double JsonToDouble(JsonElement val, string name)
    {
        if (val.ValueKind != JsonValueKind.Number || !val.TryGetDouble(out double d) ||
            double.IsNaN(d) || double.IsInfinity(d))
            throw new RpcException(InvalidParams, $"param '{name}' must be a finite number");
        return d;
    }

    private static List<string> RequireKeysList(JsonElement obj)
    {
        if (!TryGetPresent(obj, "keys", out var val))
            throw new RpcException(InvalidParams, "missing required param: keys");
        if (val.ValueKind == JsonValueKind.String)
            return new List<string> { val.GetString() ?? "" };
        if (val.ValueKind == JsonValueKind.Array)
        {
            var list = new List<string>();
            foreach (var item in val.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.String)
                    throw new RpcException(InvalidParams, "keys array entries must be strings");
                list.Add(item.GetString() ?? "");
            }
            return list;
        }
        throw new RpcException(InvalidParams, "keys must be a string or an array of strings");
    }

    private static IntPtr? OptionalHwnd(JsonElement obj)
    {
        if (!TryGetPresent(obj, "hwnd", out var val)) return null;
        long v;
        if (val.ValueKind == JsonValueKind.Number)
        {
            if (val.TryGetInt64(out v)) return new IntPtr(v);
            if (val.TryGetUInt64(out ulong uv)) return new IntPtr(unchecked((long)uv));
            throw new RpcException(InvalidParams, "invalid hwnd number");
        }
        if (val.ValueKind == JsonValueKind.String)
        {
            string s = (val.GetString() ?? "").Trim();
            if (s.Length == 0) throw new RpcException(InvalidParams, "invalid hwnd string");
            if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
            {
                if (!ulong.TryParse(s.Substring(2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out ulong uv))
                    throw new RpcException(InvalidParams, $"invalid hex hwnd: {s}");
                return new IntPtr(unchecked((long)uv));
            }
            if (long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v))
                return new IntPtr(v);
            if (ulong.TryParse(s, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out ulong hv))
                return new IntPtr(unchecked((long)hv));
            throw new RpcException(InvalidParams, $"invalid hwnd: {s}");
        }
        throw new RpcException(InvalidParams, "hwnd must be a number or a hex string");
    }

    private static Regex? OptionalTitleRegex(JsonElement obj)
    {
        string? pattern = OptionalString(obj, "title_pattern");
        if (pattern == null) return null;
        try
        {
            return new Regex(pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }
        catch (ArgumentException ex)
        {
            throw new RpcException(InvalidParams, "invalid title_pattern regex: " + ex.Message);
        }
    }

    private static bool TryResolveDisplay(JsonElement obj, out DisplayInfo display, out Dictionary<string, object?>? error)
    {
        int index = OptionalInt(obj, "display", 0);
        var all = Displays.Enumerate();
        if (index < 0 || index >= all.Count)
        {
            display = null!;
            error = ErrorResult($"display index {index} out of range (available 0..{all.Count - 1})");
            return false;
        }
        display = all[index];
        error = null;
        return true;
    }

    // ------------------------------------------------------------------ method: screenshot

    private Dictionary<string, object?> Screenshot(JsonElement paramsEl)
    {
        var obj = ParamsObject(paramsEl);
        JsonElement p = obj ?? default;

        int displayIndex = 0;
        bool withUia = false;
        int maxLongEdge = 1280;
        string coordSpace = "logical";
        double? regX = null, regY = null, regW = null, regH = null;
        bool hasRegion = false;

        if (obj.HasValue)
        {
            displayIndex = OptionalInt(p, "display", 0);
            withUia = OptionalBool(p, "with_uia", false);
            maxLongEdge = OptionalInt(p, "max_long_edge", 1280);
            coordSpace = OptionalString(p, "coord_space") ?? "logical";
            if (!CoordUtil.IsValidSpace(coordSpace))
                throw new RpcException(InvalidParams, "coord_space must be logical, physical, or norm_1000");
            if (maxLongEdge <= 0)
                throw new RpcException(InvalidParams, "max_long_edge must be positive");
            maxLongEdge = Math.Clamp(maxLongEdge, 1, 8192);

            if (TryGetPresent(p, "region", out var rEl))
            {
                if (rEl.ValueKind != JsonValueKind.Object)
                    throw new RpcException(InvalidParams, "region must be an object {x,y,width,height}");
                hasRegion = true;
                regX = RequireDouble(rEl, "x");
                regY = RequireDouble(rEl, "y");
                regW = RequireDouble(rEl, "width");
                regH = RequireDouble(rEl, "height");
            }
        }

        var displays = Displays.Enumerate();
        if (displayIndex < 0 || displayIndex >= displays.Count)
            return ErrorResult($"display index {displayIndex} out of range (available 0..{displays.Count - 1})");
        var display = displays[displayIndex];

        (int X, int Y, int W, int H)? physicalRegion = null;
        if (hasRegion)
        {
            var conv = CoordUtil.RegionToPhysical(display, regX!.Value, regY!.Value, regW!.Value, regH!.Value, coordSpace);
            if (conv == null)
                return ErrorResult("region is empty or outside the display");
            physicalRegion = conv;
        }

        string engine;
        byte[] png;
        int finalW, finalH;
        using (var bmp = _capture.CaptureScreenshot(display, physicalRegion, maxLongEdge, out engine))
        {
            finalW = bmp.Width;
            finalH = bmp.Height;
            png = ScreenCapture.EncodePng(bmp);
        }

        var result = Dict(
            ("ok", true),
            ("image_base64", Convert.ToBase64String(png)),
            ("mime", "image/png"),
            ("width", finalW),
            ("height", finalH),
            ("display", display.Index),
            ("scale", display.Scale),
            ("logical_width", Round2(display.LogicalWidth)),
            ("logical_height", Round2(display.LogicalHeight)),
            ("engine", engine));

        if (withUia)
        {
            result["uia"] = UiaTree.Build(NativeMethods.GetForegroundWindow());
        }
        return result;
    }

    // ------------------------------------------------------------------ methods: mouse

    private static MouseButton ParseButton(string? button)
    {
        return (button ?? "left").Trim().ToLowerInvariant() switch
        {
            "left" => MouseButton.Left,
            "right" => MouseButton.Right,
            "middle" => MouseButton.Middle,
            var other => throw new RpcException(InvalidParams, $"unknown mouse button: {other}")
        };
    }

    private static bool IsElevatedBlocked(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return false;
        if (Integrity.IsElevatedProcess()) return false;
        return Integrity.IsWindowElevated(hwnd);
    }

    private static IntPtr MouseTargetWindow(int px, int py)
    {
        IntPtr h = WindowManager.WindowAtPoint(px, py);
        if (h == IntPtr.Zero) h = NativeMethods.GetForegroundWindow();
        return h;
    }

    private static string ButtonDownFlag(MouseButton b) => b switch
    {
        MouseButton.Left => "l",
        MouseButton.Right => "r",
        _ => "m"
    };

    private Dictionary<string, object?> Mouse(JsonElement paramsEl)
    {
        var obj = RequireParamsObject(paramsEl);
        string action = RequireString(obj, "action").Trim().ToLowerInvariant();
        if (action is not ("move" or "click" or "double_click" or "right_click" or "middle_click" or "drag" or "scroll" or "down" or "up"))
            throw new RpcException(InvalidParams, $"unknown mouse action: {action}");

        string coordSpace = OptionalString(obj, "coord_space") ?? "norm_1000";
        if (!CoordUtil.IsValidSpace(coordSpace))
            throw new RpcException(InvalidParams, "coord_space must be norm_1000, logical, or physical");

        MouseButton button = ParseButton(OptionalString(obj, "button"));
        if (action == "right_click") button = MouseButton.Right;
        else if (action == "middle_click") button = MouseButton.Middle;

        double? x = OptionalDouble(obj, "x");
        double? y = OptionalDouble(obj, "y");
        double? endX = OptionalDouble(obj, "end_x");
        double? endY = OptionalDouble(obj, "end_y");
        if (x.HasValue != y.HasValue)
            throw new RpcException(InvalidParams, "x and y must both be provided");
        if (endX.HasValue != endY.HasValue)
            throw new RpcException(InvalidParams, "end_x and end_y must both be provided");

        int scrollDelta = OptionalInt(obj, "scroll_delta", 120);
        int settleMs = Math.Clamp(OptionalInt(obj, "settle_ms", 350), 0, 5000);

        if (action == "move" && !x.HasValue)
            throw new RpcException(InvalidParams, "move requires x and y");
        if (action == "drag")
        {
            if (!x.HasValue) throw new RpcException(InvalidParams, "drag requires x, y, end_x, end_y");
            if (!endX.HasValue) throw new RpcException(InvalidParams, "drag requires end_x and end_y");
        }
        if (action == "scroll" && scrollDelta == 0)
            throw new RpcException(InvalidParams, "scroll_delta must be non-zero");

        if (!TryResolveDisplay(obj, out var display, out var displayError))
            return displayError!;

        int startPhysX, startPhysY;
        if (x.HasValue)
        {
            (startPhysX, startPhysY) = CoordUtil.PointToPhysical(display, x.Value, y!.Value, coordSpace);
        }
        else
        {
            startPhysX = 0;
            startPhysY = 0;
            if (NativeMethods.GetCursorPos(out var cur))
            {
                startPhysX = cur.x;
                startPhysY = cur.y;
            }
        }

        int endPhysX = startPhysX, endPhysY = startPhysY;
        if (action == "drag")
        {
            (endPhysX, endPhysY) = CoordUtil.PointToPhysical(display, endX!.Value, endY!.Value, coordSpace);
        }

        return RunGuarded(token => MouseBodyAsync(action, button, coordSpace, display, x.HasValue, startPhysX, startPhysY,
            endPhysX, endPhysY, scrollDelta, settleMs, token));
    }

    private async Task<Dictionary<string, object?>> MouseBodyAsync(string action, MouseButton button, string coordSpace,
        DisplayInfo display, bool coordsProvided, int physX, int physY, int endPhysX, int endPhysY,
        int scrollDelta, int settleMs, CancellationToken token)
    {
        // UIPI pre-check before any injection (target window under the point; fallback to foreground).
        IntPtr target = MouseTargetWindow(physX, physY);
        if (IsElevatedBlocked(target)) return ElevatedResult();
        if (action == "drag")
        {
            IntPtr endTarget = MouseTargetWindow(endPhysX, endPhysY);
            if (IsElevatedBlocked(endTarget)) return ElevatedResult();
        }

        ShowOverlayForAction(display.Index);
        token.ThrowIfCancellationRequested();
        ulong beforeHash = _capture.CaptureSampleHash(display);

        int finalX = physX, finalY = physY;
        bool buttonHeldByAction = false;

        try
        {
            switch (action)
            {
                case "move":
                    token.ThrowIfCancellationRequested();
                    MoveMouseTo(physX, physY);
                    finalX = physX;
                    finalY = physY;
                    break;

                case "click":
                case "right_click":
                case "middle_click":
                case "double_click":
                {
                    if (coordsProvided)
                    {
                        token.ThrowIfCancellationRequested();
                        MoveMouseTo(physX, physY);
                        await Task.Delay(15, token).ConfigureAwait(false);
                    }
                    bool doubleClick = action == "double_click";
                    int clicks = doubleClick ? 2 : 1;
                    for (int i = 0; i < clicks; i++)
                    {
                        token.ThrowIfCancellationRequested();
                        _input.MouseButtonDown(button);
                        buttonHeldByAction = true;
                        await Task.Delay(12, token).ConfigureAwait(false);
                        token.ThrowIfCancellationRequested();
                        _input.MouseButtonUp(button);
                        buttonHeldByAction = false;
                        if (doubleClick && i == 0)
                            await Task.Delay(55, token).ConfigureAwait(false);
                    }
                    finalX = physX;
                    finalY = physY;
                    break;
                }

                case "drag":
                {
                    token.ThrowIfCancellationRequested();
                    MoveMouseTo(physX, physY);
                    await Task.Delay(20, token).ConfigureAwait(false);
                    token.ThrowIfCancellationRequested();
                    _input.MouseButtonDown(button);
                    buttonHeldByAction = true;
                    try
                    {
                        const int steps = 12;
                        for (int i = 1; i <= steps; i++)
                        {
                            token.ThrowIfCancellationRequested();
                            int ix = physX + (int)Math.Round((endPhysX - physX) * (i / (double)steps));
                            int iy = physY + (int)Math.Round((endPhysY - physY) * (i / (double)steps));
                            MoveMouseTo(ix, iy);
                            await Task.Delay(12, token).ConfigureAwait(false);
                        }
                    }
                    finally
                    {
                        if (buttonHeldByAction)
                        {
                            try { _input.MouseButtonUp(button); } catch (Exception ex) { Log.Diag("drag mouse-up failed: " + ex.Message); }
                            buttonHeldByAction = false;
                        }
                    }
                    finalX = endPhysX;
                    finalY = endPhysY;
                    break;
                }

                case "scroll":
                {
                    if (coordsProvided)
                    {
                        token.ThrowIfCancellationRequested();
                        MoveMouseTo(physX, physY);
                        await Task.Delay(12, token).ConfigureAwait(false);
                    }
                    token.ThrowIfCancellationRequested();
                    _input.MouseWheel(scrollDelta);
                    finalX = physX;
                    finalY = physY;
                    break;
                }

                case "down":
                {
                    if (coordsProvided)
                    {
                        token.ThrowIfCancellationRequested();
                        MoveMouseTo(physX, physY);
                        await Task.Delay(12, token).ConfigureAwait(false);
                    }
                    token.ThrowIfCancellationRequested();
                    _input.MouseButtonDown(button);
                    buttonHeldByAction = true; // intentionally stays down on success
                    finalX = physX;
                    finalY = physY;
                    break;
                }

                case "up":
                {
                    if (coordsProvided)
                    {
                        token.ThrowIfCancellationRequested();
                        MoveMouseTo(physX, physY);
                        await Task.Delay(12, token).ConfigureAwait(false);
                    }
                    token.ThrowIfCancellationRequested();
                    _input.MouseButtonUp(button);
                    buttonHeldByAction = false;
                    finalX = physX;
                    finalY = physY;
                    break;
                }
            }

            token.ThrowIfCancellationRequested();
            var (changed, measuredSettle) = await SettleAsync(display, beforeHash, settleMs, token).ConfigureAwait(false);

            // "down" leaves the button pressed intentionally; do not auto-release on success.
            if (action == "down") buttonHeldByAction = false;

            return Dict(
                ("ok", true),
                ("visual_changed", changed),
                ("settle_ms", measuredSettle),
                ("elevated_blocked", false),
                ("x", finalX),
                ("y", finalY));
        }
        finally
        {
            if (buttonHeldByAction)
            {
                try { _input.MouseButtonUp(button); } catch (Exception ex) { Log.Diag("mouse-up cleanup failed: " + ex.Message); }
            }
        }
    }

    // ------------------------------------------------------------------ settle helper

    private async Task<(bool visualChanged, int settleMs)> SettleAsync(DisplayInfo display, ulong beforeHash,
        int settleMs, CancellationToken token)
    {
        settleMs = Math.Clamp(settleMs, 0, 5000);
        int maxMs = settleMs * 3;
        var sw = Stopwatch.StartNew();

        if (maxMs <= 0)
        {
            token.ThrowIfCancellationRequested();
            ulong h = _capture.CaptureSampleHash(display);
            return (h != beforeHash, 0);
        }

        ulong lastHash = beforeHash;
        while (sw.ElapsedMilliseconds < maxMs)
        {
            token.ThrowIfCancellationRequested();
            int remaining = Math.Max(1, maxMs - (int)sw.ElapsedMilliseconds);
            int delay = Math.Min(35, remaining);
            await Task.Delay(delay, token).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();

            ulong h = _capture.CaptureSampleHash(display);
            token.ThrowIfCancellationRequested();
            int elapsed = (int)sw.ElapsedMilliseconds;

            if (h != lastHash)
            {
                lastHash = h; // still changing; keep polling until two consecutive samples match
            }
            else if (lastHash != beforeHash)
            {
                // Changed and now stable.
                return (true, Math.Min(elapsed, maxMs));
            }
            else if (elapsed >= settleMs)
            {
                // Never changed; we've waited the requested settle interval.
                return (false, Math.Min(elapsed, maxMs));
            }
        }

        return (lastHash != beforeHash, Math.Min((int)sw.ElapsedMilliseconds, maxMs));
    }

    private void ShowOverlayForAction(int displayIndex)
    {
        if (_shuttingDown) return;
        _ui.Invoke(() =>
        {
            try { _overlay?.TouchAuto(displayIndex); }
            catch (Exception ex) { Log.Diag("overlay touch failed: " + ex.Message); }
        }, 3000);
    }

    /// <summary>Injects an absolute mouse move and pins the human-guard baseline to the intended target pixel.</summary>
    private void MoveMouseTo(int physX, int physY)
    {
        _input.MouseMoveAbsolute(physX, physY);
        _guard.NoteInjectedInput(physX, physY);
    }

    // ------------------------------------------------------------------ method: keyboard

    private static List<string> FlattenHotkeyStrings(IEnumerable<string> raw)
    {
        var tokens = new List<string>();
        foreach (var r in raw)
        {
            string s = (r ?? "").Trim();
            if (s.Length == 0) continue;
            if (s == "+")
            {
                tokens.Add("+");
                continue;
            }
            foreach (var part in s.Split('+', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                tokens.Add(part);
            // "ctrl++" / "ctrl+shift++": the trailing '+' is the plus key, not a separator.
            if (s.Length > 1 && s.EndsWith('+')) tokens.Add("+");
        }
        return tokens;
    }

    private static HotkeyPlan MakeSingleKeyPlan(KeyDef key)
    {
        var plan = new HotkeyPlan();
        var modVks = new HashSet<ushort>();
        for (int bit = 1; bit <= 4; bit <<= 1)
        {
            if ((key.RequiredMods & bit) == 0) continue;
            KeyDef? mod = bit switch
            {
                1 => InputSimulator.TryResolveKey("shift", out var m1) ? m1 : null,
                2 => InputSimulator.TryResolveKey("ctrl", out var m2) ? m2 : null,
                4 => InputSimulator.TryResolveKey("alt", out var m3) ? m3 : null,
                _ => null
            };
            if (mod != null && modVks.Add(mod.Vk)) plan.Modifiers.Add(mod);
        }
        plan.Mains.Add(key);
        return plan;
    }

    private Dictionary<string, object?> Keyboard(JsonElement paramsEl)
    {
        var obj = RequireParamsObject(paramsEl);
        string action = RequireString(obj, "action").Trim().ToLowerInvariant();
        int settleMs = Math.Clamp(OptionalInt(obj, "settle_ms", 350), 0, 5000);

        if (action == "type")
        {
            string text = RequireString(obj, "text");
            return RunGuarded(token => KeyboardTypeBodyAsync(text, settleMs, token));
        }

        if (action == "key")
        {
            var raw = RequireKeysList(obj);
            var plans = new List<HotkeyPlan>();
            foreach (var tok in raw)
            {
                string t = tok.Trim();
                if (t.Length == 0) continue;
                if (!InputSimulator.TryResolveKey(t, out var def))
                    throw new RpcException(InvalidParams, $"unknown key: {t}");
                plans.Add(MakeSingleKeyPlan(def));
            }
            if (plans.Count == 0)
                throw new RpcException(InvalidParams, "keys must contain at least one key");
            return RunGuarded(token => KeyboardPlansBodyAsync(plans, "key", settleMs, token));
        }

        if (action == "hotkey")
        {
            var raw = RequireKeysList(obj);
            var tokens = FlattenHotkeyStrings(raw);
            if (!InputSimulator.TryBuildHotkeyPlan(tokens, out var plan, out string err))
                throw new RpcException(InvalidParams, err);
            return RunGuarded(token => KeyboardPlansBodyAsync(new List<HotkeyPlan> { plan }, "hotkey", settleMs, token));
        }

        throw new RpcException(InvalidParams, $"unknown keyboard action: {action}");
    }

    private int ForegroundDisplayIndex(out IntPtr fgHwnd)
    {
        fgHwnd = NativeMethods.GetForegroundWindow();
        if (fgHwnd != IntPtr.Zero)
        {
            var wi = WindowManager.GetWindowInfo(fgHwnd);
            if (wi != null)
                return Displays.FindIndexForRect(wi.X, wi.Y, wi.Width, wi.Height);
        }
        return 0;
    }

    private async Task<Dictionary<string, object?>> KeyboardPlansBodyAsync(List<HotkeyPlan> plans, string method,
        int settleMs, CancellationToken token)
    {
        int displayIndex = ForegroundDisplayIndex(out IntPtr fg);
        if (IsElevatedBlocked(fg)) return ElevatedResult();
        var displays = Displays.Enumerate();
        DisplayInfo display = displayIndex >= 0 && displayIndex < displays.Count ? displays[displayIndex] : displays[0];

        ShowOverlayForAction(display.Index);
        token.ThrowIfCancellationRequested();
        ulong beforeHash = _capture.CaptureSampleHash(display);

        foreach (var plan in plans)
        {
            token.ThrowIfCancellationRequested();
            await ExecuteHotkeyPlanAsync(plan, token).ConfigureAwait(false);
        }

        token.ThrowIfCancellationRequested();
        var (changed, measured) = await SettleAsync(display, beforeHash, settleMs, token).ConfigureAwait(false);
        return Dict(
            ("ok", true),
            ("method", method),
            ("elevated_blocked", false),
            ("visual_changed", changed),
            ("settle_ms", measured));
    }

    private async Task<Dictionary<string, object?>> KeyboardTypeBodyAsync(string text, int settleMs, CancellationToken token)
    {
        int displayIndex = ForegroundDisplayIndex(out IntPtr fg);
        if (IsElevatedBlocked(fg)) return ElevatedResult();
        var displays = Displays.Enumerate();
        DisplayInfo display = displayIndex >= 0 && displayIndex < displays.Count ? displays[displayIndex] : displays[0];

        ShowOverlayForAction(display.Index);
        token.ThrowIfCancellationRequested();
        ulong beforeHash = _capture.CaptureSampleHash(display);

        bool pureAscii = true;
        foreach (char c in text)
        {
            if (c > 0x7F) { pureAscii = false; break; }
        }

        string method;
        if (pureAscii)
        {
            method = "unicode";
            await TypeAsciiAsync(text, token).ConfigureAwait(false);
        }
        else
        {
            method = "clipboard";
            var clipResult = await TypeViaClipboardAsync(text, token).ConfigureAwait(false);
            if (clipResult != null) return clipResult;
        }

        token.ThrowIfCancellationRequested();
        var (changed, measured) = await SettleAsync(display, beforeHash, settleMs, token).ConfigureAwait(false);
        return Dict(
            ("ok", true),
            ("method", method),
            ("elevated_blocked", false),
            ("visual_changed", changed),
            ("settle_ms", measured));
    }

    private async Task TypeAsciiAsync(string text, CancellationToken token)
    {
        var enter = InputSimulator.TryResolveKey("Enter", out var e) ? e : null;
        var tab = InputSimulator.TryResolveKey("Tab", out var t) ? t : null;
        for (int i = 0; i < text.Length; i++)
        {
            token.ThrowIfCancellationRequested();
            char c = text[i];
            if (c == '\r')
            {
                if (i + 1 < text.Length && text[i + 1] == '\n') continue; // \r\n -> single Enter at \n
                if (enter != null) await TapKeyAsync(enter, token).ConfigureAwait(false);
            }
            else if (c == '\n')
            {
                if (enter != null) await TapKeyAsync(enter, token).ConfigureAwait(false);
            }
            else if (c == '\t')
            {
                if (tab != null) await TapKeyAsync(tab, token).ConfigureAwait(false);
            }
            else
            {
                _input.SendUnicodeChar(c);
            }

            if ((i & 31) == 31)
                await Task.Delay(1, token).ConfigureAwait(false);
        }
    }

    private async Task TapKeyAsync(KeyDef key, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        _input.KeyDown(key);
        try
        {
            await Task.Delay(10, token).ConfigureAwait(false);
        }
        finally
        {
            try { _input.KeyUp(key); } catch (Exception ex) { Log.Diag("TapKey keyup failed: " + ex.Message); }
        }
    }

    private async Task<Dictionary<string, object?>?> TypeViaClipboardAsync(string text, CancellationToken token)
    {
        ClipboardHelper.ClipboardBackup backup;
        try
        {
            backup = ClipboardHelper.BackupText();
        }
        catch (Exception ex)
        {
            return ErrorResult("clipboard backup failed: " + ex.Message);
        }

        try
        {
            try
            {
                ClipboardHelper.SetText(text);
            }
            catch (Exception ex)
            {
                return ErrorResult("clipboard set failed: " + ex.Message);
            }

            token.ThrowIfCancellationRequested();
            if (!InputSimulator.TryBuildHotkeyPlan(new[] { "ctrl", "v" }, out var plan, out string err))
                return ErrorResult("failed to build Ctrl+V: " + err);

            await ExecuteHotkeyPlanAsync(plan, token).ConfigureAwait(false);

            // Give the target application time to consume the clipboard before restoring it.
            await Task.Delay(220, token).ConfigureAwait(false);
            return null;
        }
        finally
        {
            try
            {
                ClipboardHelper.Restore(backup);
            }
            catch (Exception ex)
            {
                Log.Diag("clipboard restore failed: " + ex.Message);
            }
        }
    }

    private async Task ExecuteHotkeyPlanAsync(HotkeyPlan plan, CancellationToken token)
    {
        var pressed = new List<KeyDef>(plan.Modifiers.Count + plan.Mains.Count);
        try
        {
            foreach (var mod in plan.Modifiers)
            {
                token.ThrowIfCancellationRequested();
                _input.KeyDown(mod);
                pressed.Add(mod);
            }
            if (plan.Modifiers.Count > 0)
                await Task.Delay(12, token).ConfigureAwait(false);

            foreach (var main in plan.Mains)
            {
                token.ThrowIfCancellationRequested();
                _input.KeyDown(main);
                pressed.Add(main);
                await Task.Delay(12, token).ConfigureAwait(false);
            }
        }
        finally
        {
            // Always release everything that went down, in reverse order, even on cancellation.
            for (int i = pressed.Count - 1; i >= 0; i--)
            {
                try { _input.KeyUp(pressed[i]); }
                catch (Exception ex) { Log.Diag("key release failed: " + ex.Message); }
            }
        }
    }

    // ------------------------------------------------------------------ method: window

    private Dictionary<string, object?> WindowMethod(JsonElement paramsEl)
    {
        var obj = RequireParamsObject(paramsEl);
        string action = RequireString(obj, "action").Trim().ToLowerInvariant();
        if (action is not ("list" or "focus" or "restore" or "maximize"))
            throw new RpcException(InvalidParams, $"unknown window action: {action}");

        if (action == "list")
        {
            var windows = WindowManager.EnumerateWindows();
            var list = new List<Dictionary<string, object?>>(windows.Count);
            foreach (var w in windows) list.Add(w.ToObject(true));
            return Dict(("ok", true), ("windows", list));
        }

        IntPtr? hwnd = OptionalHwnd(obj);
        Regex? titleRegex = OptionalTitleRegex(obj);
        if (hwnd == null && titleRegex == null)
            throw new RpcException(InvalidParams, "focus/restore/maximize requires hwnd or title_pattern");
        int settleMs = Math.Clamp(OptionalInt(obj, "settle_ms", 350), 0, 5000);

        return RunGuarded(token => WindowFocusBodyAsync(action, hwnd, titleRegex, settleMs, token));
    }

    private async Task<Dictionary<string, object?>> WindowFocusBodyAsync(string action, IntPtr? hwnd, Regex? titleRegex,
        int settleMs, CancellationToken token)
    {
        IntPtr target = WindowManager.ResolveWindow(hwnd, titleRegex);
        if (target == IntPtr.Zero)
            return ErrorResult(hwnd.HasValue ? "window not found" : "no visible window matches title_pattern");

        if (IsElevatedBlocked(target))
            return ElevatedResult();

        var initial = WindowManager.GetWindowInfo(target);
        if (initial == null)
            return ErrorResult("window not found");

        int displayIndex = Displays.FindIndexForRect(initial.X, initial.Y, initial.Width, initial.Height);
        var displays = Displays.Enumerate();
        DisplayInfo display = displayIndex >= 0 && displayIndex < displays.Count ? displays[displayIndex] : displays[0];

        ShowOverlayForAction(display.Index);
        token.ThrowIfCancellationRequested();
        ulong beforeHash = _capture.CaptureSampleHash(display);

        switch (action)
        {
            case "focus":
                if (NativeMethods.IsIconic(target))
                    NativeMethods.ShowWindow(target, NativeMethods.SW_RESTORE);
                else
                    NativeMethods.ShowWindow(target, NativeMethods.SW_SHOW);
                break;
            case "restore":
                NativeMethods.ShowWindow(target, NativeMethods.SW_RESTORE);
                break;
            case "maximize":
                NativeMethods.ShowWindow(target, NativeMethods.SW_MAXIMIZE);
                break;
        }

        token.ThrowIfCancellationRequested();
        bool focused = WindowManager.BringToForeground(target, () =>
        {
            if (token.IsCancellationRequested) return;
            _input.SendAltTap();
        }, token);

        token.ThrowIfCancellationRequested();
        var (changed, measured) = await SettleAsync(display, beforeHash, settleMs, token).ConfigureAwait(false);
        var info = WindowManager.GetWindowInfo(target) ?? initial;
        return Dict(
            ("ok", true),
            ("window", info.ToObject(true)),
            ("elevated_blocked", false),
            ("focused", focused),
            ("visual_changed", changed),
            ("settle_ms", measured));
    }

    // ------------------------------------------------------------------ method: wait

    private Dictionary<string, object?> Wait(JsonElement paramsEl)
    {
        var obj = RequireParamsObject(paramsEl);
        int ms = Math.Clamp(RequireInt(obj, "ms"), 0, 60000);
        CancellationToken token = _guard.GetChainToken();
        if (_guard.Paused || token.IsCancellationRequested)
        {
            var (_, msg) = _guard.GetCancelOutcome();
            return InterruptedResult(msg);
        }
        try
        {
            Task.Delay(ms, token).GetAwaiter().GetResult();
        }
        catch (OperationCanceledException)
        {
            var (_, msg) = _guard.GetCancelOutcome();
            return InterruptedResult(msg);
        }
        return Dict(("ok", true), ("waited_ms", ms));
    }

    // ------------------------------------------------------------------ method: overlay

    private Dictionary<string, object?> Overlay(JsonElement paramsEl)
    {
        var obj = RequireParamsObject(paramsEl);
        bool show = RequireBool(obj, "show");
        string? mode = OptionalString(obj, "mode");
        if (mode != null && !OverlayController.IsValidMode(mode))
            throw new RpcException(InvalidParams, "overlay mode must be active, paused, or idle");

        bool visible = false;
        string actualMode = "idle";
        bool invoked = _ui.Invoke(() =>
        {
            var r = _overlay.ShowExplicit(show, mode);
            visible = r.visible;
            actualMode = r.mode;
        });
        if (!invoked)
            return ErrorResult("UI thread unavailable");
        if (show && !visible)
            return ErrorResult("overlay failed to show");
        return Dict(("ok", true), ("overlay_visible", visible), ("mode", actualMode));
    }

    // ------------------------------------------------------------------ guarded action runner

    private Dictionary<string, object?> RunGuarded(Func<CancellationToken, Task<Dictionary<string, object?>>> body)
    {
        if (_guard.CheckPausedError(out string pausedErr))
            return InterruptedResult(pausedErr);

        _inputGate.Wait();
        try
        {
            if (!_guard.TryBeginAction(out var token, out string beginErr))
                return InterruptedResult(beginErr);
            try
            {
                return body(token).GetAwaiter().GetResult();
            }
            catch (OperationCanceledException)
            {
                var (_, msg) = _guard.GetCancelOutcome();
                return InterruptedResult(msg);
            }
            catch (InputBlockedException)
            {
                return ElevatedResult();
            }
            finally
            {
                _guard.EndAction();
            }
        }
        finally
        {
            _inputGate.Release();
        }
    }
}
