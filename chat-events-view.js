// ═══════════════════════════════════════════════════════════════════
// Channel events bar above the chat: one compact line per event (hype train, poll, prediction,
// pinned message), a click shows the details. See chat-events.js for the state.
// ═══════════════════════════════════════════════════════════════════

const COMPACT_NUMBER = new Intl.NumberFormat('en', {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const PERCENT = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 0 });
const SECONDS_PER_MINUTE = 60;
const MS_PER_SECOND = 1000;
// Prediction outcomes by position: Twitch colors two outcomes blue and pink, more all blue
const OUTCOME_CLASSES = ['is-first-outcome', 'is-second-outcome'];

/**
 * Draws the events of `state` into `container`.
 *
 * @param {{ expanded: Set<string>, dismissed: Set<string> }} view keys ("poll:<id>") of expanded
 *        banners and of the ones the user closed
 */
export function renderChannelEvents(container, state, view, now = Date.now()) {
  const isOpen = (kind, event) => event && !view.dismissed.has(eventKey(kind, event.id));
  const banners = [
    state.hypeTrain && createHypeTrainBanner(state.hypeTrain),
    state.poll?.isShown && createPollBanner(state.poll, view),
    state.prediction?.isShown &&
      isOpen('prediction', state.prediction) &&
      createPredictionBanner(state.prediction, view),
    isOpen('pin', state.pin) && createPinBanner(state.pin, view),
  ].filter(Boolean);

  container.replaceChildren(...banners);
  container.classList.toggle('hidden', banners.length === 0);
  updateCountdowns(container, now);
}

/** The clock: remaining times count down without redrawing the banners. */
export function updateCountdowns(container, now = Date.now()) {
  for (const time of container.querySelectorAll('[data-ends-at]')) {
    time.textContent = formatRemaining(Number(time.dataset.endsAt) - now);
  }
}

export function eventKey(kind, id) {
  return `${kind}:${id}`;
}

function formatRemaining(ms) {
  const seconds = Math.max(0, Math.ceil(ms / MS_PER_SECOND));
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);

  return `${minutes}:${String(seconds % SECONDS_PER_MINUTE).padStart(2, '0')}`;
}

function share(part, total) {
  return total > 0 ? Math.min(1, part / total) : 0;
}

function createElement(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;

  return element;
}

function createCountdown(endsAt, prefix = '') {
  const wrapper = createElement('span', 'event-meta', prefix);
  const time = createElement('span', 'event-time');
  time.dataset.endsAt = String(endsAt);
  wrapper.append(time);

  return wrapper;
}

/**
 * A banner: summary line and, expanded, the whole title and the details. A banner with a view can be
 * expanded: its summary is a button. With a dismiss title it has a close button.
 */
function createBanner(kind, key, { label, title, meta, details, view, dismissTitle }) {
  const banner = createElement('div', `event-banner is-${kind}`);
  const isExpanded = Boolean(view?.expanded.has(key));
  banner.classList.toggle('is-expanded', isExpanded);

  const summary = createElement(view ? 'button' : 'div', 'event-summary');
  if (view) {
    summary.type = 'button';
    summary.dataset.eventKey = key;
    summary.setAttribute('aria-expanded', String(isExpanded));
    summary.title = isExpanded ? 'Show less' : 'Show more';
  }
  summary.append(
    createElement('span', 'event-label', label),
    createElement('span', 'event-title', title),
  );
  if (meta) summary.append(meta);
  banner.append(summary);

  if (dismissTitle) {
    const dismiss = createElement('button', 'event-dismiss', '×');
    dismiss.type = 'button';
    dismiss.dataset.dismissEvent = key;
    dismiss.title = dismissTitle;
    banner.append(dismiss);
  }
  if (isExpanded && details) banner.append(details());

  return banner;
}

