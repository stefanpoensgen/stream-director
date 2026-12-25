// StreamDirector's chat popup: Twitch chat of the marked stream with 7TV, BetterTTV and FrankerFaceZ
// emotes and 7TV's name paints and badges. Every channel with an active player stays joined in the
// background, so switching the focus shows its chat at once — recent history included.

import {
  createAlertSound,
  createHighlightPattern,
  formatHighlightWords,
  loadAlertSettings,
  parseHighlightWords,
  saveAlertSettings,
} from './chat-alerts.js';
import { createEmoteRegistry, PROVIDERS, twitchEmote } from './chat-emotes.js';
import { createEventFeed } from './chat-events.js';
import { renderChannelEvents, updateCountdowns } from './chat-events-view.js';
import { IrcConnection, parseIrcLine } from './chat-irc.js';
import {
  applySevenTvStyle,
  createChatMessage,
  createSystemMessage,
  emoteOfImage,
  hasHighlightWord,
  isMention,
  parseCheerWord,
  renderMessage,
} from './chat-message.js';
import { createSevenTvCosmetics, SevenTvEvents } from './chat-seventv.js';
import { CHAT_SYNC_CHANNEL, CHAT_SYNC_TYPES } from './chat-sync.js';

// Recent messages of a channel, so a freshly joined chat is not empty (the service Chatterino uses)
const HISTORY_URL = 'https://recent-messages.robotty.de/api/v2/recent-messages';
const HISTORY_LIMIT = 100;
const TWITCH_POPOUT_URL = 'https://www.twitch.tv/popout';

// Messages kept per channel; while the shown chat is scrolled up (paused) it may grow larger
const LIVE_MESSAGE_LIMIT = 300;
const PAUSED_MESSAGE_LIMIT = 2000;
const CHATTER_LIMIT = 500;
const SENT_HISTORY_LIMIT = 50;
const PINNED_THRESHOLD_PX = 32;
const CARD_GAP_PX = 6;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86_400;
const ME_COMMAND = '/me ';
// Typing ":kek" or "@na" lists matching emotes or chatters above the input, like Twitch does
const EMOTE_SUGGESTION_PREFIX = ':';
const MENTION_PREFIX = '@';
const EMOTE_QUERY_MIN_LENGTH = 2; // ":D" and ":P" stay plain text
const SUGGESTION_LIMIT = 40;
const PLAIN_EMOTE_NAME = /^\w+$/; // Twitch's old smileys (":)", "<3") are patterns, not names
const SCOPE_LABELS = { channel: 'Channel', global: 'Global', personal: 'Personal' };
const GLOBAL_TWITCH_OWNER = 'Global'; // Twitch's own emotes have no owner
const PICKER_TABS = [
  { provider: PROVIDERS.twitch, label: 'Twitch' },
  { provider: PROVIDERS.sevenTv, label: '7TV' },
  { provider: PROVIDERS.bttv, label: 'BetterTTV' },
  { provider: PROVIDERS.ffz, label: 'FFZ' },
];
// To the host: flash the chat window's taskbar button
const FLASH_WINDOW_MESSAGE = 'flash-window';
// User card: the chatter's latest messages in this chat
const USER_CARD_MESSAGE_LIMIT = 30;
const TWITCH_URL = 'https://www.twitch.tv';
const CARD_DATE_FORMAT = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium' });
const CARD_AGE_FORMAT = new Intl.RelativeTimeFormat('en', { numeric: 'always' });
const MS_PER_DAY = 86_400_000;
const DAYS_PER_MONTH = 30.44;
const MONTHS_PER_YEAR = 12;
const IDENTITY_RETRY_BASE_DELAY_MS = 5000;
const EVENTS_CLOCK_MS = 1000; // countdowns of the channel events
const IDENTITY_RETRY_MAX_DELAY_MS = 60_000;

const dom = {};

/** login → { login, displayName, roomId, messages, roomState, badges, cheermotes, twitchEmotes, chatters, draft } */
const channels = new Map();
// Other channels of a shared chat (Stream Together), by room ID:
// { login, displayName, badges, cheermotes, twitchEmotes }
const sharedSources = new Map();
const requestedSources = new Set();
let ownTwitchEmotes = []; // [{ owner, emotes }] the logged-in user may send
let pickerProvider = PROVIDERS.twitch; // the emote picker's open tab, kept while the window is open
let shown = null;
let identity = null; // { login, token } while logged in
let writer = null;
let lastMainLoggedIn = null;
let identityRequest = null;
let isIdentityRefreshQueued = false;
let identityRetryTimer = null;
let identityRetryAttempt = 0;
let globalBadges = new Map();

let isPinned = true;
let lastScrollTop = 0;
let unseenCount = 0;
let pendingAppends = [];
let needsFullRender = false;
let isFlushScheduled = false;

let reply = null; // the message being replied to
// Open user card: { login, channel, followsEnd, parts: its changing elements,
// elements: Map message → its element in the card's list }
let userCard = null;
let isCardRefreshScheduled = false;
const chatterDetails = new Map(); // login → Promise of { displayName, createdAt, avatar, description } | null
let completion = null; // ongoing Tab completion: { start, candidates, index, value, cursor }
let suggestions = null; // open suggestion list: { start, items, index }
const sentHistory = [];
let sentHistoryIndex = -1;

// Poll, prediction, pinned message and hype train of the shown channel, above the messages
let channelEvents = null;
let isEventsRenderScheduled = false;
const eventsView = { expanded: new Set(), dismissed: new Set() };
const eventFeed = createEventFeed({
  loadSnapshot: (login) => fetchChatApi(`/api/chat/events/${login}`),
  onChange: (state) => {
    channelEvents = state;
    scheduleEventsRender();
  },
});

let alertSettings = loadAlertSettings();
let highlightPattern = createHighlightPattern(alertSettings.words);
const alertSound = createAlertSound();

let restyleUserIds = null; // chatters whose 7TV look changed since the last frame (null: none)
let restyleEveryone = false;
// 7TV personal sets that arrived or changed, and chatters who got or lost one, since the last frame
let changedPersonalSets = null;
let changedPersonalSetUsers = null;

const messagesByElement = new WeakMap();
const sevenTvEvents = new SevenTvEvents();
const emotes = createEmoteRegistry(sevenTvEvents, {
  onChannelChange: announceEmoteChange,
  onPersonalSetChange: (setId) => schedulePersonalRerender({ setId }),
});
const cosmetics = createSevenTvCosmetics(sevenTvEvents, {
  onChange: scheduleRestyle,
  onPersonalSetsChange: (userId, grantedSetId) => {
    // The chatter's earlier messages are redrawn now; an unknown granted set again once it is fetched
    schedulePersonalRerender({ userId });
    if (grantedSetId) emotes.ensurePersonalSet(grantedSetId);
  },
});
const reader = new IrcConnection({ onMessage: handleReaderMessage, onStatus: showReaderStatus });
const sync = new BroadcastChannel(CHAT_SYNC_CHANNEL);

function init() {
  cacheDom();
  bindEvents();

  reader.connect();
  emotes.loadGlobal().then(invalidateAll);

  sync.addEventListener('message', ({ data }) => {
    if (data?.type === CHAT_SYNC_TYPES.state) applyMainState(data);
  });
  sync.postMessage({ type: CHAT_SYNC_TYPES.hello });

  renderHeader();
  updateComposer();
}

function cacheDom() {
  dom.avatar = document.getElementById('channel-avatar');
  dom.name = document.getElementById('channel-name');
  dom.modes = document.getElementById('room-modes');
  dom.twitchChat = document.getElementById('twitch-chat');
  dom.alertsButton = document.getElementById('alerts-button');
  dom.alertSettings = document.getElementById('alert-settings');
  dom.highlightWords = document.getElementById('highlight-words');
  dom.alertSound = document.getElementById('alert-sound');
  dom.status = document.getElementById('chat-status');
  dom.events = document.getElementById('channel-events');
  dom.scroller = document.getElementById('messages');
  dom.list = document.getElementById('message-list');
  dom.empty = document.getElementById('chat-empty');
  dom.resume = document.getElementById('resume');
  dom.userCard = document.getElementById('user-card');
  dom.replyBar = document.getElementById('reply-bar');
  dom.replyText = document.getElementById('reply-text');
  dom.replyCancel = document.getElementById('reply-cancel');
  dom.form = document.getElementById('composer');
  dom.input = document.getElementById('composer-input');
  dom.suggestions = document.getElementById('suggestions');
  dom.emoteButton = document.getElementById('emote-button');
  dom.emotePicker = document.getElementById('emote-picker');
  dom.emoteSearch = document.getElementById('emote-search');
  dom.emotePickerTabs = document.getElementById('emote-picker-tabs');
  dom.emotePickerList = document.getElementById('emote-picker-list');
  dom.emoteCard = document.getElementById('emote-card');
}

