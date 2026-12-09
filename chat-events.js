// ═══════════════════════════════════════════════════════════════════
// Channel events — poll, prediction, pinned message and hype train of the shown chat, as Twitch
// shows them above its chat. Live updates come over Twitch's Hermes socket (the successor of
// PubSub, usable without login), the state at connect time from the host (GQL).
// ═══════════════════════════════════════════════════════════════════

const HERMES_URL = 'wss://hermes.twitch.tv/v1?clientId=kimne78kx3ncx6brgo4mv6wki5h1ko';
const TOPICS = {
  poll: 'polls',
  prediction: 'predictions-channel-v1',
  pin: 'pinned-chat-updates-v1',
  hypeTrain: 'hype-train-events-v2',
};
// Hermes announces its keepalive interval; this many of them without any frame means the socket is dead
const MISSED_KEEPALIVES = 2;
const DEFAULT_KEEPALIVE_SECONDS = 15;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30_000;
// An ended poll or a resolved prediction keeps showing its result this long
const RESULT_LINGER_MS = 60_000;
const MS_PER_SECOND = 1000;

// endedTrainId: the last train Twitch reported as ended — it sends progress for it even after that
const EMPTY_STATE = Object.freeze({
  poll: null,
  prediction: null,
  pin: null,
  hypeTrain: null,
  endedTrainId: null,
});

// ─── Normalized events ─────────────────────────────────────────────
// poll:       { id, title, status, isShown, startedAt, endsAt, endedAt, choices: [{ id, title, votes }], totalVotes }
// prediction: { id, title, status, isShown, startedAt, locksAt, endedAt, outcomes: [{ id, title, points, users }],
//               winnerId }
// pin:        { id, text, sender, color, endsAt, updatedAt }
// hypeTrain:  { id, level, value, goal, expiresAt }
// Times are epoch milliseconds (null: open-ended).

// Status order of a poll and a prediction: an update never moves an event back. Statuses not listed
// (e.g. a canceled prediction) count as final.
const POLL_STAGES = { ACTIVE: 0, COMPLETED: 1, TERMINATED: 1 };
const PREDICTION_STAGES = { ACTIVE: 0, LOCKED: 1, RESOLVE_PENDING: 2, RESOLVED: 3 };
const POLL_OPEN = new Set(['ACTIVE']);
const PREDICTION_OPEN = new Set(['ACTIVE', 'LOCKED', 'RESOLVE_PENDING']);

function epochOf(isoTime) {
  return isoTime ? Date.parse(isoTime) : null;
}

/**
 * Status-dependent fields. An ended poll or prediction shows its result for a while; one in an
 * unknown status stays in the state for as long, hidden, so older updates cannot bring it back.
 */
function withStatus(event, stages, openStatuses, now) {
  event.isShown = event.status in stages;
  if (!openStatuses.has(event.status)) event.endedAt ??= now;

  return event;
}

function stageOf(event, stages) {
  return stages[event.status] ?? Number.POSITIVE_INFINITY;
}

/**
 * Whether `candidate` is older than `current` — e.g. a notification buffered while the snapshot
 * loaded: an earlier poll or prediction, or an earlier state of the same one. Votes and points only
 * grow while the status stays the same.
 */
function isOutdated(current, candidate, stages, progressOf) {
  if (!current || !candidate) return false;
  if (current.id !== candidate.id) return (candidate.startedAt ?? 0) < (current.startedAt ?? 0);

  const currentStage = stageOf(current, stages);
  const candidateStage = stageOf(candidate, stages);

  return (
    candidateStage < currentStage ||
    (candidateStage === currentStage && progressOf(candidate) < progressOf(current))
  );
}

const pollProgress = (poll) => poll.totalVotes;
const predictionProgress = (prediction) =>
  prediction.outcomes.reduce((sum, outcome) => sum + outcome.points, 0);

function newerPoll(current, candidate) {
  return isOutdated(current, candidate, POLL_STAGES, pollProgress) ? current : candidate;
}

function newerPrediction(current, candidate) {
  return isOutdated(current, candidate, PREDICTION_STAGES, predictionProgress)
    ? current
    : candidate;
}

/**
 * A train only moves forward. Another train expires later — one starts only after the previous
 * one ended, so an earlier expiry marks an update of the previous train.
 */
