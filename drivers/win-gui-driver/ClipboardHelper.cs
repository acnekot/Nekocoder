using System.Runtime.InteropServices;

namespace WinGuiDriver;

/// <summary>Native clipboard text backup/set/restore helpers; every operation runs on a dedicated STA thread.</summary>
internal static class ClipboardHelper
{
    public sealed record ClipboardBackup(bool HadText, string? Text);

    private const int OpenRetries = 25;

    public static ClipboardBackup BackupText()
    {
        return RunSta(() =>
        {
            if (!OpenWithRetry())
                throw new InvalidOperationException("OpenClipboard failed (clipboard busy)");
            try
            {
                IntPtr h = NativeMethods.GetClipboardData(NativeMethods.CF_UNICODETEXT);
                if (h == IntPtr.Zero) return new ClipboardBackup(false, null);
                IntPtr p = NativeMethods.GlobalLock(h);
                if (p == IntPtr.Zero) return new ClipboardBackup(false, null);
                try
                {
                    string? s = Marshal.PtrToStringUni(p);
                    return new ClipboardBackup(true, s ?? "");
                }
                finally
                {
                    NativeMethods.GlobalUnlock(h);
                }
            }
            finally
            {
                NativeMethods.CloseClipboard();
            }
        });
    }

    public static void SetText(string text)
    {
        RunSta(() =>
        {
            if (!OpenWithRetry())
                throw new InvalidOperationException("OpenClipboard failed (clipboard busy)");
            try
            {
                if (!NativeMethods.EmptyClipboard())
                    throw new InvalidOperationException("EmptyClipboard failed");
                int chars = text.Length;
                int bytes = checked((chars + 1) * 2);
                IntPtr hMem = NativeMethods.GlobalAlloc(NativeMethods.GMEM_MOVEABLE | NativeMethods.GMEM_ZEROINIT,
                    (UIntPtr)(uint)bytes);
                if (hMem == IntPtr.Zero)
                    throw new InvalidOperationException("GlobalAlloc failed");
                IntPtr p = NativeMethods.GlobalLock(hMem);
                if (p == IntPtr.Zero)
                {
                    NativeMethods.GlobalFree(hMem);
                    throw new InvalidOperationException("GlobalLock failed");
                }
                try
                {
                    if (chars > 0) Marshal.Copy(text.ToCharArray(), 0, p, chars);
                    Marshal.WriteInt16(p, chars * 2, 0);
                }
                finally
                {
                    NativeMethods.GlobalUnlock(hMem);
                }
                if (NativeMethods.SetClipboardData(NativeMethods.CF_UNICODETEXT, hMem) == IntPtr.Zero)
                {
                    NativeMethods.GlobalFree(hMem);
                    throw new InvalidOperationException("SetClipboardData failed");
                }
                // Ownership of hMem now belongs to the clipboard - do not free it.
                return true;
            }
            finally
            {
                NativeMethods.CloseClipboard();
            }
        });
    }

    public static void Clear()
    {
        RunSta(() =>
        {
            if (!OpenWithRetry())
                throw new InvalidOperationException("OpenClipboard failed (clipboard busy)");
            try
            {
                NativeMethods.EmptyClipboard();
                return true;
            }
            finally
            {
                NativeMethods.CloseClipboard();
            }
        });
    }

    public static void Restore(ClipboardBackup backup)
    {
        if (backup.HadText) SetText(backup.Text ?? "");
        else Clear();
    }

    private static bool OpenWithRetry()
    {
        for (int i = 0; i < OpenRetries; i++)
        {
            if (NativeMethods.OpenClipboard(IntPtr.Zero)) return true;
            Thread.Sleep(10 + Math.Min(i * 2, 30));
        }
        return false;
    }

    private static T RunSta<T>(Func<T> func)
    {
        T result = default!;
        Exception? error = null;
        var thread = new Thread(() =>
        {
            try
            {
                result = func();
            }
            catch (Exception ex)
            {
                error = ex;
            }
        })
        {
            IsBackground = true,
            Name = "clipboard-sta"
        };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
        if (error != null) throw new InvalidOperationException(error.Message, error);
        return result;
    }
}
