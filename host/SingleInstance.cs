// One app per data folder: two of them would share one WebView2 profile, overwrite each other's saved
// channels and steer each other's chat. A second start brings the running window to the front instead.

using System;
using System.IO;
using System.Text;
using System.Threading;

namespace StreamDirector;

internal sealed class SingleInstance : IDisposable
{
    private readonly EventWaitHandle _activationRequested;
    private RegisteredWaitHandle? _registration;

    private SingleInstance(EventWaitHandle activationRequested)
    {
        _activationRequested = activationRequested;
    }

    /// <summary>Null when the app already runs — it was then asked to come to the front.</summary>
    public static SingleInstance? TryAcquire()
    {
        // The event exists as long as its first owner runs, even when that one crashes
        var activationRequested = new EventWaitHandle(false, EventResetMode.AutoReset, EventName(), out var isFirst);
        if (isFirst) return new SingleInstance(activationRequested);

        // Only the process the user just started may hand on the right to the foreground
        NativeMethods.AllowAnyProcessToTakeForeground();
        activationRequested.Set();
        activationRequested.Dispose();

        return null;
    }

    /// <summary>Calls <paramref name="activate"/> on a background thread whenever another start was turned away.</summary>
    public void OnActivationRequested(Action activate)
    {
        _registration = ThreadPool.RegisterWaitForSingleObject(
            _activationRequested, (_, _) => activate(), null, Timeout.Infinite, executeOnlyOnce: false);
    }

    /// <summary>From here on another start runs on its own — done first thing when closing or restarting.</summary>
    public void Dispose()
    {
        _registration?.Unregister(null);
        _activationRequested.Dispose();
    }

    /// <summary>
    /// One event per data folder. Hashed: names of kernel objects are limited in length and characters.
    /// "Local" is enough: Windows 10 and 11 give a user one desktop session, also over Remote Desktop.
    /// </summary>
    private static string EventName()
    {
        var folder = AppPaths.DataFolder.TrimEnd(Path.DirectorySeparatorChar).ToLowerInvariant();

        return $@"Local\StreamDirector-{ShortHash.Of(Encoding.UTF8.GetBytes(folder))}";
    }
}
