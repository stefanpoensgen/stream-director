// ═══════════════════════════════════════════════════════════════════
// StreamDirector — Multiview Twitch Dashboard
// ═══════════════════════════════════════════════════════════════════

import { createAudioRelay } from './audio-relay.js';
import { createChannelPoints } from './channel-points.js';
import { createChannelSearch } from './channel-search.js';
import { CHAT_SYNC_CHANNEL, CHAT_SYNC_TYPES } from './chat-sync.js';
import { createLiveNotifier } from './live-notifier.js';
import { createPlayer } from './player.js';
import { createRaidWatcher } from './raids.js';

// ─── Configuration ──────────────────────────────────────────────────
const STORAGE_KEY = 'stream-director';
const SAVE_DELAY_MS = 300; // collects quick changes (e.g. a volume drag) into one write
const DEFAULT_MAX_PLAYERS = 14;
// How many streams share the focus area (1 to 4)
const VIEW_SIZES = [1, 2, 3, 4];
// 'fixed' keeps the L shape (made for a 1920×1080 OBS scene), 'fit' fits the window,
// 'fill' covers the window with the focus streams (edges cut off) and shows the tiles on hover
const LAYOUT_MODES = ['fixed', 'fit', 'fill'];
const DEFAULT_LAYOUT_MODE = 'fit';
// Saved before there was a choice — whoever set up a scene around the L shape keeps it
const LAYOUT_MODE_WITHOUT_CHOICE = 'fixed';
// Layout modes as older versions saved them
const LEGACY_LAYOUT_MODES = { obs: 'fixed', viewer: 'fit' };
// Drag & drop payload: the dragged channel (own type, so dropped text or files are ignored)
const DRAG_TYPE = 'application/x-stream-director-channel';
const LIVE_CHECK_INTERVAL_MS = 60_000;
const LOGIN_CHECK_INTERVAL_MS = 60_000; // a login can expire while the app runs
const QUALITY_BADGE_INTERVAL_MS = 2000;
const RESOLUTION_REFRESH_MS = 1000;
const RESET_WINDOW_MESSAGE = 'reset-window-size';
const TOGGLE_FULLSCREEN_MESSAGE = 'toggle-fullscreen';
const LEAVE_FULLSCREEN_MESSAGE = 'leave-fullscreen';
// To the host: channels that went live, as JSON — from the host: the clicked channel to open
const NOTIFY_LIVE_MESSAGE_PREFIX = 'notify-live:';
const OPEN_CHANNEL_MESSAGE_PREFIX = 'open-channel:';
// Sources of the live notifications
const OWN_CHANNELS_SOURCE = 'own';
const FOLLOWED_SOURCE = 'followed';
// Content wider than this (e.g. 3440×1440 fullscreen) puts the tiles left and right of the focus
const WIDE_ASPECT_RATIO = 2.1;
const VIDEO_ASPECT_RATIO = 16 / 9;
const GRID_GAP_PX = 4;
// Fit layout: the tile strip is never narrower than the L shape's tiles
const FIT_TILE_MIN_WIDTH_PX = 240;
// Fit layout: focus pictures this close in size count as equal — then the bigger tiles win
const FOCUS_SIZE_TOLERANCE_PX = 1;
// Fill layout: the focus area halves side by side ('columns') or on top of each other ('rows')
const FILL_SPLITS = ['columns', 'rows'];
const DEFAULT_FILL_SPLIT = 'columns';
// Fill layout: the tile strip takes at most this share of the height (its tiles shrink for it)
const FILL_STRIP_MAX_HEIGHT_SHARE = 0.5;
// Fill layout: one mouse wheel step moves the cut-out by this much of its range
const CROP_STEP_PERCENT = 5;
const CENTERED_CROP_PERCENT = 50;
// Fill layout: a press on a focus stream becomes a drag of its cut-out after this much movement
const PAN_THRESHOLD_PX = 4;
const DEFAULT_VOLUME = 1;
// ↑/↓ move the volume by one percent, with Shift by this much
const VOLUME_COARSE_STEP_PERCENT = 5;
const VOLUME_OSD_DURATION_MS = 1200;
// The mark outline shows this long after the mark moved (and while the mouse is over the streams)
const MARK_FLASH_DURATION_MS = 1200;
// Corner buttons (and tile labels in the fit layout) hide after the mouse rested this long
const IDLE_HIDE_DELAY_MS = 3000;
const SPEAKER_ICON = '\u{1F50A}';
const MUTED_ICON = '\u{1F507}';
const TWITCH_LOGIN_URL = 'https://www.twitch.tv/login';
const CHAT_PAGE_URL = '/chat.html'; // the host shows it in its chat window
// Same rule as the host — one invalid name would make it reject every live check
const CHANNEL_NAME_PATTERN = /^[a-z0-9_]{1,25}$/;
const IS_DEV = new URL(location.href).searchParams.has('dev');

// ─── Application State ─────────────────────────────────────────────
const state = {
  channels: [], // { name, volume?, muted?, cropX?, cropY? } — persisted in localStorage
  liveSet: new Set(), // channels switched on — they play while they stream (see isPlaying)
  focus: null, // marked focus channel — volume keys, mute and chat act on it
  viewSize: 1, // one of VIEW_SIZES
  focusGroup: [], // channels in the focus area in slot order, at most viewSize — always contains `focus`
  lru: [], // LRU tracking — most recently used at end
  lastFocus: null, // previous focus for 'F' hotkey recall
  sidebarCollapsed: false, // sidebar visibility
  layoutMode: DEFAULT_LAYOUT_MODE, // one of LAYOUT_MODES
  fillSplit: DEFAULT_FILL_SPLIT, // one of FILL_SPLITS
  notifyLive: true, // Windows notification when a channel goes live
  mining: false, // channel points, streaks and drops for the streams in focus (see channel-points.js)
};

// ─── Player Registry ────────────────────────────────────────────────
// One audio relay for all players, created in init() (null outside the WebView2 host)
let audioRelay = null;

// Maps channel name → { container, player, hasEnded: its broadcast ended while it played, streamInfo, details, volumeOsd, volumeControl, qualityBadge: HTMLElement|null }
const players = new Map();

// Tracks which channels are actually streaming
const onlineSet = new Set();

// Channels the last live check found offline: switched on, they wait without a player until they stream
const offlineSet = new Set();

// Channel name → { displayName, title, game, viewers, liveWith } of streaming own channels (from the live check)
const liveStreams = new Map();

// ─── DOM Cache ──────────────────────────────────────────────────────
const dom = {};

function cacheDom() {
  dom.app = document.getElementById('app');
  dom.content = document.getElementById('content');
  dom.focusEmpty = document.getElementById('focus-empty');
  dom.viewSwitch = document.getElementById('view-switch');
  dom.channelList = document.getElementById('channel-list');
  dom.channelTooltip = document.getElementById('channel-tooltip');
  dom.sidebarToggle = document.getElementById('sidebar-toggle');
  dom.sidebarClose = document.getElementById('sidebar-close');
  dom.addChannelForm = document.getElementById('add-channel-form');
  dom.addChannelInput = document.getElementById('add-channel-input');
  dom.searchResults = document.getElementById('search-results');
  dom.raidHint = document.getElementById('raid-hint');
  dom.twitchLogin = document.getElementById('twitch-login');
  dom.twitchLogout = document.getElementById('twitch-logout');
  dom.branding = document.getElementById('branding');
  dom.layoutSwitch = document.getElementById('layout-switch');
  dom.splitSwitch = document.getElementById('split-switch');
  dom.chatBtn = document.getElementById('chat-btn');
  dom.importBtn = document.getElementById('import-btn');
  dom.notifyLiveBtn = document.getElementById('notify-live-btn');
  dom.pointsBtn = document.getElementById('points-btn');
  dom.pointsPanel = document.getElementById('points-panel');
  dom.resetWindow = document.getElementById('reset-window');
  dom.importOverlay = document.getElementById('import-overlay');
  dom.importTextarea = document.getElementById('import-textarea');
  dom.importConfirm = document.getElementById('import-confirm');
  dom.importCancel = document.getElementById('import-cancel');
}

// ═══════════════════════════════════════════════════════════════════
// Initialization
// ═══════════════════════════════════════════════════════════════════

function init() {
  cacheDom();
  audioRelay = createAudioRelay();
  raidWatcher = createRaidWatcher({ element: dom.raidHint, onJoin: joinRaid });

  restoreState();
  applySidebarState();
  syncViewSwitch();
  syncLayoutSwitch();
  syncSplitSwitch();
  syncNotifyButton();
  trackIdle();

  renderSidebar();
  syncPlayers();
  bindEvents();

  // Window resize, F11 and the sidebar change the content size — and maybe the layout kind
  new ResizeObserver(() => updateGridLayout()).observe(dom.content);

  checkAllLive();
  setInterval(checkAllLive, LIVE_CHECK_INTERVAL_MS);
  refreshLoginState();
  setInterval(refreshLoginState, LOGIN_CHECK_INTERVAL_MS);
  refreshFollowedLive();
  setInterval(refreshFollowedLive, LIVE_CHECK_INTERVAL_MS);

  setInterval(updatePlayerDetails, RESOLUTION_REFRESH_MS);
  if (IS_DEV) {
    setInterval(updateQualityBadges, QUALITY_BADGE_INTERVAL_MS);
  }
}

/** Ask the host which of `names` are streaming: Map name → stream details. Returns null on failure. */
async function fetchLiveStreams(names) {
  if (names.length === 0) return new Map();

  try {
    const response = await fetch(`/api/live?channels=${names.join(',')}`);
    if (!response.ok) return null;

    const streams = await response.json();

    return new Map(streams.map((stream) => [stream.login, stream]));
  } catch {
    return null;
  }
}

function markOnline(name, stream) {
  onlineSet.add(name);
  liveStreams.set(name, stream);
}

let liveCheckRunning = false;

/** Refresh the online state of all channels; keeps the previous state on failure. */
async function checkAllLive() {
  if (liveCheckRunning) return;
  liveCheckRunning = true;

  try {
    const names = state.channels.map((channel) => channel.name);
    const streams = await fetchLiveStreams(names);
    if (!streams) return;

    liveNotifier.update(
      OWN_CHANNELS_SOURCE,
      new Map(names.map((name) => [name, streams.get(name) ?? null])),
    );

    onlineSet.clear();
    liveStreams.clear();
    for (const [name, stream] of streams) {
      markOnline(name, stream);
    }
    updateOfflineChannels(names, streams);
    renderSidebar();
    publishChatState(); // display names for the chat header
    focusChanged();
  } finally {
    liveCheckRunning = false;
  }
}

/**
 * Tiles of offline channels give their place to the others and come back by themselves. The check
 * lags behind at both ends of a broadcast, so a stream that still arrives is never cut off.
 */