// ═══════════════════════════════════════════════════════════════════
// Channels
// ═══════════════════════════════════════════════════════════════════

/** The main page's state: the marked stream is shown, all streams with a player stay joined. */
function applyMainState({ focus, channels: list, loggedIn }) {
  syncChannels(list);
  show(channels.get(focus) ?? null);
  renderHeader(); // display names arrive with the main page's live check

  if (loggedIn === lastMainLoggedIn) return;

  lastMainLoggedIn = loggedIn;
  clearTimeout(identityRetryTimer);
  identityRetryAttempt = 0;
  refreshIdentity();
}

function syncChannels(list) {
  const wanted = new Map(list.map((channel) => [channel.login, channel]));

  for (const login of [...channels.keys()]) {
    if (!wanted.has(login)) leaveChannel(login);
  }

  for (const { login, displayName } of wanted.values()) {
    const channel = channels.get(login);
    if (channel) channel.displayName = displayName ?? channel.displayName;
    else joinChannel(login, displayName);
  }
}

function joinChannel(login, displayName) {
  const channel = {
    login,
    displayName: displayName ?? login,
    roomId: null,
    messages: [],
    roomState: {},
    badges: new Map(),
    cheermotes: null,
    twitchEmotes: new Map(), // the channel's own Twitch emotes by name (sub and follower emotes)
    chatters: new Map(), // login → display name, most recent last
    draft: null, // { text, reply } while another channel is shown
    // Mod actions seen while the history is still loading — they apply to it as well
    pendingModeration: [],
  };
  channels.set(login, channel);

  reader.join(login);
  loadBadges(channel);
  loadCheermotes(channel);
  loadTwitchChannelEmotes(channel);
  loadHistory(channel);
}

function leaveChannel(login) {
  const channel = channels.get(login);
  channels.delete(login);

  reader.part(login);
  writer?.part(login);
  if (!channel.roomId) return;

  cosmetics.unwatchChannel(channel.roomId);
  // A channel that is still the source of shared chat messages keeps its emotes
  if (!sharedSources.has(channel.roomId)) emotes.forgetChannel(channel.roomId);
}

function isCurrent(channel) {
  return channels.get(channel.login) === channel;
}

/** Emotes are per room ID, which Twitch sends with the channel's first message or room state. */
function learnRoomId(channel, roomId) {
  if (!roomId || channel.roomId) return;

  channel.roomId = roomId;
  cosmetics.watchChannel(roomId);
  if (channel === shown) followChannelEvents();
  emotes.loadChannel(roomId).then(() => {
    if (isCurrent(channel)) invalidate(channel);
  });
}

async function loadBadges(channel) {
  const badges = await fetchChatApi(`/api/chat/badges/${channel.login}`);
  if (!badges) return;

  if (globalBadges.size === 0) globalBadges = toBadgeMap(badges.global);
  channel.badges = toBadgeMap(badges.channel);
  if (isCurrent(channel)) invalidate(channel);
}

/** Cheermotes by lowercase prefix, each with its bit tiers ascending; tier colors ascending too. */
async function loadCheermotes(channel) {
  const cheermotes = await fetchCheermotes(channel.login);
  if (!cheermotes) return;

  channel.cheermotes = cheermotes;
  if (isCurrent(channel)) invalidate(channel);
}

async function fetchCheermotes(login) {
  const cheer = await fetchChatApi(`/api/chat/cheermotes/${login}`);
  if (!cheer) return null;

  const byPrefix = new Map();
  for (const { prefix, template, tiers } of cheer.cheermotes) {
    // The channel's own cheermotes come first and win over global ones with the same prefix
    const key = prefix.toLowerCase();
    if (!byPrefix.has(key))
      byPrefix.set(key, { template, tiers: [...tiers].sort((a, b) => a - b) });
  }
  const colors = [...cheer.colors].sort((a, b) => a.bits - b.bits);

  return { byPrefix, colors };
}

async function loadTwitchChannelEmotes(channel) {
  channel.twitchEmotes = await fetchTwitchChannelEmotes(channel.login);
  if (isCurrent(channel)) invalidate(channel);
}

async function fetchTwitchChannelEmotes(login) {
  const list = (await fetchChatApi(`/api/chat/channel-emotes/${login}`)) ?? [];
  return new Map(list.map(({ id, name }) => [name, twitchEmote(id, name)]));
}

/** JSON from the host's chat API, or null — a missing extra must not break the chat. */
async function fetchChatApi(path) {
  try {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    return await response.json();
  } catch (error) {
    console.warn(`${path} could not be loaded:`, error);
    return null;
  }
}

/** "set/version" → { title, url, srcset }; Twitch serves each badge at …/1, …/2 and …/3 (18, 36, 72 px). */
function toBadgeMap(badges) {
  return new Map(
    badges.map(({ set, version, title, url }) => {
      const base = url.slice(0, url.lastIndexOf('/') + 1);
      return [`${set}/${version}`, { title, url, srcset: `${base}1 1x, ${base}2 2x, ${base}3 4x` }];
    }),
  );
}

