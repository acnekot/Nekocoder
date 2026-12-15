using System.ComponentModel;
using System.Runtime.InteropServices;

namespace WinGuiDriver;

internal enum MouseButton
{
    Left = 0,
    Right = 1,
    Middle = 2
}

internal sealed class InputBlockedException : Exception
{
    public InputBlockedException() : base("target window is elevated (UIPI); hand over to the user") { }
}

internal sealed class KeyDef
{
    public ushort Vk { get; init; }
    public ushort Scan { get; init; }
    public uint Flags { get; init; }
    /// <summary>VkKeyScan modifier bits required to produce the character: 1=Shift, 2=Ctrl, 4=Alt.</summary>
    public int RequiredMods { get; init; }
    public override string ToString() => $"vk=0x{Vk:X2} scan=0x{Scan:X2} flags=0x{Flags:X}";
}

internal sealed class HotkeyPlan
{
    public List<KeyDef> Modifiers { get; } = new();
    public List<KeyDef> Mains { get; } = new();
}

/// <summary>SendInput wrapper. Tracks every injected key/button so it can be released on cancel/exit.</summary>
internal sealed class InputSimulator
{
    private const ushort VK_SHIFT = 0x10;
    private const ushort VK_CONTROL = 0x11;
    private const ushort VK_MENU = 0x12;
    private const ushort VK_LWIN = 0x5B;
    private const ushort VK_RWIN = 0x5C;

    private readonly object _lock = new();
    private readonly object _sendLock = new();
    private readonly Dictionary<ushort, KeyDef> _pressedKeys = new();
    private readonly bool[] _mouseDown = new bool[3];
    private readonly Action? _onInjected;

    private static readonly Dictionary<string, KeyDef> NamedKeys = BuildNamedKeys();
    private static readonly KeyDef ModShift = MakeKey(VK_SHIFT);
    private static readonly KeyDef ModCtrl = MakeKey(VK_CONTROL);
    private static readonly KeyDef ModAlt = MakeKey(VK_MENU);
    private static readonly KeyDef ModWin = MakeKey(VK_LWIN, extended: true);

    public InputSimulator(Action? onInjected = null)
    {
        _onInjected = onInjected;
    }

    // ------------------------------------------------------------------ key database

    private static bool IsExtendedVk(ushort vk) => vk is
        0x21 or 0x22 or 0x23 or 0x24 or 0x25 or 0x26 or 0x27 or 0x28 or // pgup pgdn end home arrows
        0x2C or 0x2D or 0x2E or // printscreen insert delete
        0x5B or 0x5C or 0x5D or // win win apps
        0x6F or 0x90 or 0xA3 or 0xA5 or // numpad / numlock rctrl ralt
        0xAD or 0xAE or 0xAF or 0xB0 or 0xB1 or 0xB2 or 0xB3 or // media keys
        0xE1 or 0xE3 or 0xE5 or 0xE9 or 0xEA or 0xEB or 0xEC;

    public static KeyDef MakeKey(ushort vk, bool? extended = null)
    {
        bool ext = extended ?? IsExtendedVk(vk);
        uint scan = NativeMethods.MapVirtualKeyW(vk, NativeMethods.MAPVK_VK_TO_VSC);
        if (scan == 0)
        {
            // A few virtual keys (pause, some media keys) have no scan code mapping; reasonable defaults.
            scan = vk switch
            {
                0x13 => 0x45, // Pause
                0x2C => 0x37, // PrintScreen
                0x90 => 0x45, // NumLock
                _ => 0
            };
        }
        return new KeyDef
        {
            Vk = vk,
            Scan = (ushort)(scan & 0xFF),
            Flags = ext ? NativeMethods.KEYEVENTF_EXTENDEDKEY : 0,
            RequiredMods = 0
        };
    }

    private static KeyDef CharKey(char ch)
    {
        short vks = NativeMethods.VkKeyScanW(ch);
        if (vks == -1) return MakeKey(0);
        ushort vk = (ushort)(vks & 0xFF);
        int mods = (vks >> 8) & 0xFF;
        var def = MakeKey(vk);
        return new KeyDef { Vk = def.Vk, Scan = def.Scan, Flags = def.Flags, RequiredMods = mods };
    }