function updateOfflineChannels(checkedNames, streams) {
  const returning = checkedNames.filter(
    (name) => state.liveSet.has(name) && !isPlaying(name) && streams.has(name),
  );

  for (const name of checkedNames) {
    const isOffline = !streams.has(name) && !players.get(name)?.player.isReceiving();
    if (isOffline) offlineSet.add(name);
    else offlineSet.delete(name);
  }
  const hadFocus = state.focus !== null;
  returning.forEach(takeFreeFocusSlot);
  focusAnyLive(); // saved without a focus while everything was offline

  const playing = getPlayingChannels();
  const isInSync = playing.length === players.size && playing.every((name) => players.has(name));
  if (isInSync && hadFocus) return;

  syncPlayers();
  saveState();
}

// ═══════════════════════════════════════════════════════════════════
// Persistence (localStorage)
// ═══════════════════════════════════════════════════════════════════

let saveTimer = null;

function saveState() {
  if (saveTimer) return;
  saveTimer = setTimeout(writeState, SAVE_DELAY_MS);
}

function writeState() {
  clearTimeout(saveTimer);
  saveTimer = null;

  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        channels: state.channels,
        live: [...state.liveSet],
        focus: state.focus,
        viewSize: state.viewSize,
        focusGroup: state.focusGroup,
        lru: state.lru,
        lastFocus: state.lastFocus,
        sidebarCollapsed: state.sidebarCollapsed,
        layoutMode: state.layoutMode,
        fillSplit: state.fillSplit,
        notifyLive: state.notifyLive,
        mining: state.mining,
      }),
    );
  } catch {
    /* storage full or unavailable */
  }
}

function isValidChannelName(name) {
  return typeof name === 'string' && CHANNEL_NAME_PATTERN.test(name);
}

/** Saved channels are untrusted input: keep valid, unique names and in-range volumes only. */
function restoreChannels(saved) {
  if (!Array.isArray(saved)) return [];

  const seen = new Set();
  const channels = [];
  for (const entry of saved) {
    const name = entry?.name;
    if (!isValidChannelName(name) || seen.has(name)) continue;

    seen.add(name);
    const channel = { name };
    if (Number.isFinite(entry.volume)) channel.volume = Math.min(1, Math.max(0, entry.volume));
    if (entry.muted === true) channel.muted = true;
    for (const axis of ['cropX', 'cropY']) {
      if (Number.isFinite(entry[axis])) channel[axis] = clampPercent(entry[axis]);
    }
    channels.push(channel);
  }

  return channels;
}

function restoreState() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (!data) return;

    state.channels = restoreChannels(data.channels);

    const valid = new Set(state.channels.map((c) => c.name));
    const knownNames = (list) => (Array.isArray(list) ? list.filter((n) => valid.has(n)) : []);

    state.lru = knownNames(data.lru);
    state.liveSet = new Set(knownNames(data.live));
    state.focus = valid.has(data.focus) && state.liveSet.has(data.focus) ? data.focus : null;
    state.viewSize = VIEW_SIZES.includes(data.viewSize) ? data.viewSize : 1;
    state.focusGroup = restoreFocusGroup(knownNames(data.focusGroup));
    state.lastFocus = valid.has(data.lastFocus) ? data.lastFocus : null;
    state.sidebarCollapsed = data.sidebarCollapsed === true;
    const layoutMode = LEGACY_LAYOUT_MODES[data.layoutMode] ?? data.layoutMode;
    state.layoutMode = LAYOUT_MODES.includes(layoutMode) ? layoutMode : LAYOUT_MODE_WITHOUT_CHOICE;
    state.fillSplit = FILL_SPLITS.includes(data.fillSplit) ? data.fillSplit : DEFAULT_FILL_SPLIT;
    state.notifyLive = data.notifyLive !== false;
    state.mining = data.mining === true;

    // Trim live set to max
    while (state.liveSet.size > DEFAULT_MAX_PLAYERS) {
      const victim = findEvictionTarget();
      if (!victim) break;
      state.liveSet.delete(victim);
    }
  } catch {
    /* ignore corrupt data */
  }
}

/** Only live, unique channels, at most viewSize — and always the marked focus. */
function restoreFocusGroup(saved) {
  const group = [...new Set(saved)].filter((name) => state.liveSet.has(name));
  if (state.focus && !group.includes(state.focus)) group.unshift(state.focus);

  return state.focus ? group.slice(0, state.viewSize) : [];
}

// ═══════════════════════════════════════════════════════════════════
// LRU Management
// ═══════════════════════════════════════════════════════════════════

/** Move channel to the "most recently used" end of the LRU list. */
function touchLru(name) {
  const idx = state.lru.indexOf(name);
  if (idx !== -1) state.lru.splice(idx, 1);
  state.lru.push(name);
}

/** Find the least-recently-used live channel that isn't in focus — offline ones first. */
function findEvictionTarget() {
  // LRU from oldest → newest, then any live channel it does not know
  const evictable = [...new Set([...state.lru, ...state.liveSet])].filter(
    (name) => state.liveSet.has(name) && !state.focusGroup.includes(name),
  );

  const isOffline = (name) => !onlineSet.has(name) && !players.get(name)?.player.isReceiving();

  return evictable.find(isOffline) ?? evictable[0] ?? null;
}

// ═══════════════════════════════════════════════════════════════════
// Live Slot Management
// ═══════════════════════════════════════════════════════════════════

function addLive(name) {
  if (state.liveSet.has(name)) return;

  // Evict if at capacity
  while (state.liveSet.size >= DEFAULT_MAX_PLAYERS) {
    const victim = findEvictionTarget();
    if (!victim) break;
    removeLive(victim);
  }

  state.liveSet.add(name);
  offlineSet.delete(name); // it may have started since the last check
  touchLru(name);
}

function removeLive(name) {
  state.liveSet.delete(name);
  state.focusGroup = state.focusGroup.filter((n) => n !== name);
  // The mark moves to another focus stream, if there is one
  if (state.focus === name) state.focus = state.focusGroup[0] ?? null;
  // DOM cleanup is handled by syncPlayers in the correct order
}

/** A channel that starts goes into focus while there is a free slot (e.g. the first one). */
function takeFreeFocusSlot(name) {
  if (state.focusGroup.length >= state.viewSize) return;

  joinFocusGroup(name);
  state.focus ??= name;
  saveState();
}

/**
 * Auto-focus another live channel when the last focus stream was switched off or removed.
 * With only offline ones left the slot stays free for the first that streams (see takeFreeFocusSlot).
 */
function focusAnyLive() {
  const next = getPlayingChannels()[0];
  if (state.focus || !next) return;

  joinFocusGroup(next);
  state.focus = next;
}

function toggleLive(name) {
  if (state.liveSet.has(name)) {
    removeLive(name);
    focusAnyLive();
  } else {
    addLive(name);
    takeFreeFocusSlot(name);
  }
  syncPlayers();
  renderSidebar();
  saveState();
}

// ═══════════════════════════════════════════════════════════════════
// Focus Management
// ═══════════════════════════════════════════════════════════════════

function setFocus(name) {
  if (state.focus === name) return;

  // Auto-activate if not live
  if (!state.liveSet.has(name)) addLive(name);

  keepWhenEnded(name);
  joinFocusGroup(name);
  markFocus(name);

  syncPlayers();
  renderSidebar();
  saveState();
}

/** Moves the mark to `name`, a member of the focus group. */
function markFocus(name) {
  if (state.focus === name) return;

  // Remember previous focus for 'F' recall
  if (state.focus) state.lastFocus = state.focus;

  state.focus = name;
  touchLru(name);
}

/** An ended stream the user puts into focus stays there, e.g. to wait for it to come back. */
function keepWhenEnded(name) {
  if (players.has(name)) players.get(name).hasEnded = false;
}

/** Stream that ended in focus → the one that has its place now. */
const focusSuccessors = new Map();

/**
 * Streams in focus whose broadcast ended give their place to the most recently used ones that
 * still play. Runs whenever a stream ends or starts: there may be no other one at first.
 */
function replaceEndedFocus() {
  let hasChanged = false;
  for (const ended of state.focusGroup.filter((name) => players.get(name)?.hasEnded)) {
    const next = state.lru.findLast(
      (name) => !state.focusGroup.includes(name) && players.get(name)?.player.isReceiving(),
    );
    if (!next) break;

    state.focusGroup[state.focusGroup.indexOf(ended)] = next;
    for (const [source, successor] of focusSuccessors) {
      if (successor === ended) focusSuccessors.set(source, next);
    }
    focusSuccessors.set(ended, next);
    if (state.focus === ended) markFocus(next);
    else touchLru(next);
    hasChanged = true;
  }
  if (!hasChanged) return;

  syncPlayers();
  renderSidebar();
  saveState();
}

/** Puts `name` into the focus area — into a free slot, else in place of the marked stream. */
function joinFocusGroup(name) {
  const group = state.focusGroup;
  if (group.includes(name)) return;

  if (group.length < state.viewSize) {
    group.push(name);
    return;
  }

  group[group.indexOf(state.focus)] = name;
}

/**
 * Drag & drop: `source` takes the place of `target`. Between the focus area and the tiles
 * the two swap — the stream coming into focus is marked, as on a click. Two focus streams
 * swap their slots, a tile moves to the other tile's position.
 */
function moveStream(source, target) {
  if (source === target || !state.liveSet.has(source) || !state.liveSet.has(target)) return;

  const group = state.focusGroup;
  const sourceSlot = group.indexOf(source);
  const targetSlot = group.indexOf(target);

  if (sourceSlot === -1 && targetSlot === -1) {
    moveTile(source, target);
  } else {
    if (targetSlot !== -1) group[targetSlot] = source;
    if (sourceSlot !== -1) group[sourceSlot] = target;

    const entering = sourceSlot === -1 ? source : targetSlot === -1 ? target : null;
    if (entering) {
      keepWhenEnded(entering);
      markFocus(entering);
    }
  }

  syncPlayers();
  renderSidebar();
  saveState();
}

/** Tiles follow the channel order: `source` moves to the position of `target`. */
function moveTile(source, target) {
  const from = state.channels.findIndex((channel) => channel.name === source);
  const to = state.channels.findIndex((channel) => channel.name === target);

  const [moved] = state.channels.splice(from, 1);
  state.channels.splice(to, 0, moved);
}

/**
 * Switches between 1 to 4 focus streams. The marked focus stays, the most recently
 * used streams fill the other slots; streams that stay in focus keep their slot.
 */
function setViewSize(size) {
  if (size === state.viewSize) return;

  const byRecency = [...state.lru].reverse().filter(isPlaying);
  const membersByRecency = byRecency.filter((name) => state.focusGroup.includes(name));
  const wanted = [...new Set([state.focus, ...membersByRecency, ...byRecency])]
    .filter(Boolean)
    .slice(0, size);

  state.viewSize = size;
  state.focusGroup = [
    ...state.focusGroup.filter((name) => wanted.includes(name)),
    ...wanted.filter((name) => !state.focusGroup.includes(name)),
  ];

  syncPlayers();
  renderSidebar();
  syncViewSwitch();
  saveState();
  replaceEndedFocus(); // a stream that just left the focus may take over from an ended one
}