/** Recent messages go before everything that arrived live in the meantime. */
async function loadHistory(channel) {
  let lines;
  try {
    const response = await fetch(`${HISTORY_URL}/${channel.login}?limit=${HISTORY_LIMIT}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    lines = (await response.json()).messages ?? [];
  } catch (error) {
    console.warn(`Chat history of ${channel.login} could not be loaded:`, error);
    lines = [];
  }

  const moderation = channel.pendingModeration;
  channel.pendingModeration = null;
  if (!isCurrent(channel) || lines.length === 0) return;

  // A copy collects the history; chatters and room state go straight into the channel
  const history = { ...channel, messages: [], pendingModeration: null };
  for (const line of lines) {
    const message = parseIrcLine(line);
    learnRoomId(channel, message.tags['room-id']);
    handleChannelMessage(history, message);
  }

  const liveIds = new Set(channel.messages.map((message) => message.id).filter(Boolean));
  const earlier = history.messages.filter((message) => !message.id || !liveIds.has(message.id));
  for (const message of earlier) {
    if (moderation.some((isAffected) => isAffected(message))) markDeleted(message);
  }
  channel.messages = [...earlier, ...channel.messages];
  trimMessages(channel);
  if (channel === shown) refreshShown();
  refreshUserCard(channel);
}

// ═══════════════════════════════════════════════════════════════════
// Twitch IRC
// ═══════════════════════════════════════════════════════════════════

function channelOf(message) {
  const target = message.params[0];
  return target?.startsWith('#') ? channels.get(target.slice(1)) : undefined;
}

function handleReaderMessage(message) {
  const channel = channelOf(message);
  if (!channel) return;

  learnRoomId(channel, message.tags['room-id']);

  // The writing connection reports the same notices when logged in — show them only once
  if (message.command === 'NOTICE' && writer) return;

  handleChannelMessage(channel, message);
}

function handleChannelMessage(channel, message) {
  switch (message.command) {
    case 'PRIVMSG':
    case 'USERNOTICE': {
      const chatMessage = createChatMessage(message);
      rememberChatter(channel, chatMessage);
      addMessage(channel, chatMessage);
      alertIfAddressed(channel, chatMessage);
      break;
    }
    case 'CLEARMSG':
      deleteMessage(channel, message.tags['target-msg-id']);
      break;
    case 'CLEARCHAT':
      clearChat(channel, message);
      break;
    case 'ROOMSTATE':
      Object.assign(channel.roomState, message.tags);
      if (channel === shown) renderRoomModes();
      break;
    case 'NOTICE':
      addMessage(channel, createSystemMessage(message.params.at(-1)));
      break;
  }
}

/** The writing connection only matters for what it reports about our own messages. */
function handleWriterMessage(message) {
  if (message.command !== 'NOTICE') return;

  const channel = channelOf(message);
  if (channel) addMessage(channel, createSystemMessage(message.params.at(-1)));
}

function rememberChatter(channel, message) {
  if (!message.login || message.kind !== 'chat') return;

  channel.chatters.delete(message.login);
  channel.chatters.set(message.login, message.displayName);
  if (channel.chatters.size > CHATTER_LIMIT) {
    channel.chatters.delete(channel.chatters.keys().next().value);
  }
}

function deleteMessage(channel, id) {
  moderate(channel, (message) => message.id === id);
}

/** A timeout or ban hides the user's messages; without a user, a moderator cleared the whole chat. */
function clearChat(channel, message) {
  const target = message.params[1];
  if (!target) {
    moderate(channel, () => true);
    addMessage(channel, createSystemMessage('A moderator cleared the chat'));
    return;
  }

  moderate(channel, (candidate) => candidate.login === target);

  const duration = Number(message.tags['ban-duration']);
  const text = duration
    ? `${target} was timed out for ${formatDuration(duration)}`
    : `${target} was banned`;
  addMessage(channel, createSystemMessage(text));
}

// ═══════════════════════════════════════════════════════════════════
// User card: who a chatter is and what they wrote here
// ═══════════════════════════════════════════════════════════════════

/**
 * Opens the card of the clicked name — its color and badges come from that message. The card is
 * built once; later updates (details, new or deleted messages) change it in place, so a focused
 * button keeps the focus and the message list keeps its scroll position.
 */
function openUserCard(author) {
  const { login } = author.dataset;
  const badges = [...author.closest('.message-line').querySelectorAll('.badge')].map((badge) =>
    badge.cloneNode(true),
  );
  const lastMessage = shown.messages.findLast((message) => message.login === login);
  userCard = {
    login,
    channel: shown,
    followsEnd: true, // the message list follows new messages until the reader scrolls up
    parts: buildUserCard(login, lastMessage?.displayName ?? login, author.style.color, badges),
  };
  dom.userCard.classList.remove('hidden');
  renderCardMessages();
  dom.userCard.focus();

  loadChatterDetails(login).then((details) => {
    if (userCard?.login === login && details) applyChatterDetails(details);
  });
}

function closeUserCard() {
  userCard = null;
  dom.userCard.classList.add('hidden');
  dom.userCard.replaceChildren();
}

/** Once per session and chatter — a failed request is asked again on the next card. */
function loadChatterDetails(login) {
  if (!chatterDetails.has(login)) {
    const request = fetchChatApi(`/api/chat/user/${login}`).then((details) => {
      if (!details) chatterDetails.delete(login);
      return details;
    });
    chatterDetails.set(login, request);
  }

  return chatterDetails.get(login);
}

/** The card's elements that change later: { avatar, name, loginLine, created, description, heading, list }. */
function buildUserCard(login, displayName, color, badges) {
  const avatar = document.createElement('img');
  avatar.className = 'user-card-avatar';
  avatar.alt = '';

  const name = createCardLine('user-card-name', displayName);
  name.style.color = color;
  const loginLine = createCardLine('user-card-login', login);
  const created = createCardLine('user-card-created', '');
  const names = document.createElement('div');
  names.className = 'user-card-names';
  names.append(name, loginLine, created);

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'user-card-close';
  close.dataset.cardAction = 'close';
  close.title = 'Close (Esc)';
  close.textContent = '×';

  const header = document.createElement('div');
  header.className = 'user-card-header';
  header.append(avatar, names, close);

  const badgeLine = document.createElement('div');
  badgeLine.className = 'user-card-badges';
  badgeLine.append(...badges);

  const description = createCardLine('user-card-description', '');
  const heading = createCardLine('user-card-heading', '');
  const list = document.createElement('div');
  list.className = 'user-card-messages';
  list.addEventListener(
    'scroll',
    () => {
      userCard.followsEnd =
        list.scrollHeight - list.scrollTop - list.clientHeight < PINNED_THRESHOLD_PX;
    },
    { passive: true },
  );
  const section = document.createElement('div');
  section.className = 'user-card-section';
  section.append(heading, list);

  dom.userCard.replaceChildren(header, badgeLine, description, createCardActions(login), section);
  const parts = { avatar, name, loginLine, created, description, badgeLine };
  updateCardVisibility(parts, displayName, login);

  return { ...parts, heading, list };
}

function applyChatterDetails({ displayName, avatar, createdAt, description }) {
  const { parts, login } = userCard;
  if (avatar) parts.avatar.src = avatar;
  if (displayName) parts.name.textContent = displayName;
  if (createdAt) parts.created.textContent = describeAccountAge(createdAt);
  parts.description.textContent = description ?? '';
  updateCardVisibility(parts, parts.name.textContent, login);
}

/** Empty lines take no room: the login only shows when the display name is a localized one. */
function updateCardVisibility(parts, displayName, login) {
  parts.loginLine.classList.toggle('hidden', displayName.toLowerCase() === login);
  parts.created.classList.toggle('hidden', !parts.created.textContent);
  parts.description.classList.toggle('hidden', !parts.description.textContent);
  parts.badgeLine.classList.toggle('hidden', parts.badgeLine.childElementCount === 0);
}

/** Redraws the open card's messages once per frame — busy chats bring many updates at a time. */
function refreshUserCard(channel) {
  if (userCard?.channel !== channel || isCardRefreshScheduled) return;

  isCardRefreshScheduled = true;
  requestAnimationFrame(() => {
    isCardRefreshScheduled = false;
    if (userCard) renderCardMessages();
  });
}

/** The chatter's latest messages in this chat, newest at the bottom — as far as the chat keeps them. */
function renderCardMessages() {
  const { login, channel, followsEnd, parts } = userCard;
  const messages = channel.messages.filter(
    (message) => message.login === login && message.kind !== 'system',
  );
  parts.heading.textContent =
    messages.length > 0 ? `Messages here (${messages.length})` : 'No messages here yet';

  const { list } = parts;
  const anchor = followsEnd ? null : captureCardAnchor(list);
  const context = { ...renderContext(channel), canReply: false };
  const elements = new Map(
    messages.slice(-USER_CARD_MESSAGE_LIMIT).map((message) => {
      const element = renderMessage(message, context);
      // Names inside the card only mention — not a stop when tabbing through the card
      for (const author of element.querySelectorAll('.author')) author.tabIndex = -1;
      return [message, element];
    }),
  );
  list.replaceChildren(...elements.values());
  userCard.elements = elements;

  if (followsEnd) list.scrollTop = list.scrollHeight;
  else restoreCardAnchor(list, anchor);
}

/** The first message visible in the scrolled-up card and how far below the list's top it starts. */
function captureCardAnchor(list) {
  const top = list.getBoundingClientRect().top;
  const visible = [...(userCard.elements ?? [])].find(
    ([, element]) => element.getBoundingClientRect().bottom > top,
  );

  return visible
    ? {
        message: visible[0],
        offset: visible[1].getBoundingClientRect().top - top,
        scrollTop: list.scrollTop,
      }
    : { message: null, offset: 0, scrollTop: list.scrollTop };
}

/** Keeps that message where it was — the list drops its oldest messages as new ones arrive. */
function restoreCardAnchor(list, anchor) {
  const element = anchor.message && userCard.elements.get(anchor.message);
  if (!element) {
    list.scrollTop = anchor.scrollTop;
    return;
  }

  const top = list.getBoundingClientRect().top;
  list.scrollTop += element.getBoundingClientRect().top - top - anchor.offset;
}

function createCardLine(className, text) {
  const line = document.createElement('div');
  line.className = className;
  line.textContent = text;

  return line;
}

function createCardActions(login) {
  const mention = document.createElement('button');
  mention.type = 'button';
  mention.className = 'user-card-action';
  mention.dataset.cardAction = 'mention';
  mention.textContent = 'Mention';
  mention.disabled = dom.input.disabled;

  const profile = document.createElement('a');
  profile.className = 'user-card-action';
  profile.href = `${TWITCH_URL}/${login}`;
  profile.target = '_blank';
  profile.rel = 'noreferrer';
  profile.textContent = 'Twitch profile ↗';

  const actions = document.createElement('div');
  actions.className = 'user-card-actions';
  actions.append(mention, profile);

  return actions;
}

/** "Account created 8 May 2015 (11 years ago)" */
function describeAccountAge(createdAt) {
  const created = new Date(createdAt);
  const days = (Date.now() - created) / MS_PER_DAY;
  const months = days / DAYS_PER_MONTH;
  const age =
    months >= MONTHS_PER_YEAR
      ? CARD_AGE_FORMAT.format(-Math.floor(months / MONTHS_PER_YEAR), 'year')
      : months >= 1
        ? CARD_AGE_FORMAT.format(-Math.floor(months), 'month')
        : CARD_AGE_FORMAT.format(-Math.floor(days), 'day');

  return `Account created ${CARD_DATE_FORMAT.format(created)} (${age})`;
}

// ═══════════════════════════════════════════════════════════════════
// Alerts: highlight words, sound and flashing taskbar button
// ═══════════════════════════════════════════════════════════════════

/**
 * A new message of the shown chat that mentions the user or contains a highlight word, while the
 * chat window is in the background: its taskbar button flashes (without taking the keyboard focus)
 * and, if switched on, a chime plays. History and the user's own messages never alert.
 */
function alertIfAddressed(channel, message) {
  if (channel !== shown || message.isHistory || message.deleted || document.hasFocus()) return;

  const ownLogin = identity?.login ?? null;
  if (!isMention(message, ownLogin) && !hasHighlightWord(message, highlightPattern, ownLogin)) {
    return;
  }

  window.chrome?.webview?.postMessage(FLASH_WINDOW_MESSAGE);
  if (alertSettings.sound) alertSound.play();
}

function toggleAlertSettings() {
  if (dom.alertSettings.classList.contains('hidden')) openAlertSettings();
  else closeAlertSettings();
}

function openAlertSettings() {
  dom.highlightWords.value = formatHighlightWords(alertSettings.words);
  dom.alertSound.checked = alertSettings.sound;
  dom.alertSettings.classList.remove('hidden');
  dom.alertsButton.classList.add('is-open');
  dom.alertsButton.setAttribute('aria-expanded', 'true');
  dom.highlightWords.focus();
}

function closeAlertSettings() {
  applyAlertSettings();
  dom.alertSettings.classList.add('hidden');
  dom.alertsButton.classList.remove('is-open');
  dom.alertsButton.setAttribute('aria-expanded', 'false');
}

function applyAlertSettings() {
  const words = parseHighlightWords(dom.highlightWords.value);
  const sound = dom.alertSound.checked;
  const wordsChanged = words.join() !== alertSettings.words.join();
  if (!wordsChanged && sound === alertSettings.sound) return;

  alertSettings = { words, sound };
  saveAlertSettings(alertSettings);
  if (!wordsChanged) return;

  highlightPattern = createHighlightPattern(words);
  invalidateAll(); // messages already shown get or lose their highlight
}

/** Marks the affected messages deleted — also those of a history that is still loading. */
function moderate(channel, isAffected) {
  for (const message of channel.messages) {
    if (isAffected(message)) markDeleted(message);
  }
  channel.pendingModeration?.push(isAffected);
  refreshUserCard(channel); // its copies of the messages show the deletion too
}

function markDeleted(message) {
  if (message.kind === 'system') return;

  message.deleted = true;
  message.element?.classList.add('is-deleted');
}

function formatDuration(seconds) {
  if (seconds >= SECONDS_PER_DAY) return `${Math.round(seconds / SECONDS_PER_DAY)} d`;
  if (seconds >= SECONDS_PER_HOUR) return `${Math.round(seconds / SECONDS_PER_HOUR)} h`;
  if (seconds >= SECONDS_PER_MINUTE) return `${Math.round(seconds / SECONDS_PER_MINUTE)} min`;
  return `${seconds} s`;
}

function showReaderStatus(status) {
  const texts = {
    connecting: 'Connecting to chat…',
    disconnected: 'Chat disconnected — reconnecting…',
  };

  dom.status.textContent = texts[status] ?? '';
  dom.status.classList.toggle('hidden', !texts[status]);
}

function showWriterStatus(status) {
  if (status !== 'auth-failed') return;

  writer = null;
  identity = null;
  updateComposer();
  if (shown)
    addMessage(
      shown,
      createSystemMessage('Twitch rejected the login — log in again in the main window to chat'),
    );
}

/** 7TV edits arrive live; the chat tells about them like the 7TV extension does. */
function announceEmoteChange(roomId, { added, removed, renamed, actor }) {
  const channel = [...channels.values()].find((candidate) => candidate.roomId === roomId);
  if (!channel) return;

  const by = actor ? ` by ${actor}` : '';
  for (const name of added) addMessage(channel, createSystemMessage(`7TV: ${name} added${by}`));
  for (const name of removed) addMessage(channel, createSystemMessage(`7TV: ${name} removed${by}`));
  for (const { from, to } of renamed) {
    addMessage(channel, createSystemMessage(`7TV: ${from} renamed to ${to}${by}`));
  }
  invalidate(channel);
}

// ═══════════════════════════════════════════════════════════════════
// Login
// ═══════════════════════════════════════════════════════════════════

/** Reading works anonymously; sending needs the main window's Twitch login. */
function refreshIdentity() {
  // A login change during a lookup needs a fresh one — the running answer may already be stale
  if (identityRequest) {
    isIdentityRefreshQueued = true;
    return;
  }

  identityRequest = loadIdentity().finally(() => {
    identityRequest = null;
    if (!isIdentityRefreshQueued) return;

    isIdentityRefreshQueued = false;
    refreshIdentity();
  });
}

async function loadIdentity() {
  let data;
  try {
    const response = await fetch('/api/chat/identity');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    data = await response.json();
  } catch (error) {
    console.warn('Chat login could not be loaded:', error);
    scheduleIdentityRetry();
    return;
  }
  identityRetryAttempt = 0;

  const next = data.loggedIn ? { login: data.login, token: data.token } : null;
  if (next?.token === identity?.token) return;

  identity = next;
  writer?.close();
  writer = null;

  if (identity) {
    writer = new IrcConnection({
      credentials: identity,
      onMessage: handleWriterMessage,
      onStatus: showWriterStatus,
    });
    writer.connect();
    if (shown) writer.join(shown.login);
  }

  // Mentions and reply buttons depend on who is logged in
  invalidateAll();
  updateComposer();
  loadOwnTwitchEmotes();
}

/** A failed lookup is retried while the main window is logged in — sending must not stay disabled. */
function scheduleIdentityRetry() {
  clearTimeout(identityRetryTimer);
  if (!lastMainLoggedIn) return;

  const delay = Math.min(
    IDENTITY_RETRY_BASE_DELAY_MS * 2 ** identityRetryAttempt,
    IDENTITY_RETRY_MAX_DELAY_MS,
  );
  identityRetryAttempt += 1;
  identityRetryTimer = setTimeout(refreshIdentity, delay);
}

/** The Twitch emotes the user may send (globals, subscriptions) — for the picker and Tab completion. */
async function loadOwnTwitchEmotes() {
  ownTwitchEmotes = [];
  if (!identity) return;

  const sets = (await fetchChatApi('/api/chat/emotes')) ?? [];
  const byOwner = new Map();
  for (const { owner, emotes: setEmotes } of sets) {
    const key = owner ?? GLOBAL_TWITCH_OWNER;
    if (!byOwner.has(key)) byOwner.set(key, new Map());
    for (const { id, name } of setEmotes) {
      if (PLAIN_EMOTE_NAME.test(name)) byOwner.get(key).set(name, twitchEmote(id, name));
    }
  }

  ownTwitchEmotes = [...byOwner]
    .map(([owner, ownerEmotes]) => ({
      owner,
      emotes: [...ownerEmotes.values()].sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .filter((set) => set.emotes.length > 0);
}

// ═══════════════════════════════════════════════════════════════════
// Message list
// ═══════════════════════════════════════════════════════════════════

function show(channel) {
  if (channel === shown) return;

  keepDraft();
  shown = channel;
  resetCompletion();
  closeSuggestions();
  restoreDraft();
  // Sending needs the writing connection in the channel; joined once, it stays
  if (channel) writer?.join(channel.login);

  closeEmotePicker();
  closeUserCard();
  eventsView.expanded.clear();
  followChannelEvents();
  renderHeader();
  updateComposer();
  renderAll();
  // Cached messages were rendered before newer 7TV cosmetics of their senders arrived
  restyleAuthors(null);
}

// ═══════════════════════════════════════════════════════════════════
// Channel events
// ═══════════════════════════════════════════════════════════════════

/** Hermes topics are per room ID, which the shown channel may not have yet. */
function followChannelEvents() {
  if (shown?.roomId) eventFeed.watch(shown.login, shown.roomId);
  else eventFeed.stop();
}

function scheduleEventsRender() {
  if (isEventsRenderScheduled) return;

  isEventsRenderScheduled = true;
  requestAnimationFrame(() => {
    isEventsRenderScheduled = false;
    renderEvents();
  });
}

function renderEvents() {
  // The banners are redrawn: keyboard focus moves to the same control in the new ones
  const focused = dom.events.contains(document.activeElement)
    ? focusKey(document.activeElement)
    : null;

  renderChannelEvents(dom.events, channelEvents ?? {}, eventsView);

  if (focused) dom.events.querySelector(focused)?.focus();
}

function focusKey(element) {
  if (element.dataset.eventKey) return `[data-event-key="${CSS.escape(element.dataset.eventKey)}"]`;
  if (element.dataset.dismissEvent) {
    return `[data-dismiss-event="${CSS.escape(element.dataset.dismissEvent)}"]`;
  }

  return null;
}

function handleEventsClick(event) {
  const dismiss = event.target.closest('[data-dismiss-event]');
  if (dismiss) {
    eventsView.dismissed.add(dismiss.dataset.dismissEvent);
    renderEvents();
    return;
  }

  const summary = event.target.closest('[data-event-key]');
  if (!summary) return;

  const key = summary.dataset.eventKey;
  if (!eventsView.expanded.delete(key)) eventsView.expanded.add(key);
  renderEvents();
}

function tickEvents() {
  eventFeed.tick();
  if (!dom.events.classList.contains('hidden')) updateCountdowns(dom.events);
}

function renderContext(channel) {
  return {
    // Third-party emotes by name, then the channel's own Twitch emotes: Twitch leaves those
    // unmarked when the sender may not use them (e.g. a bot repeating "wkaLOVE")
    findEmote: (name, message) => {
      const roomChannel = message.sourceRoomId ? sourceChannel(message.sourceRoomId) : channel;
      const personalSetIds = message.userId ? cosmetics.personalSetIds(message.userId) : null;

      return (
        emotes.find(message.sourceRoomId ?? channel.roomId, name, personalSetIds) ??
        roomChannel?.twitchEmotes?.get(name)
      );
    },
    findBadge: (set, version, message) => {
      const key = `${set}/${version}`;
      const badges = message.sourceRoomId
        ? sourceChannel(message.sourceRoomId)?.badges
        : channel.badges;
      return badges?.get(key) ?? globalBadges.get(key);
    },
    // A shared chat message cheers with its own channel's cheermotes
    findCheermote: (word, message) =>
      findCheermote(message.sourceRoomId ? sourceChannel(message.sourceRoomId) : channel, word),
    findSource: sourceChannel,
    styleOf: (userId) => cosmetics.styleOf(userId),
    ownLogin: identity?.login ?? null,
    highlightPattern,
    canReply: Boolean(identity),
  };
}

/** "Cheer100" → the cheermote image of its tier and the tier's color, null for other words. */
function findCheermote(channel, word) {
  const cheer = parseCheerWord(word);
  const cheermote = cheer && channel?.cheermotes?.byPrefix.get(cheer.prefix);
  if (!cheermote) return null;

  const tier = cheermote.tiers.findLast((bits) => bits <= cheer.bits) ?? cheermote.tiers[0];
  const url = (scale) => cheermote.template.replace('TIER', tier).replace('SCALE', scale);
  const color = channel.cheermotes.colors.findLast((entry) => entry.bits <= cheer.bits)?.color;

  return {
    name: word,
    provider: PROVIDERS.twitch,
    scope: null,
    url: url('1'),
    srcset: `${url('1')} 1x, ${url('2')} 2x, ${url('4')} 4x`,
    largeUrl: url('4'),
    bits: cheer.bits,
    color: color ?? null,
  };
}

/**
 * The channel a shared chat message came from: a joined channel, or one looked up once by room ID
 * (its emotes and badges load with it, then the shown chat is redrawn).
 */
function sourceChannel(roomId) {
  const joined = [...channels.values()].find((channel) => channel.roomId === roomId);
  if (joined) return joined;
  if (sharedSources.has(roomId)) return sharedSources.get(roomId);

  if (!requestedSources.has(roomId)) {
    requestedSources.add(roomId);
    loadSharedSource(roomId);
  }
  return null;
}

async function loadSharedSource(roomId) {
  const [found] = (await fetchChatApi(`/api/chat/channels?ids=${roomId}`)) ?? [];
  if (!found) return;

  const [badges, cheermotes, twitchEmotes] = await Promise.all([
    fetchChatApi(`/api/chat/badges/${found.login}`),
    fetchCheermotes(found.login),
    fetchTwitchChannelEmotes(found.login),
  ]);
  const source = {
    login: found.login,
    displayName: found.displayName ?? found.login,
    badges: badges ? toBadgeMap(badges.channel) : new Map(),
    cheermotes,
    twitchEmotes,
  };
  sharedSources.set(roomId, source);
  if (!emotes.hasChannel(roomId)) await emotes.loadChannel(roomId);

  // Background chats too: their cached messages from this source lack its avatar, badges and emotes
  for (const channel of channels.values()) {
    if (channel.messages.some((message) => message.sourceRoomId === roomId)) invalidate(channel);
  }
}

/** 7TV cosmetics often arrive after a chatter's message — rendered names are restyled once per frame. */
function scheduleRestyle(userId) {
  if (userId === null) restyleEveryone = true;
  else (restyleUserIds ??= new Set()).add(userId);

  requestAnimationFrame(() => {
    if (!restyleEveryone && !restyleUserIds) return;

    restyleAuthors(restyleEveryone ? null : restyleUserIds);
    restyleEveryone = false;
    restyleUserIds = null;
  });
}

/** Re-applies 7TV paints and badges to the shown names of `userIds` (null: everyone). */
function restyleAuthors(userIds) {
  for (const author of dom.list.querySelectorAll('.author[data-user-id]')) {
    const { userId } = author.dataset;
    if (!userIds || userIds.has(userId)) applySevenTvStyle(author, cosmetics.styleOf(userId));
  }
  if (userCard) refreshUserCard(userCard.channel);
}

function elementOf(channel, message) {
  if (!message.element) {
    message.element = renderMessage(message, renderContext(channel));
    messagesByElement.set(message.element, message);
  }
  return message.element;
}

function addMessage(channel, message) {
  channel.messages.push(message);
  if (channel === shown) queueAppend(message);
  trimMessages(channel);
  if (message.login === userCard?.login) refreshUserCard(channel);
}

function trimMessages(channel) {
  const limit = channel === shown && !isPinned ? PAUSED_MESSAGE_LIMIT : LIVE_MESSAGE_LIMIT;
  const excess = channel.messages.length - limit;
  if (excess <= 0) return;

  const trimmed = channel.messages.splice(0, excess);
  for (const message of trimmed) {
    message.isTrimmed = true;
    message.element?.remove();
  }
  // The open card lists only what the chat still keeps
  if (trimmed.some((message) => message.login === userCard?.login)) refreshUserCard(channel);
}

/** Busy chats bring dozens of messages per second — they are added once per frame. */
function queueAppend(message) {
  if (needsFullRender) return;

  pendingAppends.push(message);
  // Frames stop while the window is hidden; past a full list, redrawing everything is cheaper
  if (pendingAppends.length > LIVE_MESSAGE_LIMIT) {
    pendingAppends = [];
    needsFullRender = true;
  }
  scheduleFlush();
}

function scheduleFlush() {
  if (isFlushScheduled) return;

  isFlushScheduled = true;
  requestAnimationFrame(flushAppends);
}

function flushAppends() {
  isFlushScheduled = false;
  if (needsFullRender) {
    refreshShown();
    return;
  }

  const messages = pendingAppends.filter((message) => !message.isTrimmed);
  pendingAppends = [];
  if (messages.length === 0 || !shown) return;

  dom.list.append(...messages.map((message) => elementOf(shown, message)));
  if (isPinned) {
    scrollToBottom();
  } else {
    unseenCount += messages.length;
    renderResumeButton();
  }
}

/** Draws the shown chat from scratch, at its newest message (a channel switch). */
function renderAll() {
  renderList();
  setPinned(true);
}

/** Redraws the shown chat in place: a paused chat keeps the message being read where it is. */
function refreshShown() {
  if (isPinned) {
    renderAll();
    return;
  }

  const anchor = captureScrollAnchor();
  renderList();
  restoreScrollAnchor(anchor);
}

function renderList() {
  pendingAppends = [];
  needsFullRender = false;

  dom.list.replaceChildren(...(shown?.messages.map((message) => elementOf(shown, message)) ?? []));
  dom.empty.classList.toggle('hidden', Boolean(shown));
}

/** The topmost message in view and its distance from the top of the list's viewport. */
function captureScrollAnchor() {
  const top = dom.scroller.getBoundingClientRect().top;
  const message = shown?.messages.find(
    (candidate) => candidate.element?.getBoundingClientRect().bottom > top,
  );

  return message ? { message, offset: message.element.getBoundingClientRect().top - top } : null;
}

function restoreScrollAnchor(anchor) {
  const element = anchor?.message.element;
  if (!element?.isConnected) return;

  const top = dom.scroller.getBoundingClientRect().top;
  dom.scroller.scrollTop += element.getBoundingClientRect().top - top - anchor.offset;
  lastScrollTop = dom.scroller.scrollTop;
}

/** Drops the rendered elements, e.g. after emotes or badges arrived — the shown chat is redrawn. */
function invalidate(channel) {
  refreshUserCard(channel);
  const anchor = channel === shown && !isPinned ? captureScrollAnchor() : null;
  for (const message of channel.messages) message.element = null;
  if (channel !== shown) return;

  if (anchor) {
    renderList();
    restoreScrollAnchor(anchor);
  } else {
    renderAll();
  }
}

/**
 * Redraws, in place, the messages of chatters whose 7TV personal emotes changed: of `userId`, or of
 * everyone holding `setId`. Collected per frame.
 */
function schedulePersonalRerender({ setId, userId }) {
  const isFirstChange = !changedPersonalSets;
  changedPersonalSets ??= new Set();
  changedPersonalSetUsers ??= new Set();
  if (setId) changedPersonalSets.add(setId);
  if (userId) changedPersonalSetUsers.add(userId);
  if (!isFirstChange) return;

  requestAnimationFrame(() => {
    const sets = changedPersonalSets;
    const users = changedPersonalSetUsers;
    changedPersonalSets = null;
    changedPersonalSetUsers = null;

    rerenderWhere((message) => {
      if (!message.userId) return false;
      if (users.has(message.userId)) return true;

      const setIds = cosmetics.personalSetIds(message.userId);
      return Boolean(setIds) && [...sets].some((changedId) => setIds.has(changedId));
    });
  });
}

function rerenderWhere(isAffected) {
  for (const channel of channels.values()) {
    for (const message of channel.messages) {
      if (!message.element || !isAffected(message)) continue;

      const previous = message.element;
      message.element = null;
      if (channel === shown && previous.isConnected)
        previous.replaceWith(elementOf(channel, message));
    }
  }
  if (userCard) refreshUserCard(userCard.channel);
}

function invalidateAll() {
  for (const channel of channels.values()) invalidate(channel);
}

// ═══════════════════════════════════════════════════════════════════
// Scrolling: pinned to the newest message until the user scrolls up
// ═══════════════════════════════════════════════════════════════════

function scrollToBottom() {
  dom.scroller.scrollTop = dom.scroller.scrollHeight;
  lastScrollTop = dom.scroller.scrollTop;
}

function setPinned(pinned) {
  isPinned = pinned;
  if (pinned) {
    unseenCount = 0;
    scrollToBottom();
    if (shown) trimMessages(shown);
  }
  renderResumeButton();
}

function handleScroll() {
  const { scrollTop, scrollHeight, clientHeight } = dom.scroller;
  const distance = scrollHeight - scrollTop - clientHeight;

  // Only scrolling up pauses — trimming old messages or late-loading images move the list too
  if (distance < PINNED_THRESHOLD_PX) {
    if (!isPinned) setPinned(true);
  } else if (scrollTop < lastScrollTop && isPinned) {
    setPinned(false);
  }
  lastScrollTop = scrollTop;
}

function renderResumeButton() {
  dom.resume.classList.toggle('hidden', isPinned);
  dom.resume.textContent =
    unseenCount > 0
      ? `↓ ${unseenCount > LIVE_MESSAGE_LIMIT ? `${LIVE_MESSAGE_LIMIT}+` : unseenCount} new messages`
      : '↓ Chat paused';
}

// ═══════════════════════════════════════════════════════════════════
// Header
// ═══════════════════════════════════════════════════════════════════

function renderHeader() {
  dom.avatar.classList.toggle('hidden', !shown);
  dom.twitchChat.classList.toggle('hidden', !shown);
  if (shown) dom.avatar.src = `/api/avatar/${shown.login}`;
  dom.name.textContent = shown?.displayName ?? 'No stream in focus';
  document.title = shown ? `${shown.displayName} – Chat` : 'Chat';
  renderRoomModes();
}

function renderRoomModes() {
  const state = shown?.roomState ?? {};
  const modes = [];
  const followersMinutes = Number(state['followers-only'] ?? -1);
  const slowSeconds = Number(state.slow ?? 0);

  if (state['emote-only'] === '1') modes.push('Emote-only');
  if (state['subs-only'] === '1') modes.push('Subscribers-only');
  if (followersMinutes === 0) modes.push('Followers-only');
  if (followersMinutes > 0)
    modes.push(`Followers-only (${formatDuration(followersMinutes * SECONDS_PER_MINUTE)})`);
  if (slowSeconds > 0) modes.push(`Slow (${formatDuration(slowSeconds)})`);
  if (state.r9k === '1') modes.push('Unique messages');

  dom.modes.textContent = modes.join(' · ');
}

// ═══════════════════════════════════════════════════════════════════
// Composer: sending, replies, Tab completion, sent history
// ═══════════════════════════════════════════════════════════════════

function updateComposer() {
  dom.input.disabled = !identity || !shown;
  dom.emoteButton.classList.toggle('hidden', dom.input.disabled);
  if (dom.input.disabled) {
    closeEmotePicker();
    closeSuggestions();
  }
  if (!identity) dom.input.placeholder = 'Log in to Twitch in the main window to chat';
  else dom.input.placeholder = shown ? `Send a message as ${identity.login}` : '';
}

function sendMessage() {
  const text = dom.input.value.trim();
  if (!text || !shown || !writer) return;

  // Twitch's other chat commands are no longer available over IRC
  if (text.startsWith('/') && !text.startsWith(ME_COMMAND)) {
    addMessage(
      shown,
      createSystemMessage(
        `Only /me works here — use Twitch's chat (↗ above) for ${text.split(' ')[0]}`,
      ),
    );
    return;
  }

  const body = text.startsWith(ME_COMMAND)
    ? `\u0001ACTION ${text.slice(ME_COMMAND.length)}\u0001`
    : text;
  const tags = reply ? `@reply-parent-msg-id=${reply.id} ` : '';
  if (!writer.send(`${tags}PRIVMSG #${shown.login} :${body}`)) {
    addMessage(
      shown,
      createSystemMessage('Not connected to Twitch chat yet — try again in a moment'),
    );
    return;
  }

  sentHistory.push(text);
  if (sentHistory.length > SENT_HISTORY_LIMIT) sentHistory.shift();
  sentHistoryIndex = -1;
  dom.input.value = '';
  closeSuggestions();
  cancelReply();
}

