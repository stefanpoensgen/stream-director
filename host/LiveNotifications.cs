// Windows notifications for channels that went live, shown through a notification area icon.
// The icon appears with the first notification and stays: clicking notifications kept in the
// notification center only works while it exists.
//
// Windows tells only that one of the icon's notifications was clicked, not which one. So there is
// never more than one: a new notification replaces the icon, which takes the older one with it.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace StreamDirector;

internal sealed class LiveNotifications : IDisposable
{
    // Windows cuts balloon titles and texts at these lengths
    private const int MaxTitleLength = 63;
    private const int MaxTextLength = 255;
    private const int DisplayMilliseconds = 10_000; // ignored since Windows Vista, the system decides
    private const int NamesInSummary = 3;
    private const string FallbackText = "Click to watch";

    // Loaded once: each load is a native handle that disposing the NotifyIcon does not free
    private readonly Icon _appIcon = NativeMethods.LoadApplicationIcon();
    private NotifyIcon? _icon;
    private readonly Action<string> _openChannel;
    private readonly Action _showWindow;
    private readonly JavaScriptSerializer _json = new();
    // Channel of the current notification
    private string _clickTarget = "";

    private sealed class LiveStream
    {
        public string Login { get; set; } = "";
        public string DisplayName { get; set; } = "";
        public string Title { get; set; } = "";
        public string Game { get; set; } = "";
    }

    /// <param name="openChannel">Called with the channel's login when the user clicks a notification.</param>
    /// <param name="showWindow">Called when the user clicks the icon itself.</param>
    public LiveNotifications(Action<string> openChannel, Action showWindow)
    {
        _openChannel = openChannel;
        _showWindow = showWindow;
    }

    /// <summary>One notification for the channels of one check: [{ login, displayName, title, game }] as JSON.</summary>
    public void Show(string streamsJson)
    {
        var streams = _json.Deserialize<List<LiveStream>>(streamsJson);
        if (streams is not { Count: > 0 }) return;

        var first = streams[0];
        _clickTarget = first.Login;
        var (title, text) = streams.Count == 1
            ? ($"{first.DisplayName} is live", string.Join(" · ", new[] { first.Game, first.Title }.Where(part => part != "")))
            : ($"{streams.Count} channels are live", Summarize(streams));
        if (text == "") text = FallbackText; // Windows refuses an empty text

        _icon?.Dispose();
        _icon = CreateIcon();
        _icon.ShowBalloonTip(DisplayMilliseconds, Shorten(title, MaxTitleLength), Shorten(text, MaxTextLength), ToolTipIcon.None);
    }

    /// <summary>"A, B, C and 2 more".</summary>
    private static string Summarize(IReadOnlyCollection<LiveStream> streams)
    {
        var names = string.Join(", ", streams.Take(NamesInSummary).Select(stream => stream.DisplayName));
        var more = streams.Count - NamesInSummary;

        return more > 0 ? $"{names} and {more} more" : names;
    }

    private static string Shorten(string text, int maxLength) =>
        text.Length <= maxLength ? text : text.Substring(0, maxLength - 1) + "…";

    private NotifyIcon CreateIcon()
    {
        var icon = new NotifyIcon { Icon = _appIcon, Text = "StreamDirector", Visible = true };
        icon.BalloonTipClicked += (_, _) => _openChannel(_clickTarget);
        icon.MouseClick += (_, args) =>
        {
            if (args.Button == MouseButtons.Left) _showWindow();
        };

        return icon;
    }

    public void Dispose() => _icon?.Dispose();
}
