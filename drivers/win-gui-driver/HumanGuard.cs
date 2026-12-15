using System.Collections.Concurrent;
using System.Runtime.InteropServices;

namespace WinGuiDriver;

/// <summary>
/// Low-level mouse/keyboard hooks, human-interrupt detection, pause/cancel state and the kill-switch hotkey.
/// Hooks and the hotkey are installed on the STA UI thread; the hook callbacks only enqueue lightweight events
/// which are evaluated on a background worker.
/// </summary>
internal sealed class HumanGuard : IDisposable
{
    public const int HotkeyId = 0x4B47;
    private const int ArmedWindowMs = 400;
    // Retired (cancelled) CTS instances are disposed after a short grace period so in-flight
    // waiters can observe cancellation, but the list never grows without bound.
    private const long RetiredGraceMs = 3000;
    private const int MaxRetiredCts = 256;

    private enum HookKind : byte
    {
        MouseMove,
        MouseButton,
        Key,
        HotkeyKill
    }

    private readonly struct HookEvent
    {
        public HookKind Kind { get; init; }
        public int X { get; init; }
        public int Y { get; init; }
        public uint Vk { get; init; }
    }

    private readonly object _stateLock = new();
    private readonly ConcurrentQueue<HookEvent> _queue = new();
    private readonly AutoResetEvent _queueSignal = new(false);

    private readonly Action<string, object?> _notify;
    private readonly Thread _worker;
    private volatile bool _stopWorker;
    private bool _disposed;

    // hook state (UI thread owns install/uninstall; delegates kept alive here)
    private NativeMethods.LowLevelHookProc? _mouseHookProc;
    private NativeMethods.LowLevelHookProc? _keyboardHookProc;
    private IntPtr _mouseHook;
    private IntPtr _keyboardHook;
    private IntPtr _hotkeyWindow;
    private bool _hotkeyRegistered;

    // automation state (guarded by _stateLock)
    private bool _paused;
    private int _activeActions;
    private string _cancelReason = "";
    private CancellationTokenSource _chainCts = new();
    private readonly List<(CancellationTokenSource Cts, long RetiredAt)> _retiredCts = new();
    private volatile int _humanMoveThresholdPx = 20;
    private long _lastInjectedTick;
    private NativeMethods.POINT _lastInjectedCursor;
    private bool _hasLastInjectedCursor;
    private bool _overlayShown;
    private string _overlayMode = "idle";
    private long _lastKillTick;

    /// <summary>Invoked when paused state changes (true = paused). Raised from arbitrary threads.</summary>
    public event Action<bool>? PausedChanged;

    /// <summary>Invoked whenever automation is cancelled (human interrupt / pause / stop / kill), outside the lock.</summary>
    public event Action? EmergencyRelease;

    public HumanGuard(Action<string, object?> notify, int humanMoveThresholdPx = 20)
    {
        _notify = notify;
        _humanMoveThresholdPx = Math.Clamp(humanMoveThresholdPx, 1, 500);
        _worker = new Thread(WorkerLoop)
        {
            IsBackground = true,
            Name = "human-guard-worker"
        };
        _worker.Start();
    }

    public bool Paused
    {
        get { lock (_stateLock) return _paused; }
    }

    public bool OverlayVisible
    {
        get { lock (_stateLock) return _overlayShown; }
    }

    public string OverlayMode
    {
        get { lock (_stateLock) return _overlayMode; }
    }

    /// <summary>Pointer movement (physical px) that counts as a human interrupt while armed.</summary>
    public int HumanMoveThresholdPx => _humanMoveThresholdPx;

    // ------------------------------------------------------------------ UI-thread install / uninstall

    public void InstallHooks(IntPtr hotkeyWindow)
    {
        _hotkeyWindow = hotkeyWindow;
        try
        {
            IntPtr hMod = NativeMethods.GetModuleHandleW(null);
            _mouseHookProc = MouseHookCallback;
            _keyboardHookProc = KeyboardHookCallback;
            _mouseHook = NativeMethods.SetWindowsHookExW(NativeMethods.WH_MOUSE_LL, _mouseHookProc, hMod, 0);
            if (_mouseHook == IntPtr.Zero)
                Log.Diag($"SetWindowsHookEx(WH_MOUSE_LL) failed: win32 error {Marshal.GetLastWin32Error()}");
            _keyboardHook = NativeMethods.SetWindowsHookExW(NativeMethods.WH_KEYBOARD_LL, _keyboardHookProc, hMod, 0);
            if (_keyboardHook == IntPtr.Zero)
                Log.Diag($"SetWindowsHookEx(WH_KEYBOARD_LL) failed: win32 error {Marshal.GetLastWin32Error()}");

            bool ok = NativeMethods.RegisterHotKey(_hotkeyWindow, HotkeyId,
                NativeMethods.MOD_CONTROL | NativeMethods.MOD_ALT | NativeMethods.MOD_NOREPEAT, NativeMethods.VK_PAUSE);
            _hotkeyRegistered = ok;
            if (!ok)
                Log.Diag($"RegisterHotKey(Ctrl+Alt+Pause) failed: win32 error {Marshal.GetLastWin32Error()} (keyboard hook fallback remains active)");
        }
        catch (Exception ex)
        {
            Log.Diag("InstallHooks failed: " + ex.Message);
        }
    }