/** What is being written belongs to its channel — the chat follows the marked stream, also mid-sentence. */
function keepDraft() {
  if (shown) shown.draft = { text: dom.input.value, reply };
}

function restoreDraft() {
  const { text = '', reply: draftReply = null } = shown?.draft ?? {};
  dom.input.value = text;
  sentHistoryIndex = -1;

  if (draftReply) showReply(draftReply);
  else cancelReply();
}

function startReply(message) {
  if (!identity) return;

  showReply(message);
  dom.input.focus();
}

function showReply(message) {
  reply = message;
  dom.replyText.textContent = `Replying to @${message.displayName}: ${message.text}`;
  dom.replyBar.classList.remove('hidden');
}

function cancelReply() {
  reply = null;
  dom.replyBar.classList.add('hidden');
}

function insertMention(login) {
  if (dom.input.disabled) return;

  const separator = dom.input.value && !dom.input.value.endsWith(' ') ? ' ' : '';
  dom.input.value += `${separator}@${login} `;
  dom.input.focus();
}

/** Tab completes the word before the cursor — emotes and recent chatters, @ for chatters only. */
function complete(backwards) {
  const { value, selectionStart } = dom.input;

  // Clicked elsewhere, pasted, edited: the last completion no longer applies — start a new one
  if (completion && (value !== completion.value || selectionStart !== completion.cursor)) {
    resetCompletion();
  }

  if (!completion) {
    const start = value.lastIndexOf(' ', selectionStart - 1) + 1;
    const word = value.slice(start, selectionStart);
    if (!word) return;

    const candidates = completionCandidates(word);
    if (candidates.length === 0) return;

    completion = { start, candidates, index: backwards ? candidates.length - 1 : 0 };
  } else {
    const step = backwards ? -1 : 1;
    completion.index =
      (completion.index + step + completion.candidates.length) % completion.candidates.length;
  }

  const cursor = replaceWord(completion.start, completion.candidates[completion.index]);
  completion.value = dom.input.value;
  completion.cursor = cursor;
}

