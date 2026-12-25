// Twitch API client — unofficial GQL + usher endpoints, the same ones streamlink uses.

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Authentication;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace StreamDirector;

internal enum PlaylistStatus
{
    Available,
    Offline,
    Forbidden, // live, but not playable (subscriber-only, geo-blocked)
}

/// <summary>A live stream as a "minute-watched" event names it.</summary>
internal sealed class StreamForWatchTime(string channelId, string broadcastId, string? gameId, string? gameName)
{
    public string ChannelId { get; } = channelId;
    public string BroadcastId { get; } = broadcastId;
    public string? GameId { get; } = gameId;
    public string? GameName { get; } = gameName;
}

/// <summary>Twitch rejected the auth token (expired or revoked) — unlike a network error, retrying will not help.</summary>
internal sealed class TwitchUnauthorizedException() : HttpRequestException("Twitch rejected the login (401)");

internal sealed class TwitchClient
{
    private const string GqlUrl = "https://gql.twitch.tv/gql";
    private const string ClientId = "kimne78kx3ncx6brgo4mv6wki5h1ko";
    private const string UsherUrl = "https://usher.ttvnw.net/api/channel/hls";
    public const int UserBatchSize = 100; // users(logins:) and users(ids:) take at most 100 each
    private const int MaxConnectionsPerServer = 16;
    private const string PollFields =
        "viewablePoll { id title status startedAt endedAt remainingDurationMilliseconds choices { id title votes { total } } votes { total } }";
    private const string PredictionFields =
        "channel { activePredictionEvents { id title status createdAt endedAt predictionWindowSeconds winningOutcome { id } outcomes { id title totalPoints totalUsers } } }";
    private const string PinnedFields =
        "channel { pinnedChatMessages(first: 1) { edges { node { id endsAt updatedAt pinnedMessage { content { text } sender { displayName chatColor } } } } } }";
    private const string HypeTrainFields =
        "channel { hypeTrain { execution { id expiresAt endedAt progress { goal progression level { value } } } } }";
    private const int AvatarWidth = 70; // profileImageURL only accepts Twitch's fixed sizes (28, 50, 70, 150, 300, 600)

    private const string PlaybackTokenQuery = """
        query PlaybackAccessToken($login: String!) {
          streamPlaybackAccessToken(
            channelName: $login
            params: { platform: "web", playerBackend: "mediaplayer", playerType: "embed" }
          ) { value signature }
        }
        """;

    private const string SearchQuery = """
        query SearchSuggestions($query: String!) {
          searchSuggestions(queryFragment: $query, withOfflineChannelContent: true) {
            edges { node { content { ... on SearchSuggestionChannel { login isLive user { displayName } } } } }
          }
        }
        """;

    private const string PlaybackTokenField = "streamPlaybackAccessToken";

    private const string LiveStreamFields =
        "id login displayName broadcastSettings { title } stream { viewersCount game { displayName } }";

    private const string LiveWithFields =
        "id session { guests { user { id displayName stream { viewersCount } } } }";

    private const string CheerGroupFields = "templateURL nodes { prefix tiers { bits } }";

    // Size NORMAL is the 18 px image (…/1); the chat page derives the sharper ones (…/2, …/3) from it
    private const string BadgeFields = "setID version title imageURL(size: NORMAL)";

    private static readonly Regex ChannelNamePattern = new("^[a-z0-9_]{1,25}$");

    // Over TLS 1.3, .NET Framework's first request on each new connection to gql.twitch.tv stalls for ~5 s and
    // gets empty data back (no playback token, so the channel looked offline). TLS 1.2 has neither problem.
    // .NET Framework allows client apps only two connections per server — at start-up the playback tokens of
    // every stream, the live check, badges and emotes queued behind each other for seconds.
    private readonly HttpClient _http = new(new HttpClientHandler
    {
        SslProtocols = SslProtocols.Tls12,
        MaxConnectionsPerServer = MaxConnectionsPerServer,
    });
    private readonly JavaScriptSerializer _json = new();
    private readonly Random _random = new();

