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
    /// Snaps and clamps the visible card bounds (accounting for <paramref name="visualInset"/> transparent shadow padding)
    /// within the work area of whichever monitor currently hosts the window.
    /// Operates in physical screen pixels so multi-monitor setups and mixed-DPI layouts stay exact,
    /// allowing the visible card to dock completely flush (margin = 0) against top/bottom/left/right screen edges.
    /// </summary>
    public static void SnapAndClampToWorkArea(
        Window window,
        double snapThreshold = 14.0,
        double margin = 0.0,
        double visualInset = 10.0)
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
        var insetX = (int)Math.Round(visualInset * dpi.DpiScaleX);
        var insetY = (int)Math.Round(visualInset * dpi.DpiScaleY);

        var cardWidth = Math.Max(1, width - insetX * 2);
        var cardHeight = Math.Max(1, height - insetY * 2);
        var cardLeft = winRect.Left + insetX;
        var cardTop = winRect.Top + insetY;

        if (snapX > 0)
        {
            if (Math.Abs(cardLeft - (work.Left + marginX)) <= snapX)
            {
                cardLeft = work.Left + marginX;
            }
            else if (Math.Abs((cardLeft + cardWidth) - (work.Right - marginX)) <= snapX)
            {
                cardLeft = work.Right - cardWidth - marginX;
            }
        }

        if (snapY > 0)
        {
            if (Math.Abs(cardTop - (work.Top + marginY)) <= snapY)
            {
                cardTop = work.Top + marginY;
            }
            else if (Math.Abs((cardTop + cardHeight) - (work.Bottom - marginY)) <= snapY)
            {
                cardTop = work.Bottom - cardHeight - marginY;
            }
        }

        var maxCardLeft = Math.Max(work.Left, work.Right - cardWidth);
        var maxCardTop = Math.Max(work.Top, work.Bottom - cardHeight);

        cardLeft = Math.Clamp(cardLeft, work.Left, maxCardLeft);
        cardTop = Math.Clamp(cardTop, work.Top, maxCardTop);

        var left = cardLeft - insetX;
        var top = cardTop - insetY;

        if (left != winRect.Left || top != winRect.Top)
        {
            _ = SetWindowPos(handle, IntPtr.Zero, left, top, 0, 0, SwpNoSize | SwpNoZOrder | SwpNoActivate);
        }
    }
}