/** Replaces the word starting at `start` with `text` and a space; returns the new cursor. */
function replaceWord(start, text) {
  const { value } = dom.input;
  const replacement = `${text} `;
  const end = value.indexOf(' ', start);
  const rest = end === -1 ? '' : value.slice(end + 1);
  dom.input.value = value.slice(0, start) + replacement + rest;

  const cursor = start + replacement.length;
  dom.input.setSelectionRange(cursor, cursor);
  return cursor;
}

function completionCandidates(word) {
  const isMentionWord = word.startsWith(MENTION_PREFIX);
  const prefix = (isMentionWord ? word.slice(1) : word).toLowerCase();
  const chatters = matchingChatters(prefix);
  if (isMentionWord) return chatters.map((name) => `${MENTION_PREFIX}${name}`);

  const emoteNames = sendableEmotes()
    .map((emote) => emote.name)
    .filter((name) => name.toLowerCase().startsWith(prefix))
    .sort(byLengthThenName);
  return [...new Set([...emoteNames, ...chatters])];
}

/** Recent chatters by login or display name, most recent first — as a mention needs to name them. */
function matchingChatters(prefix) {
  // A localized display name is matched too, but a mention needs the login
  return [...shown.chatters]
    .reverse()
    .filter(
      ([login, displayName]) =>
        login.startsWith(prefix) || displayName.toLowerCase().startsWith(prefix),
    )
    .map(([login, displayName]) => (displayName.toLowerCase() === login ? displayName : login));
}

