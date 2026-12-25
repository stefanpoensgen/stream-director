// ═══════════════════════════════════════════════════════════════════
// Raids — when a stream in focus raids another channel, a hint offers to go along
// ═══════════════════════════════════════════════════════════════════

import { createHermesConnection } from './hermes.js';

const RAID_TOPIC = 'raid';
// Twitch repeats a raid every second during its countdown; silence means it was canceled
const CANCELED_AFTER_MS = 10_000;
// After the raid went out the hint stays this long
const STARTED_LINGER_MS = 60_000;

/**
 * @param {{ element: HTMLElement, onJoin: (sourceLogin: string, targetLogin: string) => void }} options
 */
export function createRaidWatcher({ element, onJoin }) {
  const hermes = createHermesConnection({ onNotification: (_topic, payload) => receive(payload) });
  let watchedIds = [];
  // Raid ID → { raid: as Twitch sent it, hasStarted, endTimer }; the hint shows the first one
  const raids = new Map();
  const dismissedIds = new Set(); // Twitch keeps repeating them

  const text = document.createElement('span');
  const joinButton = document.createElement('button');
  joinButton.className = 'raid-hint-join';
  joinButton.addEventListener('click', () => {
    const { source_login: source, target_login: target } = shownRaid().raid;
    dismiss();
    onJoin(source, target);
  });
  const dismissButton = document.createElement('button');
  dismissButton.className = 'raid-hint-dismiss';
  dismissButton.title = 'Dismiss';
  dismissButton.textContent = '\u00d7';
  dismissButton.addEventListener('click', dismiss);
  element.replaceChildren(text, joinButton, dismissButton);

  /** Channel IDs of the streams in focus. */
  function watch(channelIds) {
    watchedIds = channelIds;
    syncTopics();
  }

  /** A raiding stream may leave the focus before its raid goes out — it is followed until the raid is over. */
  function syncTopics() {
    const sourceIds = [...raids.values()].map(({ raid }) => raid.source_id);
    const ids = new Set([...watchedIds, ...sourceIds]);
    hermes.setTopics([...ids].map((id) => `${RAID_TOPIC}.${id}`));
  }

  function receive({ type, raid }) {
    if (!raid || dismissedIds.has(raid.id)) return;

    switch (type) {
      case 'raid_update_v2':
        update(raid, { hasStarted: raids.get(raid.id)?.hasStarted ?? false });
        break;
      case 'raid_go_v2':
        update(raid, { hasStarted: true });
        break;
      case 'raid_cancel_v2':
        remove(raid.id);
        break;
    }
  }

  function update(raid, { hasStarted }) {
    clearTimeout(raids.get(raid.id)?.endTimer);
    const lifetimeMs = hasStarted ? STARTED_LINGER_MS : CANCELED_AFTER_MS;
    raids.set(raid.id, {
      raid,
      hasStarted,
      endTimer: setTimeout(() => remove(raid.id), lifetimeMs),
    });
    syncTopics();
    render();
  }

  function remove(id) {
    clearTimeout(raids.get(id)?.endTimer);
    raids.delete(id);
    syncTopics();
    render();
  }

  function dismiss() {
    const { id } = shownRaid().raid;
    dismissedIds.add(id);
    remove(id);
  }

  function shownRaid() {
    return raids.values().next().value ?? null;
  }

  function render() {
    const shown = shownRaid();
    element.classList.toggle('hidden', !shown);
    if (!shown) return;

    const { raid, hasStarted } = shown;
    const target = [raid.target_display_name, raid.target_stream_category].filter(Boolean);
    text.textContent = `${raid.source_display_name} ${hasStarted ? 'raided' : 'is raiding'} ${target.join(' · ')}`;
    joinButton.textContent = `Watch ${raid.target_display_name}`;
  }

  return { watch };
}
