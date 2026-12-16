using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;

namespace SuperMcpHub.Desktop.Services;

public static class Win32WindowHelper
{
    private const int GwlExStyle = -20;
    private const int WsExToolWindow = 0x00000080;
    private const int WsExTransparent = 0x00000020;

    private const uint MonitorDefaultToNearest = 0x00000002;
    private const uint SwpNoSize = 0x0001;
    private const uint SwpNoZOrder = 0x0004;
    private const uint SwpNoActivate = 0x0010;

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo
    {
        public uint CbSize;
        public Rect RcMonitor;
        public Rect RcWork;
        public uint DwFlags;
    }

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW", SetLastError = true)]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW", SetLastError = true)]
    private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW", SetLastError = true)]
    private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongW", SetLastError = true)]
    private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr hWnd, out Rect lpRect);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(
        IntPtr hWnd,
        IntPtr hWndInsertAfter,
        int x,
        int y,
        int cx,
        int cy,
        uint uFlags);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MonitorInfo lpmi);

    private static nint GetWindowLongPtr(IntPtr hWnd, int nIndex) =>
        IntPtr.Size == 8 ? GetWindowLongPtr64(hWnd, nIndex) : GetWindowLong32(hWnd, nIndex);

    private static void SetWindowLongPtr(IntPtr hWnd, int nIndex, nint dwNewLong)
    {
        if (IntPtr.Size == 8)
        {
            _ = SetWindowLongPtr64(hWnd, nIndex, dwNewLong);
        }
        else
        {
            _ = SetWindowLong32(hWnd, nIndex, (int)dwNewLong);
        }
    }

    public static void ApplyToolWindowStyle(Window window)
    {
        var handle = new WindowInteropHelper(window).Handle;
        if (handle == IntPtr.Zero) return;

        var exStyle = GetWindowLongPtr(handle, GwlExStyle);
        SetWindowLongPtr(handle, GwlExStyle, exStyle | WsExToolWindow);
    }

    public static void SetClickThrough(Window window, bool enabled)
    {
        var handle = new WindowInteropHelper(window).Handle;
        if (handle == IntPtr.Zero) return;

        var exStyle = GetWindowLongPtr(handle, GwlExStyle);
        var updated = enabled ? (exStyle | WsExTransparent) : (exStyle & ~WsExTransparent);
        SetWindowLongPtr(handle, GwlExStyle, updated);
    }

    /// <summary>
    /// Snaps and clamps the window within the work area of whichever monitor currently hosts it
    /// (or the nearest connected monitor if it was previously saved on a disconnected display).
    /// Operates in physical screen pixels so multi-monitor setups and mixed-DPI layouts stay exact.
    /// </summary>
    public static void SnapAndClampToWorkArea(Window window, double snapThreshold = 18.0, double margin = 12.0)
    {
        var handle = new WindowInteropHelper(window).Handle;
        if (handle == IntPtr.Zero) return;
        if (!GetWindowRect(handle, out var winRect)) return;

        var width = winRect.Right - winRect.Left;
        var height = winRect.Bottom - winRect.Top;
        if (width <= 0 || height <= 0) return;

        var hMonitor = MonitorFromWindow(handle, MonitorDefaultToNearest);
        if (hMonitor == IntPtr.Zero) return;

        var monitorInfo = new MonitorInfo { CbSize = (uint)Marshal.SizeOf<MonitorInfo>() };
        if (!GetMonitorInfo(hMonitor, ref monitorInfo)) return;

        var work = monitorInfo.RcWork;
        var dpi = VisualTreeHelper.GetDpi(window);
        var snapX = (int)Math.Round(snapThreshold * dpi.DpiScaleX);
        var snapY = (int)Math.Round(snapThreshold * dpi.DpiScaleY);
        var marginX = (int)Math.Round(margin * dpi.DpiScaleX);
        var marginY = (int)Math.Round(margin * dpi.DpiScaleY);

        var left = winRect.Left;
        var top = winRect.Top;

        if (snapX > 0)
        {
            if (Math.Abs(left - (work.Left + marginX)) <= snapX)
            {
                left = work.Left + marginX;
            }
            else if (Math.Abs((left + width) - (work.Right - marginX)) <= snapX)
            {
                left = work.Right - width - marginX;
            }
        }

        if (snapY > 0)
        {
            if (Math.Abs(top - (work.Top + marginY)) <= snapY)
            {
                top = work.Top + marginY;
            }
            else if (Math.Abs((top + height) - (work.Bottom - marginY)) <= snapY)
            {
                top = work.Bottom - height - marginY;
            }
        }

        var maxLeft = Math.Max(work.Left, work.Right - width);
        var maxTop = Math.Max(work.Top, work.Bottom - height);

        left = Math.Clamp(left, work.Left, maxLeft);
        top = Math.Clamp(top, work.Top, maxTop);

        if (left != winRect.Left || top != winRect.Top)
        {
            _ = SetWindowPos(handle, IntPtr.Zero, left, top, 0, 0, SwpNoSize | SwpNoZOrder | SwpNoActivate);
        }
    }
}