function newerHypeTrain(current, candidate) {
  if (!current || !candidate) return candidate;
  if (current.id !== candidate.id) {
    return (candidate.expiresAt ?? 0) < (current.expiresAt ?? 0) ? current : candidate;
  }

  const isBehind =
    candidate.level < current.level ||
    (candidate.level === current.level && candidate.value < current.value);

  return isBehind ? current : candidate;
}

function withHypeTrain(state, train) {
  if (train?.id && train.id === state.endedTrainId) return state;

  const hypeTrain = newerHypeTrain(state.hypeTrain, train);
  return hypeTrain === state.hypeTrain ? state : { ...state, hypeTrain };
}

/** Another pin replaces the shown one only when it was pinned or changed later. */
function newerPin(current, candidate) {
  if (!current || current.id === candidate.id) return candidate;

  return (candidate.updatedAt ?? 0) < (current.updatedAt ?? 0) ? current : candidate;
}

function pollFromHermes(poll, now) {
  return withStatus(
    {
      id: poll.poll_id,
      title: poll.title,
      status: poll.status,
      startedAt: epochOf(poll.started_at),
      endsAt: poll.status === 'ACTIVE' ? now + (poll.remaining_duration_milliseconds ?? 0) : null,
      endedAt: epochOf(poll.ended_at),
      choices: (poll.choices ?? []).map((choice) => ({
        id: choice.choice_id,
        title: choice.title,
        votes: choice.votes?.total ?? 0,
      })),
      totalVotes: poll.votes?.total ?? 0,
    },
    POLL_STAGES,
    POLL_OPEN,
    now,
  );
}

function pollFromSnapshot(poll, now) {
  if (!poll) return null;

  return withStatus(
    {
      id: poll.id,
      title: poll.title,
      status: poll.status,
      startedAt: epochOf(poll.startedAt),
      endsAt: poll.status === 'ACTIVE' ? now + (poll.remainingDurationMilliseconds ?? 0) : null,
      endedAt: epochOf(poll.endedAt),
      choices: (poll.choices ?? []).map((choice) => ({
        id: choice.id,
        title: choice.title,
        votes: choice.votes?.total ?? 0,
      })),
      totalVotes: poll.votes?.total ?? 0,
    },
    POLL_STAGES,
    POLL_OPEN,
    now,
  );
}

function predictionFromHermes(event, now) {
  const createdAt = epochOf(event.created_at);

  return withStatus(
    {
      id: event.id,
      title: event.title,
      status: event.status,
      startedAt: createdAt,
      locksAt: createdAt + (event.prediction_window_seconds ?? 0) * MS_PER_SECOND,
      endedAt: epochOf(event.ended_at),
      outcomes: (event.outcomes ?? []).map((outcome) => ({
        id: outcome.id,
        title: outcome.title,
        points: outcome.total_points ?? 0,
        users: outcome.total_users ?? 0,
      })),
      winnerId: event.winning_outcome_id ?? null,
    },
    PREDICTION_STAGES,
    PREDICTION_OPEN,
    now,
  );
}

function predictionFromSnapshot(event, now) {
  if (!event) return null;

  const createdAt = epochOf(event.createdAt);

  return withStatus(
    {
      id: event.id,
      title: event.title,
      status: event.status,
      startedAt: createdAt,
      locksAt: createdAt + (event.predictionWindowSeconds ?? 0) * MS_PER_SECOND,
      endedAt: epochOf(event.endedAt),
      outcomes: (event.outcomes ?? []).map((outcome) => ({
        id: outcome.id,
        title: outcome.title,
        points: outcome.totalPoints ?? 0,
        users: outcome.totalUsers ?? 0,
      })),
      winnerId: event.winningOutcome?.id ?? null,
    },
    PREDICTION_STAGES,
    PREDICTION_OPEN,
    now,
  );
}

function pinFromHermes({ id, message }) {
  return {
    id,
    text: message?.content?.text ?? '',
    sender: message?.sender?.display_name ?? '',
    color: message?.sender?.chat_color || null,
    // Epoch seconds
    endsAt: message?.ends_at ? message.ends_at * MS_PER_SECOND : null,
    updatedAt: message?.updated_at ? message.updated_at * MS_PER_SECOND : null,
  };
}

