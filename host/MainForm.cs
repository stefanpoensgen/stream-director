// The main window, hosting the renderer in WebView2 (the Edge engine built into Windows). Remembers where it
// was, how big, and whether maximized or fullscreen; the first time its content area is 1920×1080.
// A normal window with title bar: OBS window capture records only the client area by default.

using System;
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace StreamDirector;

internal sealed class MainForm : Form
{
    private const int ContentWidth = 1920;
    private const int ContentHeight = 1080;
    private const string ToggleFullscreenMessage = "toggle-fullscreen";
    private const string LeaveFullscreenMessage = "leave-fullscreen";
    private const string ResetWindowSizeMessage = "reset-window-size";
    private const string AudioMessagePrefix = "audio:";
    private const string NotifyLiveMessagePrefix = "notify-live:";
    private const string OpenChannelMessagePrefix = "open-channel:";
    private const string TwitchLoginPath = "/login";
    private const string ChannelPointsActivateFragment = "#channel-points";
    private const string TwitchActivatePath = "/activate";
    private const string GitHubUrlPrefix = "https://github.com/";

    // Autoplay with sound for the focused stream without a click first
    private const string BrowserArguments = "--autoplay-policy=no-user-gesture-required";

    private static readonly string PlacementPath = AppPaths.InDataFolder("window.json");

    private static readonly Color BackgroundColor = ColorTranslator.FromHtml("#0a0a0f");

    // The app restarts itself after the browser process died, but not over and over
    private static readonly TimeSpan MinRunTimeForRestart = TimeSpan.FromMinutes(1);

