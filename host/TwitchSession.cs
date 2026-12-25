// Twitch login state, kept in the WebView2 cookie store shared by the app and the login window.

using System;
using System.Diagnostics;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

namespace StreamDirector;

internal sealed class TwitchSession(CoreWebView2CookieManager cookieManager, TwitchClient twitch)
{
    private const string TwitchUrl = "https://www.twitch.tv";
    private const string AuthCookie = "auth-token";

    // Running streams never use the login again, so nothing else would notice that it was revoked
    private static readonly TimeSpan CheckInterval = TimeSpan.FromMinutes(10);

    private string? _checkedToken;
    private DateTime _checkedAt;
    private Task _check = Task.CompletedTask;

    /// <summary>Auth token of the Twitch login, null when logged out.</summary>
    public async Task<string?> GetAuthTokenAsync()
    {
        var cookies = await cookieManager.GetCookiesAsync(TwitchUrl);

        return cookies.FirstOrDefault(cookie => cookie.Name == AuthCookie)?.Value;
    }

    /// <summary>A login Twitch accepts — an expired one leaves its cookie behind.</summary>
    public async Task<bool> IsLoggedInAsync() => (await GetLoginStateAsync()).IsLoggedIn;

    public async Task<(bool IsLoggedIn, bool IsExpired)> GetLoginStateAsync()
    {
        if (await GetAuthTokenAsync() is not { } token) return (false, false);

        await CheckOnceInAWhileAsync(token);
        var isRejected = twitch.IsRejected(token);

        return (!isRejected, isRejected);
    }

    /// <summary>Uses the token once in a while; the client remembers whether Twitch rejected it.</summary>
    private Task CheckOnceInAWhileAsync(string token)
    {
        if (token == _checkedToken && DateTime.UtcNow - _checkedAt < CheckInterval) return _check;

        _checkedToken = token;
        _checkedAt = DateTime.UtcNow;
        _check = CheckAsync(token); // callers in the meantime wait for the same answer

        return _check;
    }

    private async Task CheckAsync(string token)
    {
        try
        {
            await twitch.FetchLoginAsync(token);
        }
        catch (Exception error)
        {
            Trace.WriteLine($"Twitch login could not be checked: {error.Message}");
            // Rejected is an answer; without one the next caller asks again
            if (error is not TwitchUnauthorizedException) _checkedToken = null;
        }
    }

    /// <summary>Removes all twitch.tv cookies — the auth token alone would leave a half-logged-in session.</summary>
    public async Task LogoutAsync()
    {
        foreach (var cookie in await cookieManager.GetCookiesAsync(TwitchUrl))
        {
            cookieManager.DeleteCookie(cookie);
        }
    }
}