function createBar(fraction, className = '') {
  const bar = createElement('div', `event-bar ${className}`.trim());
  const fill = createElement('div', 'event-bar-fill');
  fill.style.width = PERCENT.format(fraction);
  bar.append(fill);

  return bar;
}

/** Title, share and count above a bar — a poll choice or a prediction outcome. */
function createOption({ title, fraction, count, isWinner, className }) {
  const option = createElement('div', `event-option ${className ?? ''}`.trim());
  option.classList.toggle('is-winner', isWinner);
  const line = createElement('div', 'event-option-line');
  line.append(
    createElement('span', 'event-option-title', title),
    createElement('span', 'event-option-share', `${PERCENT.format(fraction)} · ${count}`),
  );
  option.append(line, createBar(fraction));

  return option;
}

function createHypeTrainBanner(train) {
  const fraction = share(train.value, train.goal);
  const banner = createBanner('hype-train', eventKey('hypeTrain', 'current'), {
    label: 'Hype Train',
    title: `Level ${train.level} · ${PERCENT.format(fraction)}`,
    meta: train.expiresAt ? createCountdown(train.expiresAt) : null,
  });
  banner.append(createBar(fraction));

  return banner;
}

function createPollBanner(poll, view) {
  const isActive = poll.status === 'ACTIVE';
  const leader = poll.choices.reduce(
    (best, choice) => (choice.votes > (best?.votes ?? -1) ? choice : best),
    null,
  );
  const meta = isActive
    ? createCountdown(poll.endsAt, `${COMPACT_NUMBER.format(poll.totalVotes)} votes · `)
    : createElement('span', 'event-meta', leader ? `Ended · ${leader.title}` : 'Ended');

  return createBanner('poll', eventKey('poll', poll.id), {
    label: 'Poll',
    title: poll.title,
    meta,
    view,
    details: () => {
      const list = createElement('div', 'event-details');
      list.append(
        ...poll.choices.map((choice) =>
          createOption({
            title: choice.title,
            fraction: share(choice.votes, poll.totalVotes),
            count: `${COMPACT_NUMBER.format(choice.votes)} votes`,
            isWinner: !isActive && choice === leader && choice.votes > 0,
          }),
        ),
      );
      return list;
    },
  });
}

function createPredictionBanner(prediction, view) {
  const totalPoints = prediction.outcomes.reduce((sum, outcome) => sum + outcome.points, 0);
  const winner = prediction.outcomes.find((outcome) => outcome.id === prediction.winnerId);
  const meta =
    prediction.status === 'ACTIVE'
      ? createCountdown(prediction.locksAt, 'Closes in ')
      : createElement('span', 'event-meta', winner ? `Winner: ${winner.title}` : 'Locked');
  const isTwoWay = prediction.outcomes.length === 2;

  return createBanner('prediction', eventKey('prediction', prediction.id), {
    label: 'Prediction',
    title: prediction.title,
    meta,
    view,
    // A locked prediction can stay up until the streamer resolves it, sometimes for hours
    dismissTitle: 'Hide this prediction',
    details: () => {
      const list = createElement('div', 'event-details');
      list.append(
        ...prediction.outcomes.map((outcome, index) =>
          createOption({
            title: outcome.title,
            fraction: share(outcome.points, totalPoints),
            count: `${COMPACT_NUMBER.format(outcome.points)} points · ${COMPACT_NUMBER.format(outcome.users)} users`,
            isWinner: outcome === winner,
            className: isTwoWay ? OUTCOME_CLASSES[index] : OUTCOME_CLASSES[0],
          }),
        ),
      );
      return list;
    },
  });
}

function createPinBanner(pin, view) {
  const title = pin.sender ? `${pin.sender}: ${pin.text}` : pin.text;

  return createBanner('pin', eventKey('pin', pin.id), {
    label: 'Pinned',
    title,
    meta: pin.endsAt ? createCountdown(pin.endsAt) : null,
    view,
    dismissTitle: 'Hide this pinned message',
  });
}