    // Channel name → its profile image; avatars hardly ever change, so once per session is enough
    private readonly Dictionary<string, (byte[] Content, string ContentType)> _avatars = new();

    // Twitch's global chat badges and cheermotes, the same for every channel — once per session
    private List<object>? _globalBadges;
    private (List<object> Cheermotes, List<object> Colors)? _globalCheer;

    // The auth token Twitch last answered with 401
    private string? _rejectedAuthToken;

    /// <summary>Whether Twitch rejected this auth token (expired or revoked) when it was last used.</summary>
    public bool IsRejected(string authToken) => authToken == _rejectedAuthToken;

    public static bool IsValidChannelName(string name) => ChannelNamePattern.IsMatch(name);

    /// <summary>
    /// The channels of <paramref name="names"/> that are currently streaming, with what they stream:
    /// id, login, displayName, title, game (the category), viewers and liveWith (see <see cref="FetchLiveWithAsync"/>).
    /// </summary>
    public async Task<List<object>> FetchLiveStreamsAsync(IReadOnlyList<string> names)
    {
        var liveUsers = new List<(IDictionary User, IDictionary Stream)>();

        // One list query per batch — Twitch rejects queries with more than 15 aliased root fields
        for (var start = 0; start < names.Count; start += UserBatchSize)
        {
            var logins = string.Join(", ", names.Skip(start).Take(UserBatchSize).Select(name => $"\"{name}\""));
            var data = await GqlAsync(new { query = $"query {{ users(logins: [{logins}]) {{ {LiveStreamFields} }} }}" });

            // One of Twitch's hiccups — an empty answer would make every channel look offline
            if (data["users"] is not ICollection { Count: > 0 } users) throw new HttpRequestException("Twitch live check came back empty");

            // Unknown or banned logins come back as null
            foreach (var user in users.OfType<IDictionary>())
            {
                if (user["stream"] is IDictionary stream) liveUsers.Add((user, stream));
            }
        }

        var liveWith = await FetchLiveWithAsync(liveUsers.Select(live => (string)live.User["id"]).ToList());

        return liveUsers
            .Select(live => (object)new
            {
                id = (string)live.User["id"],
                login = (string)live.User["login"],
                displayName = live.User["displayName"] as string,
                title = (live.User["broadcastSettings"] as IDictionary)?["title"] as string,
                game = (live.Stream["game"] as IDictionary)?["displayName"] as string,
                viewers = live.Stream["viewersCount"] as int? ?? 0,
                liveWith = liveWith.TryGetValue((string)live.User["id"], out var partners) ? partners : null,
            })
            .ToList();
    }

    /// <summary>Channels Twitch suggests for the beginning of a name: login, displayName, live.</summary>
    public async Task<List<object>> SearchChannelsAsync(string query)
    {
        var data = await GqlAsync(new { query = SearchQuery, variables = new { query } });
        var edges = (data["searchSuggestions"] as IDictionary)?["edges"] as ICollection ?? Array.Empty<object>();

        // Categories are suggested too — they have no login
        return edges
            .OfType<IDictionary>()
            .Select(edge => (edge["node"] as IDictionary)?["content"] as IDictionary)
            .Where(content => content?["login"] is string)
            .Select(content => (object)new
            {
                login = (string)content!["login"],
                displayName = (content["user"] as IDictionary)?["displayName"] as string,
                live = content["isLive"] is true,
            })
            .ToList();
    }

    /// <summary>
    /// Twitch "Stream Together" sessions of the given channels (by user ID): channel ID → the other
    /// participants (displayName, viewers when they stream themselves), most viewers first.
    /// Optional extra — on failure the channels are reported without partners.
    /// </summary>
    public async Task<Dictionary<string, List<object>>> FetchLiveWithAsync(IReadOnlyList<string> channelIds)
    {
        var liveWith = new Dictionary<string, List<object>>();
        if (channelIds.Count == 0) return liveWith;

        try
        {
            for (var start = 0; start < channelIds.Count; start += UserBatchSize)
            {
                var ids = string.Join(", ", channelIds.Skip(start).Take(UserBatchSize).Select(id => $"\"{id}\""));
                var data = await GqlAsync(new { query = $"query {{ guestStarChannelCollaboration(options: {{ channelIDs: [{ids}] }}) {{ {LiveWithFields} }} }}" });

                AddPartners(liveWith, data["guestStarChannelCollaboration"] as ICollection ?? Array.Empty<object>());
            }
        }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException)
        {
            Trace.WriteLine($"Loading Stream Together sessions failed: {error.Message}");
        }