function pinFromSnapshot(node) {
  if (!node) return null;

  return {
    id: node.id,
    text: node.pinnedMessage?.content?.text ?? '',
    sender: node.pinnedMessage?.sender?.displayName ?? '',
    color: node.pinnedMessage?.sender?.chatColor || null,
    endsAt: epochOf(node.endsAt),
    updatedAt: epochOf(node.updatedAt),
  };
}

function hypeTrainFromSnapshot(execution) {
  if (!execution || execution.endedAt) return null;

  const { progress } = execution;
  return {
    id: execution.id,
    level: progress?.level?.value ?? 1,
    value: progress?.progression ?? 0,
    goal: progress?.goal ?? 0,
    expiresAt: epochOf(execution.expiresAt),
  };
}

/** Progression and level-up events: progress within the level. */
function hypeTrainFromProgress(id, progress, expiresAt) {
  return {
    id,
    level: progress?.level?.value ?? 1,
    value: progress?.value ?? 0,
    goal: progress?.goal ?? 0,
    expiresAt,
  };
}

/**
 * The state after one Hermes notification. `kind` is a key of TOPICS.
 *
 * @returns {object} the new state (the given one when nothing changed)
 */
export function applyNotification(state, kind, payload, now = Date.now()) {
  const { type, data } = payload;

  switch (kind) {
    case 'poll':
      if (!data?.poll) return state;
      return { ...state, poll: newerPoll(state.poll, pollFromHermes(data.poll, now)) };

    case 'prediction':
      if (!data?.event) return state;
      return {
        ...state,
        prediction: newerPrediction(state.prediction, predictionFromHermes(data.event, now)),
      };

    case 'pin':
      switch (type) {
        case 'pin-message':
          return { ...state, pin: newerPin(state.pin, pinFromHermes(data)) };
        case 'unpin-message':
          return state.pin?.id === data?.id ? { ...state, pin: null } : state;
        case 'update-message':
          return state.pin?.id === data?.id && data.updated_at
            ? { ...state, pin: { ...state.pin, updatedAt: data.updated_at * MS_PER_SECOND } }
            : state;
        default:
          return state;
      }

    case 'hypeTrain':
      switch (type) {
        case 'hype-train-start':
          return withHypeTrain(state, hypeTrainFromSnapshot(data));
        case 'hype-train-progression': {
          const expiresAt =
            epochOf(data.expires_at) ??
            now + (data.progress?.remaining_seconds ?? 0) * MS_PER_SECOND;
          return withHypeTrain(state, hypeTrainFromProgress(data.id, data.progress, expiresAt));
        }
        case 'hype-train-level-up': {
          const train = hypeTrainFromProgress(
            data.hype_train?.id,
            data.progress,
            data.time_to_expire ?? null, // epoch milliseconds
          );
          return withHypeTrain(state, train);
        }
        case 'hype-train-end':
          return {
            ...state,
            hypeTrain: state.hypeTrain?.id === data?.id || !data?.id ? null : state.hypeTrain,
            endedTrainId: data?.id ?? state.endedTrainId,
          };
        default:
          return state; // approaching, conductor updates: not the train's state
      }

    default:
      return state;
  }
}

/**
 * The state from the host's snapshot. A part the host could not load is missing — the current
 * state keeps that part.
 */
export function applySnapshot(state, snapshot, now = Date.now()) {
  const next = { ...state };
  if ('poll' in snapshot) next.poll = pollFromSnapshot(snapshot.poll, now);
  if ('predictions' in snapshot) {
    next.prediction = predictionFromSnapshot(snapshot.predictions?.[0], now);
  }
  if ('pinned' in snapshot) next.pin = pinFromSnapshot(snapshot.pinned?.edges?.[0]?.node);
  if ('hypeTrain' in snapshot)
    next.hypeTrain = hypeTrainFromSnapshot(snapshot.hypeTrain?.execution);

  return next;
}

/**
 * Drops what is over: lingering results, expired pins and trains — and a poll whose end Twitch
 * did not report.
 */