function syncViewSwitch() {
  for (const button of dom.viewSwitch.children) {
    button.classList.toggle('is-active', Number(button.dataset.viewSize) === state.viewSize);
  }
}

/**
 * Cycle focus through live tiles (direction: +1 or -1).
 * With several focus streams, the mark moves between them instead.
 */
function cycleFocus(direction) {
  const ordered = state.viewSize > 1 ? state.focusGroup : getPlayingChannels();
  if (ordered.length === 0) return;

  const idx = ordered.indexOf(state.focus);
  const next = idx === -1 ? 0 : mod(idx + direction, ordered.length);
  const name = ordered[next];
  if (!state.focusGroup.includes(name)) {
    setFocus(name);
    return;
  }

  // Only passing over: an ended stream may still be replaced
  markFocus(name);
  syncPlayers();
  renderSidebar();
  saveState();
}

/** Recall last focused channel. */
function recallFocus() {
  if (state.lastFocus && state.channels.some((c) => c.name === state.lastFocus)) {
    setFocus(state.lastFocus);
  }
}

// ═══════════════════════════════════════════════════════════════════
// Channel Management (add / remove)
// ═══════════════════════════════════════════════════════════════════

/** Add a new channel to the pool. Returns true on success. */
function addChannel(name) {
  const normalized = name.trim().toLowerCase().replace(/\s+/g, '');
  if (!isValidChannelName(normalized)) return false;
  if (state.channels.some((c) => c.name === normalized)) return false;

  state.channels.push({ name: normalized });
  fetchLiveStreams([normalized]).then((streams) => {
    const stream = streams?.get(normalized);
    if (stream) markOnline(normalized, stream);
    renderSidebar();
    focusChanged();
  });
  renderSidebar();
  saveState();
  return true;
}

/** Import channels from a newline/comma-separated string. Returns count added. */
function importChannels(text) {
  const names = text
    .split(/[\n,]+/)
    .map((s) => s.trim().toLowerCase().replace(/\s+/g, ''))
    .filter(isValidChannelName);

  const existing = new Set(state.channels.map((c) => c.name));
  let added = 0;
  for (const name of names) {
    if (!existing.has(name)) {
      state.channels.push({ name });
      existing.add(name);
      added++;
    }
  }

  if (added > 0) {
    renderSidebar();
    saveState();
    checkAllLive();
  }
  return added;
}

function showImportModal() {
  dom.importOverlay.classList.remove('hidden');
  dom.importTextarea.value = '';
  dom.importTextarea.focus();
}

function hideImportModal() {
  dom.importOverlay.classList.add('hidden');
}

// ═══════════════════════════════════════════════════════════════════
// Twitch Login (the host keeps the session; Turbo removes ads on all streams)
// ═══════════════════════════════════════════════════════════════════

let isLoggedIn = false;
let isLoginExpired = false;

/** Ask the host whether a Twitch login exists and show the matching buttons. */
async function refreshLoginState() {
  try {
    const response = await fetch('/api/auth');
    if (!response.ok) return;

    ({ loggedIn: isLoggedIn, expired: isLoginExpired } = await response.json());
  } catch {
    return;
  }

  syncLoginButtons();
  publishChatState();
}

/** Either login or logout is offered — both when the login expired. */
function syncLoginButtons() {
  dom.twitchLogin.classList.toggle('hidden', isLoggedIn);
  dom.twitchLogout.classList.toggle('hidden', !isLoggedIn && !isLoginExpired);

  dom.twitchLogin.classList.toggle('is-expired', isLoginExpired);
  dom.twitchLogin.textContent = isLoginExpired ? 'Login expired' : 'Twitch login';
  dom.twitchLogin.title = isLoginExpired
    ? 'Twitch no longer accepts your login, the streams play without it (with ads) — click to log in again'
    : 'Log in with your Twitch account';
}

// ═══════════════════════════════════════════════════════════════════
// Live notifications — shown by the host as Windows notifications
// ═══════════════════════════════════════════════════════════════════

const liveNotifier = createLiveNotifier(notifyLive);

function notifyLive(streams) {
  const host = window.chrome?.webview;
  if (!state.notifyLive || !host) return;

  const details = streams.map(({ login, displayName, title, game }) => ({
    login,
    displayName: displayName || login,
    title: title ?? '',
    game: game ?? '',
  }));
  host.postMessage(NOTIFY_LIVE_MESSAGE_PREFIX + JSON.stringify(details));
}

/** A clicked notification: the channel comes into focus, a followed one joins the own list first. */
function openChannel(login) {
  if (state.channels.some((channel) => channel.name === login)) setFocus(login);
  else addFollowed(login, { focus: true });
}

function toggleLiveNotifications() {
  state.notifyLive = !state.notifyLive;
  syncNotifyButton();
  saveState();
}

function syncNotifyButton() {
  dom.notifyLiveBtn.textContent = `Live notifications: ${state.notifyLive ? 'on' : 'off'}`;
}

// ═══════════════════════════════════════════════════════════════════
// Channel points
// ═══════════════════════════════════════════════════════════════════

let channelPoints = null; // the sidebar control, inside the host only

/** Streams in focus that are live, the marked one first — Twitch credits the first two. */
function watchedChannels() {
  const others = state.focusGroup.filter((name) => name !== state.focus);

  return [state.focus, ...others].filter((name) => name && onlineSet.has(name));
}

/** The streams in focus, or whether they are live, changed — for everything that follows them. */
function focusChanged() {
  channelPoints?.watchedChanged();
  raidWatcher.watch(watchedChannels().flatMap((name) => liveStreams.get(name)?.id ?? []));
}

// ═══════════════════════════════════════════════════════════════════
// Raids
// ═══════════════════════════════════════════════════════════════════

let raidWatcher = null; // created in init()

/** Follows a raid: the target takes the place of the raiding stream, or of the one that replaced it when it ended. */
function joinRaid(source, target) {
  if (!state.channels.some((channel) => channel.name === target) && !addChannel(target)) return;

  const group = state.focusGroup;
  const slot = group.indexOf(group.includes(source) ? source : focusSuccessors.get(source));
  if (slot === -1 || group.includes(target)) {
    setFocus(target);
    return;
  }

  addLive(target); // may switch off another channel, which replaces the group array
  state.focusGroup[slot] = target;
  keepWhenEnded(target);
  markFocus(target);

  syncPlayers();
  renderSidebar();
  saveState();
}

// ═══════════════════════════════════════════════════════════════════
// Followed & live — a separate Twitch connection with the follows
// permission (the website login cannot read follows)
// ═══════════════════════════════════════════════════════════════════

const CONNECT_POLL_INTERVAL_MS = 3000;
const CONNECT_POLL_DURATION_MS = 5 * 60_000;

/** All followed channels: { login, live } plus, when live, { displayName, title, game, viewers, liveWith }. Not persisted. */
let followedChannels = [];
let followedConnected = false;
/** Code to confirm on Twitch while connecting, else null. */
let followedPendingCode = null;
/** Why loading failed (host/Twitch message), null when the last load worked. */
let followedError = null;
let connectPollTimer = null;

async function refreshFollowedLive() {
  try {
    const response = await fetch('/api/follows');
    if (response.ok) {
      const result = await response.json();
      followedConnected = result.connected;
      followedChannels = result.channels ?? [];
      followedError = null;
      if (followedConnected) stopConnectPolling();
      updateFollowedNotifier();
    } else {
      followedError = (await response.text()) || `HTTP ${response.status}`;
    }
  } catch (error) {
    followedError = error.message;
  }
  renderSidebar();
}

function updateFollowedNotifier() {
  if (!followedConnected) {
    liveNotifier.reset(FOLLOWED_SOURCE);
    return;
  }

  liveNotifier.update(
    FOLLOWED_SOURCE,
    new Map(followedChannels.map((channel) => [channel.login, channel.live ? channel : null])),
  );
}

/** Starts Twitch's device login: the host opens the confirmation page in its own window. */
async function connectFollows() {
  try {
    const response = await fetch('/api/follows/connect', { method: 'POST' });
    if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);

    const { userCode, verificationUri } = await response.json();
    followedPendingCode = userCode;
    followedError = null;
    renderSidebar();
    window.open(verificationUri, '_blank');
    startConnectPolling();
  } catch (error) {
    followedError = error.message;
    renderSidebar();
  }
}

function startConnectPolling() {
  stopConnectPolling();
  const giveUpAt = Date.now() + CONNECT_POLL_DURATION_MS;

  connectPollTimer = setInterval(() => {
    if (Date.now() > giveUpAt) {
      stopConnectPolling();
      followedPendingCode = null;
      renderSidebar();
      return;
    }
    refreshFollowedLive();
  }, CONNECT_POLL_INTERVAL_MS);
}

function stopConnectPolling() {
  clearInterval(connectPollTimer);
  connectPollTimer = null;
}

function formatViewers(viewers) {
  return viewers >= 1000 ? `${(viewers / 1000).toFixed(1)}k` : String(viewers);
}

/** Takes a followed channel into the own list and starts it — in focus or as a tile. */
function addFollowed(login, { focus }) {
  if (!addChannel(login)) return;

  if (focus) setFocus(login);
  else toggleLive(login);
}

/** Followed channel that is not in the own list yet: same row, with a dimmed name. */
function createFollowedRow({ login, live }) {
  const li = document.createElement('li');
  li.className = 'channel-item is-followed';
  li.dataset.channel = login;

  // Live rows get the channel tooltip instead
  if (!live) li.title = 'Followed on Twitch';

  const toggle = document.createElement('label');
  toggle.className = 'live-toggle';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.addEventListener('change', () => addFollowed(login, { focus: false }));
  const track = document.createElement('span');
  track.className = 'toggle-track';
  const thumb = document.createElement('span');
  thumb.className = 'toggle-thumb';
  toggle.append(checkbox, track, thumb);

  const nameBtn = document.createElement('button');
  nameBtn.className = 'channel-name';
  nameBtn.textContent = login;
  nameBtn.addEventListener('click', () => addFollowed(login, { focus: true }));

  li.append(toggle, getListAvatar(login), nameBtn);
  if (live) {
    const liveBadge = document.createElement('span');
    liveBadge.className = 'live-badge';
    liveBadge.textContent = 'LIVE';
    li.append(liveBadge);
  }

  return li;
}

function createErrorLine(message) {
  const line = document.createElement('span');
  line.className = 'followed-error';
  line.textContent = message;

  return line;
}

/** Last row of the list: connect the follows, the code to confirm, or why loading failed. */
function createFollowedStatusRow() {
  const li = document.createElement('li');
  li.className = 'followed-status';

  if (followedConnected) {
    if (!followedError) return null;

    li.textContent = "Couldn't load followed channels";
    li.append(createErrorLine(followedError));
    return li;
  }

  if (followedPendingCode) {
    li.textContent = `Confirm on Twitch (code ${followedPendingCode})…`;
    return li;
  }

  const connectBtn = document.createElement('button');
  connectBtn.className = 'followed-connect';
  connectBtn.textContent = 'Show followed channels';
  connectBtn.addEventListener('click', connectFollows);
  li.append(connectBtn);
  if (followedError) li.append(createErrorLine(followedError));

  return li;
}