    private static Dictionary<string, KeyDef> BuildNamedKeys()
    {
        var d = new Dictionary<string, KeyDef>(StringComparer.OrdinalIgnoreCase);

        void Add(string name, ushort vk, bool? extended = null)
        {
            d[name] = MakeKey(vk, extended);
        }

        Add("Enter", 0x0D, false);
        Add("Return", 0x0D, false);
        Add("Tab", 0x09, false);
        Add("Escape", 0x1B, false);
        Add("Esc", 0x1B, false);
        Add("Backspace", 0x08, false);
        Add("Back", 0x08, false);
        Add("Bksp", 0x08, false);
        Add("Delete", 0x2E, true);
        Add("Del", 0x2E, true);
        Add("Insert", 0x2D, true);
        Add("Ins", 0x2D, true);
        Add("Home", 0x24, true);
        Add("End", 0x23, true);
        Add("PageUp", 0x21, true);
        Add("PgUp", 0x21, true);
        Add("Prior", 0x21, true);
        Add("PageDown", 0x22, true);
        Add("PgDn", 0x22, true);
        Add("Next", 0x22, true);
        Add("Up", 0x26, true);
        Add("ArrowUp", 0x26, true);
        Add("Down", 0x28, true);
        Add("ArrowDown", 0x28, true);
        Add("Left", 0x25, true);
        Add("ArrowLeft", 0x25, true);
        Add("Right", 0x27, true);
        Add("ArrowRight", 0x27, true);
        Add("Space", 0x20, false);
        Add("Spacebar", 0x20, false);
        Add("CapsLock", 0x14, false);
        Add("NumLock", 0x90, true);
        Add("ScrollLock", 0x91, false);
        Add("PrintScreen", 0x2C, true);
        Add("PrtSc", 0x2C, true);
        Add("Snapshot", 0x2C, true);
        Add("Pause", 0x13, false);
        Add("Apps", 0x5D, true);
        Add("ContextMenu", 0x5D, true);

        Add("Ctrl", VK_CONTROL, false);
        Add("Control", VK_CONTROL, false);
        Add("LCtrl", 0xA2, false);
        Add("RCtrl", 0xA3, true);
        Add("Alt", VK_MENU, false);
        Add("Menu", VK_MENU, false);
        Add("LAlt", 0xA4, false);
        Add("RAlt", 0xA5, true);
        Add("Shift", VK_SHIFT, false);
        Add("LShift", 0xA0, false);
        Add("RShift", 0xA1, false);
        Add("Win", VK_LWIN, true);
        Add("Windows", VK_LWIN, true);
        Add("LWin", VK_LWIN, true);
        Add("RWin", VK_RWIN, true);
        Add("Meta", VK_LWIN, true);
        Add("Super", VK_LWIN, true);
        Add("Cmd", VK_LWIN, true);

        Add("VolumeUp", 0xAF, true);
        Add("VolumeDown", 0xAE, true);
        Add("VolumeMute", 0xAD, true);
        Add("MediaNext", 0xB0, true);
        Add("MediaPrev", 0xB1, true);
        Add("MediaPlayPause", 0xB3, true);

        Add("Minus", 0xBD, false);
        Add("Comma", 0xBC, false);
        Add("Period", 0xBE, false);
        Add("Dot", 0xBE, false);
        Add("Slash", 0xBF, false);
        Add("Semicolon", 0xBA, false);
        Add("Equal", 0xBB, false);
        Add("Backtick", 0xC0, false);
        Add("Grave", 0xC0, false);
        Add("LeftBracket", 0xDB, false);
        Add("Backslash", 0xDC, false);
        Add("RightBracket", 0xDD, false);
        Add("Quote", 0xDE, false);

        // Punctuation names that require Shift on a standard layout.
        d["Plus"] = CharKey('+');
        d["Question"] = CharKey('?');
        d["Exclamation"] = CharKey('!');
        d["At"] = CharKey('@');
        d["Hash"] = CharKey('#');
        d["Dollar"] = CharKey('$');
        d["Percent"] = CharKey('%');
        d["Caret"] = CharKey('^');
        d["Ampersand"] = CharKey('&');
        d["Asterisk"] = CharKey('*');
        d["Colon"] = CharKey(':');
        d["Underscore"] = CharKey('_');

        for (int i = 1; i <= 24; i++)
        {
            d[$"F{i}"] = MakeKey((ushort)(0x70 + i - 1));
        }

        return d;
    }