/** The emotes one can send in the shown channel, one per name: channel, own Twitch, then global. */
function sendableEmotes() {
  const usable = emotes.usable(shown.roomId);
  const byName = new Map();
  for (const emote of [
    ...usable.channel,
    ...ownTwitchEmotes.flatMap((set) => set.emotes),
    ...usable.global,
  ]) {
    if (!byName.has(emote.name)) byName.set(emote.name, emote);
  }
  return [...byName.values()];
}

/** Shorter names first — "xqc" + Tab should offer xqcL before xqcLongEmoteName. */
function byLengthThenName(a, b) {
  return a.length - b.length || a.localeCompare(b);
}

function resetCompletion() {
  completion = null;
}

function recallSent(direction) {
  if (sentHistory.length === 0) return;

  const index = sentHistoryIndex === -1 ? sentHistory.length : sentHistoryIndex;
  const next = Math.min(Math.max(index + direction, 0), sentHistory.length);
  sentHistoryIndex = next === sentHistory.length ? -1 : next;
  dom.input.value = sentHistoryIndex === -1 ? '' : sentHistory[sentHistoryIndex];
}

function handleComposerKey(event) {
  if (suggestions && handleSuggestionKey(event)) return;

  if (event.key === 'Tab') {
    event.preventDefault();
    complete(event.shiftKey);
    return;
  }
  if (event.key !== 'Shift') resetCompletion();

  if (event.key === 'Escape' && reply) {
    event.preventDefault();
    cancelReply();
  } else if (event.key === 'ArrowUp' && (!dom.input.value || sentHistoryIndex !== -1)) {
    event.preventDefault();
    recallSent(-1);
  } else if (event.key === 'ArrowDown' && sentHistoryIndex !== -1) {
    event.preventDefault();
    recallSent(1);
  }
}