function logIn() {
  window.open(TWITCH_LOGIN_URL, '_blank');
}

/** Drops every Twitch connection — session, follows and channel points — and restarts the streams anonymously. */
async function logOut() {
  const response = await fetch('/api/logout', { method: 'POST' });
  if (!response.ok) return;

  state.mining = false;
  writeState(); // the reload would drop a delayed save
  location.reload();
}

const chatSync = new BroadcastChannel(CHAT_SYNC_CHANNEL);
let lastChatState = null;

/** Open the chat window, or bring the open one to the front. */
function openChat() {
  window.open(CHAT_PAGE_URL, 'sd-chat');
}

/**
 * The chat window shows the marked stream and keeps every stream with a player joined.
 * It follows over a BroadcastChannel — without being focused, the hotkeys stay with the app.
 */
function publishChatState({ force = false } = {}) {
  const chatState = {
    type: CHAT_SYNC_TYPES.state,
    focus: state.focus,
    channels: getOrderedLiveChannels().map((login) => ({
      login,
      displayName: findLiveStream(login)?.displayName ?? null,
    })),
    loggedIn: isLoggedIn,
  };
  const serialized = JSON.stringify(chatState);
  if (!force && serialized === lastChatState) return;

  lastChatState = serialized;
  chatSync.postMessage(chatState);
}

/** Remove a channel from the pool and clean up any live/focus state. */
function removeChannel(name) {
  const idx = state.channels.findIndex((c) => c.name === name);
  if (idx === -1) return;

  // Clean up if this channel is live or focused
  if (state.liveSet.has(name)) removeLive(name);
  offlineSet.delete(name);
  if (state.lastFocus === name) state.lastFocus = null;
  state.lru = state.lru.filter((n) => n !== name);

  state.channels.splice(idx, 1);
  const li = sidebarItems.get(name);
  if (li) {
    li.remove();
    sidebarItems.delete(name);
  }

  focusAnyLive();

  syncPlayers();
  renderSidebar();
  saveState();
}

// ═══════════════════════════════════════════════════════════════════
// Volume (per channel, remembered — streamers differ in loudness)
// ═══════════════════════════════════════════════════════════════════

function getChannelVolume(name) {
  return state.channels.find((c) => c.name === name)?.volume ?? DEFAULT_VOLUME;
}

function isChannelMuted(name) {
  return state.channels.find((c) => c.name === name)?.muted === true;
}

/** What the player plays: the set volume, or silence while muted (the volume is kept for unmuting). */
function getAudibleVolume(name) {
  return isChannelMuted(name) ? 0 : getChannelVolume(name);
}

function setChannelVolume(name, volume) {
  const channel = state.channels.find((c) => c.name === name);
  if (!channel) return;

  // Snap to whole percent — no float drift from repeated ↑/↓
  const percent = Math.round(volume * 100);
  channel.volume = clampPercent(percent) / 100;
  channel.muted = false; // changing the volume unmutes, as in Windows or YouTube

  applyChannelAudio(name);

  // Only the controls — a full renderSidebar() re-appends rows and breaks an ongoing drag
  syncVolumeControls(name);
  saveState();
}

function toggleMute(name) {
  const channel = state.channels.find((c) => c.name === name);
  if (!channel) return;

  channel.muted = !channel.muted;
  applyChannelAudio(name);
  syncVolumeControls(name);
  saveState();
}

function toggleFocusMute() {
  if (state.focus) toggleMute(state.focus);
}

/** Hands the audible volume to the player and shows it briefly on the focus. */
function applyChannelAudio(name) {
  const entry = players.get(name);
  if (!entry) return;

  entry.player.setVolume(getAudibleVolume(name));
  if (name === state.focus) showVolumeOsd(entry, formatVolume(name));
}

/** Adjust the focused channel's volume (direction: +1 or -1) by one percent, or by the coarse step. */
function stepFocusVolume(direction, coarse) {
  if (!state.focus) return;

  const stepPercent = coarse ? VOLUME_COARSE_STEP_PERCENT : 1;
  setChannelVolume(state.focus, getChannelVolume(state.focus) + (direction * stepPercent) / 100);
}

/** Range input 0–100 % bound to a channel's volume (focus overlay). */
function createVolumeSlider(name) {
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.className = 'volume-control-slider';
  slider.min = '0';
  slider.max = '100';
  slider.step = '1';
  slider.addEventListener('input', () => setChannelVolume(name, slider.value / 100));

  // Hand the keyboard back to the hotkeys (←/→ would otherwise move the slider)
  slider.addEventListener('change', () => slider.blur());

  return slider;
}

/** Update the focus overlay showing a channel's volume. */
function syncVolumeControls(name) {
  const percent = String(Math.round(getChannelVolume(name) * 100));
  const muted = isChannelMuted(name);
  const label = formatVolume(name);

  const overlay = players.get(name)?.volumeControl;
  if (overlay) {
    overlay.slider.value = percent;
    overlay.slider.classList.toggle('is-muted', muted);
    overlay.label.textContent = label;
    overlay.muteButton.textContent = muted ? MUTED_ICON : SPEAKER_ICON;
    overlay.muteButton.title = muted ? 'Unmute (M)' : 'Mute (M)';
  }
}

function formatVolume(name) {
  if (isChannelMuted(name)) return `${MUTED_ICON} muted`;

  const percent = Math.round(getChannelVolume(name) * 100);

  return `${percent === 0 ? MUTED_ICON : SPEAKER_ICON} ${percent} %`;
}

function showVolumeOsd(entry, text) {
  const osd = entry.volumeOsd;
  osd.textContent = text;
  osd.classList.add('is-visible');

  clearTimeout(osd._hideTimer);
  osd._hideTimer = setTimeout(() => osd.classList.remove('is-visible'), VOLUME_OSD_DURATION_MS);
}

// ═══════════════════════════════════════════════════════════════════
// Cut-out (fill layout) — per channel, remembered: overlays and HUDs sit at different edges
// ═══════════════════════════════════════════════════════════════════

/**
 * Dragging a focus stream moves its cut-out (Shift + drag still moves the stream to another
 * slot), so does the mouse wheel; a double click centers it again.
 */
function enableCropPanning(container, name) {
  applyCrop(container, name);

  // The click ending a drag must not mark the stream
  let didPan = false;

  container.addEventListener('pointerdown', (event) => {
    didPan = false;
    const isPanStart =
      isCropped(container) &&
      event.button === 0 &&
      !event.shiftKey &&
      !event.target.closest('.volume-control');
    if (!isPanStart) return;

    const channel = state.channels.find((c) => c.name === name);
    if (!channel) return;

    const overflow = cutOverflow(container);
    const start = {
      x: event.clientX,
      y: event.clientY,
      cropX: channel.cropX ?? CENTERED_CROP_PERCENT,
      cropY: channel.cropY ?? CENTERED_CROP_PERCENT,
    };

    container.draggable = false;
    container.setPointerCapture(event.pointerId);
    container.classList.add('is-panning');

    const pan = (moveEvent) => {
      const dx = moveEvent.clientX - start.x;
      const dy = moveEvent.clientY - start.y;
      if (!didPan && Math.hypot(dx, dy) < PAN_THRESHOLD_PX) return;

      // The picture follows the mouse: dragging right shows more of its left side
      didPan = true;
      const crop = {};
      if (overflow.x > 0) crop.cropX = clampPercent(start.cropX - (dx / overflow.x) * 100);
      if (overflow.y > 0) crop.cropY = clampPercent(start.cropY - (dy / overflow.y) * 100);
      setCrop(name, container, crop);
    };
    const end = () => {
      container.removeEventListener('pointermove', pan);
      container.removeEventListener('pointerup', end);
      container.removeEventListener('pointercancel', end);
      container.draggable = true;
      container.classList.remove('is-panning');
    };

    container.addEventListener('pointermove', pan);
    container.addEventListener('pointerup', end);
    container.addEventListener('pointercancel', end);
  });
  container.addEventListener(
    'click',
    (event) => {
      if (didPan) event.stopImmediatePropagation();
    },
    { capture: true },
  );

  container.addEventListener('wheel', (event) => {
    if (!isCropped(container)) return;

    const delta = event.deltaY || event.deltaX;
    if (delta === 0) return;

    panCrop(name, container, Math.sign(delta) * CROP_STEP_PERCENT);
  });
  container.addEventListener('dblclick', () => {
    if (!isCropped(container)) return;

    setCrop(name, container, { cropX: CENTERED_CROP_PERCENT, cropY: CENTERED_CROP_PERCENT });
  });
}

function isCropped(container) {
  return state.layoutMode === 'fill' && container.classList.contains('is-focus');
}

/** How many pixels of the covering picture are cut off, sideways and up/down (one is 0). */
function cutOverflow(container) {
  const video = container.querySelector('video');
  const hasSize = video?.videoWidth > 0;
  const videoWidth = hasSize ? video.videoWidth : VIDEO_ASPECT_RATIO;
  const videoHeight = hasSize ? video.videoHeight : 1;
  const { clientWidth: width, clientHeight: height } = container;
  const scale = Math.max(width / videoWidth, height / videoHeight);

  return {
    x: Math.max(0, videoWidth * scale - width),
    y: Math.max(0, videoHeight * scale - height),
  };
}

/** Moves the cut-out along the axis the picture is cut on: sideways in a narrow slot, else up/down. */
function panCrop(name, container, stepPercent) {
  const channel = state.channels.find((c) => c.name === name);
  if (!channel) return;

  const overflow = cutOverflow(container);
  const axis = overflow.x > overflow.y ? 'cropX' : 'cropY';

  setCrop(name, container, {
    [axis]: clampPercent((channel[axis] ?? CENTERED_CROP_PERCENT) + stepPercent),
  });
}

function setCrop(name, container, crop) {
  const channel = state.channels.find((c) => c.name === name);
  if (!channel) return;

  Object.assign(channel, crop);
  applyCrop(container, name);
  saveState();
}

/** object-position of the cut picture (see styles.css): 0 % shows the left/top edge, 100 % the right/bottom one. */
function applyCrop(container, name) {
  const channel = state.channels.find((c) => c.name === name);
  container.style.setProperty('--crop-x', `${channel?.cropX ?? CENTERED_CROP_PERCENT}%`);
  container.style.setProperty('--crop-y', `${channel?.cropY ?? CENTERED_CROP_PERCENT}%`);
}

// ═══════════════════════════════════════════════════════════════════
// Sidebar Collapse
// ═══════════════════════════════════════════════════════════════════

function toggleSidebar() {
  state.sidebarCollapsed = !state.sidebarCollapsed;
  applySidebarState();
  saveState();
}