export function expire(state, now = Date.now()) {
  const isOver = (event, end) => event && end !== null && end !== undefined && now >= end;
  const lingerEnd = (event) => {
    const end = event?.endedAt ?? event?.endsAt;
    return end ? end + RESULT_LINGER_MS : null;
  };

  const next = {
    poll: isOver(state.poll, lingerEnd(state.poll)) ? null : state.poll,
    prediction: isOver(state.prediction, lingerEnd(state.prediction)) ? null : state.prediction,
    pin: isOver(state.pin, state.pin?.endsAt) ? null : state.pin,
    hypeTrain: isOver(state.hypeTrain, state.hypeTrain?.expiresAt) ? null : state.hypeTrain,
    endedTrainId: state.endedTrainId,
  };
  const changed = Object.keys(next).some((key) => next[key] !== state[key]);

  return changed ? next : state;
}

// ─── Live feed ─────────────────────────────────────────────────────

/**
 * Follows one channel at a time. On every connect it subscribes, loads the snapshot and replaces
 * the state with it, then applies what arrived meanwhile — a missed final event cannot leave a
 * stale banner. Switching channels opens a new socket (Hermes has no captured unsubscribe).
 *
 * @param {{ loadSnapshot: (login: string) => Promise<object|null>,
 *           onChange: (state: object) => void }} options
 */
export function createEventFeed({ loadSnapshot, onChange }) {
  let target = null; // { login, roomId }
  // The open socket: { socket, pending } — pending holds the notifications ([kind, payload, receivedAt]) that
  // arrive while its snapshot loads; a reconnect replaces the object, so late replies of an old one drop
  let connection = null;
  let state = EMPTY_STATE;
  let watchdog = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;

  const setState = (next) => {
    if (next === state) return;

    state = next;
    onChange(state);
  };

  function watch(login, roomId) {
    if (target?.login === login && target?.roomId === roomId) return;

    stop();
    target = { login, roomId };
    connect();
  }

  function stop() {
    target = null;
    closeSocket();
    clearTimeout(reconnectTimer);
    reconnectAttempt = 0;
    setState(EMPTY_STATE);
  }

  function closeSocket() {
    clearTimeout(watchdog);
    if (!connection) return;

    const { socket } = connection;
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    socket.close();
    connection = null;
  }

  function connect() {
    const current = { socket: new WebSocket(HERMES_URL), pending: null };
    const { socket } = current;
    const subscriptions = new Map(); // subscription id → kind
    let keepaliveMs = DEFAULT_KEEPALIVE_SECONDS * MS_PER_SECOND;
    connection = current;

    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(reconnect, keepaliveMs * MISSED_KEEPALIVES);
    };

    socket.onmessage = ({ data }) => {
      armWatchdog();
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }

      switch (message.type) {
        case 'welcome':
          keepaliveMs =
            (message.welcome?.keepaliveSec ?? DEFAULT_KEEPALIVE_SECONDS) * MS_PER_SECOND;
          armWatchdog();
          subscribe(socket, subscriptions);
          loadState(current);
          break;
        case 'notification': {
          const kind = subscriptions.get(message.notification?.subscription?.id);
          if (kind) receive(current, kind, message.notification.pubsub);
          break;
        }
        case 'reconnect':
          reconnect();
          break;
      }
    };
    socket.onclose = reconnect;
    armWatchdog();
  }

  function subscribe(socket, subscriptions) {
    for (const [kind, topic] of Object.entries(TOPICS)) {
      const id = crypto.randomUUID();
      subscriptions.set(id, kind);
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          id: crypto.randomUUID(),
          subscribe: { id, type: 'pubsub', pubsub: { topic: `${topic}.${target.roomId}` } },
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }

  async function loadState(current) {
    current.pending = [];
    const snapshot = await loadSnapshot(target.login);
    if (current !== connection) return; // reconnected or another channel by now

    const buffered = current.pending;
    current.pending = null;
    let next = snapshot ? applySnapshot(state, snapshot) : state;
    for (const [kind, payload, receivedAt] of buffered) {
      next = applyNotification(next, kind, payload, receivedAt);
    }
    setState(next);
    reconnectAttempt = 0;
  }

  function receive(current, kind, rawPayload) {
    let payload;
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      return;
    }

    if (current.pending) current.pending.push([kind, payload, Date.now()]);
    else setState(applyNotification(state, kind, payload));
  }

  function reconnect() {
    closeSocket();
    if (!target) return;

    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);
    reconnectAttempt++;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, delay);
  }

  return {
    watch,
    stop,
    /** Drops what is over — called by the view's clock. */
    tick() {
      setState(expire(state));
    },
  };
}
