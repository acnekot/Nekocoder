using System.Runtime.InteropServices;

namespace WinGuiDriver;

/// <summary>Process/window integrity (UIPI) helpers.</summary>
internal static class Integrity
{
    private static readonly Lazy<bool> SelfElevatedLazy = new(ComputeSelfElevated);

    /// <summary>True when the current process runs at High integrity / elevated.</summary>
    public static bool IsElevatedProcess() => SelfElevatedLazy.Value;

    private static bool ComputeSelfElevated()
    {
        IntPtr token = IntPtr.Zero;
        try
        {
            if (!NativeMethods.OpenProcessToken(NativeMethods.GetCurrentProcess(), NativeMethods.TOKEN_QUERY, out token))
                return false;
            return IsTokenElevatedOrHigh(token);
        }
        catch
        {
            return false;
        }
        finally
        {
            if (token != IntPtr.Zero) NativeMethods.CloseHandle(token);
        }
    }

    /// <summary>
    /// True when the window's owning process is elevated / at High integrity.
    /// If the process cannot be opened due to ACCESS_DENIED we assume it is elevated.
    /// </summary>
    public static bool IsWindowElevated(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return false;
        try
        {
            _ = NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);
            if (pid == 0) return false;
            if (pid == NativeMethods.GetCurrentProcessId()) return IsElevatedProcess();
            return IsProcessElevated(pid);
        }
        catch
        {
            return false;
        }
    }

    public static bool IsProcessElevated(uint pid)
    {
        if (pid == 0) return false;
        IntPtr hProcess = NativeMethods.OpenProcess(NativeMethods.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (hProcess == IntPtr.Zero)
        {
            int err = Marshal.GetLastWin32Error();
            // Protected / higher-integrity processes deny even limited queries.
            return err == NativeMethods.ERROR_ACCESS_DENIED;
        }

        IntPtr token = IntPtr.Zero;
        try
        {
            if (!NativeMethods.OpenProcessToken(hProcess, NativeMethods.TOKEN_QUERY, out token))
            {
                int err = Marshal.GetLastWin32Error();
                return err == NativeMethods.ERROR_ACCESS_DENIED;
            }
            return IsTokenElevatedOrHigh(token);
        }
        catch
        {
            return false;
        }
        finally
        {
            if (token != IntPtr.Zero) NativeMethods.CloseHandle(token);
            NativeMethods.CloseHandle(hProcess);
        }
    }

    /// <summary>Returns the integrity RID (e.g. 0x2000 medium, 0x3000 high) or -1 on failure.</summary>
    public static int GetTokenIntegrityRid(IntPtr token)
    {
        int size = 0;
        NativeMethods.GetTokenInformation(token, NativeMethods.TokenIntegrityLevel, IntPtr.Zero, 0, out size);
        if (size <= 0) return -1;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (!NativeMethods.GetTokenInformation(token, NativeMethods.TokenIntegrityLevel, buffer, size, out _))
                return -1;
            // TOKEN_MANDATORY_LABEL { SID_AND_ATTRIBUTES Label; } -> first pointer is the SID.
            IntPtr sid = Marshal.ReadIntPtr(buffer);
            if (sid == IntPtr.Zero) return -1;
            IntPtr countPtr = NativeMethods.GetSidSubAuthorityCount(sid);
            if (countPtr == IntPtr.Zero) return -1;
            byte count = Marshal.ReadByte(countPtr);
            if (count == 0) return -1;
            IntPtr ridPtr = NativeMethods.GetSidSubAuthority(sid, (uint)(count - 1));
            if (ridPtr == IntPtr.Zero) return -1;
            return Marshal.ReadInt32(ridPtr);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static bool IsTokenElevatedOrHigh(IntPtr token)
    {
        int rid = GetTokenIntegrityRid(token);
        if (rid >= NativeMethods.SECURITY_MANDATORY_HIGH_RID) return true;

        // Fallback / belt-and-braces: TokenElevation.
        int size = Marshal.SizeOf<int>();
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (NativeMethods.GetTokenInformation(token, NativeMethods.TokenElevation, buffer, size, out _))
                return Marshal.ReadInt32(buffer) != 0;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
        return false;
    }
}