// ═══════════════════════════════════════════════════════════════════
// Suggestions: ":kek" lists matching emotes, "@" recent chatters
// ═══════════════════════════════════════════════════════════════════

/** Lists what the word at the cursor may become — runs after every edit of the input. */
function updateSuggestions() {
  const { value, selectionStart } = dom.input;
  const start = value.lastIndexOf(' ', selectionStart - 1) + 1;
  const word = value.slice(start, selectionStart);
  const items = suggestionsFor(word);
  if (items.length === 0) {
    closeSuggestions();
    return;
  }

  suggestions = { start, items, index: 0 };
  renderSuggestions();
}

/** [{ text, emote? }] for ":query" (emotes) or "@query" (chatters), otherwise none. */
function suggestionsFor(word) {
  if (!shown) return [];

  if (word.startsWith(MENTION_PREFIX)) {
    return matchingChatters(word.slice(1).toLowerCase())
      .slice(0, SUGGESTION_LIMIT)
      .map((name) => ({ text: `${MENTION_PREFIX}${name}` }));
  }

  const query = word.slice(1).toLowerCase();
  if (!word.startsWith(EMOTE_SUGGESTION_PREFIX) || query.length < EMOTE_QUERY_MIN_LENGTH) return [];

  // Like Twitch: names containing the query, those starting with it first
  const rank = (emote) => (emote.name.toLowerCase().startsWith(query) ? 0 : 1);
  return sendableEmotes()
    .filter((emote) => emote.name.toLowerCase().includes(query))
    .sort((a, b) => rank(a) - rank(b) || byLengthThenName(a.name, b.name))
    .slice(0, SUGGESTION_LIMIT)
    .map((emote) => ({ text: emote.name, emote }));
}

function renderSuggestions() {
  dom.suggestions.replaceChildren(...suggestions.items.map(createSuggestionItem));
  dom.suggestions.scrollTop = 0;
  dom.suggestions.classList.remove('hidden');
  highlightSuggestion(0);
}

function createSuggestionItem({ text, emote }, index) {
  const item = document.createElement('div');
  item.className = 'suggestion';
  item.dataset.index = String(index);
  item.setAttribute('role', 'option');

  if (emote) {
    const image = document.createElement('img');
    image.className = 'suggestion-image';
    image.alt = '';
    image.decoding = 'async';
    image.srcset = emote.srcset;
    image.src = emote.url;
    item.append(image);
  }

  const name = document.createElement('span');
  name.className = 'suggestion-name';
  name.textContent = text;
  item.append(name);

  if (emote) {
    const source = document.createElement('span');
    source.className = 'suggestion-source';
    source.textContent = emote.provider;
    item.append(source);
  }
  return item;
}

function highlightSuggestion(index) {
  suggestions.index = index;
  for (const item of dom.suggestions.children) {
    item.setAttribute('aria-selected', String(Number(item.dataset.index) === index));
  }
  dom.suggestions.children[index].scrollIntoView({ block: 'nearest' });
}

function acceptSuggestion(index) {
  const { start, items } = suggestions;
  closeSuggestions();
  replaceWord(start, items[index].text);
}

function closeSuggestions() {
  suggestions = null;
  dom.suggestions.classList.add('hidden');
  dom.suggestions.replaceChildren();
}

/** ↑/↓ choose, Tab/Enter take the chosen one, Esc closes — true when the key was used. */
function handleSuggestionKey(event) {
  const count = suggestions.items.length;
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];

  if (step) {
    highlightSuggestion((suggestions.index + step + count) % count);
  } else if (event.key === 'Tab' || event.key === 'Enter') {
    acceptSuggestion(suggestions.index);
  } else if (event.key === 'Escape') {
    closeSuggestions();
  } else {
    // Moving the cursor leaves the word; typing reopens the list via the input event
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) closeSuggestions();
    return false;
  }

  event.preventDefault();
  return true;
}

// ═══════════════════════════════════════════════════════════════════
// Emote picker: the channel's emotes, the user's Twitch emotes, global emotes
// ═══════════════════════════════════════════════════════════════════

function toggleEmotePicker() {
  if (dom.emotePicker.classList.contains('hidden')) openEmotePicker();
  else closeEmotePicker();
}

function openEmotePicker() {
  if (!shown || !identity) return;

  dom.emoteSearch.value = '';
  renderEmotePicker();
  dom.emotePicker.classList.remove('hidden');
  dom.emoteButton.classList.add('is-open');
  dom.emoteSearch.focus();
}

function closeEmotePicker() {
  dom.emotePicker.classList.add('hidden');
  dom.emoteButton.classList.remove('is-open');
}

/** All picker sections: Twitch (the shown channel's emotes first, Twitch's own last), then 7TV, BTTV, FFZ. */
function pickerSections() {
  const usable = emotes.usable(shown.roomId);
  const rank = (set) =>
    set.owner === shown.displayName ? 0 : set.owner === GLOBAL_TWITCH_OWNER ? 2 : 1;
  const twitchSets = [...ownTwitchEmotes].sort(
    (a, b) => rank(a) - rank(b) || a.owner.localeCompare(b.owner),
  );

  return [
    ...twitchSets.map((set) => ({
      provider: PROVIDERS.twitch,
      title: set.owner === GLOBAL_TWITCH_OWNER ? 'Twitch' : set.owner,
      emotes: set.emotes,
    })),
    ...PICKER_TABS.filter((tab) => tab.provider !== PROVIDERS.twitch).flatMap(({ provider }) => [
      {
        provider,
        title: shown.displayName,
        emotes: usable.channel.filter((emote) => emote.provider === provider),
      },
      {
        provider,
        title: 'Global',
        emotes: usable.global.filter((emote) => emote.provider === provider),
      },
    ]),
  ].filter((section) => section.emotes.length > 0);
}

/** One tab per provider; a search looks through all of them. */
function renderEmotePicker() {
  const query = dom.emoteSearch.value.trim().toLowerCase();
  const sections = pickerSections();
  const tabs = PICKER_TABS.filter((tab) =>
    sections.some((section) => section.provider === tab.provider),
  );
  if (!tabs.some((tab) => tab.provider === pickerProvider)) pickerProvider = tabs[0]?.provider;

  dom.emotePickerTabs.replaceChildren(
    ...tabs.map(({ provider, label }) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'emote-picker-tab';
      tab.dataset.provider = provider;
      tab.textContent = label;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(!query && provider === pickerProvider));
      return tab;
    }),
  );

  const labelOf = (provider) => PICKER_TABS.find((tab) => tab.provider === provider).label;
  const nodes = sections.flatMap(({ provider, title, emotes: sectionEmotes }) => {
    if (!query && provider !== pickerProvider) return [];

    const matching = query
      ? sectionEmotes.filter((emote) => emote.name.toLowerCase().includes(query))
      : sectionEmotes;
    if (matching.length === 0) return [];

    const heading = document.createElement('div');
    heading.className = 'emote-picker-title';
    heading.textContent = query ? `${labelOf(provider)} · ${title}` : title;
    const grid = document.createElement('div');
    grid.className = 'emote-picker-grid';
    grid.append(...matching.map(createPickerItem));
    return [heading, grid];
  });

  if (nodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'emote-picker-empty';
    empty.textContent = 'No emotes found';
    nodes.push(empty);
  }
  dom.emotePickerList.replaceChildren(...nodes);
  dom.emotePickerList.scrollTop = 0;
}

