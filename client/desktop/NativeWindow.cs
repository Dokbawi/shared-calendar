using System.Runtime.InteropServices;

namespace SharedCalendar.Desktop;

internal static class NativeWindow
{
    internal const int ThickFrame = 0x00040000;
    internal const int ToolWindow = 0x00000080;
    internal const int Layered = 0x00080000;
    internal const int Transparent = 0x00000020;
    internal const int NoActivate = 0x08000000;
    internal const int ExtendedStyle = -20;
    internal const uint Alpha = 2;
    internal const uint NoSizeOrMove = 0x0003;
    internal const uint NoFocus = 0x0010;
    internal const int NcHitTest = 0x0084;
    internal const int NcLeftButtonDown = 0x00a1;
    internal const int Caption = 2;
    internal const int Client = 1;
    internal const int Left = 10;
    internal const int Right = 11;
    internal const int Top = 12;
    internal const int TopLeft = 13;
    internal const int TopRight = 14;
    internal const int Bottom = 15;
    internal const int BottomLeft = 16;
    internal const int BottomRight = 17;
    internal const int HitTransparent = -1;
    internal const int DisplayChange = 0x007e;
    internal const int SettingChange = 0x001a;
    internal const int SetWorkArea = 0x002f;

    private static readonly nint WindowBottom = 1;

    internal static void SendToBottom(nint window) =>
        SetWindowPos(window, WindowBottom, 0, 0, 0, 0, NoSizeOrMove | NoFocus);

    internal static Point UnpackPoint(nint parameter) => new(unchecked((short)(long)parameter),
        unchecked((short)((long)parameter >> 16)));

    internal static nint PackPoint(Point point) => (nint)((ushort)point.X | ((long)(ushort)point.Y << 16));

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    internal static extern int GetWindowLong(nint window, int index);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
    internal static extern int SetWindowLong(nint window, int index, int value);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool SetLayeredWindowAttributes(nint window, uint key, byte alpha, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool ReleaseCapture();

    [DllImport("user32.dll", EntryPoint = "SendMessageW")]
    internal static extern nint SendMessage(nint window, int message, nint wParam, nint lParam);
}
