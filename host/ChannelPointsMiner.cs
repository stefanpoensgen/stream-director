// Optional channel points mining: credits watch time of the watched streams to the user's account, claims the
// bonus chests and the earned drops — what Twitch's website does while you watch there. The website login
// cannot do it: Twitch rejects claims from that token without a browser integrity check. So this connects a
// second login as Twitch's Android TV app (device code flow), like the open-source channel points miners do.
// Against Twitch's terms — the page shows that warning before the user connects.

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace StreamDirector;

internal sealed class ChannelPointsMiner : IDisposable
{
    private const string ClientId = "ue6666qo983tsx6so1t0vnawi233wa"; // Twitch's Android TV app
    private const string Scopes = "channel_read chat:read user_blocks_edit user_blocks_read user_follows_edit user_read";
    private const string TvUserAgent =
        "Mozilla/5.0 (Linux; Android 7.1; Smart Box C1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36";
    private const string TvOrigin = "https://android.tv.twitch.tv";
    private const string DeviceUrl = "https://id.twitch.tv/oauth2/device";
    private const string TokenUrl = "https://id.twitch.tv/oauth2/token";
    private const string ValidateUrl = "https://id.twitch.tv/oauth2/validate";
    private const string GqlUrl = "https://gql.twitch.tv/gql";
    private const string TwitchUrl = "https://www.twitch.tv";
    private const string DeviceGrantType = "urn:ietf:params:oauth:grant-type:device_code";
    private const string AuthorizationPending = "authorization_pending";
    private const string SlowDown = "slow_down";
    private const int SlowDownStepSeconds = 5;

    // Twitch's web app build, sent as Client-Version — replaced by the current one from twitch.tv
    private const string FallbackClientVersion = "ef928475-9403-42f2-8a34-55784bd08e16";

    // Persisted queries of Twitch's apps
    private const string ChannelPointsContextHash = "374314de591e69925fce3ddc2bcf085796f56ebb8cad67a0daa3165c03adc345";
    private const string ClaimCommunityPointsHash = "46aaeebe02c99afdf4fc97c7c0cba964124bf6b0af229395f1f6d1feed05b3d0";
    private const string InventoryHash = "d86775d0ef16a63a33ad52e80eaff963b2d5b72fada7c991504a57496e1d8e4b";
    private const string ClaimedDropStatus = "ELIGIBLE_FOR_ALL";
    private static readonly HashSet<string> ClaimedDropStatuses = [ClaimedDropStatus, "DROP_INSTANCE_ALREADY_CLAIMED"];
    private const string ClaimDropRewardsHash = "a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930";

    // Twitch credits watch time to at most two channels at a time
    private const int MaxWatchedChannels = 2;
    private static readonly TimeSpan WatchCycle = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan StreamInfoMaxAge = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan PointsCheckInterval = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan DropsCheckInterval = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan DropsRetryDelay = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan SiteConfigMaxAge = TimeSpan.FromHours(6);

    // The page repeats its watched streams every minute; without it (page gone, option off) mining stops
    private static readonly TimeSpan WatchedListMaxAge = TimeSpan.FromMinutes(3);

    private static readonly Regex SettingsScriptPattern =
        new(@"(https://static\.twitchcdn\.net/config/settings.*?\.js|https://assets\.twitch\.tv/config/settings.*?\.js)");
    private static readonly Regex SpadeUrlPattern = new("\"spade_url\":\"(.*?)\"");
    private static readonly Regex BuildIdPattern = new(@"window\.__twilightBuildID\s*=\s*""([0-9a-fA-F\-]{36})""");

    private static readonly string StorePath = AppPaths.InDataFolder("points.dat");

    private readonly TwitchClient _twitch;
    private readonly HttpClient _http = new(new HttpClientHandler
    {
        SslProtocols = SslProtocols.Tls12, // see TwitchClient: TLS 1.3 stalls on .NET Framework
        AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
    });
    private readonly JavaScriptSerializer _json = new();
    private readonly string _clientSessionId = RandomHex(16);
    private readonly CancellationTokenSource _stop = new();
    private readonly Dictionary<string, WatchedChannel> _channels = new();
    private readonly object _lock = new();