function selectPickerTab(provider) {
  pickerProvider = provider;
  dom.emoteSearch.value = '';
  renderEmotePicker();
}

function createPickerItem(emote) {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'emote-picker-item';
  item.dataset.name = emote.name;
  item.title = `${emote.name} · ${emote.provider}`;

  const image = document.createElement('img');
  image.alt = emote.name;
  image.loading = 'lazy'; // before src — big channels have a thousand emotes
  image.decoding = 'async';
  image.srcset = emote.srcset;
  image.src = emote.url;
  item.append(image);
  return item;
}

/** Puts an emote at the cursor, with spaces around it so it stays its own word. */
function insertEmote(name) {
  const { value, selectionStart, selectionEnd } = dom.input;
  const before = value.slice(0, selectionStart);
  const after = value.slice(selectionEnd);
  const text = `${before && !before.endsWith(' ') ? ' ' : ''}${name} `;

  dom.input.value = `${before}${text}${after.trimStart()}`;
  const cursor = before.length + text.length;
  dom.input.setSelectionRange(cursor, cursor);
}

function handleEmoteSearchKey(event) {
  if (event.key !== 'Escape' && event.key !== 'Enter') return;

  event.preventDefault();
  closeEmotePicker();
  dom.input.focus();
}

// ═══════════════════════════════════════════════════════════════════
// Emote hover card
// ═══════════════════════════════════════════════════════════════════

function showEmoteCard(image) {
  const emote = emoteOfImage(image);
  if (!emote) return;

  const scope = emote.scope ? ` · ${SCOPE_LABELS[emote.scope]}` : '';
  const overlay = emote.zeroWidth ? ' · Zero-width' : '';
  const picture = document.createElement('img');
  picture.className = 'emote-card-image';
  picture.src = emote.largeUrl;
  picture.alt = '';
  const name = document.createElement('div');
  name.className = 'emote-card-name';
  name.textContent = emote.name;
  const source = document.createElement('div');
  source.className = 'emote-card-source';
  source.textContent = `${emote.provider}${emote.provider === PROVIDERS.twitch ? '' : scope}${overlay}`;
  dom.emoteCard.replaceChildren(picture, name, source);
  dom.emoteCard.classList.remove('hidden');

  // Above the emote, or below when there is no room
  const target = image.getBoundingClientRect();
  const card = dom.emoteCard.getBoundingClientRect();
  const left = Math.min(
    Math.max(CARD_GAP_PX, target.left + target.width / 2 - card.width / 2),
    innerWidth - card.width - CARD_GAP_PX,
  );
  const above = target.top - card.height - CARD_GAP_PX;
  dom.emoteCard.style.left = `${left}px`;
  dom.emoteCard.style.top = `${above >= CARD_GAP_PX ? above : target.bottom + CARD_GAP_PX}px`;
}

function hideEmoteCard() {
  dom.emoteCard.classList.add('hidden');
}

// ═══════════════════════════════════════════════════════════════════
// Events
// ═══════════════════════════════════════════════════════════════════

function bindEvents() {
  dom.scroller.addEventListener('scroll', handleScroll, { passive: true });
  dom.events.addEventListener('click', handleEventsClick);
  setInterval(tickEvents, EVENTS_CLOCK_MS);
  dom.resume.addEventListener('click', () => setPinned(true));

  // Late-loading emotes and window resizes change the height — stay at the bottom when pinned
  const keepPinned = new ResizeObserver(() => {
    if (isPinned) scrollToBottom();
  });
  keepPinned.observe(dom.list);
  keepPinned.observe(dom.scroller);

  dom.list.addEventListener('click', (event) => {
    const author = event.target.closest('.author');
    if (author) {
      // Shift+click: straight into the input, as before the user card
      if (event.shiftKey) insertMention(author.dataset.login);
      else openUserCard(author);
      return;
    }

    const replyButton = event.target.closest('.reply-button');
    const message = replyButton && messagesByElement.get(replyButton.closest('.message'));
    if (message) startReply(message);
  });

  dom.list.addEventListener('mouseover', (event) => {
    if (event.target.matches('img.emote')) showEmoteCard(event.target);
  });
  dom.list.addEventListener('mouseout', (event) => {
    if (event.target.matches('img.emote')) hideEmoteCard();
  });
  dom.scroller.addEventListener('scroll', hideEmoteCard, { passive: true });

  dom.twitchChat.addEventListener('click', () => {
    if (shown) window.open(`${TWITCH_POPOUT_URL}/${shown.login}/chat?popout=`, 'sd-twitch-chat');
  });

  dom.alertsButton.addEventListener('click', toggleAlertSettings);
  dom.highlightWords.addEventListener('change', applyAlertSettings);
  dom.alertSound.addEventListener('change', applyAlertSettings);
  dom.alertSettings.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeAlertSettings();
  });
  document.addEventListener('pointerdown', (event) => {
    if (dom.alertSettings.classList.contains('hidden')) return;
    if (dom.alertSettings.contains(event.target) || dom.alertsButton.contains(event.target)) return;

    closeAlertSettings();
  });

  dom.emoteButton.addEventListener('click', toggleEmotePicker);
  dom.emoteSearch.addEventListener('input', renderEmotePicker);
  dom.emoteSearch.addEventListener('keydown', handleEmoteSearchKey);
  dom.emotePickerTabs.addEventListener('click', (event) => {
    const tab = event.target.closest('.emote-picker-tab');
    if (tab) selectPickerTab(tab.dataset.provider);
  });
  dom.emotePickerList.addEventListener('click', (event) => {
    const item = event.target.closest('.emote-picker-item');
    if (item) insertEmote(item.dataset.name);
  });
  // A click elsewhere closes the picker
  document.addEventListener('pointerdown', (event) => {
    if (dom.emotePicker.classList.contains('hidden')) return;
    if (dom.emotePicker.contains(event.target) || dom.emoteButton.contains(event.target)) return;

    closeEmotePicker();
  });

  dom.userCard.addEventListener('click', (event) => {
    const action = event.target.closest('[data-card-action]')?.dataset.cardAction;
    if (action === 'close') closeUserCard();
    if (action === 'mention' || event.target.closest('.author')) {
      insertMention(userCard.login);
      closeUserCard();
    }
  });
  dom.userCard.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeUserCard();
  });
  // A click elsewhere closes the card — a click on another name opens that one instead
  document.addEventListener('pointerdown', (event) => {
    if (!userCard || dom.userCard.contains(event.target)) return;
    if (event.target.closest('.message-list .author')) return;

    closeUserCard();
  });

  dom.replyCancel.addEventListener('click', cancelReply);
  dom.input.addEventListener('keydown', handleComposerKey);
  dom.input.addEventListener('input', updateSuggestions);
  dom.input.addEventListener('blur', closeSuggestions);
  dom.input.addEventListener('pointerdown', closeSuggestions);
  // Clicking a suggestion must not take the focus from the input (its blur closes the list)
  dom.suggestions.addEventListener('pointerdown', (event) => event.preventDefault());
  dom.suggestions.addEventListener('mousemove', (event) => {
    const item = event.target.closest('.suggestion');
    if (item && Number(item.dataset.index) !== suggestions?.index) {
      highlightSuggestion(Number(item.dataset.index));
    }
  });
  dom.suggestions.addEventListener('click', (event) => {
    const item = event.target.closest('.suggestion');
    if (item && suggestions) acceptSuggestion(Number(item.dataset.index));
  });
  dom.form.addEventListener('submit', (event) => {
    event.preventDefault();
    sendMessage();
  });

  // A mouse click must not leave the button focused (focus ring on the next key press)
  document.addEventListener('click', (event) => {
    if (event.detail > 0) event.target.closest('button')?.blur();
  });

  // Dropped files or links must not replace the chat page
  window.addEventListener('dragover', (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  });
  window.addEventListener('drop', (event) => event.preventDefault());
}

document.addEventListener('DOMContentLoaded', init);
