// Where a window was, how big and in which state — saved as a small JSON file in the data folder.

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace StreamDirector;

internal sealed class WindowPlacement
{
    public int Left { get; set; }
    public int Top { get; set; }
    public int Width { get; set; }
    public int Height { get; set; }
    public double Zoom { get; set; } = 1;
    public bool IsMaximized { get; set; }
    public bool IsFullscreen { get; set; }

    /// <summary>Position and size of the window when it is neither maximized nor fullscreen.</summary>
    [ScriptIgnore]
    public Rectangle Bounds
    {
        get => new(Left, Top, Width, Height);
        set => (Left, Top, Width, Height) = (value.Left, value.Top, value.Width, value.Height);
    }

    /// <summary>False after the monitor it was on is gone.</summary>
    [ScriptIgnore]
    public bool IsOnScreen => Screen.AllScreens.Any(screen => screen.WorkingArea.IntersectsWith(Bounds));

    /// <summary>The saved placement, null when there is none yet.</summary>
    public static WindowPlacement? Load(string path)
    {
        try
        {
            return File.Exists(path) ? new JavaScriptSerializer().Deserialize<WindowPlacement>(File.ReadAllText(path)) : null;
        }
        catch (Exception error)
        {
            Trace.WriteLine($"Window placement could not be read: {error.Message}");
            return null;
        }
    }

    public void Save(string path)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, new JavaScriptSerializer().Serialize(this));
        }
        catch (Exception error)
        {
            Trace.WriteLine($"Window placement could not be saved: {error.Message}");
        }
    }
}