    private Login? _login = LoadLogin();
    private CancellationTokenSource? _pendingConnect;
    private string? _pendingCode;
    private List<string> _watched = [];
    private DateTime _watchedAt;
    private DateTime _dropsCheckedAt;
    private string? _dropsError;
    private int _claimedDrops;
    private (string SpadeUrl, string ClientVersion, DateTime FetchedAt)? _siteConfig;
    private string? _lastError;

    public ChannelPointsMiner(TwitchClient twitch)
    {
        _twitch = twitch;
        _ = RunAsync(_stop.Token);
    }

    public bool IsConnected => _login is not null;

    /// <summary>Starts the device code flow; the user confirms on the returned page while this polls in the background.</summary>
    public async Task<(string UserCode, string VerificationUri)> StartConnectAsync()
    {
        // Registered before the request: a logout meanwhile must end this attempt too
        _pendingConnect?.Cancel();
        var attempt = new CancellationTokenSource();
        _pendingConnect = attempt;
        _pendingCode = null;

        var (status, device) = await PostFormAsync(DeviceUrl, new() { ["client_id"] = ClientId, ["scopes"] = Scopes });
        if (status != HttpStatusCode.OK) throw new HttpRequestException($"Twitch device login responded {(int)status}");
        if (_pendingConnect != attempt) throw new InvalidOperationException("Connecting was canceled");

        attempt.CancelAfter(TimeSpan.FromSeconds((int)device["expires_in"]));
        _pendingCode = (string)device["user_code"];
        _ = PollForTokenAsync((string)device["device_code"], (int)device["interval"], attempt);

        return (_pendingCode, (string)device["verification_uri"]);
    }

    public void Disconnect()
    {
        _pendingConnect?.Cancel();
        _pendingConnect = null;
        _pendingCode = null;
        _login = null;
        lock (_lock) _channels.Clear();
        _dropsCheckedAt = default;
        _dropsError = null;
        _claimedDrops = 0;
        if (File.Exists(StorePath)) File.Delete(StorePath);
    }

    /// <summary>The streams being watched, most important first — only the first two earn watch time.</summary>
    public void SetWatched(IEnumerable<string> logins)
    {
        var watched = logins.Where(TwitchClient.IsValidChannelName).Distinct().Take(MaxWatchedChannels).ToList();

        lock (_lock)
        {
            _watched = watched;
            _watchedAt = DateTime.UtcNow;
        }
    }

    /// <summary>
    /// For the page: { connected, pendingCode, error, drops: { checkedAt, claimed, error },
    /// channels: [{ login, balance, claimed }] }.
    /// </summary>
    public object Status()
    {
        lock (_lock)
        {
            return new
            {
                connected = IsConnected,
                pendingCode = IsConnected ? null : _pendingCode,
                error = _lastError,
                drops = new { checkedAt = _dropsCheckedAt == default ? null : (DateTime?)_dropsCheckedAt, claimed = _claimedDrops, error = _dropsError },
                channels = WatchedNow()
                    .Select(login => _channels.TryGetValue(login, out var channel)
                        ? new { login, balance = channel.Balance, claimed = channel.ClaimedPoints }
                        : new { login, balance = (int?)null, claimed = 0 })
                    .ToList(),
            };
        }
    }

    public void Dispose()
    {
        _stop.Cancel();
        _pendingConnect?.Cancel();
    }

    private List<string> WatchedNow() =>
        DateTime.UtcNow - _watchedAt > WatchedListMaxAge ? [] : _watched;