        return liveWith;
    }

    private static void AddPartners(Dictionary<string, List<object>> liveWith, ICollection collaborations)
    {
        foreach (var collaboration in collaborations.Cast<IDictionary>())
        {
            if ((collaboration["session"] as IDictionary)?["guests"] is not ICollection guests) continue;

            var channelId = (string)collaboration["id"];
            var partners = guests.Cast<IDictionary>()
                .Select(guest => guest["user"] as IDictionary)
                .Where(user => user is not null && (string)user["id"] != channelId)
                .Select(user => new
                {
                    displayName = (string)user!["displayName"],
                    viewers = (user["stream"] as IDictionary)?["viewersCount"] as int?,
                })
                .OrderByDescending(partner => partner.viewers ?? -1)
                .ToList<object>();

            if (partners.Count > 0) liveWith[channelId] = partners;
        }
    }

    /// <summary>The profile image of a channel, or null for unknown channels.</summary>
    public async Task<(byte[] Content, string ContentType)?> FetchAvatarAsync(string channel)
    {
        if (_avatars.TryGetValue(channel, out var cached)) return cached;

        var data = await GqlAsync(new
        {
            query = $"query {{ user(login: \"{channel}\") {{ profileImageURL(width: {AvatarWidth}) }} }}",
        });
        if ((data["user"] as IDictionary)?["profileImageURL"] is not string imageUrl) return null;

        using var response = await _http.GetAsync(imageUrl);
        if (!response.IsSuccessStatusCode) throw new HttpRequestException($"Twitch CDN responded {(int)response.StatusCode}");

        var avatar = (await response.Content.ReadAsByteArrayAsync(), response.Content.Headers.ContentType.MediaType);
        _avatars[channel] = avatar;

        return avatar;
    }

    /// <summary>
    /// The chat badges a channel's chat shows: Twitch's global ones (moderator, VIP, Prime …) and the
    /// channel's own (subscriber months, bits) — each with set, version, title and image URL.
    /// </summary>
    public async Task<object> FetchChatBadgesAsync(string channel)
    {
        _globalBadges ??= ToBadges((await GqlAsync(new { query = $"query {{ badges {{ {BadgeFields} }} }}" }))["badges"]);

        var data = await GqlAsync(new { query = $"query {{ user(login: \"{channel}\") {{ broadcastBadges {{ {BadgeFields} }} }} }}" });

        return new { global = _globalBadges, channel = ToBadges((data["user"] as IDictionary)?["broadcastBadges"]) };
    }

    /// <summary>
    /// Cheermotes a channel's chat shows ("Cheer100", "Corgo500" …): Twitch's global ones and the channel's own,
    /// each with its prefix, bit tiers and image template, plus the color of each tier.
    /// </summary>
    public async Task<object> FetchCheermotesAsync(string channel)
    {
        if (_globalCheer is null)
        {
            var global = (await GqlAsync(new
            {
                query = $"query {{ cheerConfig {{ displayConfig {{ colors {{ bits color }} }} groups {{ {CheerGroupFields} }} }} }}",
            }))["cheerConfig"] as IDictionary;
            var colors = ((global?["displayConfig"] as IDictionary)?["colors"] as ICollection ?? Array.Empty<object>())
                .OfType<IDictionary>()
                .Select(color => (object)new { bits = color["bits"] as int? ?? 0, color = color["color"] as string })
                .ToList();
            _globalCheer = (ToCheermotes(global?["groups"]), colors);
        }

        var data = await GqlAsync(new { query = $"query {{ user(login: \"{channel}\") {{ cheer {{ cheerGroups {{ {CheerGroupFields} }} }} }} }}" });
        var channelCheermotes = ToCheermotes(((data["user"] as IDictionary)?["cheer"] as IDictionary)?["cheerGroups"]);

        return new { cheermotes = channelCheermotes.Concat(_globalCheer.Value.Cheermotes), colors = _globalCheer.Value.Colors };
    }

    /// <summary>The emotes the logged-in user may use (Twitch globals, subscriptions, follower emotes), by owner.</summary>
    public async Task<List<object>> FetchOwnEmotesAsync(string authToken)
    {
        var data = await GqlAsync(new { query = "query { currentUser { emoteSets { id owner { displayName } emotes { id token } } } }" }, authToken);
        var sets = (data["currentUser"] as IDictionary)?["emoteSets"] as ICollection ?? Array.Empty<object>();

        return sets.OfType<IDictionary>()
            .Select(set => (object)new
            {
                owner = (set["owner"] as IDictionary)?["displayName"] as string,
                emotes = (set["emotes"] as ICollection ?? Array.Empty<object>())
                    .OfType<IDictionary>()
                    .Select(emote => new { id = (string)emote["id"], name = (string)emote["token"] })
                    .ToList(),
            })
            .ToList();
    }

    /// <summary>
    /// A channel's own Twitch emotes (subscriber tiers and follower emotes) — Twitch marks them only in
    /// messages of chatters who may use them, so the chat also recognizes them by name.
    /// </summary>
    public async Task<List<object>> FetchChannelEmotesAsync(string channel)
    {
        var data = await GqlAsync(new
        {
            query = $"query {{ user(login: \"{channel}\") {{ subscriptionProducts {{ emotes {{ id token }} }} channel {{ localEmoteSets {{ emotes {{ id token }} }} }} }} }}",
        });
        var user = data["user"] as IDictionary;
        var groups = (user?["subscriptionProducts"] as ICollection ?? Array.Empty<object>()).OfType<IDictionary>()
            .Concat(((user?["channel"] as IDictionary)?["localEmoteSets"] as ICollection ?? Array.Empty<object>()).OfType<IDictionary>());

        return groups
            .SelectMany(group => (group["emotes"] as ICollection ?? Array.Empty<object>()).OfType<IDictionary>())
            .Select(emote => (object)new { id = (string)emote["id"], name = (string)emote["token"] })
            .ToList();
    }

    /// <summary>Login and display name of channels by user ID — e.g. the other channels of a shared chat.</summary>
    public async Task<List<object>> FetchChannelsByIdAsync(IReadOnlyList<string> ids)
    {
        var idList = string.Join(", ", ids.Select(id => $"\"{id}\""));
        var data = await GqlAsync(new { query = $"query {{ users(ids: [{idList}]) {{ id login displayName }} }}" });

        return (data["users"] as ICollection ?? Array.Empty<object>())
            .OfType<IDictionary>()
            .Select(user => (object)new { id = (string)user["id"], login = (string)user["login"], displayName = user["displayName"] as string })
            .ToList();
    }

    /// <summary>
    /// What a chat's user card shows of a chatter: login, displayName, createdAt (ISO 8601), avatar (URL)
    /// and description — null for an unknown login. Anonymous GQL; the follow date needs an integrity token.
    /// </summary>
    public async Task<object?> FetchChatterAsync(string login)
    {
        var data = await GqlAsync(new
        {
            query = $"query($login: String!) {{ user(login: $login) {{ login displayName createdAt profileImageURL(width: {AvatarWidth}) description }} }}",
            variables = new { login },
        });
        if (data["user"] is not IDictionary user) return null;

        return new
        {
            login = (string)user["login"],
            displayName = user["displayName"] as string,
            createdAt = user["createdAt"] as string,
            avatar = user["profileImageURL"] as string,
            description = user["description"] as string ?? "",
        };
    }

    /// <summary>
    /// Poll, predictions, pinned message and hype train of a channel, for the events bar above the chat (live
    /// updates come over Hermes in the page). Each part is its own request — Twitch fails single fields with a
    /// "service error" — and a part that failed is left out, so the page keeps what it has for it.
    /// </summary>
    public async Task<Dictionary<string, object?>> FetchChannelEventsAsync(string login)
    {
        async Task<KeyValuePair<string, object?>?> FetchPart(string name, string fields, Func<IDictionary, object?> select)
        {
            try
            {
                var data = await GqlAsync(new
                {
                    query = $"query($login: String!) {{ user(login: $login) {{ {fields} }} }}",
                    variables = new { login },
                });

                return new(name, data["user"] is IDictionary user ? select(user) : null);
            }
            catch (Exception error) when (error is HttpRequestException or TaskCanceledException)
            {
                return null;
            }
        }

        var parts = await Task.WhenAll(
            FetchPart("poll", PollFields, user => user["viewablePoll"]),
            FetchPart("predictions", PredictionFields, user => (user["channel"] as IDictionary)?["activePredictionEvents"]),
            FetchPart("pinned", PinnedFields, user => (user["channel"] as IDictionary)?["pinnedChatMessages"]),
            FetchPart("hypeTrain", HypeTrainFields, user => (user["channel"] as IDictionary)?["hypeTrain"]));

        return parts.OfType<KeyValuePair<string, object?>>().ToDictionary(part => part.Key, part => part.Value);
    }

    /// <summary>What a "minute-watched" event names of a live stream; null when the channel is offline or unknown.</summary>
    public async Task<StreamForWatchTime?> FetchStreamForWatchTimeAsync(string login)
    {
        var data = await GqlAsync(new
        {
            query = "query($login: String!) { user(login: $login) { id stream { id game { id name } } } }",
            variables = new { login },
        });
        if (data["user"] is not IDictionary user || user["stream"] is not IDictionary stream) return null;

        var game = stream["game"] as IDictionary;

        return new StreamForWatchTime((string)user["id"], (string)stream["id"], game?["id"] as string, game?["name"] as string);
    }

    /// <summary>The login name the auth token belongs to — the chat needs it as IRC nickname.</summary>
    public async Task<string?> FetchLoginAsync(string authToken)
    {
        var data = await GqlAsync(new { query = "query { currentUser { login } }" }, authToken);

        // Answered, but for nobody — a missing field would be one of Twitch's hiccups
        if (data.Contains("currentUser") && data["currentUser"] is null) _rejectedAuthToken = authToken;

        var login = (data["currentUser"] as IDictionary)?["login"] as string;
        if (login is not null && IsRejected(authToken)) _rejectedAuthToken = null; // accepted after all

        return login;
    }

    /// <summary>Cheer groups → { prefix, template, tiers }; the template has TIER and SCALE left to fill in.</summary>
    private static List<object> ToCheermotes(object? groups) =>
        (groups as ICollection ?? Array.Empty<object>())
            .OfType<IDictionary>()
            .SelectMany(group => (group["nodes"] as ICollection ?? Array.Empty<object>())
                .OfType<IDictionary>()
                .Select(node => (object)new
                {
                    prefix = (string)node["prefix"],
                    template = ((string)group["templateURL"])
                        .Replace("PREFIX", ((string)node["prefix"]).ToLowerInvariant())
                        .Replace("BACKGROUND", "dark")
                        .Replace("ANIMATION", "animated")
                        .Replace("EXTENSION", "gif"),
                    tiers = (node["tiers"] as ICollection ?? Array.Empty<object>())
                        .OfType<IDictionary>()
                        .Select(tier => tier["bits"] as int? ?? 0)
                        .ToList(),
                }))
            .ToList();

    private static List<object> ToBadges(object? badges) =>
        (badges as ICollection ?? Array.Empty<object>())
            .OfType<IDictionary>()
            .Select(badge => (object)new
            {
                set = (string)badge["setID"],
                version = (string)badge["version"],
                title = badge["title"] as string,
                url = badge["imageURL"] as string,
            })
            .ToList();

    /// <summary>
    /// Fetches the HLS master playlist of a channel.
    /// With the auth token of a Twitch Turbo account the stream comes without ads.
    /// </summary>
    public async Task<(PlaylistStatus Status, string? Playlist)> FetchMasterPlaylistAsync(
        string channel, string? authToken)
    {
        var token = await FetchPlaybackTokenAsync(channel, authToken);
        if (token is null) return (PlaylistStatus.Offline, null);

        var query = new Dictionary<string, string>
        {
            ["sig"] = (string)token["signature"],
            ["token"] = (string)token["value"],
            ["allow_source"] = "true",
            ["player_backend"] = "mediaplayer",
            ["playlist_include_framerate"] = "true",
            // HEVC/AV1 allowed: Twitch serves above-1080p (Enhanced Broadcasting) only in these codecs.
            // hls.js drops renditions this PC cannot decode, so H.264 remains the fallback.
            ["supported_codecs"] = "av1,h265,h264",
            ["p"] = _random.Next(1_000_000).ToString(),
        };
        var queryString = string.Join("&", query.Select(pair => $"{pair.Key}={Uri.EscapeDataString(pair.Value)}"));

        using var response = await _http.GetAsync($"{UsherUrl}/{channel}.m3u8?{queryString}");
        if (response.StatusCode == HttpStatusCode.NotFound) return (PlaylistStatus.Offline, null);
        if (response.StatusCode == HttpStatusCode.Forbidden) return (PlaylistStatus.Forbidden, null);
        if (!response.IsSuccessStatusCode) throw new HttpRequestException($"Twitch usher responded {(int)response.StatusCode}");

        return (PlaylistStatus.Available, await response.Content.ReadAsStringAsync());
    }

    private async Task<IDictionary?> FetchPlaybackTokenAsync(string channel, string? authToken)
    {
        var body = new { query = PlaybackTokenQuery, variables = new { login = channel } };
        if (authToken is not null && IsRejected(authToken)) authToken = null;

        IDictionary data;
        try
        {
            data = await GqlAsync(body, authToken);
        }
        catch (TwitchUnauthorizedException) when (authToken is not null)
        {
            // An expired login must not break playback — fall back to anonymous (with ads). Other errors are
            // Twitch hiccups the player retries: falling back would cost a Turbo user the ad-free stream.
            data = await GqlAsync(body);
        }

        // An unknown channel gets null; a reply without the field is a Twitch hiccup, not an offline channel
        if (!data.Contains(PlaybackTokenField)) throw new HttpRequestException("Twitch GQL returned no playback token");

        return data[PlaybackTokenField] as IDictionary;
    }

    private async Task<IDictionary> GqlAsync(object body, string? authToken = null)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, GqlUrl)
        {
            Content = new StringContent(_json.Serialize(body), Encoding.UTF8, "application/json"),
        };
        request.Headers.Add("Client-ID", ClientId);
        if (authToken is not null) request.Headers.TryAddWithoutValidation("Authorization", $"OAuth {authToken}");

        using var response = await _http.SendAsync(request);
        if (response.StatusCode == HttpStatusCode.Unauthorized)
        {
            if (authToken is not null) _rejectedAuthToken = authToken;
            throw new TwitchUnauthorizedException();
        }
        if (!response.IsSuccessStatusCode) throw new HttpRequestException($"Twitch GQL responded {(int)response.StatusCode}");

        var result = _json.Deserialize<Dictionary<string, object>>(await response.Content.ReadAsStringAsync());
        if (result.TryGetValue("errors", out var errors) && errors is ICollection { Count: > 0 } errorList)
        {
            var firstError = errorList.Cast<object>().First() as IDictionary;
            var path = firstError?["path"] is ICollection segments ? string.Join(".", segments.Cast<object>()) : null;
            throw new HttpRequestException($"Twitch GQL error: {firstError?["message"]}{(path is null ? "" : $" at {path}")}");
        }

        return (IDictionary)result["data"];
    }
}