function applySidebarState() {
  const isOpen = !state.sidebarCollapsed;
  dom.app.classList.toggle('sidebar-collapsed', !isOpen);

  // The button says what it does next — "Menu" alone did not tell that it also closes the menu
  dom.sidebarToggle.textContent = isOpen ? 'Hide menu' : 'Menu';
  dom.sidebarToggle.title = isOpen ? 'Hide the channel list (S)' : 'Show the channel list (S)';
  dom.sidebarToggle.classList.toggle('is-active', isOpen);
}

// ═══════════════════════════════════════════════════════════════════
// Layout Mode
// ═══════════════════════════════════════════════════════════════════

function setLayoutMode(mode) {
  if (mode === state.layoutMode) return;

  state.layoutMode = mode;
  syncLayoutSwitch();
  syncPlayers(); // offline tiles only have a place in the fixed layout
  saveState();
}

/** Next mode in switch order: Fixed → Fit → Fill → Fixed. */
function cycleLayoutMode() {
  const next = LAYOUT_MODES[(LAYOUT_MODES.indexOf(state.layoutMode) + 1) % LAYOUT_MODES.length];
  setLayoutMode(next);
}

function syncLayoutSwitch() {
  for (const button of dom.layoutSwitch.children) {
    button.classList.toggle('is-active', button.dataset.layoutMode === state.layoutMode);
  }
  dom.app.classList.toggle('layout-fit', state.layoutMode === 'fit');
  dom.app.classList.toggle('layout-fill', state.layoutMode === 'fill');
}

function setFillSplit(split) {
  if (split === state.fillSplit) return;

  state.fillSplit = split;
  syncSplitSwitch();
  updateGridLayout();
  saveState();
}

function syncSplitSwitch() {
  for (const button of dom.splitSwitch.children) {
    button.classList.toggle('is-active', button.dataset.fillSplit === state.fillSplit);
  }
}

// ═══════════════════════════════════════════════════════════════════
// Idle Hiding
// ═══════════════════════════════════════════════════════════════════

let idleTimer = null;