    public void UninstallHooks()
    {
        try
        {
            if (_mouseHook != IntPtr.Zero)
            {
                NativeMethods.UnhookWindowsHookEx(_mouseHook);
                _mouseHook = IntPtr.Zero;
            }
            if (_keyboardHook != IntPtr.Zero)
            {
                NativeMethods.UnhookWindowsHookEx(_keyboardHook);
                _keyboardHook = IntPtr.Zero;
            }
            if (_hotkeyRegistered && _hotkeyWindow != IntPtr.Zero)
            {
                NativeMethods.UnregisterHotKey(_hotkeyWindow, HotkeyId);
                _hotkeyRegistered = false;
            }
        }
        catch (Exception ex)
        {
            Log.Diag("UninstallHooks failed: " + ex.Message);
        }
    }

    /// <summary>Called from the UI message window when WM_HOTKEY arrives.</summary>
    public void OnHotkeyMessage(int id)
    {
        if (id == HotkeyId) TriggerKillSwitch("hotkey");
    }

    // ------------------------------------------------------------------ hook callbacks (must be fast)

    private IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        try
        {
            if (nCode >= 0)
            {
                var info = Marshal.PtrToStructure<NativeMethods.MSLLHOOKSTRUCT>(lParam);
                if ((info.flags & NativeMethods.LLMHF_INJECTED) == 0)
                {
                    int msg = wParam.ToInt32();
                    _queue.Enqueue(new HookEvent
                    {
                        Kind = msg == NativeMethods.WM_MOUSEMOVE ? HookKind.MouseMove : HookKind.MouseButton,
                        X = info.pt.x,
                        Y = info.pt.y
                    });
                    _queueSignal.Set();
                }
            }
        }
        catch
        {
            // Never let an exception escape a hook callback.
        }
        return NativeMethods.CallNextHookEx(_mouseHook, nCode, wParam, lParam);
    }

    private IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        try
        {
            if (nCode >= 0)
            {
                var info = Marshal.PtrToStructure<NativeMethods.KBDLLHOOKSTRUCT>(lParam);
                if ((info.flags & NativeMethods.LLKHF_INJECTED) == 0)
                {
                    int msg = wParam.ToInt32();
                    bool keyDown = msg == NativeMethods.WM_KEYDOWN || msg == NativeMethods.WM_SYSKEYDOWN;

                    // Belt-and-braces kill switch in case RegisterHotKey was unavailable or swallowed.
                    if (keyDown && info.vkCode == NativeMethods.VK_PAUSE &&
                        (NativeMethods.GetAsyncKeyState(0x11) & 0x8000) != 0 &&   // Ctrl
                        (NativeMethods.GetAsyncKeyState(0x12) & 0x8000) != 0)     // Alt
                    {
                        _queue.Enqueue(new HookEvent { Kind = HookKind.HotkeyKill, Vk = info.vkCode });
                    }
                    else
                    {
                        _queue.Enqueue(new HookEvent { Kind = HookKind.Key, Vk = info.vkCode });
                    }
                    _queueSignal.Set();
                }
            }
        }
        catch
        {
            // Never let an exception escape a hook callback.
        }
        return NativeMethods.CallNextHookEx(_keyboardHook, nCode, wParam, lParam);
    }

    // ------------------------------------------------------------------ worker

    private void WorkerLoop()
    {
        while (!_stopWorker)
        {
            try
            {
                _queueSignal.WaitOne(200);
            }
            catch
            {
                // ignore
            }
            while (_queue.TryDequeue(out var ev))
            {
                if (_stopWorker) break;
                try
                {
                    ProcessEvent(ev);
                }
                catch (Exception ex)
                {
                    Log.Diag("HumanGuard event processing error: " + ex.Message);
                }
            }
        }
    }

    private void ProcessEvent(HookEvent ev)
    {
        if (ev.Kind == HookKind.HotkeyKill)
        {
            TriggerKillSwitch("hotkey");
            return;
        }

        long now = Environment.TickCount64;
        bool interrupt = false;
        bool keyEvent = false;
        int deltaPx = 0;
        CancellationTokenSource? cancelCts = null;

        lock (_stateLock)
        {
            if (_disposed || _paused) return;
            bool armed = IsArmedLocked(now);
            if (!armed) return;

            switch (ev.Kind)
            {
                case HookKind.MouseMove:
                {
                    if (!_hasLastInjectedCursor)
                    {
                        _lastInjectedCursor = GetCursorPosSafe();
                        _hasLastInjectedCursor = true;
                    }
                    long dx = ev.X - _lastInjectedCursor.x;
                    long dy = ev.Y - _lastInjectedCursor.y;
                    long threshold = _humanMoveThresholdPx;
                    if (dx * dx + dy * dy >= threshold * threshold)
                    {
                        deltaPx = (int)Math.Round(Math.Sqrt((double)(dx * dx + dy * dy)));
                        interrupt = true;
                    }
                    break;
                }
                case HookKind.MouseButton:
                {
                    deltaPx = 0;
                    if (_hasLastInjectedCursor)
                    {
                        long dx = ev.X - _lastInjectedCursor.x;
                        long dy = ev.Y - _lastInjectedCursor.y;
                        deltaPx = (int)Math.Round(Math.Sqrt((double)(dx * dx + dy * dy)));
                    }
                    interrupt = true;
                    break;
                }
                case HookKind.Key:
                    interrupt = true;
                    keyEvent = true;
                    break;
            }

            if (!interrupt) return;
            _paused = true;
            cancelCts = ReplaceChainLocked("human");
        }

        if (cancelCts != null) { try { cancelCts.Cancel(); } catch { } }
        EmergencyRelease?.Invoke();
        try { PausedChanged?.Invoke(true); } catch (Exception ex) { Log.Diag("PausedChanged handler error: " + ex.Message); }
        if (keyEvent)
            _notify("event.user_interrupt", new Dictionary<string, object?> { ["reason"] = "human_key" });
        else
            _notify("event.user_interrupt", new Dictionary<string, object?>
            {
                ["reason"] = "human_mouse_move",
                ["delta_px"] = deltaPx
            });
    }

    private CancellationTokenSource ReplaceChainLocked(string reason)
    {
        _cancelReason = reason;
        var old = _chainCts;
        _chainCts = new CancellationTokenSource();
        RetireLocked(old, Environment.TickCount64);
        return old;
    }

    /// <summary>Queues a cancelled CTS for delayed disposal (caller cancels it outside the lock).</summary>
    private void RetireLocked(CancellationTokenSource old, long now)
    {
        _retiredCts.Add((old, now));
        int excess = Math.Max(0, _retiredCts.Count - MaxRetiredCts);
        int write = 0;
        int count = _retiredCts.Count;
        for (int i = 0; i < count; i++)
        {
            var item = _retiredCts[i];
            bool isNewest = i == count - 1;
            bool expired = !isNewest && now - item.RetiredAt >= RetiredGraceMs;
            bool overflow = i < excess;
            if (expired || overflow)
            {
                try { item.Cts.Dispose(); } catch { }
            }
            else
            {
                _retiredCts[write++] = item;
            }
        }
        if (write < count) _retiredCts.RemoveRange(write, count - write);
    }

    private bool IsArmedLocked(long now)
    {
        if (_paused) return false;
        if (_activeActions > 0) return true;
        if (_lastInjectedTick != 0 && now - _lastInjectedTick <= ArmedWindowMs) return true;
        if (_overlayShown && _overlayMode == "active") return true;
        return false;
    }

    // ------------------------------------------------------------------ state API for Engine

    /// <summary>Starts an armed automation action. Returns false (with error) while paused.</summary>
    public bool TryBeginAction(out CancellationToken token, out string error)
    {
        lock (_stateLock)
        {
            if (_disposed)
            {
                token = default;
                error = "driver is shutting down";
                return false;
            }
            if (_paused)
            {
                token = default;
                error = "automation is paused; call resume first";
                return false;
            }
            _activeActions++;
            _cancelReason = "";
            _lastInjectedCursor = GetCursorPosSafe();
            _hasLastInjectedCursor = true;
            token = _chainCts.Token;
            error = "";
            return true;
        }
    }

    public void EndAction()
    {
        lock (_stateLock)
        {
            if (_activeActions > 0) _activeActions--;
        }
    }

    /// <summary>Token for awaitable non-armed operations (wait) so pause/stop/human-cancel can abort them.</summary>
    public CancellationToken GetChainToken()
    {
        lock (_stateLock) return _chainCts.Token;
    }

    /// <summary>Records an injected input event; the cursor baseline is read from the OS.</summary>
    public void NoteInjectedInput()
    {
        NoteInjectedInput(null, null);
    }

    /// <summary>
    /// Records an injected input event. When an absolute mouse target is known, pass it so the
    /// human-move baseline does not depend on GetCursorPos having caught up with SendInput yet.
    /// </summary>
    public void NoteInjectedInput(int? physX, int? physY)
    {
        lock (_stateLock)
        {
            _lastInjectedTick = Environment.TickCount64;
            if (physX.HasValue && physY.HasValue)
            {
                _lastInjectedCursor = new NativeMethods.POINT { x = physX.Value, y = physY.Value };
            }
            else
            {
                _lastInjectedCursor = GetCursorPosSafe();
            }
            _hasLastInjectedCursor = true;
        }
    }

    public void SetOverlayState(bool visible, string mode)
    {
        lock (_stateLock)
        {
            bool wasActive = _overlayShown && _overlayMode == "active";
            _overlayShown = visible;
            _overlayMode = visible ? mode : "idle";
            bool nowActive = _overlayShown && _overlayMode == "active";
            if (nowActive && !wasActive)
            {
                _lastInjectedCursor = GetCursorPosSafe();
                _hasLastInjectedCursor = true;
            }
        }
    }

    /// <summary>Error message matching the reason the current/last action chain was cancelled.</summary>
    public (bool interrupted, string error) GetCancelOutcome()
    {
        string reason;
        lock (_stateLock) reason = _cancelReason;
        return reason switch
        {
            "human" => (true, "human input detected; action queue cancelled"),
            "kill" => (true, "automation stopped by kill switch; action cancelled"),
            "stop" => (true, "automation stopped; action cancelled"),
            "paused" => (true, "automation paused; action cancelled"),
            _ => (true, "action cancelled")
        };
    }

    public bool CheckPausedError(out string error) => TryBeginActionCheck(out error);

    private bool TryBeginActionCheck(out string error)
    {
        lock (_stateLock)
        {
            if (_paused) { error = "automation is paused; call resume first"; return true; }
            if (_disposed) { error = "driver is shutting down"; return true; }
            error = "";
            return false;
        }
    }

    public bool Pause()
    {
        CancellationTokenSource old;
        lock (_stateLock)
        {
            _paused = true;
            old = ReplaceChainLocked("paused");
        }
        try { old.Cancel(); } catch { }
        EmergencyRelease?.Invoke();
        try { PausedChanged?.Invoke(true); } catch (Exception ex) { Log.Diag("PausedChanged handler error: " + ex.Message); }
        return true;
    }

    public bool Resume()
    {
        lock (_stateLock)
        {
            _paused = false;
            _cancelReason = "";
            _lastInjectedTick = 0;
            _lastInjectedCursor = GetCursorPosSafe();
            _hasLastInjectedCursor = true;
            if (_chainCts.IsCancellationRequested)
            {
                RetireLocked(_chainCts, Environment.TickCount64);
                _chainCts = new CancellationTokenSource();
            }
        }
        try { PausedChanged?.Invoke(false); } catch (Exception ex) { Log.Diag("PausedChanged handler error: " + ex.Message); }
        return false;
    }

    public void Stop()
    {
        CancellationTokenSource old;
        lock (_stateLock)
        {
            _paused = true;
            old = ReplaceChainLocked("stop");
        }
        try { old.Cancel(); } catch { }
        EmergencyRelease?.Invoke();
        try { PausedChanged?.Invoke(true); } catch (Exception ex) { Log.Diag("PausedChanged handler error: " + ex.Message); }
    }

    public void TriggerKillSwitch(string reason)
    {
        long now = Environment.TickCount64;
        CancellationTokenSource? old = null;
        lock (_stateLock)
        {
            if (_disposed) return;
            if (now - _lastKillTick < 350) return; // RegisterHotKey + keyboard-hook duplicate
            _lastKillTick = now;
            _paused = true;
            old = ReplaceChainLocked("kill");
        }
        if (old != null) { try { old.Cancel(); } catch { } }
        EmergencyRelease?.Invoke();
        try { PausedChanged?.Invoke(true); } catch (Exception ex) { Log.Diag("PausedChanged handler error: " + ex.Message); }
        _notify("event.hotkey_kill", new Dictionary<string, object?> { ["reason"] = "hotkey" });
    }

    private static NativeMethods.POINT GetCursorPosSafe()
    {
        return NativeMethods.GetCursorPos(out var pt) ? pt : new NativeMethods.POINT();
    }

    public void Dispose()
    {
        lock (_stateLock)
        {
            if (_disposed) return;
            _disposed = true;
        }
        _stopWorker = true;
        try { _queueSignal.Set(); } catch { }
        try { _worker.Join(1000); } catch { }

        List<(CancellationTokenSource Cts, long RetiredAt)> ctsList;
        CancellationTokenSource? current;
        lock (_stateLock)
        {
            ctsList = new List<(CancellationTokenSource Cts, long RetiredAt)>(_retiredCts);
            current = _chainCts;
        }
        foreach (var item in ctsList) { try { item.Cts.Dispose(); } catch { } }
        try { current?.Dispose(); } catch { }
        try { _queueSignal.Dispose(); } catch { }
    }
}