    public static bool TryResolveKey(string token, out KeyDef def, bool forHotkey = false)
    {
        def = null!;
        if (string.IsNullOrWhiteSpace(token)) return false;
        token = token.Trim();

        if (token.Length == 1)
        {
            char c = token[0];
            if (forHotkey && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')))
            {
                char upper = char.ToUpperInvariant(c);
                def = MakeKey((ushort)upper);
                return true;
            }
            short vks = NativeMethods.VkKeyScanW(c);
            if (vks == -1) return false;
            ushort vk = (ushort)(vks & 0xFF);
            int mods = (vks >> 8) & 0xFF;
            var baseDef = MakeKey(vk);
            def = new KeyDef { Vk = baseDef.Vk, Scan = baseDef.Scan, Flags = baseDef.Flags, RequiredMods = mods };
            return true;
        }

        if (NamedKeys.TryGetValue(token, out var named))
        {
            def = named;
            return true;
        }
        return false;
    }

    public static bool TryGetModifier(string token, out KeyDef def)
    {
        def = null!;
        switch (token.Trim().ToLowerInvariant())
        {
            case "ctrl":
            case "control":
                def = ModCtrl;
                return true;
            case "shift":
                def = ModShift;
                return true;
            case "alt":
            case "menu":
                def = ModAlt;
                return true;
            case "win":
            case "windows":
            case "lwin":
            case "meta":
            case "super":
            case "cmd":
            case "command":
                def = ModWin;
                return true;
            case "rwin":
                def = MakeKey(VK_RWIN, true);
                return true;
            default:
                return false;
        }
    }

    private static KeyDef? ModifierForBit(int bit) => bit switch
    {
        1 => ModShift,
        2 => ModCtrl,
        4 => ModAlt,
        _ => null
    };

    /// <summary>
    /// Parses hotkey tokens (already flattened from "ctrl+shift+s" or ["ctrl","shift","s"]).
    /// Tokens that are modifiers go to Modifiers, the rest to Mains; implicit Shift/Ctrl/Alt needed by
    /// character keys are added as modifiers as well.
    /// </summary>
    public static bool TryBuildHotkeyPlan(IEnumerable<string> tokens, out HotkeyPlan plan, out string error)
    {
        var result = new HotkeyPlan();
        plan = result;
        error = "";
        var modifierVks = new HashSet<ushort>();

        void AddModifier(KeyDef mod)
        {
            if (modifierVks.Add(mod.Vk)) result.Modifiers.Add(mod);
        }

        var mainTokens = new List<string>();
        foreach (var raw in tokens)
        {
            string tok = raw.Trim();
            if (tok.Length == 0) continue;
            if (TryGetModifier(tok, out var mod)) AddModifier(mod);
            else mainTokens.Add(tok);
        }

        if (mainTokens.Count == 0)
        {
            error = "hotkey requires at least one non-modifier key";
            return false;
        }

        var implicitMods = new List<KeyDef>();
        foreach (var tok in mainTokens)
        {
            if (!TryResolveKey(tok, out var key, forHotkey: true))
            {
                error = $"unknown key: {tok}";
                return false;
            }
            result.Mains.Add(key);
            for (int bit = 1; bit <= 4; bit <<= 1)
            {
                if ((key.RequiredMods & bit) != 0)
                {
                    var m = ModifierForBit(bit);
                    if (m != null && !modifierVks.Contains(m.Vk) && !implicitMods.Any(x => x.Vk == m.Vk))
                        implicitMods.Add(m);
                }
            }
        }

        foreach (var m in implicitMods)
        {
            modifierVks.Add(m.Vk);
            result.Modifiers.Add(m);
        }
        return true;
    }

    // ------------------------------------------------------------------ raw sending

    private static NativeMethods.INPUT MakeKeyInput(KeyDef key, bool keyUp)
    {
        return new NativeMethods.INPUT
        {
            type = NativeMethods.INPUT_KEYBOARD,
            U = new NativeMethods.INPUTUNION
            {
                ki = new NativeMethods.KEYBDINPUT
                {
                    wVk = key.Vk,
                    wScan = key.Scan,
                    dwFlags = key.Flags | (keyUp ? NativeMethods.KEYEVENTF_KEYUP : 0),
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };
    }

    private static NativeMethods.INPUT MakeMouseButtonInput(MouseButton button, bool down)
    {
        uint flag = button switch
        {
            MouseButton.Left => down ? NativeMethods.MOUSEEVENTF_LEFTDOWN : NativeMethods.MOUSEEVENTF_LEFTUP,
            MouseButton.Right => down ? NativeMethods.MOUSEEVENTF_RIGHTDOWN : NativeMethods.MOUSEEVENTF_RIGHTUP,
            MouseButton.Middle => down ? NativeMethods.MOUSEEVENTF_MIDDLEDOWN : NativeMethods.MOUSEEVENTF_MIDDLEUP,
            _ => throw new ArgumentOutOfRangeException(nameof(button))
        };
        return new NativeMethods.INPUT
        {
            type = NativeMethods.INPUT_MOUSE,
            U = new NativeMethods.INPUTUNION
            {
                mi = new NativeMethods.MOUSEINPUT
                {
                    dx = 0,
                    dy = 0,
                    mouseData = 0,
                    dwFlags = flag,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };
    }

    private void SendInputs(NativeMethods.INPUT[] inputs)
    {
        if (inputs.Length == 0) return;
        uint sent;
        lock (_sendLock)
        {
            sent = NativeMethods.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<NativeMethods.INPUT>());
        }
        if (sent != inputs.Length)
        {
            int err = Marshal.GetLastWin32Error();
            if (err == NativeMethods.ERROR_ACCESS_DENIED || sent == 0 && err == 5)
                throw new InputBlockedException();
            throw new InvalidOperationException(
                $"SendInput injected {sent}/{inputs.Length} events (win32 error {err}: {new Win32Exception(err).Message})");
        }
        try { _onInjected?.Invoke(); } catch { }
    }

    // ------------------------------------------------------------------ keyboard

    public void KeyDown(KeyDef key)
    {
        lock (_lock) { _pressedKeys[key.Vk] = key; }
        try
        {
            SendInputs(new[] { MakeKeyInput(key, false) });
        }
        catch
        {
            lock (_lock) { _pressedKeys.Remove(key.Vk); }
            throw;
        }
    }

    public void KeyUp(KeyDef key)
    {
        try
        {
            SendInputs(new[] { MakeKeyInput(key, true) });
        }
        finally
        {
            lock (_lock) { _pressedKeys.Remove(key.Vk); }
        }
    }

    /// <summary>Unicode character via KEYEVENTF_UNICODE (no virtual key, IME-independent).</summary>
    public void SendUnicodeChar(char ch)
    {
        var down = new NativeMethods.INPUT
        {
            type = NativeMethods.INPUT_KEYBOARD,
            U = new NativeMethods.INPUTUNION
            {
                ki = new NativeMethods.KEYBDINPUT
                {
                    wVk = 0,
                    wScan = ch,
                    dwFlags = NativeMethods.KEYEVENTF_UNICODE,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };
        var up = new NativeMethods.INPUT
        {
            type = NativeMethods.INPUT_KEYBOARD,
            U = new NativeMethods.INPUTUNION
            {
                ki = new NativeMethods.KEYBDINPUT
                {
                    wVk = 0,
                    wScan = ch,
                    dwFlags = NativeMethods.KEYEVENTF_UNICODE | NativeMethods.KEYEVENTF_KEYUP,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };
        SendInputs(new[] { down, up });
    }

    public void SendAltTap()
    {
        var alt = MakeKey(VK_MENU, false);
        SendInputs(new[] { MakeKeyInput(alt, false), MakeKeyInput(alt, true) });
    }

    // ------------------------------------------------------------------ mouse

    private static (int nx, int ny) NormalizeAbsolute(int physX, int physY)
    {
        int vx = NativeMethods.GetSystemMetrics(NativeMethods.SM_XVIRTUALSCREEN);
        int vy = NativeMethods.GetSystemMetrics(NativeMethods.SM_YVIRTUALSCREEN);
        int vw = NativeMethods.GetSystemMetrics(NativeMethods.SM_CXVIRTUALSCREEN);
        int vh = NativeMethods.GetSystemMetrics(NativeMethods.SM_CYVIRTUALSCREEN);
        if (vw <= 1) vw = 2;
        if (vh <= 1) vh = 2;
        double fx = (physX - vx) * 65535.0 / (vw - 1);
        double fy = (physY - vy) * 65535.0 / (vh - 1);
        int nx = (int)Math.Round(Math.Clamp(fx, 0.0, 65535.0), MidpointRounding.AwayFromZero);
        int ny = (int)Math.Round(Math.Clamp(fy, 0.0, 65535.0), MidpointRounding.AwayFromZero);
        return (Math.Clamp(nx, 0, 65535), Math.Clamp(ny, 0, 65535));
    }

    public void MouseMoveAbsolute(int physX, int physY)
    {
        var (nx, ny) = NormalizeAbsolute(physX, physY);
        var input = new NativeMethods.INPUT
        {
            type = NativeMethods.INPUT_MOUSE,
            U = new NativeMethods.INPUTUNION
            {
                mi = new NativeMethods.MOUSEINPUT
                {
                    dx = nx,
                    dy = ny,
                    mouseData = 0,
                    dwFlags = NativeMethods.MOUSEEVENTF_MOVE | NativeMethods.MOUSEEVENTF_ABSOLUTE | NativeMethods.MOUSEEVENTF_VIRTUALDESK,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };
        SendInputs(new[] { input });
    }

    public void MouseButtonDown(MouseButton button)
    {
        lock (_lock) { _mouseDown[(int)button] = true; }
        try
        {
            SendInputs(new[] { MakeMouseButtonInput(button, true) });
        }
        catch
        {
            lock (_lock) { _mouseDown[(int)button] = false; }
            throw;
        }
    }

    public void MouseButtonUp(MouseButton button)
    {
        try
        {
            SendInputs(new[] { MakeMouseButtonInput(button, false) });
        }
        finally
        {
            lock (_lock) { _mouseDown[(int)button] = false; }
        }
    }

    public void MouseWheel(int delta)
    {
        var input = new NativeMethods.INPUT
        {
            type = NativeMethods.INPUT_MOUSE,
            U = new NativeMethods.INPUTUNION
            {
                mi = new NativeMethods.MOUSEINPUT
                {
                    dx = 0,
                    dy = 0,
                    mouseData = unchecked((uint)delta),
                    dwFlags = NativeMethods.MOUSEEVENTF_WHEEL,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };
        SendInputs(new[] { input });
    }

    // ------------------------------------------------------------------ stuck-input safety

    /// <summary>Sends KEYUP / button-up for every key/button still tracked as pressed. Safe to call anytime.</summary>
    public void ReleaseAllPressedInputs()
    {
        var toRelease = new List<NativeMethods.INPUT>();
        lock (_lock)
        {
            for (int i = 2; i >= 0; i--)
            {
                if (_mouseDown[i])
                {
                    toRelease.Add(MakeMouseButtonInput((MouseButton)i, false));
                    _mouseDown[i] = false;
                }
            }
            foreach (var kv in _pressedKeys)
                toRelease.Add(MakeKeyInput(kv.Value, true));
            _pressedKeys.Clear();
        }
        if (toRelease.Count == 0) return;
        try
        {
            SendInputs(toRelease.ToArray());
        }
        catch (Exception ex)
        {
            Log.Diag("ReleaseAllPressedInputs failed: " + ex.Message);
        }
    }

    public void ReleaseKey(KeyDef key)
    {
        try { KeyUp(key); } catch (Exception ex) { Log.Diag("KeyUp failed: " + ex.Message); }
    }
}