    private readonly bool _isDev;
    private readonly SingleInstance _singleInstance;
    private readonly DateTime _startedAt = DateTime.UtcNow;
    private bool _isRestarting;
    private CoreWebView2Environment? _environment;
    private AuthWindow? _authWindow;
    private ChatWindow? _chatWindow;
    private AppRequestHandler? _requestHandler;
    private readonly TwitchClient _twitch = new();
    private readonly FollowsConnection _follows;
    private readonly ChannelPointsMiner _pointsMiner;
    private readonly AudioRenderer _audioRenderer = new();
    private readonly LiveNotifications _liveNotifications;
    private bool _isFullscreen;
    private FormWindowState _windowStateBeforeFullscreen;
    private Rectangle _normalBounds; // neither maximized nor fullscreen; RestoreBounds is wrong after a fullscreen round trip
    private FormWindowState _lastVisibleState; // what a minimized window comes back to
    private bool _startsFullscreen;
    private TwitchSession? _session;
    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = BackgroundColor };

    public MainForm(bool isDev, SingleInstance singleInstance)
    {
        _isDev = isDev;
        _singleInstance = singleInstance;
        _follows = new FollowsConnection(_twitch);
        _pointsMiner = new ChannelPointsMiner(_twitch);
        _liveNotifications = new LiveNotifications(OpenChannel, ShowWindow);

        Text = "StreamDirector";
        Icon = NativeMethods.LoadApplicationIcon();
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = BackgroundColor;
        ClientSize = new Size(LogicalToDeviceUnits(ContentWidth), LogicalToDeviceUnits(ContentHeight));
        Controls.Add(_webView);
        RestorePlacement();
    }

    protected override void OnSizeChanged(EventArgs e)
    {
        base.OnSizeChanged(e);
        if (WindowState != FormWindowState.Minimized) _lastVisibleState = WindowState;
        TrackNormalBounds();
    }

    protected override void OnLocationChanged(EventArgs e)
    {
        base.OnLocationChanged(e);
        TrackNormalBounds();
    }

    private void TrackNormalBounds()
    {
        if (!_isFullscreen && WindowState == FormWindowState.Normal) _normalBounds = Bounds;
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        SavePlacement();
        base.OnFormClosing(e);
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        _singleInstance.Dispose(); // first: starting the app again right after closing it must work
        _chatWindow?.Close(); // closed explicitly, it remembers its position
        _audioRenderer.Dispose();
        _liveNotifications.Dispose();
        _pointsMiner.Dispose();
        base.OnFormClosed(e);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        NativeMethods.UseDarkTitleBar(Handle);
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        if (_startsFullscreen) ToggleFullscreen();
        _singleInstance.OnActivationRequested(ShowWindowFromAnyThread);
    }

    private void ShowWindowFromAnyThread()
    {
        try
        {
            BeginInvoke(new Action(ShowWindow));
        }
        catch (InvalidOperationException)
        {
            // The window is just closing — nothing left to show
        }
    }

    protected override async void OnLoad(EventArgs e)
    {
        base.OnLoad(e);

        try
        {
            await InitializeWebViewAsync();
        }
        catch (Exception error)
        {
            MessageBox.Show($"WebView2 could not be started:\n{error.Message}", Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private async Task InitializeWebViewAsync()
    {
        var userDataFolder = AppPaths.InDataFolder("WebView2");
        CoreWebView2Environment.SetLoaderDllFolderPath(EmbeddedFiles.ExtractWebView2Loader());
        var options = new CoreWebView2EnvironmentOptions(BrowserArguments);
        var environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder, options);
        _environment = environment;
        await _webView.EnsureCoreWebView2Async(environment);

        var core = _webView.CoreWebView2;
        // AllowExternalDrop stays on: switched off, WebView2 accepts no drops at all — not even the
        // page's own drag & drop. The page rejects dropped files and links itself.

        // An app, not a browser: no browser UI that would end up in the captured picture or break the layout.
        // Dev mode keeps context menu and shortcuts (Inspect, F5).
        core.Settings.AreDevToolsEnabled = _isDev;
        core.Settings.AreBrowserAcceleratorKeysEnabled = _isDev; // Ctrl+F, Ctrl+P, F5 … (copy/paste keep working)
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.IsPinchZoomEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsSwipeNavigationEnabled = false;
        core.ContextMenuRequested += (_, args) =>
        {
            // Video menu ("show all controls", picture-in-picture, …) off; text fields keep cut/copy/paste
            if (!_isDev && !args.ContextMenuTarget.IsEditable) args.Handled = true;
        };

        _ = new CrashRecovery(core, RestartApp, () => CloseAfterCrash("The player crashed repeatedly."));
        _session = new TwitchSession(core.CookieManager, _twitch);
        _requestHandler = new AppRequestHandler(environment, _twitch, _session, _follows, _pointsMiner);
        core.AddWebResourceRequestedFilter($"{AppRequestHandler.Origin}/*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += _requestHandler.OnWebResourceRequested;

        core.NavigationStarting += OnNavigationStarting;
        core.NewWindowRequested += OnNewWindowRequested;
        core.WebMessageReceived += OnWebMessageReceived;
        await core.AddScriptToExecuteOnDocumentCreatedAsync(HostScript());

        if (_isDev) core.OpenDevToolsWindow();

        core.Navigate(_isDev ? $"{AppRequestHandler.Origin}/?dev" : $"{AppRequestHandler.Origin}/");
    }

    /// <summary>Glue the renderer expects from its host: version label and F11 fullscreen.</summary>
    private static string HostScript()
    {
        var version = Assembly.GetExecutingAssembly().GetName().Version.ToString(3);

        return $$"""
            document.addEventListener('DOMContentLoaded', () => {
              document.querySelector('.version')?.replaceChildren('v{{version}}');
            });
            document.addEventListener('keydown', (event) => {
              if (event.key !== 'F11') return;
              event.preventDefault();
              window.chrome.webview.postMessage('{{ToggleFullscreenMessage}}');
            });
            """;
    }

    private static bool IsAppUrl(string url) => url.StartsWith($"{AppRequestHandler.Origin}/", StringComparison.Ordinal);

    /// <summary>The main view only ever shows the app — external pages must not inherit the host API.</summary>
    private static void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs args)
    {
        if (!IsAppUrl(args.Uri)) args.Cancel = true;
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs args)
    {
        if (!Uri.TryCreate(args.Uri, UriKind.Absolute, out var uri))
        {
            args.Handled = true;
            return;
        }

        if (args.Uri == $"{AppRequestHandler.Origin}{ChatWindow.PagePath}")
        {
            args.Handled = true;
            ShowChat();
            return;
        }

        var isTwitch = uri.Host == "twitch.tv" || uri.Host.EndsWith(".twitch.tv", StringComparison.Ordinal);

        if (isTwitch && uri.AbsolutePath.StartsWith(TwitchLoginPath, StringComparison.Ordinal))
        {
            args.Handled = true;
            ShowLogin(args.Uri);
            return;
        }

        if (isTwitch && uri.AbsolutePath.StartsWith(TwitchActivatePath, StringComparison.Ordinal))
        {
            args.Handled = true;
            // The page marks the channel points login; the activation page is the same
            if (uri.Fragment == ChannelPointsActivateFragment)
            {
                ShowAuthWindow(args.Uri, "Connect channel points", () => Task.FromResult(_pointsMiner.IsConnected), _ => Task.CompletedTask);
            }
            else
            {
                ShowAuthWindow(args.Uri, "Connect followed channels", () => Task.FromResult(_follows.IsConnected), _ => Task.CompletedTask);
            }
            return;
        }

        // Other Twitch popups open as WebView2 windows sharing our cookies
        if (isTwitch) return;

        args.Handled = true;
        if (args.Uri.StartsWith(GitHubUrlPrefix, StringComparison.Ordinal)) Process.Start(args.Uri);
    }

    /// <summary>One chat window: opening it again brings the open one to the front.</summary>
    private void ShowChat()
    {
        if (_chatWindow is not null)
        {
            if (_chatWindow.WindowState == FormWindowState.Minimized) NativeMethods.RestoreWindow(_chatWindow.Handle);
            _chatWindow.Activate();
            return;
        }

        var window = new ChatWindow(_environment!, _requestHandler!, _isDev, Icon, Bounds, onBrowserLost: RestartApp);
        _chatWindow = window;
        window.FormClosed += (_, _) =>
        {
            if (_chatWindow == window) _chatWindow = null;
            window.Dispose();
        };
        window.Show();
    }

    private async void ShowLogin(string loginUrl)
    {
        try
        {
            var tokenBefore = await _session!.GetAuthTokenAsync();

            ShowAuthWindow(loginUrl, "Twitch Login", _session.IsLoggedInAsync, async window =>
            {
                // Playlists requested before the login are anonymous — reload so Turbo applies to all streams
                if (window.Completed && await _session.GetAuthTokenAsync() != tokenBefore) _webView.CoreWebView2.Reload();
            });
        }
        catch (Exception error)
        {
            Trace.WriteLine($"Twitch login could not be opened: {error.Message}");
        }
    }

    /// <summary>
    /// Non-modal on purpose: a nested message loop (ShowDialog) started from a WebView2 callback
    /// stops WebView2 from delivering further callbacks — the page would never load.
    /// One window at a time: another request brings the open one to the front.
    /// </summary>
    private void ShowAuthWindow(string url, string title, Func<Task<bool>> isDone, Func<AuthWindow, Task> onClosed)
    {
        if (_authWindow is not null)
        {
            _authWindow.Activate();
            return;
        }

        var window = new AuthWindow(_environment!, url, title, isDone, Icon);
        _authWindow = window;
        window.FormClosed += async (_, _) =>
        {
            if (_authWindow == window) _authWindow = null;

            try
            {
                await onClosed(window);
            }
            catch (Exception error)
            {
                Trace.WriteLine($"Closing the Twitch window failed: {error.Message}");
            }
            finally
            {
                window.Dispose();
            }
        };
        window.Show(this);
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (!IsAppUrl(args.Source)) return;

        string message;
        try
        {
            message = args.TryGetWebMessageAsString();
        }
        catch (ArgumentException)
        {
            return; // not a string message — nothing the host understands
        }

        if (message.StartsWith(AudioMessagePrefix, StringComparison.Ordinal))
        {
            _audioRenderer.Enqueue(Convert.FromBase64String(message.Substring(AudioMessagePrefix.Length)));
            return;
        }

        if (message.StartsWith(NotifyLiveMessagePrefix, StringComparison.Ordinal))
        {
            _liveNotifications.Show(message.Substring(NotifyLiveMessagePrefix.Length));
            return;
        }

        if (message == ToggleFullscreenMessage) ToggleFullscreen();
        if (message == LeaveFullscreenMessage && _isFullscreen) ToggleFullscreen();
        if (message == ResetWindowSizeMessage) ResetWindowSize();
    }

    /// <summary>
    /// The browser process died, and every view of the app with it. Later than the event that reported it:
    /// WebView2 must not be torn down from inside its own callback. Both windows report it — once is enough.
    /// </summary>
    private void RestartApp()
    {
        if (_isRestarting) return;

        _isRestarting = true;
        if (DateTime.UtcNow - _startedAt < MinRunTimeForRestart)
        {
            CloseAfterCrash("WebView2 crashed right after the start.");
            return;
        }

        BeginInvoke(new Action(() =>
        {
            _singleInstance.Dispose(); // the new process must not take this one for a running app
            Application.Restart();
        }));
    }

    private void CloseAfterCrash(string reason)
    {
        BeginInvoke(new Action(() =>
        {
            MessageBox.Show(this, $"{reason}\nPlease start StreamDirector again.", Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }));
    }

    /// <summary>A clicked live notification: the window comes to the front, the page opens the channel.</summary>
    private void OpenChannel(string login)
    {
        ShowWindow();
        _webView.CoreWebView2?.PostWebMessageAsString(OpenChannelMessagePrefix + login);
    }

    private void ShowWindow()
    {
        if (WindowState == FormWindowState.Minimized) NativeMethods.RestoreWindow(Handle);
        Activate();
    }

    /// <summary>
    /// Fullscreen = borderless + maximized, which also covers the taskbar.
    /// Leaving it brings back the title bar and the previous window state.
    /// </summary>
    private void ToggleFullscreen()
    {
        if (_isFullscreen)
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            WindowState = _windowStateBeforeFullscreen;
            _isFullscreen = false;
            TrackNormalBounds();
        }
        else
        {
            _windowStateBeforeFullscreen = WindowState;

            // Maximize only after removing the frame — a window maximized with frame keeps the taskbar visible
            WindowState = FormWindowState.Normal;
            _isFullscreen = true; // from here on the bounds are no longer the normal ones
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
        }
    }

    private void RestorePlacement()
    {
        if (WindowPlacement.Load(PlacementPath) is not { IsOnScreen: true } saved) return;

        StartPosition = FormStartPosition.Manual;
        Bounds = saved.Bounds;
        if (saved.IsMaximized) WindowState = FormWindowState.Maximized;
        _startsFullscreen = saved.IsFullscreen;
    }

    private void SavePlacement()
    {
        var state = _isFullscreen ? _windowStateBeforeFullscreen : _lastVisibleState;

        new WindowPlacement
        {
            Bounds = NormalBoundsOnCurrentScreen(),
            IsMaximized = state == FormWindowState.Maximized,
            IsFullscreen = _isFullscreen,
        }.Save(PlacementPath);
    }

    /// <summary>Win+Shift+arrow moves a maximized or fullscreen window without its normal bounds — they follow here.</summary>
    private Rectangle NormalBoundsOnCurrentScreen()
    {
        var current = Screen.FromControl(this);
        var previous = Screen.FromRectangle(_normalBounds);
        if (WindowState == FormWindowState.Normal || current.DeviceName == previous.DeviceName) return _normalBounds;

        // Same place on the other screen, as far as it is big enough for that
        var area = current.WorkingArea;
        var width = Math.Min(_normalBounds.Width, area.Width);
        var height = Math.Min(_normalBounds.Height, area.Height);
        var left = area.Left + _normalBounds.Left - previous.WorkingArea.Left;
        var top = area.Top + _normalBounds.Top - previous.WorkingArea.Top;

        return new Rectangle(
            Math.Max(area.Left, Math.Min(left, area.Right - width)),
            Math.Max(area.Top, Math.Min(top, area.Bottom - height)),
            width,
            height);
    }

    /// <summary>Back to a 1920×1080 content area (what OBS scenes are made for), centered on the current screen.</summary>
    private void ResetWindowSize()
    {
        if (_isFullscreen) ToggleFullscreen();
        WindowState = FormWindowState.Normal;
        ClientSize = new Size(LogicalToDeviceUnits(ContentWidth), LogicalToDeviceUnits(ContentHeight));

        var area = Screen.FromControl(this).WorkingArea;
        Location = new Point(
            area.Left + Math.Max(0, (area.Width - Width) / 2),
            area.Top + Math.Max(0, (area.Height - Height) / 2));
    }
}
