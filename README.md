# StreamDirector

A lightweight Twitch player for Windows that shows many streams at once — and swaps between them in an instant.

StreamDirector plays up to 14 Twitch channels in one window: one to four large **focus** streams with sound, the others as small muted **tiles** around them. A click or an arrow key swaps the focus without a gap. It needs far less than the same streams in browser tabs, brings its own chat, and fits any window, from a corner of your screen to an ultrawide or portrait monitor. It also makes a good [source for OBS](#using-it-with-obs) when you cover events or tournaments.

![StreamDirector demo: 14 WoW streams, switching the focus by click and arrow key, setting the volume](demo.avif)

> [!WARNING]
> **The app is not code-signed.** Windows SmartScreen may warn on first launch: click **More info** → **Run anyway**.

## Features

- **Multiview** — up to 14 streams, in a layout that fits your window (also portrait and ultrawide), one that fills it edge to edge, or a fixed one for OBS
- **Seamless focus switch** — the new focus becomes sharp within ~2 seconds, without picture or sound gaps
- **Efficient** — tiles play in 360p, only the focus in source quality; no heavy Twitch embeds
- **Per-channel volume** — streamers differ in loudness; each channel remembers its own volume
- **Twitch Turbo support** — log in once and all streams play without ads
- **Followed channels** — everything you follow on Twitch right in the list, live ones on top
- **Starts by itself** — a channel you switched on gets its tile when it goes live and gives the place back when it ends (in the fixed layout every slot stays); a Windows notification tells you, too
- **Never stuck on an ended stream** — when the stream in focus ends, the most recently used one takes its place; when it raids another channel, one click takes you along
- **Channel points** — optionally collects channel points, watch streaks and drops for the streams in focus
- **Chat with 7TV, BetterTTV and FrankerFaceZ** — its own lightweight chat window that follows the marked stream instantly: third-party emotes (also 7TV personal emotes), 7TV name paints and badges, cheermotes, shared chats, recent history, polls and predictions, an emote picker, replies and Tab completion
- **Tiny** — a single 2 MB `.exe`, no installation

## Download

Download `StreamDirector-<version>.exe` from the [latest release](https://github.com/stefanpoensgen/stream-director/releases/latest) and run it.

- Requires **Windows 10 or 11**. Everything else (the WebView2 browser engine and .NET Framework 4.8) is part of Windows and updated by Windows Update.

## Getting started

1. Open the channel list with **Menu** (bottom-left) or `S`; **Hide menu** closes it again.
2. Add channels: type the beginning of a name and pick a suggestion (or type the whole name and press **+**), or use **Import** to paste a whole list (one per line). Ready-made lists for upcoming events are in the [Discussions](https://github.com/stefanpoensgen/stream-director/discussions).
3. Switch channels on with the toggle next to their name. **LIVE** marks channels that are streaming right now; an offline one starts by itself as soon as it goes live.
4. Click a channel (in the sidebar or a tile) to put it in focus — the focus is the only stream with sound. Hover a live channel in the list to see its category, title, viewers and who it is live with (Twitch Stream Together).
5. The channels you follow on Twitch appear in the same list with a dimmed name — live ones on top. Click **Show followed channels** at the end of the list once and confirm on Twitch — StreamDirector asks only for permission to read your follows. Switch a followed channel on to add and start it, or click its name to add it and put it in focus.
6. Hide the list again with `S`, double click the focus (or press `F11`) for fullscreen, and open the chat with `C`.

StreamDirector remembers your channels, volumes and layout, and where its window was.

## Using it with OBS

1. Start StreamDirector, set up your channels and choose the **Fixed** layout: every slot stays in place, and the bottom-left corner stays free for a facecam. Keep the window open — a **minimized window cannot be captured**.
2. In OBS, add a source: **+** → **Window Capture**.
3. Window: **[StreamDirector.exe]: StreamDirector**.
4. Capture Method: **Windows 10 (1903 and up)**. Other methods may show a black picture.
5. Keep **Client Area** enabled (default) — the title bar is then not part of the stream.
6. Sound: enable **Capture Audio** in the Window Capture source. You get exactly the focus stream — no system sounds, Discord or other apps.
7. Click **Reset window to Full HD** at the bottom of the channel list: the window content is then exactly 1920×1080 and fills a 1080p canvas without scaling. That is also the size of the very first start.

Tips for a clean picture:

- Hide the sidebar (`S`) — it is part of the captured picture.
- Move the mouse away from the window: hovering the focus shows its name and volume slider, and these are captured too.
- `F11` switches to borderless fullscreen on the current monitor if you prefer that over a window.

## Controls

| Key       | Action                                    |
| --------- | ----------------------------------------- |
| `←` / `→` | Switch focus to the previous/next channel |
| `↑` / `↓` | Volume of the focus ±1 % (Shift: ±5 %)    |
| `M`       | Mute/unmute the focus                     |
| `F`       | Back to the previously focused channel    |
| `1` – `4` | How many streams share the focus          |
| `L`       | Switch layout: Fixed → Fit → Fill         |
| `R`       | Fill layout: side by side / stacked       |
| `S`       | Show/hide the sidebar                     |
| `C`       | Open the chat window                      |
| `F11`     | Fullscreen on/off                         |
| `Escape`  | Leave fullscreen, close the import dialog |

Buttons in the bottom-left corner: **Menu** / **Hide menu** (channel list), **Chat** (chat of the marked stream in its own window), **1** – **4** (how many streams share the focus, all of them audible), **Fixed** / **Fit** / **Fill** (layout), in Fill the split (side by side / stacked) and **Twitch login** / **Twitch logout**.

In the chat window: **☺** opens the emote picker, `Tab` completes emotes and names (`@` for names only), `↑` recalls sent messages, `Ctrl` + mouse wheel scales the text, a click on a name mentions it and **↩** on a message replies to it. Scrolling up pauses the chat.

A double click on the focus toggles fullscreen (in Fill it centers the cut-out instead).

Hovering the focus shows its name with the resolution actually on screen (e.g. `1080p60`) and its viewers, its volume slider and mute button.

Once the mouse has rested for 3 seconds, the pointer, the overlays of the focus and the corner with the logo and buttons fade out (in the fit layout the tile names too); moving the mouse brings them back.

**When a stream in focus ends**, the most recently used one that is still live takes its place. With one stream in focus, `F` goes back. If the streamer raids another channel, a hint offers to go along: **Watch …** puts the target in focus and adds it to your list.

**Volume** is set per channel and remembered: hover the focus for its slider and mute button, or press `↑`/`↓` and `M`. Muting keeps the volume; changing the volume unmutes.

## Layout

**Fit** (default) makes the most of your window: the focus gets the largest 16:9 picture the window allows, the tiles form a strip below or left of it, whichever leaves the focus bigger. On a portrait monitor that is a full-width focus with big tiles below it; with 2 or 3 streams in focus they stack on top of each other.

**Fill** covers the whole window with the streams in focus and cuts off what does not fit, e.g. two streams side by side at full height. You choose whether they sit side by side or on top of each other (`R`); a third stream shares the second half with the second one, four make two by two. Dragging a stream moves its cut-out (remembered per channel), so does the mouse wheel; a double click centers it again. To move a stream in focus to another slot, hold `Shift` while dragging it. The tiles and the buttons appear at the bottom edge while the mouse is over them.

**Fixed** keeps every slot in place, e.g. for capturing in OBS: an L shape — up to 7 tiles in the left column, the focus top-right, further tiles in the bottom row, logo and buttons bottom-left. The bottom-left corner stays free for a facecam. On a 1920×1080 window the focus is exactly 1680×945.

**Ultrawide** windows (wider than about 2.1:1, e.g. 3440×1440 in fullscreen) use the same layout in Fixed and Fit: the focus in the middle at full height, tiles alternating left and right of it, logo and buttons at the bottom of the left column.

With several streams in focus they sit in a row, a column or two by two, whichever shows them largest. The layout follows the window size (F11, sidebar, resizing); players keep running.

At most 14 channels can be switched on. One more switches off an offline one, or else the one you used longest ago.

## Twitch login and ads

**Twitch login** opens the Twitch login; the window closes by itself once you are logged in and all streams restart with your account. With a **Twitch Turbo** subscription they play without ads. Without a login everything works too, with the usual Twitch ads. **Twitch logout** removes the login again, and with it the connections for followed channels and channel points. When Twitch no longer accepts a login, the button says **Login expired** and the streams go on without it.

## Troubleshooting

| Problem                                   | Solution                                                                                                                                                                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No sound in OBS                           | Enable **Capture Audio** in the Window Capture source, and check that the focus is not at 0 % volume.                                                                                                                                              |
| Black picture in OBS                      | Set the capture method to **Windows 10 (1903 and up)** and make sure the window is not minimized.                                                                                                                                                  |
| A stream shows **OFFLINE**                | The channel is not streaming. In focus it stays when you put it there or nothing else is playing, and retries every 30 seconds; a tile disappears within a minute and comes back once the channel is live (in the Fixed layout it keeps its slot). |
| A tile shows **UNAVAILABLE**              | The channel is live but cannot be played (subscriber-only or geo-blocked).                                                                                                                                                                         |
| The app does not start                    | The WebView2 runtime is part of Windows 10/11; on very old systems install it from [Microsoft](https://developer.microsoft.com/microsoft-edge/webview2/).                                                                                          |
| Reset everything                          | Close the app and delete `%LOCALAPPDATA%\StreamDirector` (channels, volumes, login).                                                                                                                                                               |
| Channels gone after updating from ≤ 0.0.6 | Versions up to 0.0.6 were a different app technology; their channel list is not carried over. Use **Import** to add the channels again.                                                                                                            |
| Streams stopped working for everybody     | StreamDirector uses Twitch's unofficial web API (the same one [streamlink](https://github.com/streamlink/streamlink) uses). If Twitch changes it, playback can break until an update follows.                                                      |

## Development

StreamDirector is a small C# host (`host/`, .NET Framework 4.8 + WebView2) that shows a web frontend (`index.html`, `app.js`, `player.js`, `styles.css`). Building needs the [.NET SDK](https://dotnet.microsoft.com/download) 8 or newer, on Windows or in WSL/Linux; running needs Windows.

```bash
npm install && npm run check   # formatting check (prettier)
dotnet build host              # → host/bin/Debug/net48/StreamDirector.exe
host/bin/Debug/net48/StreamDirector.exe --dev   # with DevTools
```

Set `STREAMDIRECTOR_DATA_FOLDER` to run an instance with its own data (channels, logins, WebView2 profile) next to your real one — without it, a second start only brings the running window to the front.

The frontend files are embedded into the exe, so changes need a `dotnet build` and an app restart. In WSL, build into a Windows folder (`dotnet build host -o /mnt/c/…`) and start it from there — Windows may run a stale cached copy of an exe started from `\\wsl.localhost\…`.

### How it works

```
host/                    C# WebView2 host
  MainForm.cs            Main window, popups, fullscreen
  WindowPlacement.cs     Remembers where the windows were
  SingleInstance.cs      One app per data folder, a second start activates the first
  CrashRecovery.cs       Reloads a crashed page, reports a crashed browser process
  AppPaths.cs            The data folder (logins, WebView2 profile, window placement)
  AppRequestHandler.cs   Answers all requests to https://localhost/* in-process
  TwitchClient.cs        Twitch API client (live status, HLS playlists)
  TwitchSession.cs       Login state (WebView2 cookies), logout
  AuthWindow.cs          Twitch window for login / connecting the follows, closes itself when done
  ChatWindow.cs          Chat window (chat.html), remembers position, size and zoom
  ChannelPointsMiner.cs  Channel points, watch streaks and drops (own Twitch login)
  LiveNotifications.cs   Windows notifications for channels that went live
  FollowsConnection.cs   Followed channels: own Twitch app (device login) + official API
  AudioRenderer.cs       Plays the relayed player audio from StreamDirector.exe (WASAPI)
  EmbeddedFiles.cs       Single-file support (embedded frontend, WebView2 assemblies and loader)
  NativeMethods.cs       Win32 helpers (icon, dark title bar)
index.html, app.js       Frontend: state, layout, players, volume, hotkeys
channel-search.js        Suggestions while adding a channel
raids.js                 Hint to go along with a raid
hermes.js                Twitch's live events by topic (raids, polls, predictions, …)
player.js                HLS player per channel (360p tile / source focus)
audio-relay.js           Routes player audio via Web Audio to the host
audio-tap.js             AudioWorklet that hands out 10 ms PCM chunks
chat.html, chat.js       Chat window: channels, history, scrolling, sending, replies, Tab completion
chat-irc.js              Twitch IRC over WebSocket (parser, reconnecting connection)
chat-emotes.js           7TV / BetterTTV / FrankerFaceZ emotes, 7TV personal sets and live updates
chat-seventv.js          7TV EventAPI connection, name paints and badges
chat-message.js          Chat message model and rendering (emotes, badges, links, mentions)
chat-sync.js             Main window ↔ chat window messages (BroadcastChannel)
tokens.css               Design tokens shared by both windows
styles.css               Dark theme (OLED-friendly: true black, dim static chrome), CSS grid layout
chat.css                 Chat window styles
vendor/hls.light.mjs     Vendored hls.js
```

- **No web server:** WebView2 hands every request for `https://localhost` to the host, which serves the embedded frontend and a small API. The origin has to be `localhost` — Twitch's playlist servers reject other origins.
- **Playback:** [hls.js](https://github.com/video-dev/hls.js) plays the Twitch HLS streams directly. Quality switches use `hls.nextLevel`, which takes effect at the next 2-second segment while the current one keeps playing — that is why focus switches are seamless. Players stay 4 s behind the newest segment (hls.js would default to 18 s for Twitch's playlists), which puts the picture about 5–9 s behind the broadcast.
- **Audio:** WebView2 plays sound from its own helper processes, which OBS's "Capture Audio" does not see as part of the StreamDirector window. So the players' audio goes through Web Audio into an AudioWorklet (WebView2 stays silent), is sent to the host in 10 ms chunks and played by `StreamDirector.exe` itself. Measured cost: 10–20 ms more latency than WebView2's own output.
- **Single file:** frontend, licenses and the WebView2 assemblies are embedded resources. Only the native `WebView2Loader.dll` cannot run from memory; it is written once to `%LOCALAPPDATA%\StreamDirector\WebView2Loader\`.
- **Followed channels:** the website login cannot read follows (Twitch blocks them on its internal API, and the token lacks `user:read:follows`). StreamDirector therefore has its own public Twitch app and asks for exactly that permission via the device code flow; `FollowsConnection.cs` keeps the tokens DPAPI-encrypted in `%LOCALAPPDATA%\StreamDirector\follows.dat` and reads the follows from the official API (Helix: `channels/followed` for all follows, cached 10 min, `streams/followed` for the live ones). Logout also removes this connection.
- **Chat:** an own chat instead of Twitch's popout page — far lighter, fits the OLED theme and switches instantly, because every channel switched on stays joined in the background. An anonymous IRC connection reads, a second one with the website login sends (Twitch delivers your own messages to the reading connection, with emotes and badges). Emotes come from the public APIs of [7TV](https://7tv.app) (changes, name paints, badges and personal emotes of chatters arrive live via its EventAPI), [BetterTTV](https://betterttv.com) and [FrankerFaceZ](https://www.frankerfacez.com) (via BetterTTV's cache), recent history from [recent-messages](https://recent-messages.robotty.de) — these services see which channels the chat window is joined to. Polls and predictions are shown live; voting and spending channel points happens in Twitch's own chat, one click away (**Twitch ↗**).
- **State** (channels, volumes, layout) lives in the WebView2 profile's `localStorage`.

| Endpoint                          | Purpose                                                                |
| --------------------------------- | ---------------------------------------------------------------------- |
| `GET /api/live?channels=a,b`      | Which of the channels are streaming, with title, category and viewers  |
| `GET /api/search?q=…`             | Channels Twitch suggests for the beginning of a name                   |
| `GET /api/playlist/<name>.m3u8`   | HLS master playlist (with Turbo token if any)                          |
| `GET /api/auth`                   | `{ loggedIn, expired }` — expired: Twitch no longer accepts the login  |
| `POST /api/logout`                | Drop the Twitch session, the follows and the channel points connection |
| `GET /api/follows`                | `{ connected, channels }` — all follows, live                          |
| `POST /api/follows/connect`       | Start the Twitch device login for the follows                          |
| `GET /api/chat/badges/<name>`     | Twitch's global chat badges and the channel's own                      |
| `GET /api/chat/identity`          | `{ loggedIn, login, token }` — the chat sends over IRC with it         |
| `GET /api/chat/emotes`            | The logged-in user's own Twitch emotes, by owner                       |
| `GET /api/chat/cheermotes/<name>` | Global and channel cheermotes with tiers and colors                    |
| `GET /api/chat/channels?ids=a,b`  | Login and display name by user ID (shared chat sources)                |

### Dependencies

Deliberately minimal: one NuGet package (`Microsoft.Web.WebView2`) and `prettier` for formatting. `hls.js` is vendored (currently **1.6.15**) so it only changes when deliberately updated:

```bash
npm pack hls.js@<version> && tar xzf hls.js-<version>.tgz
cp package/dist/hls.light.mjs vendor/hls.light.mjs
cp package/LICENSE vendor/hls.js.LICENSE
sed -i '/^\/\/# sourceMappingURL=/d' vendor/hls.light.mjs
```

### Release

Push a version tag; a GitHub Action builds the exe and publishes the release. The app version comes from the tag:

```bash
git tag v1.2.3 && git push origin v1.2.3
```

## About

An experimental project, written entirely with [Claude Code](https://claude.ai/code). Licensed under the [MIT License](LICENSE).