/** Marks the app idle once the mouse has rested — static chrome fades, see styles.css. */
function trackIdle() {
  const restartIdleTimer = () => {
    dom.app.classList.remove('is-idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => dom.app.classList.add('is-idle'), IDLE_HIDE_DELAY_MS);
  };

  window.addEventListener('mousemove', restartIdleTimer);
  restartIdleTimer();
}

// ═══════════════════════════════════════════════════════════════════
// Player Lifecycle
// ═══════════════════════════════════════════════════════════════════

/**
 * Update CSS Grid layout. Wide content (see WIDE_ASPECT_RATIO) uses layoutWide(), the fit
 * layout layoutFit(); everything else the fixed L shape (made for 1920×1080 OBS capture):
 *
 * - Left column:  240px wide, full height, tiles stacked vertically
 * - Focus:        remaining width × 945px (16:9), top-right area
 * - Bottom row:   135px height, tiles from col 2 onward
 * - Bottom-left:  (col 1, last row) kept empty for facecam overlay
 *
 * Content area = 1920 − sidebar. With sidebar collapsed the grid
 * stretches; the left column stays 240px, focus fills the rest.
 */
function updateGridLayout() {
  const focusNames = state.focusGroup.filter((name) => players.has(name));
  const tileNames = getPlayingChannels().filter((name) => !state.focusGroup.includes(name));

  // Reset inline grid placement on all players
  for (const [, entry] of players) {
    const s = entry.container.style;
    s.gridRow = '';
    s.gridColumn = '';
    s.order = '';
    s.width = '';
    s.height = '';
    s.justifySelf = '';
    s.alignSelf = '';
    s.left = '';
    s.top = '';
  }

  dom.content.style.gridAutoRows = '';

  placeGrid(focusNames, tileNames);
  splitFocusArea(focusNames);
}

/** Grid placement of the focus area (shared by all focus streams), the tiles and the branding. */
function placeGrid(focusNames, tileNames) {
  const n = tileNames.length;
  const hasFocus = focusNames.length > 0;

  // ── Branding always in bottom-left (last row, col 1) ──
  // All branches below must set brandingRow before the end.

  // No players at all
  if (!hasFocus && n === 0) {
    dom.content.style.gridTemplateColumns = '240px 1fr';
    dom.content.style.gridTemplateRows = '1fr 135px';
    dom.branding.style.gridRow = '2';
    dom.branding.style.gridColumn = '1';
    return;
  }

  // Tiles only (no focus) → simple balanced grid
  if (!hasFocus) {
    const cols = Math.min(n, 5);
    dom.content.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    dom.content.style.gridTemplateRows = '1fr 135px';
    dom.content.style.gridAutoRows = '';
    dom.branding.style.gridRow = '2';
    dom.branding.style.gridColumn = '1';
    return;
  }

  // Before the wide check: Fill covers ultrawide windows too
  if (state.layoutMode === 'fill') {
    layoutFill(focusNames, tileNames);
    return;
  }

  if (isWideLayout()) {
    layoutWide(focusNames, tileNames);
    return;
  }

  // Focus only (no tiles)
  if (n === 0) {
    dom.content.style.gridTemplateColumns = '240px 1fr';
    dom.content.style.gridTemplateRows = '1fr 135px';
    placeFocusArea(focusNames, '1 / -1', '1');
    dom.branding.style.gridRow = '2';
    dom.branding.style.gridColumn = '1';
    return;
  }

  if (state.layoutMode === 'fit') {
    layoutFit(focusNames, tileNames);
    return;
  }

  // ── Focus + tiles → L-shape layout ──
  // Tiles alternate left/bottom until left has 7, then all to bottom.
  // Left rows are 1fr (stretch to fill), bottom row fixed 135px.

  const leftCount = Math.min(Math.ceil(n / 2), 7);
  const bottomCount = n - leftCount;

  // Right columns: at least 6 so bottom tiles stay close to 16:9 at 135px
  const rightCols = bottomCount > 0 ? Math.max(bottomCount, 6) : 1;

  dom.content.style.gridTemplateColumns = `240px repeat(${rightCols}, 1fr)`;

  // 8 equal rows: 7 for left tiles/focus, 1 for bottom tiles/branding.
  // All tiles get the same height (~131px at 1080p).
  const TOTAL_ROWS = 8;

  dom.content.style.gridTemplateRows = `repeat(${TOTAL_ROWS}, 1fr)`;

  // Focus spans all right columns, all left rows
  placeFocusArea(focusNames, '2 / -1', `1 / ${TOTAL_ROWS}`);

  let idx = 0;

  // Left column tiles — col 1, one per row
  for (let i = 0; i < leftCount; i++) {
    const entry = players.get(tileNames[idx++]);
    if (entry) {
      entry.container.style.gridColumn = '1';
      entry.container.style.gridRow = `${i + 1}`;
    }
  }

  // Bottom row tiles — 135px tall, col 2+
  const bottomRow = TOTAL_ROWS;
  for (let i = 0; i < bottomCount; i++) {
    const entry = players.get(tileNames[idx++]);
    if (entry) {
      entry.container.style.gridRow = `${bottomRow}`;
      entry.container.style.gridColumn = `${i + 2}`;
    }
  }

  // Branding in bottom-left
  dom.branding.style.gridRow = `${bottomRow}`;
  dom.branding.style.gridColumn = '1';
}

function isWideLayout() {
  const { clientWidth, clientHeight } = dom.content;

  return clientHeight > 0 && clientWidth / clientHeight >= WIDE_ASPECT_RATIO;
}

/**
 * Wide screens: focus centered at full height in 16:9, tiles alternating left and
 * right in one column each, branding at the bottom of the left column.
 */
function layoutWide(focusNames, tileNames) {
  const { clientWidth: width, clientHeight: height } = dom.content;
  const focusWidth = Math.min(width - 2 * GRID_GAP_PX, Math.round(height * VIDEO_ASPECT_RATIO));
  const sideWidth = Math.max(0, (width - focusWidth - 2 * GRID_GAP_PX) / 2);

  const leftTiles = Math.ceil(tileNames.length / 2);
  const rightTiles = Math.floor(tileNames.length / 2);

  // As many rows as 16:9 tiles of the side width fit; more only when the tiles need them
  const fittingRows = Math.max(
    1,
    Math.floor(height / (sideWidth / VIDEO_ASPECT_RATIO + GRID_GAP_PX)),
  );
  const rows = Math.max(fittingRows, leftTiles + 1, rightTiles);

  dom.content.style.gridTemplateColumns = `minmax(0, 1fr) ${focusWidth}px minmax(0, 1fr)`;
  dom.content.style.gridTemplateRows = `repeat(${rows}, 1fr)`;

  placeFocusArea(focusNames, '2', '1 / -1');

  tileNames.forEach((name, index) => {
    const style = players.get(name)?.container.style;
    if (!style) return;

    style.gridColumn = index % 2 === 0 ? '1' : '3';
    style.gridRow = String(Math.floor(index / 2) + 1);
  });

  dom.branding.style.gridColumn = '1';
  dom.branding.style.gridRow = String(rows);
}

/**
 * Fit layout: the focus gets the largest 16:9 picture the window allows; the tiles and the
 * branding (their last cell, bottom-left) form a strip below or left of it — whichever leaves
 * the focus bigger. On a portrait window that is a strip of big tiles below a full-width focus.
 */
function layoutFit(focusNames, tileNames) {
  const { clientWidth: width, clientHeight: height } = dom.content;
  const strip = chooseFitStrip(width, height, tileNames.length + 1, focusNames.length);
  const { columns, rows } = strip;

  if (strip.side === 'bottom') {
    dom.content.style.gridTemplateColumns = `repeat(${columns}, 1fr)`;
    dom.content.style.gridTemplateRows = `1fr repeat(${rows}, ${strip.tileHeight}px)`;
    placeFocusArea(focusNames, '1 / -1', '1');
  } else {
    dom.content.style.gridTemplateColumns = `repeat(${columns}, ${strip.tileWidth}px) 1fr`;
    dom.content.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
    placeFocusArea(focusNames, `${columns + 1}`, '1 / -1');
  }

  // Strip cells in reading order, the bottom-left one kept for the branding
  const firstRow = strip.side === 'bottom' ? 2 : 1;
  const brandingRow = firstRow + rows - 1;
  const cells = [];
  for (let row = firstRow; row <= brandingRow; row++) {
    for (let column = 1; column <= columns; column++) {
      if (row === brandingRow && column === 1) continue;
      cells.push({ row, column });
    }
  }

  tileNames.forEach((name, index) => {
    const style = players.get(name)?.container.style;
    if (!style) return;

    style.gridRow = String(cells[index].row);
    style.gridColumn = String(cells[index].column);
  });

  dom.branding.style.gridRow = String(brandingRow);
  dom.branding.style.gridColumn = '1';
}

/**
 * Where the tile strip goes and how its `cellCount` 16:9 cells are arranged: below the focus
 * (full-width rows) or left of it (full-height columns), tiles never narrower than
 * FIT_TILE_MIN_WIDTH_PX. The arrangement whose remaining area shows the `focusCount` focus
 * streams widest wins; among equal ones the biggest tiles (a portrait window has height to
 * spare below the focus).
 */
function chooseFitStrip(width, height, cellCount, focusCount) {
  const candidates = [];
  const fitting = (extent, cellExtent) =>
    Math.max(1, Math.floor((extent + GRID_GAP_PX) / (cellExtent + GRID_GAP_PX)));
  const pictureWidth = (areaWidth, areaHeight) =>
    focusPictureWidth(areaWidth, areaHeight, chooseFocusSplit(areaWidth, areaHeight, focusCount));

  const maxColumns = fitting(width, FIT_TILE_MIN_WIDTH_PX);
  for (let columns = 1; columns <= maxColumns; columns++) {
    const tileWidth = Math.floor((width - (columns - 1) * GRID_GAP_PX) / columns);
    const tileHeight = Math.floor(tileWidth / VIDEO_ASPECT_RATIO);
    const rows = Math.ceil(cellCount / columns);
    const focusHeight = height - rows * (tileHeight + GRID_GAP_PX);
    const focusWidth = pictureWidth(width, focusHeight);
    candidates.push({ side: 'bottom', columns, rows, tileWidth, tileHeight, focusWidth });
  }

  const maxRows = fitting(height, FIT_TILE_MIN_WIDTH_PX / VIDEO_ASPECT_RATIO);
  for (let rows = 1; rows <= maxRows; rows++) {
    const tileHeight = Math.floor((height - (rows - 1) * GRID_GAP_PX) / rows);
    const tileWidth = Math.floor(tileHeight * VIDEO_ASPECT_RATIO);
    const columns = Math.ceil(cellCount / rows);
    const focusWidth = pictureWidth(width - columns * (tileWidth + GRID_GAP_PX), height);
    candidates.push({ side: 'left', columns, rows, tileWidth, tileHeight, focusWidth });
  }

  const widestFocus = Math.max(...candidates.map((candidate) => candidate.focusWidth));

  return candidates
    .filter((candidate) => candidate.focusWidth >= widestFocus - FOCUS_SIZE_TOLERANCE_PX)
    .reduce((best, candidate) => (candidate.tileWidth > best.tileWidth ? candidate : best));
}

/**
 * Fill layout: the focus streams cover the whole area (cut to fit, see splitFocusArea); the
 * branding (bottom-left, never smaller than in the other layouts — it holds the buttons) and
 * the tiles right of it lie in a strip of rows over its bottom edge — hidden until the mouse is
 * over it (see styles.css), so the strip takes nothing from the focus.
 */
function layoutFill(focusNames, tileNames) {
  const { clientWidth: width, clientHeight: height } = dom.content;
  const tilesWidth = width - FIT_TILE_MIN_WIDTH_PX - GRID_GAP_PX;
  const { columns, rows, tileWidth, tileHeight } = chooseFillStrip(
    tilesWidth,
    height,
    tileNames.length,
  );
  const brandingHeight = FIT_TILE_MIN_WIDTH_PX / VIDEO_ASPECT_RATIO;
  const rowHeight = Math.max(
    tileHeight,
    Math.ceil((brandingHeight - (rows - 1) * GRID_GAP_PX) / rows),
  );

  dom.content.style.gridTemplateColumns = `${FIT_TILE_MIN_WIDTH_PX}px repeat(${columns}, ${tileWidth}px) 1fr`;
  dom.content.style.gridTemplateRows = `1fr repeat(${rows}, ${rowHeight}px)`;
  placeFocusArea(focusNames, '1 / -1', '1 / -1');

  tileNames.forEach((name, index) => {
    const style = players.get(name)?.container.style;
    if (!style) return;

    style.gridRow = String(Math.floor(index / columns) + 2);
    style.gridColumn = String((index % columns) + 2);
  });

  dom.branding.style.gridRow = '2 / -1';
  dom.branding.style.gridColumn = '1';
}

/**
 * Rows of `tileCount` 16:9 tiles in `width` for the fill layout's strip: as wide as the fit
 * layout's smallest ones, narrower only when the strip would take more than
 * FILL_STRIP_MAX_HEIGHT_SHARE of the height (many tiles in a small window).
 */
function chooseFillStrip(width, height, tileCount) {
  const cellCount = Math.max(1, tileCount);
  const fittingColumns = Math.floor((width + GRID_GAP_PX) / (FIT_TILE_MIN_WIDTH_PX + GRID_GAP_PX));
  let strip;
  for (
    let columns = Math.max(1, Math.min(cellCount, fittingColumns));
    columns <= cellCount;
    columns++
  ) {
    const tileWidth = Math.max(
      1,
      Math.min(FIT_TILE_MIN_WIDTH_PX, Math.floor((width - (columns - 1) * GRID_GAP_PX) / columns)),
    );
    const tileHeight = Math.floor(tileWidth / VIDEO_ASPECT_RATIO);
    const rows = Math.ceil(cellCount / columns);
    strip = { columns, rows, tileWidth, tileHeight };

    if (rows * (tileHeight + GRID_GAP_PX) <= height * FILL_STRIP_MAX_HEIGHT_SHARE) break;
  }

  return strip;
}

function placeFocusArea(focusNames, gridColumn, gridRow) {
  for (const name of focusNames) {
    const style = players.get(name).container.style;
    style.gridColumn = gridColumn;
    style.gridRow = gridRow;
  }
}

/**
 * Several focus streams share the focus grid area: sized in percent of it and offset from
 * its top-left corner (no extra grid lines, so the tile layout stays as it is). They sit in
 * one row, one column or two by two — whichever shows the largest 16:9 pictures (in the fill
 * layout: as the user chose, see chooseFillSplit).
 */
function splitFocusArea(focusNames) {
  if (focusNames.length < 2) return;

  // Still unsized, so the first one fills the whole area
  const area = players.get(focusNames[0]).container.getBoundingClientRect();
  const { columns, rows, cells } =
    state.layoutMode === 'fill'
      ? chooseFillSplit(focusNames.length)
      : chooseFocusSplit(area.width, area.height, focusNames.length);
  const extent = (count, span) =>
    `calc(${span} * (100% - ${(count - 1) * GRID_GAP_PX}px) / ${count} + ${(span - 1) * GRID_GAP_PX}px)`;
  const offset = (count, index) => `calc(${index} * (100% + ${GRID_GAP_PX}px) / ${count})`;

  focusNames.forEach((name, index) => {
    const cell = cells[index];
    const style = players.get(name).container.style;
    style.width = extent(columns, cell.columnSpan);
    style.height = extent(rows, cell.rowSpan);
    style.justifySelf = 'start';
    style.alignSelf = 'start';
    style.left = offset(columns, cell.column);
    style.top = offset(rows, cell.row);
  });
}

/** `count` single cells of a `columns` × `rows` grid in reading order. */
function gridSplit(columns, rows, count) {
  const cells = Array.from({ length: count }, (_, index) => ({
    column: index % columns,
    row: Math.floor(index / columns),
    columnSpan: 1,
    rowSpan: 1,
  }));

  return { columns, rows, cells };
}

/** Ways to split the focus area for `count` streams: a row, a column, two by two. */
function focusSplitOptions(count) {
  const options = [gridSplit(count, 1, count), gridSplit(1, count, count)];
  if (count > 2) options.push(gridSplit(2, 2, count));

  return options;
}

/** Columns × rows for `count` focus streams in an area: the arrangement with the widest 16:9 pictures. */
function chooseFocusSplit(width, height, count) {
  return focusSplitOptions(count).reduce((best, option) =>
    focusPictureWidth(width, height, option) > focusPictureWidth(width, height, best)
      ? option
      : best,
  );
}

/**
 * Fill layout: the user's split, so the streams stay put when the window or the sidebar
 * changes size. The area halves left/right ('columns') or top/bottom ('rows'); the third
 * stream shares the second half with the second, the fourth makes it two by two.
 */
function chooseFillSplit(count) {
  const isSideBySide = state.fillSplit === 'columns';
  if (count === 2) return isSideBySide ? gridSplit(2, 1, 2) : gridSplit(1, 2, 2);
  if (count === 4) return gridSplit(2, 2, 4);

  const cell = (column, row, columnSpan, rowSpan) => ({ column, row, columnSpan, rowSpan });
  const cells = isSideBySide
    ? [cell(0, 0, 1, 2), cell(1, 0, 1, 1), cell(1, 1, 1, 1)]
    : [cell(0, 0, 2, 1), cell(0, 1, 1, 1), cell(1, 1, 1, 1)];

  return { columns: 2, rows: 2, cells };
}

/** Width of each 16:9 picture when the area is split into `columns` × `rows` focus streams. */
function focusPictureWidth(width, height, { columns, rows }) {
  return Math.min(
    (width - (columns - 1) * GRID_GAP_PX) / columns,
    ((height - (rows - 1) * GRID_GAP_PX) / rows) * VIDEO_ASPECT_RATIO,
  );
}

/**
 * Reconcile DOM players with desired state.
 * All players are direct children of .content (CSS Grid).
 * L-shape layout — pure class toggle, players are never re-parented.
 */
function syncPlayers() {
  // 1. Detach stale players from map, hide containers (no grid reflow yet)
  const staleContainers = [];
  for (const name of [...players.keys()]) {
    if (!isPlaying(name)) {
      const entry = players.get(name);
      entry.player.destroy();
      entry.container.style.display = 'none';
      staleContainers.push(entry.container);
      players.delete(name);
    }
  }

  // 2. Create missing live players
  for (const name of getPlayingChannels()) {
    if (!players.has(name)) {
      createPlayerSlot(name);
    }
  }

  // 3. Toggle focus / tile CSS classes, quality and audio — every focus stream is audible
  const hasSeveralFocus = state.focusGroup.length > 1;
  for (const [name, entry] of players) {
    const isFocus = state.focusGroup.includes(name);
    const isMarked = hasSeveralFocus && name === state.focus;
    if (isMarked && !entry.container.classList.contains('is-marked')) flashMark(entry);

    entry.container.classList.toggle('is-focus', isFocus);
    entry.container.classList.toggle('is-tile', !isFocus);
    entry.container.classList.toggle('is-marked', isMarked);
    entry.player.setFocused(isFocus);
  }

  // 4. Update grid layout (stale containers are hidden, won't affect layout)
  updateGridLayout();
  updatePlayerDetails();

  // 5. Remove stale containers from DOM after grid is stable
  for (const el of staleContainers) {
    el.remove();
  }

  // 6. Toggle empty state
  dom.focusEmpty.classList.toggle('hidden', players.size > 0);

  publishChatState();
  focusChanged();
}

/** Shows the mark outline briefly — a permanent frame around one stream was found distracting. */
function flashMark(entry) {
  const { container } = entry;
  container.classList.add('is-mark-flash');

  clearTimeout(entry.markFlashTimer);
  entry.markFlashTimer = setTimeout(
    () => container.classList.remove('is-mark-flash'),
    MARK_FLASH_DURATION_MS,
  );
}

function createPlayerSlot(name) {
  const container = document.createElement('div');
  container.className = 'player-slot is-tile';
  container.dataset.channel = name;

  // Click to focus (setFocus short-circuits if already focused)
  container.addEventListener('click', () => setFocus(name));
  enableDragAndDrop(container, name);
  enableCropPanning(container, name);

  // Label overlay
  const label = document.createElement('div');
  label.className = 'player-label';
  const nameText = document.createElement('span');
  nameText.className = 'player-name';
  nameText.textContent = name;
  label.append(createAvatar(name, 'player-avatar'), nameText);
  // Viewers — on the focus also category, title, Stream Together partners and resolution
  // (see updatePlayerDetails)
  const streamInfo = document.createElement('span');
  streamInfo.className = 'player-stream-info';
  const details = document.createElement('span');
  details.className = 'player-details';
  label.append(streamInfo, details);
  container.appendChild(label);

  // Offline badge
  const badge = document.createElement('div');
  badge.className = 'player-badge hidden';
  badge.textContent = 'OFFLINE';
  container.appendChild(badge);

  // Volume indicator, briefly shown on ↑/↓
  const volumeOsd = document.createElement('div');
  volumeOsd.className = 'volume-osd';
  container.appendChild(volumeOsd);

  // Volume overlay, visible while hovering the focus
  const volumeControl = {
    element: document.createElement('div'),
    muteButton: document.createElement('button'),
    slider: createVolumeSlider(name),
    label: document.createElement('span'),
  };
  volumeControl.element.className = 'volume-control';
  volumeControl.muteButton.className = 'volume-control-mute';
  volumeControl.muteButton.addEventListener('click', () => toggleMute(name));
  volumeControl.label.className = 'volume-control-label';
  volumeControl.element.append(volumeControl.muteButton, volumeControl.slider, volumeControl.label);
  container.appendChild(volumeControl.element);
  // Moving the volume slider must not drag the whole slot
  volumeControl.element.addEventListener('pointerdown', () => {
    container.draggable = false;
    window.addEventListener('pointerup', () => (container.draggable = true), { once: true });
  });

  // Quality debug badge (dev mode only)
  let qualityBadge = null;
  if (IS_DEV) {
    qualityBadge = document.createElement('div');
    qualityBadge.className = 'quality-badge';
    container.appendChild(qualityBadge);
  }

  // All players are direct grid children of .content
  dom.content.appendChild(container);

  let hasPlayed = false; // since it was last offline
  const player = createPlayer(name, container, {
    audioRelay,
    onOnline() {
      badge.classList.add('hidden');
      onlineSet.add(name);
      players.get(name).hasEnded = false;
      focusSuccessors.delete(name); // a new broadcast — its raid has nothing to do with the last end
      offlineSet.delete(name); // back before the next live check
      renderSidebar();
      focusChanged();
    },
    onPlaying() {
      hasPlayed = true;
      replaceEndedFocus();
    },
    onOffline() {
      badge.textContent = 'OFFLINE';
      badge.classList.remove('hidden');
      onlineSet.delete(name);
      liveStreams.delete(name);
      if (hasPlayed) players.get(name).hasEnded = true;
      hasPlayed = false;
      replaceEndedFocus();
      renderSidebar();
      focusChanged();
    },
    onUnavailable() {
      // Live, but Twitch refuses playback (subscriber-only, geo-blocked)
      badge.textContent = 'UNAVAILABLE';
      badge.classList.remove('hidden');
    },
  });

  player.setVolume(getAudibleVolume(name));

  players.set(name, {
    container,
    player,
    hasEnded: false,
    streamInfo,
    details,
    volumeOsd,
    volumeControl,
    qualityBadge,
  });
  syncVolumeControls(name);
}

/** A double click on a stream in focus toggles fullscreen, as in every video player (the fill layout centers the cut-out). */
function enableFullscreenToggle() {
  // Swapping quickly also makes double clicks — both clicks must hit the same stream, already in focus
  let firstClicked = null;
  const focusSlotAt = (event) => event.target.closest('.player-slot.is-focus');

  dom.content.addEventListener(
    'click',
    (event) => {
      if (event.detail === 1) firstClicked = focusSlotAt(event);
    },
    { capture: true }, // before the click itself changes the focus
  );
  dom.content.addEventListener('dblclick', (event) => {
    const slot = focusSlotAt(event);
    if (!slot || slot !== firstClicked) return;
    if (isCropped(slot) || event.target.closest('.volume-control')) return;

    window.chrome?.webview?.postMessage(TOGGLE_FULLSCREEN_MESSAGE);
  });
}

/** Dropping one slot onto another moves its stream there (see moveStream). */
function enableDragAndDrop(container, name) {
  container.draggable = true;

  container.addEventListener('dragstart', (event) => {
    event.dataTransfer.setData(DRAG_TYPE, name);
    event.dataTransfer.effectAllowed = 'move';
    container.classList.add('is-dragging');
  });
  container.addEventListener('dragend', () => container.classList.remove('is-dragging'));

  container.addEventListener('dragover', (event) => {
    const isOtherStream =
      event.dataTransfer.types.includes(DRAG_TYPE) && !container.classList.contains('is-dragging');
    if (!isOtherStream) return;

    // Accepting the drop
    event.preventDefault();
    container.classList.add('is-drop-target');
  });
  container.addEventListener('dragleave', (event) => {
    if (!container.contains(event.relatedTarget)) container.classList.remove('is-drop-target');
  });
  container.addEventListener('drop', (event) => {
    event.preventDefault();
    container.classList.remove('is-drop-target');
    moveStream(event.dataTransfer.getData(DRAG_TYPE), name);
  });
}

/**
 * Many channels are easier to recognize by their profile image than by name.
 * Loaded once visible — the list can hold hundreds of followed channels.
 */
function createAvatar(name, className) {
  const avatar = document.createElement('img');
  avatar.className = className;
  avatar.alt = '';
  // Before src — setting src starts the download right away, even outside the document
  avatar.loading = 'lazy';
  avatar.src = `/api/avatar/${name}`;
  avatar.addEventListener('error', () => avatar.classList.add('is-missing'));

  return avatar;
}

// Channel name → its avatar in the channel list. Followed rows are rebuilt on every render and
// WebView2 caches no host responses — reusing the element avoids downloading the image again.
const listAvatars = new Map();

function getListAvatar(name) {
  if (!listAvatars.has(name)) listAvatars.set(name, createAvatar(name, 'channel-avatar'));

  return listAvatars.get(name);
}

// ═══════════════════════════════════════════════════════════════════
// Stream info on the player labels + quality debug badge (dev mode)
// ═══════════════════════════════════════════════════════════════════

/** " · part · part" — the parts that exist, each after a separator. */
function joinLabelParts(parts) {
  return parts
    .filter(Boolean)
    .map((part) => ` · ${part}`)
    .join('');
}

/**
 * Every label shows the viewers from the last live check. The focus label, visible while
 * hovering, also shows what the channel list's tooltip shows (category, title, Stream Together
 * partners) and the rendition on screen (it changes from 360p to source after a switch).
 */
function updatePlayerDetails() {
  for (const [name, entry] of players) {
    const stream = findLiveStream(name);
    const partners = stream?.liveWith?.map((partner) => partner.displayName).join(', ');
    const isFocus = state.focusGroup.includes(name);

    setTextIfChanged(
      entry.streamInfo,
      joinLabelParts([stream?.game, stream?.title, partners && `with ${partners}`]),
    );
    setTextIfChanged(
      entry.details,
      joinLabelParts([
        isFocus && entry.player.resolutionLabel(),
        stream?.viewers != null && formatViewers(stream.viewers),
      ]),
    );
  }
}

/** Runs every second — writing the same text would still make the label lay out again. */
function setTextIfChanged(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function updateQualityBadges() {
  for (const [, entry] of players) {
    entry.qualityBadge.textContent = entry.player.qualityLabel();
  }
}

// ═══════════════════════════════════════════════════════════════════
// Sidebar Rendering
// ═══════════════════════════════════════════════════════════════════

/** Map of channel name → sidebar <li> element for DOM diffing. */
const sidebarItems = new Map();

/** Rows of followed channels and the status row — rebuilt on every render, they are few. */
let followedRows = [];

function renderSidebar() {
  const ownNames = new Set(state.channels.map((c) => c.name));
  const followedNames = new Set(followedConnected ? followedChannels.map((c) => c.login) : []);
  const followedOnly = followedConnected
    ? followedChannels.filter((channel) => !ownNames.has(channel.login))
    : [];

  // One list: own channels plus followed channels that are not in the list yet.
  // Sort: online (streaming) first, then active players, then own before followed
  // (own offline channels must not drown in many follows) — alpha within each
  const rows = [
    ...state.channels.map((c) => ({ name: c.name, online: onlineSet.has(c.name), followed: null })),
    ...followedOnly.map((f) => ({ name: f.login, online: f.live, followed: f })),
  ].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    const aLive = state.liveSet.has(a.name);
    const bLive = state.liveSet.has(b.name);
    if (aLive !== bLive) return aLive ? -1 : 1;
    if (!a.followed !== !b.followed) return a.followed ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  // Remove items no longer in channel list
  for (const [name, li] of sidebarItems) {
    if (!ownNames.has(name)) {
      li.remove();
      sidebarItems.delete(name);
    }
  }
  for (const li of followedRows) li.remove();
  followedRows = [];

  for (const row of rows) {
    if (row.followed) {
      const li = createFollowedRow(row.followed);
      followedRows.push(li);
      dom.channelList.appendChild(li);
      continue;
    }

    let li = sidebarItems.get(row.name);
    if (!li) {
      li = createSidebarItem(row.name);
      sidebarItems.set(row.name, li);
    }

    const isLive = state.liveSet.has(row.name);
    li.classList.toggle('is-live', isLive);
    li.classList.toggle('is-focus', state.focusGroup.includes(row.name));
    li._checkbox.checked = isLive;
    syncVolumeControls(row.name);
    li._liveBadge.classList.toggle('hidden', !row.online);
    // Removing a followed channel would only bring it back as a followed row (losing its volume)
    li._deleteButton.classList.toggle('is-unavailable', followedNames.has(row.name));

    // Append in sorted order (moves existing nodes without recreating)
    dom.channelList.appendChild(li);
  }

  const statusRow = createFollowedStatusRow();
  if (statusRow) {
    followedRows.push(statusRow);
    dom.channelList.appendChild(statusRow);
  }

  // Rows were moved or rebuilt — the tooltip would point at the wrong one
  hideChannelTooltip();
}

function createSidebarItem(name) {
  const li = document.createElement('li');
  li.className = 'channel-item';
  li.dataset.channel = name;

  // Live toggle
  const toggle = document.createElement('label');
  toggle.className = 'live-toggle';
  toggle.title = 'Play this channel — offline, it starts by itself once it streams';

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.addEventListener('change', () => toggleLive(name));

  const track = document.createElement('span');
  track.className = 'toggle-track';
  const thumb = document.createElement('span');
  thumb.className = 'toggle-thumb';

  toggle.append(checkbox, track, thumb);

  // Channel name button
  const nameBtn = document.createElement('button');
  nameBtn.className = 'channel-name';
  nameBtn.textContent = name;
  nameBtn.addEventListener('click', () => setFocus(name));

  // Live badge
  const liveBadge = document.createElement('span');
  liveBadge.className = 'live-badge hidden';
  liveBadge.textContent = 'LIVE';

  // Delete button
  const delBtn = document.createElement('button');
  delBtn.className = 'channel-delete';
  delBtn.title = 'Remove channel';
  delBtn.textContent = '\u00d7';
  delBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    removeChannel(name);
  });

  // Delete before the badge: appearing on hover, it takes room from the name and the badge stays put
  li.append(toggle, getListAvatar(name), nameBtn, delBtn, liveBadge);

  // Store refs for fast updates
  li._checkbox = checkbox;
  li._liveBadge = liveBadge;
  li._deleteButton = delBtn;

  return li;
}

