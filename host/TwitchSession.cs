// Twitch login state, kept in the WebView2 cookie store shared by the app and the login window.

using System.Linq;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

namespace StreamDirector;

internal sealed class TwitchSession(CoreWebView2CookieManager cookieManager, TwitchClient twitch)
{
    private const string TwitchUrl = "https://www.twitch.tv";
    private const string AuthCookie = "auth-token";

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

        var isRejected = twitch.IsRejected(token);

        return (!isRejected, isRejected);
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