    /// <summary>One cycle every 20 seconds: watch time for each watched stream, then its chest — like the miners.</summary>
    private async Task RunAsync(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(WatchCycle, stop);
                if (_login is not { } login) continue;

                List<string> watched;
                lock (_lock) watched = WatchedNow();
                if (watched.Count == 0) continue;

                foreach (var channel in watched) await MineChannelAsync(login, channel);
                await ClaimDropsIfDueAsync(login);
                _lastError = null;
            }
            catch (TaskCanceledException) when (stop.IsCancellationRequested)
            {
                return;
            }
            catch (OperationCanceledException) when (_login is null)
            {
                // Logged out in the middle of a cycle — the rest of it is off
            }
            catch (TwitchUnauthorizedException)
            {
                await RefreshOrDisconnectAsync();
            }
            catch (Exception error)
            {
                // The message only: request headers and bodies carry the token
                Trace.WriteLine($"Channel points mining: {error.Message}");
                _lastError = error.Message;
            }
        }
    }

    private async Task MineChannelAsync(Login login, string channelLogin)
    {
        WatchedChannel channel;
        lock (_lock)
        {
            if (!_channels.TryGetValue(channelLogin, out channel!)) _channels[channelLogin] = channel = new WatchedChannel();
        }

        if (DateTime.UtcNow - channel.StreamFetchedAt > StreamInfoMaxAge)
        {
            channel.Stream = await _twitch.FetchStreamForWatchTimeAsync(channelLogin);
            channel.StreamFetchedAt = DateTime.UtcNow;
        }

        if (channel.Stream is not { } stream) return; // offline

        await SendMinuteWatchedAsync(login, channelLogin, stream);

        if (DateTime.UtcNow - channel.PointsCheckedAt < PointsCheckInterval) return;

        channel.PointsCheckedAt = DateTime.UtcNow;
        var (balance, claimId) = await FetchChannelPointsAsync(login, channelLogin);
        channel.Balance = balance;
        if (claimId is null) return;

        var newBalance = await ClaimBonusAsync(login, stream.ChannelId, claimId);
        if (newBalance is not { } claimedBalance) return;

        channel.ClaimedPoints += Math.Max(0, claimedBalance - (balance ?? claimedBalance));
        channel.Balance = claimedBalance;
    }

    /// <summary>Twitch counts watch time from the "minute-watched" event its player sends to the analytics endpoint.</summary>
    private async Task SendMinuteWatchedAsync(Login login, string channelLogin, StreamForWatchTime stream)
    {
        var properties = new Dictionary<string, object?>
        {
            ["channel_id"] = stream.ChannelId,
            ["broadcast_id"] = stream.BroadcastId,
            ["user_id"] = login.UserId,
            ["player"] = "site",
            ["live"] = true,
            ["channel"] = channelLogin,
        };
        // The category makes the watch time count for drops
        if (stream.GameName is not null)
        {
            properties["game"] = stream.GameName;
            properties["game_id"] = stream.GameId;
        }

        var payload = _json.Serialize(new[] { new { @event = "minute-watched", properties } });
        var config = await GetSiteConfigAsync();

        using var request = new HttpRequestMessage(HttpMethod.Post, config.SpadeUrl)
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["data"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(payload)),
            }),
        };
        request.Headers.TryAddWithoutValidation("User-Agent", TvUserAgent);

        CancelAfterLogout(login);
        using var response = await _http.SendAsync(request);
        if (response.StatusCode != HttpStatusCode.NoContent)
        {
            _siteConfig = null; // the endpoint may have moved
            throw new HttpRequestException($"Twitch watch time responded {(int)response.StatusCode}");
        }
    }

    private async Task<(int? Balance, string? ClaimId)> FetchChannelPointsAsync(Login login, string channelLogin)
    {
        var data = await GqlAsync(login, new
        {
            operationName = "ChannelPointsContext",
            variables = new { channelLogin },
            extensions = Persisted(ChannelPointsContextHash),
        });
        var points = (((data["community"] as IDictionary)?["channel"] as IDictionary)?["self"] as IDictionary)?["communityPoints"] as IDictionary;

        return (points?["balance"] as int?, (points?["availableClaim"] as IDictionary)?["id"] as string);
    }

    /// <summary>Claims a bonus chest; the new balance, or null when Twitch refused it (already claimed, expired).</summary>
    private async Task<int?> ClaimBonusAsync(Login login, string channelId, string claimId)
    {
        var data = await GqlAsync(login, new
        {
            operationName = "ClaimCommunityPoints",
            variables = new { input = new { channelID = channelId, claimID = claimId } },
            extensions = Persisted(ClaimCommunityPointsHash),
        }, withSessionCookie: true);
        var result = data["claimCommunityPoints"] as IDictionary;
        if (result?["error"] is IDictionary error) Trace.WriteLine($"Bonus chest claim refused: {error["code"]}");

        // currentPoints is the new balance as a number (verified with a real claim, December 2026)
        return result?["currentPoints"] as int?;
    }

    /// <summary>Drops whose watch time is complete wait in the inventory until claimed.</summary>
    private async Task ClaimDropsIfDueAsync(Login login)
    {
        if (DateTime.UtcNow - _dropsCheckedAt < DropsCheckInterval) return;

        // A failure retries sooner than the next regular check
        _dropsCheckedAt = DateTime.UtcNow - DropsCheckInterval + DropsRetryDelay;
        try
        {
            _dropsError = await ClaimDropsAsync(login);
            if (_dropsError is null) _dropsCheckedAt = DateTime.UtcNow;
        }
        catch (Exception error) when (error is not TwitchUnauthorizedException && _login == login)
        {
            // Kept apart from the cycle's error, which the next good cycle clears
            Trace.WriteLine($"Claiming drops: {error.Message}");
            _dropsError = error.Message;
        }
    }

    /// <summary>Claims every finished drop; null when all went through, else why one was refused.</summary>
    private async Task<string?> ClaimDropsAsync(Login login)
    {
        var data = await GqlAsync(login, new
        {
            operationName = "Inventory",
            variables = new { fetchRewardCampaigns = true },
            extensions = Persisted(InventoryHash),
        });
        var inventory = (data["currentUser"] as IDictionary)?["inventory"] as IDictionary;
        var claimable = (inventory?["dropCampaignsInProgress"] as ICollection ?? Array.Empty<object>())
            .OfType<IDictionary>()
            .SelectMany(campaign => (campaign["timeBasedDrops"] as ICollection ?? Array.Empty<object>()).OfType<IDictionary>())
            .Select(drop => drop["self"] as IDictionary)
            .Where(self => self is not null && self["isClaimed"] is false && self["dropInstanceID"] is string)
            .Select(self => (string)self!["dropInstanceID"])
            .ToList();

        string? refusal = null;
        foreach (var dropInstanceId in claimable)
        {
            var result = await GqlAsync(login, new
            {
                operationName = "DropsPage_ClaimDropRewards",
                variables = new { input = new { dropInstanceID = dropInstanceId } },
                extensions = Persisted(ClaimDropRewardsHash),
            });
            var status = (result["claimDropRewards"] as IDictionary)?["status"] as string;
            if (status is not null && ClaimedDropStatuses.Contains(status))
            {
                if (status == ClaimedDropStatus) _claimedDrops++; // not the ones claimed elsewhere already
                continue;
            }

            refusal = $"Drop claim refused: {status ?? "no status"}";
            Trace.WriteLine(refusal);
        }

        // A refused claim keeps the shorter retry
        return refusal;
    }

    /// <summary>The analytics endpoint and the web app build — both from twitch.tv's page and settings script.</summary>
    private async Task<(string SpadeUrl, string ClientVersion, DateTime FetchedAt)> GetSiteConfigAsync()
    {
        if (_siteConfig is { } cached && DateTime.UtcNow - cached.FetchedAt < SiteConfigMaxAge) return cached;

        var page = await _http.GetStringAsync(TwitchUrl);
        var settingsUrl = SettingsScriptPattern.Match(page);
        if (!settingsUrl.Success) throw new HttpRequestException("Twitch settings script not found");

        var settings = await _http.GetStringAsync(settingsUrl.Groups[1].Value);
        var spadeUrl = SpadeUrlPattern.Match(settings);
        if (!spadeUrl.Success) throw new HttpRequestException("Twitch watch time endpoint not found");

        var buildId = BuildIdPattern.Match(page);
        var config = (spadeUrl.Groups[1].Value, buildId.Success ? buildId.Groups[1].Value : FallbackClientVersion, DateTime.UtcNow);
        _siteConfig = config;

        return config;
    }

    /// <summary>Nothing more is sent or taken over for an account the user logged out in the meantime.</summary>
    private void CancelAfterLogout(Login login)
    {
        if (_login != login) throw new OperationCanceledException();
    }

    private async Task<IDictionary> GqlAsync(Login login, object body, bool withSessionCookie = false)
    {
        var config = await GetSiteConfigAsync();
        using var request = new HttpRequestMessage(HttpMethod.Post, GqlUrl)
        {
            Content = new StringContent(_json.Serialize(body), Encoding.UTF8, "application/json"),
        };
        request.Headers.TryAddWithoutValidation("Authorization", $"OAuth {login.AccessToken}");
        request.Headers.Add("Client-Id", ClientId);
        request.Headers.Add("Client-Session-Id", _clientSessionId);
        request.Headers.Add("Client-Version", config.ClientVersion);
        request.Headers.Add("X-Device-Id", login.DeviceId);
        request.Headers.TryAddWithoutValidation("User-Agent", TvUserAgent);
        if (withSessionCookie) request.Headers.Add("Cookie", $"auth-token={login.AccessToken}; persistent={login.UserId}");

        CancelAfterLogout(login);
        using var response = await _http.SendAsync(request);
        CancelAfterLogout(login);
        if (response.StatusCode == HttpStatusCode.Unauthorized) throw new TwitchUnauthorizedException();
        if (!response.IsSuccessStatusCode) throw new HttpRequestException($"Twitch GQL responded {(int)response.StatusCode}");

        var result = _json.Deserialize<Dictionary<string, object>>(await response.Content.ReadAsStringAsync());
        if (result.TryGetValue("errors", out var errors) && errors is ICollection { Count: > 0 } errorList)
        {
            var message = (errorList.Cast<object>().First() as IDictionary)?["message"] as string;
            throw new HttpRequestException($"Twitch GQL error: {message}");
        }

        return result["data"] as IDictionary ?? new Dictionary<string, object>();
    }

    private static object Persisted(string hash) => new { persistedQuery = new { version = 1, sha256Hash = hash } };

    private async Task PollForTokenAsync(string deviceCode, int intervalSeconds, CancellationTokenSource attempt)
    {
        try
        {
            while (true)
            {
                await Task.Delay(TimeSpan.FromSeconds(intervalSeconds), attempt.Token);

                var (status, body) = await PostFormAsync(TokenUrl, new()
                {
                    ["client_id"] = ClientId,
                    ["device_code"] = deviceCode,
                    ["grant_type"] = DeviceGrantType,
                });

                if (status == HttpStatusCode.OK)
                {
                    var login = await ValidateAsync((string)body["access_token"], body["refresh_token"] as string);

                    // Disconnected or replaced by a new attempt while the requests ran
                    if (attempt.IsCancellationRequested || _pendingConnect != attempt) return;

                    Store(login);
                    _pendingCode = null;
                    _lastError = null;
                    return;
                }

                // Anything else than "not confirmed yet" ends the attempt (denied, expired)
                var message = body.Contains("message") ? body["message"] as string : null;
                if (message == SlowDown)
                {
                    intervalSeconds += SlowDownStepSeconds; // as the device flow asks for
                }
                else if (message != AuthorizationPending)
                {
                    _pendingCode = null;
                    return;
                }
            }
        }
        catch (TaskCanceledException)
        {
            // Expired — or replaced by a new attempt, whose code stays
            if (_pendingConnect == attempt) _pendingCode = null;
        }
        catch (Exception error)
        {
            Trace.WriteLine($"Connecting channel points failed: {error.Message}");
            _lastError = error.Message;
            _pendingCode = null;
        }
    }

    /// <summary>
    /// Twitch rejected the token: renews it once with the refresh token (the TV app's tokens live for months,
    /// but they can expire), else the user has to connect again.
    /// </summary>
    private async Task RefreshOrDisconnectAsync()
    {
        var login = _login;
        if (login is null) return;

        if (login.RefreshToken is { } refreshToken)
        {
            try
            {
                var (status, body) = await PostFormAsync(TokenUrl, new()
                {
                    ["client_id"] = ClientId,
                    ["grant_type"] = "refresh_token",
                    ["refresh_token"] = refreshToken,
                });

                if (status == HttpStatusCode.OK)
                {
                    var renewed = await ValidateAsync(
                        (string)body["access_token"], body["refresh_token"] as string ?? refreshToken, login.DeviceId);
                    if (_login == login) Store(renewed); // not disconnected meanwhile
                    return;
                }

                // Only a rejected refresh token ends the login; other answers (429, 5xx) are retried
                if (status != HttpStatusCode.BadRequest && status != HttpStatusCode.Unauthorized)
                {
                    _lastError = $"Twitch login renewal responded {(int)status}";
                    return;
                }
            }
            catch (Exception error)
            {
                // Network trouble, an error page: the next cycle runs into the 401 again and retries
                Trace.WriteLine($"Renewing the channel points login failed: {error.Message}");
                _lastError = error.Message;
                return;
            }
        }

        if (_login != login) return; // disconnected or connected anew meanwhile

        Trace.WriteLine("Channel points login expired or revoked");
        Disconnect();
        _lastError = "Twitch login expired — connect again";
    }

    /// <summary>The account the new token belongs to.</summary>
    private async Task<Login> ValidateAsync(string accessToken, string? refreshToken, string? deviceId = null)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, ValidateUrl);
        request.Headers.TryAddWithoutValidation("Authorization", $"OAuth {accessToken}");
        var (status, body) = await SendAsync(request);
        if (status != HttpStatusCode.OK) throw new HttpRequestException($"Twitch token check responded {(int)status}");

        return new Login
        {
            AccessToken = accessToken,
            RefreshToken = refreshToken,
            UserId = (string)body["user_id"],
            DeviceId = deviceId ?? RandomHex(32),
        };
    }

    /// <summary>Keeps the login in memory and DPAPI-encrypted on disk (readable only by this Windows user).</summary>
    private void Store(Login login)
    {
        var plain = Encoding.UTF8.GetBytes(_json.Serialize(login));
        Directory.CreateDirectory(Path.GetDirectoryName(StorePath)!);
        File.WriteAllBytes(StorePath, ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser));
        _login = login;
    }

    private static Login? LoadLogin()
    {
        try
        {
            if (!File.Exists(StorePath)) return null;

            var plain = ProtectedData.Unprotect(File.ReadAllBytes(StorePath), null, DataProtectionScope.CurrentUser);

            return new JavaScriptSerializer().Deserialize<Login>(Encoding.UTF8.GetString(plain));
        }
        catch (Exception error)
        {
            Trace.WriteLine($"Stored channel points login unreadable, ignoring it: {error.Message}");
            return null;
        }
    }

    /// <summary>Device login requests as the TV app sends them.</summary>
    private async Task<(HttpStatusCode Status, IDictionary Body)> PostFormAsync(string url, Dictionary<string, string> form)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = new FormUrlEncodedContent(form) };
        request.Headers.Add("Client-Id", ClientId);
        request.Headers.TryAddWithoutValidation("Origin", TvOrigin);
        request.Headers.TryAddWithoutValidation("Referer", $"{TvOrigin}/");
        request.Headers.TryAddWithoutValidation("User-Agent", TvUserAgent);

        return await SendAsync(request);
    }

    private async Task<(HttpStatusCode Status, IDictionary Body)> SendAsync(HttpRequestMessage request)
    {
        using var response = await _http.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        var body = string.IsNullOrWhiteSpace(text) ? new Dictionary<string, object>() : _json.Deserialize<Dictionary<string, object>>(text);

        return (response.StatusCode, body);
    }

    private static string RandomHex(int length)
    {
        var bytes = new byte[(length + 1) / 2];
        using var random = RandomNumberGenerator.Create();
        random.GetBytes(bytes);

        return BitConverter.ToString(bytes).Replace("-", string.Empty).Substring(0, length).ToLowerInvariant();
    }

    private sealed class WatchedChannel
    {
        public StreamForWatchTime? Stream { get; set; }
        public DateTime StreamFetchedAt { get; set; }
        public DateTime PointsCheckedAt { get; set; }
        public int? Balance { get; set; }
        public int ClaimedPoints { get; set; }
    }

    private sealed class Login
    {
        public string AccessToken { get; set; } = string.Empty;
        public string UserId { get; set; } = string.Empty;
        public string DeviceId { get; set; } = string.Empty;
        public string? RefreshToken { get; set; }
    }
}