// ═══════════════════════════════════════════════════════════════════
// Channel tooltip — what a live channel streams, like Twitch's sidebar
// ═══════════════════════════════════════════════════════════════════

const TOOLTIP_GAP_PX = 8;

function findLiveStream(name) {
  return (
    liveStreams.get(name) ??
    followedChannels.find((channel) => channel.login === name && channel.live) ??
    null
  );
}

function createTooltipLine(className, text) {
  const line = document.createElement('div');
  line.className = className;
  line.textContent = text;

  return line;
}

/** Stream Together partner: name, and viewers when the partner streams too. */
function createLiveWithLine({ displayName, viewers }) {
  const line = createTooltipLine('channel-tooltip-partner', displayName);
  if (viewers != null) {
    line.append(createTooltipLine('channel-tooltip-partner-viewers', formatViewers(viewers)));
  }

  return line;
}

/**
 * "Name · Category", the stream title, "● Live | 513 viewers" and the
 * Stream Together partners ("Live with") next to the hovered row.
 */
function showChannelTooltip(row) {
  const stream = findLiveStream(row.dataset.channel);
  if (!stream) {
    hideChannelTooltip();
    return;
  }

  const heading = [stream.displayName || stream.login, stream.game].filter(Boolean).join(' · ');
  const lines = [createTooltipLine('channel-tooltip-heading', heading)];
  if (stream.title) lines.push(createTooltipLine('channel-tooltip-title', stream.title));
  lines.push(
    createTooltipLine('channel-tooltip-status', `Live | ${formatViewers(stream.viewers)} viewers`),
  );
  if (stream.liveWith) {
    lines.push(createTooltipLine('channel-tooltip-section', 'Live with:'));
    lines.push(...stream.liveWith.map(createLiveWithLine));
  }

  const tooltip = dom.channelTooltip;
  tooltip.replaceChildren(...lines);
  tooltip.classList.remove('hidden');

  // Beside the row, kept inside the window
  const rowBounds = row.getBoundingClientRect();
  const maxTop = innerHeight - tooltip.offsetHeight - TOOLTIP_GAP_PX;
  tooltip.style.left = `${rowBounds.right + TOOLTIP_GAP_PX}px`;
  tooltip.style.top = `${Math.max(TOOLTIP_GAP_PX, Math.min(rowBounds.top, maxTop))}px`;
}

