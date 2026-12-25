// ═══════════════════════════════════════════════════════════════════
// Twitch's Hermes socket (the successor of PubSub) — live events by topic, usable without login
// ═══════════════════════════════════════════════════════════════════

const HERMES_URL = 'wss://hermes.twitch.tv/v1?clientId=kimne78kx3ncx6brgo4mv6wki5h1ko';
// Hermes announces its keepalive interval; this many of them without any frame means the socket is dead
const MISSED_KEEPALIVES = 2;
const DEFAULT_KEEPALIVE_SECONDS = 15;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const MS_PER_SECOND = 1000;
// Topics no longer wanted that a socket may carry before a new one replaces it
const MAX_OBSOLETE_TOPICS = 20;

/**
 * One socket for a set of topics; it reconnects by itself. No unsubscribe is known: a topic no
 * longer wanted stays subscribed with its notifications dropped, until many of them add up.
 *
 * @param {{ onConnected?: () => void,
 *           onNotification: (topic: string, payload: object) => void }} options
 *   `onConnected` runs after every connect, once the topics are subscribed
 */
export function createHermesConnection({ onConnected, onNotification }) {
  let wanted = new Set();
  let socket = null;
  let subscriptions = null; // subscription id → topic, null until the socket is welcomed
  let keepaliveMs = DEFAULT_KEEPALIVE_SECONDS * MS_PER_SECOND;
  let watchdog = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;

  function setTopics(topics) {
    wanted = new Set(topics);

    if (wanted.size === 0) {
      close();
      return;
    }

    const obsolete = [...(subscriptions?.values() ?? [])].filter((topic) => !wanted.has(topic));
    if (obsolete.length > MAX_OBSOLETE_TOPICS) closeSocket();

    if (subscriptions) subscribeMissing();
    else if (!socket && !reconnectTimer) connect();
  }

  function close() {
    wanted = new Set();
    closeSocket();
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempt = 0;
  }

  function closeSocket() {
    clearTimeout(watchdog);
    subscriptions = null;
    if (!socket) return;

    socket.onmessage = socket.onclose = null;
    socket.close();
    socket = null;
  }

  function connect() {
    reconnectTimer = null;
    keepaliveMs = DEFAULT_KEEPALIVE_SECONDS * MS_PER_SECOND;
    socket = new WebSocket(HERMES_URL);
    socket.onmessage = ({ data }) => receive(data);
    socket.onclose = reconnect;
    armWatchdog();
  }

  function reconnect() {
    closeSocket();

    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);
    reconnectAttempt++;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, delay);
  }

  function armWatchdog() {
    clearTimeout(watchdog);
    watchdog = setTimeout(reconnect, keepaliveMs * MISSED_KEEPALIVES);
  }

  function receive(data) {
    const message = parseJson(data);

    switch (message?.type) {
      case 'welcome':
        keepaliveMs = (message.welcome?.keepaliveSec ?? DEFAULT_KEEPALIVE_SECONDS) * MS_PER_SECOND;
        reconnectAttempt = 0;
        subscriptions = new Map();
        subscribeMissing();
        onConnected?.();
        break;
      case 'notification': {
        const topic = subscriptions?.get(message.notification?.subscription?.id);
        const payload = parseJson(message.notification?.pubsub);
        if (wanted.has(topic) && payload) onNotification(topic, payload);
        break;
      }
      case 'reconnect':
        reconnect();
        return;
    }
    if (socket) armWatchdog();
  }

  function subscribeMissing() {
    const subscribed = new Set(subscriptions.values());
    for (const topic of wanted) {
      if (subscribed.has(topic)) continue;

      const id = crypto.randomUUID();
      subscriptions.set(id, topic);
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          id: crypto.randomUUID(),
          subscribe: { id, type: 'pubsub', pubsub: { topic } },
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }

  return { setTopics, close };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
