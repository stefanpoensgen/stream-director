using System;
using System.ComponentModel;
using System.Drawing;
using System.Runtime.InteropServices;

namespace StreamDirector;

internal static class NativeMethods
{
    // Resource ID the C# compiler assigns to <ApplicationIcon>
    private const int ApplicationIconResourceId = 32512;
    private const uint ImageTypeIcon = 1;
    private const uint LoadDefaultSize = 0x40;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandle(string? moduleName);

    // Dark title bar: attribute 20 since Windows 10 20H1, 19 on older Windows 10 builds
    private const int ImmersiveDarkModeAttribute = 20;
    private const int ImmersiveDarkModeAttributeLegacy = 19;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr LoadImage(IntPtr instance, IntPtr name, uint type, int width, int height, uint load);

    [StructLayout(LayoutKind.Sequential)]
    private struct FlashInfo
    {
        public uint Size;
        public IntPtr Window;
        public uint Flags;
        public uint Count;
        public uint Timeout;
    }

    private const uint FlashTray = 0x2; // the taskbar button only, not the title bar
    private const uint FlashUntilForeground = 0xC;

    [DllImport("user32.dll")]
    private static extern bool FlashWindowEx(ref FlashInfo info);

    private const int RestoreCommand = 9;

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr window, int command);

    private const int AnyProcess = -1;

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int processId);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    /// <summary>
    /// The exe's own icon via Win32: System.Drawing cannot read PNG-only .ico files and
    /// Icon.ExtractAssociatedIcon fails for UNC paths (e.g. started from WSL).
    /// </summary>
    public static Icon LoadApplicationIcon()
    {
        var handle = LoadImage(GetModuleHandle(null), (IntPtr)ApplicationIconResourceId, ImageTypeIcon, 0, 0, LoadDefaultSize);
        if (handle == IntPtr.Zero) throw new Win32Exception();

        return Icon.FromHandle(handle);
    }

    /// <summary>Flashes the window's taskbar button until the user brings the window to the front — without activating it.</summary>
    public static void FlashTaskbarButton(IntPtr window)
    {
        var info = new FlashInfo
        {
            Size = (uint)Marshal.SizeOf<FlashInfo>(),
            Window = window,
            Flags = FlashTray | FlashUntilForeground,
        };
        FlashWindowEx(ref info);
    }

    /// <summary>Brings a minimized window back as it was — maximized or fullscreen, which FormWindowState.Normal would undo.</summary>
    public static void RestoreWindow(IntPtr window) => ShowWindow(window, RestoreCommand);

    /// <summary>
    /// Lets another process bring its window to the front, until the user's next input. Best effort:
    /// Windows flashes its taskbar button otherwise.
    /// </summary>
    public static void AllowAnyProcessToTakeForeground() => AllowSetForegroundWindow(AnyProcess);

    /// <summary>Dark title bar matching the app. Best effort: older Windows keeps the light one.</summary>
    public static void UseDarkTitleBar(IntPtr window)
    {
        var enabled = 1;
        if (DwmSetWindowAttribute(window, ImmersiveDarkModeAttribute, ref enabled, sizeof(int)) == 0) return;

        DwmSetWindowAttribute(window, ImmersiveDarkModeAttributeLegacy, ref enabled, sizeof(int));
    }
}