function hideChannelTooltip() {
  dom.channelTooltip.classList.add('hidden');
}

// ═══════════════════════════════════════════════════════════════════
// Event Binding
// ═══════════════════════════════════════════════════════════════════

function bindEvents() {
  // Add channel form
  const search = createChannelSearch({
    input: dom.addChannelInput,
    list: dom.searchResults,
    isKnown: (login) => state.channels.some((channel) => channel.name === login),
    createAvatar: (login) => createAvatar(login, 'channel-avatar'),
    onPick: (login) => {
      addChannel(login);
      dom.addChannelInput.value = '';
    },
  });
  dom.addChannelForm.addEventListener('submit', (e) => {
    e.preventDefault();
    search.close();
    const input = dom.addChannelInput;
    if (addChannel(input.value)) {
      input.value = '';
    } else {
      // Brief visual error feedback
      input.classList.add('input-error');
      setTimeout(() => input.classList.remove('input-error'), 400);
    }
  });

  dom.channelList.addEventListener('mouseover', (event) => {
    const row = event.target.closest('[data-channel]');
    if (row) showChannelTooltip(row);
    else hideChannelTooltip();
  });
  dom.channelList.addEventListener('mouseleave', hideChannelTooltip);

  // Sidebar toggle
  dom.sidebarToggle.addEventListener('click', toggleSidebar);
  dom.sidebarClose.addEventListener('click', toggleSidebar);
  dom.twitchLogin.addEventListener('click', logIn);
  dom.twitchLogout.addEventListener('click', logOut);
  dom.chatBtn.addEventListener('click', openChat);
  chatSync.addEventListener('message', ({ data }) => {
    if (data?.type === CHAT_SYNC_TYPES.hello) publishChatState({ force: true });
  });
  dom.layoutSwitch.addEventListener('click', (event) => {
    const mode = event.target.closest('[data-layout-mode]')?.dataset.layoutMode;
    if (LAYOUT_MODES.includes(mode)) setLayoutMode(mode);
  });
  dom.splitSwitch.addEventListener('click', (event) => {
    const split = event.target.closest('[data-fill-split]')?.dataset.fillSplit;
    if (FILL_SPLITS.includes(split)) setFillSplit(split);
  });
  dom.viewSwitch.addEventListener('click', (event) => {
    const size = Number(event.target.closest('[data-view-size]')?.dataset.viewSize);
    if (VIEW_SIZES.includes(size)) setViewSize(size);
  });

  // Reset window size — handled by the host window, so only offered inside it
  const host = window.chrome?.webview;
  dom.resetWindow.classList.toggle('hidden', !host);
  dom.resetWindow.addEventListener('mouseenter', () => {
    dom.resetWindow.title = `Back to a 1920×1080 window, e.g. after resizing (now ${innerWidth}×${innerHeight})`;
  });
  dom.resetWindow.addEventListener('click', () => host.postMessage(RESET_WINDOW_MESSAGE));

  // Live notifications — only the host can show them
  dom.notifyLiveBtn.classList.toggle('hidden', !host);
  dom.notifyLiveBtn.addEventListener('click', toggleLiveNotifications);
  // Channel points — the host mines, only inside it
  dom.pointsBtn.classList.toggle('hidden', !host);
  if (host) {
    channelPoints = createChannelPoints({
      button: dom.pointsBtn,
      panel: dom.pointsPanel,
      isEnabled: () => state.mining,
      setEnabled: (enabled) => {
        state.mining = enabled;
        saveState();
      },
      watchedChannels,
    });
  }

  host?.addEventListener('message', ({ data }) => {
    if (typeof data === 'string' && data.startsWith(OPEN_CHANNEL_MESSAGE_PREFIX)) {
      openChannel(data.slice(OPEN_CHANNEL_MESSAGE_PREFIX.length));
    }
  });

  // Import
  dom.importBtn.addEventListener('click', showImportModal);
  dom.importCancel.addEventListener('click', hideImportModal);
  dom.importOverlay.addEventListener('click', (e) => {
    if (e.target === dom.importOverlay) hideImportModal();
  });
  dom.importConfirm.addEventListener('click', () => {
    importChannels(dom.importTextarea.value);
    hideImportModal();
  });

  // A mouse click must not leave the button focused — the next hotkey would show its focus ring
  // (detail 0: pressed by keyboard, keeping the focus there)
  document.addEventListener('click', (event) => {
    if (event.detail > 0) event.target.closest('button')?.blur();
  });

  // Dropped files or links must not replace the app page — only our own drags are accepted
  window.addEventListener('dragover', (event) => {
    if (event.dataTransfer.types.includes(DRAG_TYPE)) return;

    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  });
  window.addEventListener('drop', (event) => event.preventDefault());

  enableFullscreenToggle();

  // Global hotkeys
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !dom.importOverlay.classList.contains('hidden')) {
      hideImportModal();
      return;
    }
    if (e.key === 'Escape') window.chrome?.webview?.postMessage(LEAVE_FULLSCREEN_MESSAGE);

    handleHotkey(e);
  });
}

function handleHotkey(e) {
  // Ignore when typing in inputs
  if (e.target.matches('input, textarea, select')) return;
  // Ctrl/Alt/Meta combinations belong to the browser (Ctrl+R reloads, Ctrl+C copies) — Shift is ours
  if (e.ctrlKey || e.altKey || e.metaKey) return;

  switch (e.key) {
    case 'ArrowLeft':
      e.preventDefault();
      cycleFocus(-1);
      break;
    case 'ArrowRight':
      e.preventDefault();
      cycleFocus(1);
      break;
    case 'f':
    case 'F':
      e.preventDefault();
      recallFocus();
      break;
    case 's':
    case 'S':
      e.preventDefault();
      toggleSidebar();
      break;
    case 'ArrowUp':
      e.preventDefault();
      stepFocusVolume(1, e.shiftKey);
      break;
    case 'ArrowDown':
      e.preventDefault();
      stepFocusVolume(-1, e.shiftKey);
      break;
    case 'c':
    case 'C':
      e.preventDefault();
      openChat();
      break;
    case 'l':
    case 'L':
      e.preventDefault();
      cycleLayoutMode();
      break;
    case 'r':
    case 'R':
      e.preventDefault();
      setFillSplit(state.fillSplit === 'columns' ? 'rows' : 'columns');
      break;
    case 'm':
    case 'M':
      e.preventDefault();
      toggleFocusMute();
      break;
    case '1':
    case '2':
    case '3':
    case '4':
      e.preventDefault();
      setViewSize(Number(e.key));
      break;
  }
}

// ═══════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════

/** Channels switched on, ordered by their position in the channel list. */
function getOrderedLiveChannels() {
  return state.channels.map((c) => c.name).filter((n) => state.liveSet.has(n));
}

/**
 * Whether a channel has a player: switched on, and not offline — except in focus, where the user
 * put it, and in the fixed layout, whose slots must not move in an OBS scene.
 */
function isPlaying(name) {
  if (!state.liveSet.has(name)) return false;

  return !offlineSet.has(name) || state.focusGroup.includes(name) || state.layoutMode === 'fixed';
}

/** Channels with a player, in list order. */
function getPlayingChannels() {
  return getOrderedLiveChannels().filter(isPlaying);
}

function clampPercent(value) {
  return Math.min(100, Math.max(0, value));
}

function mod(n, m) {
  return ((n % m) + m) % m;
}

// ═══════════════════════════════════════════════════════════════════
// Boot
// ═══════════════════════════════════════════════════════════════════

document.addEventListener('DOMContentLoaded', init);
