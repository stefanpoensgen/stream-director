// WebView2 runs pages in processes of their own. When one dies (out of memory, driver reset), the window
// stays blank until somebody reloads the page — or, when the browser process itself died, restarts the app.
// WebView2 replaces its other processes (GPU, audio, network) by itself.

using System;
using System.Diagnostics;
using Microsoft.Web.WebView2.Core;

namespace StreamDirector;

internal sealed class CrashRecovery
{
    // A page that dies again this soon would only crash in a loop
    private static readonly TimeSpan MinTimeBetweenCrashes = TimeSpan.FromSeconds(30);

    private readonly CoreWebView2 _core;
    private readonly Action _onBrowserLost;
    private readonly Action _onCrashLoop;
    private DateTime _lastCrashAt;

    /// <param name="core">The view to look after.</param>
    /// <param name="onBrowserLost">The browser process died: every view of the app is unusable.</param>
    /// <param name="onCrashLoop">The page died again shortly after it was reloaded.</param>
    public CrashRecovery(CoreWebView2 core, Action onBrowserLost, Action onCrashLoop)
    {
        _core = core;
        _onBrowserLost = onBrowserLost;
        _onCrashLoop = onCrashLoop;
        core.ProcessFailed += OnProcessFailed;
    }

    private void OnProcessFailed(object? sender, CoreWebView2ProcessFailedEventArgs args)
    {
        Trace.WriteLine($"WebView2 process failed: {args.ProcessFailedKind} ({args.Reason})");

        if (args.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
        {
            _onBrowserLost();
            return;
        }

        if (args.ProcessFailedKind != CoreWebView2ProcessFailedKind.RenderProcessExited) return;

        var now = DateTime.UtcNow;
        var isLoop = now - _lastCrashAt < MinTimeBetweenCrashes;
        _lastCrashAt = now;

        if (isLoop) _onCrashLoop();
        else _core.Reload();
    }
}
