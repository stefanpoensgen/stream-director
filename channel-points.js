// ═══════════════════════════════════════════════════════════════════
// Channel points — optional: the host credits watch time of the streams in focus, claims bonus
// chests and earned drops through a second Twitch login (as Twitch's TV app). This module is the
// sidebar control: the warning before connecting, the code to confirm, the balances.
// ═══════════════════════════════════════════════════════════════════

const STATUS_URL = '/api/points';
const CONNECT_URL = '/api/points/connect';
const DISCONNECT_URL = '/api/points/disconnect';
const WATCH_URL = '/api/points/watch';
// The host stops mining when the page stops repeating its watched streams (page gone, option off)
const WATCH_REPEAT_MS = 60_000;
const STATUS_REFRESH_MS = 15_000;
// The host opens Twitch's activation page in its login window; the mark tells it which login
const ACTIVATE_MARK = '#channel-points';
const COMPACT_NUMBER = new Intl.NumberFormat('en', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

/**
 * @param {{ button: HTMLButtonElement, panel: HTMLElement,
 *           isEnabled: () => boolean, setEnabled: (enabled: boolean) => void,
 *           watchedChannels: () => string[] }} options
 */
export function createChannelPoints({ button, panel, isEnabled, setEnabled, watchedChannels }) {
  let status = null; // { connected, pendingCode, error, channels: [{ login, balance, claimed }] }
  let isPanelOpen = false;
  let requestError = null;
  let lastWatched = null;

  button.addEventListener('click', () => {
    if (isEnabled()) {
      setEnabled(false);
      watchedChanged();
    } else {
      isPanelOpen = !isPanelOpen;
    }
    render();
  });

  panel.addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'enable') enable();
    else if (action === 'connect') connect();
    else if (action === 'disconnect') disconnect();
    else if (action === 'cancel') closePanel();
  });

  setInterval(() => {
    if (isEnabled()) reportWatched();
  }, WATCH_REPEAT_MS);
  setInterval(refreshStatus, STATUS_REFRESH_MS);
  refreshStatus();

  function closePanel() {
    isPanelOpen = false;
    render();
  }

  function enable() {
    setEnabled(true);
    isPanelOpen = false;
    watchedChanged();
    render();
  }

  async function connect() {
    try {
      const { userCode, verificationUri } = await post(CONNECT_URL);
      status = { ...status, connected: false, pendingCode: userCode };
      requestError = null;
      window.open(verificationUri + ACTIVATE_MARK, '_blank');
    } catch (error) {
      requestError = error.message;
    }
    render();
  }

  async function disconnect() {
    try {
      status = await post(DISCONNECT_URL);
      setEnabled(false);
    } catch (error) {
      requestError = error.message;
    }
    render();
  }

  /** Tells the host when the streams in focus (or the option) changed. */
  function watchedChanged() {
    const key = currentWatched().join(',');
    if (key !== lastWatched) reportWatched();
  }

  function currentWatched() {
    return isEnabled() ? watchedChannels() : [];
  }

  /** The minute timer repeats it while on, so the host keeps mining only as long as the page asks for it. */
  async function reportWatched() {
    const key = currentWatched().join(',');
    lastWatched = key;
    try {
      status = await post(`${WATCH_URL}?channels=${encodeURIComponent(key)}`);
      requestError = null;
    } catch (error) {
      requestError = error.message;
    }
    render();
  }

  async function refreshStatus() {
    try {
      const response = await fetch(STATUS_URL);
      if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);

      status = await response.json();
      requestError = null;
    } catch (error) {
      requestError = error.message;
    }
    render();
  }

  function render() {
    const enabled = isEnabled();
    button.textContent = `Channel points: ${enabled ? 'on' : 'off'}`;
    button.setAttribute('aria-expanded', String(isPanelOpen));

    panel.replaceChildren(...(enabled ? describeMining() : isPanelOpen ? describeSetup() : []));
    panel.classList.toggle('hidden', panel.childElementCount === 0);
  }

  /** While on: what the focus streams earn, or why nothing happens. */
  function describeMining() {
    const error = requestError ?? status?.error;
    if (error) return [line(`Paused: ${error}`, 'is-error')];
    if (status && !status.connected) return [line('Not connected — turn off and on again')];

    const channels = status?.channels ?? [];
    const lines = channels.length
      ? channels.map(({ login, balance, claimed }) => {
          const parts = [login, balance === null ? '…' : COMPACT_NUMBER.format(balance)];
          if (claimed > 0) parts.push(`+${COMPACT_NUMBER.format(claimed)} from chests`);
          return line(parts.join(' · '));
        })
      : [line('Earning for the streams in focus')];

    const drops = status?.drops;
    if (drops?.error) lines.push(line(`Drops: ${drops.error}`, 'is-error'));
    else if (drops?.claimed > 0) lines.push(line(`Drops claimed: ${drops.claimed}`));

    return lines;
  }

  /** Before turning it on: the warning, then the login as the TV app. */
  function describeSetup() {
    const warning = line(
      'Earns channel points, watch streaks and drops for the (at most two) streams in focus, and ' +
        'claims bonus chests automatically. It signs in a second time as the Twitch TV app — ' +
        "automating this is against Twitch's terms and can get your account suspended. Use at your own risk.",
      'is-warning',
    );
    const actions = document.createElement('div');
    actions.className = 'points-actions';

    if (status?.connected) {
      actions.append(actionButton('Turn on', 'enable'), actionButton('Disconnect', 'disconnect'));
    } else if (status?.pendingCode) {
      actions.append(line(`Confirm on Twitch with code ${status.pendingCode}…`));
    } else {
      actions.append(actionButton('Connect Twitch', 'connect'));
    }
    actions.append(actionButton('Cancel', 'cancel'));

    const error = requestError ?? status?.error;
    return error ? [warning, actions, line(error, 'is-error')] : [warning, actions];
  }

  return {
    /** The focus or the online state changed: the host learns the new streams right away. */
    watchedChanged,
    render,
  };
}

function line(text, className = '') {
  const element = document.createElement('p');
  element.className = `points-line ${className}`.trim();
  element.textContent = text;

  return element;
}

function actionButton(text, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'points-action';
  element.dataset.action = action;
  element.textContent = text;

  return element;
}

async function post(url) {
  const response = await fetch(url, { method: 'POST' });
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);

  return response.json();
}
