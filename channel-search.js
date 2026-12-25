// ═══════════════════════════════════════════════════════════════════
// Channel search — suggestions while typing a name into the "Add channel" field
// ═══════════════════════════════════════════════════════════════════

const SEARCH_URL = '/api/search';
const SEARCH_DELAY_MS = 200; // waits for a pause in typing
const MIN_QUERY_LENGTH = 2;

/**
 * @param {{ input: HTMLInputElement, list: HTMLElement,
 *           isKnown: (login: string) => boolean,
 *           createAvatar: (login: string) => HTMLElement,
 *           onPick: (login: string) => void }} options
 *   `isKnown` channels are not suggested
 * @returns {{ close: () => void }}
 */
export function createChannelSearch({ input, list, isKnown, createAvatar, onPick }) {
  let searchTimer = null;
  let searchId = 0; // only the answer to the latest search counts
  let items = []; // { login, displayName, live }
  let selected = -1;

  input.addEventListener('input', () => {
    close();
    const query = input.value.trim();
    if (query.length >= MIN_QUERY_LENGTH) searchTimer = setTimeout(search, SEARCH_DELAY_MS, query);
  });
  input.addEventListener('keydown', handleKey);
  input.addEventListener('blur', close);

  // The field keeps the focus — its blur would close the list before the click arrives
  list.addEventListener('mousedown', (event) => event.preventDefault());
  list.addEventListener('click', (event) => {
    const login = event.target.closest('[data-login]')?.dataset.login;
    if (login) pick(login);
  });

  async function search(query) {
    const id = ++searchId;
    const found = await fetchSuggestions(query);
    if (id !== searchId) return;

    items = found.filter((item) => !isKnown(item.login));
    selected = -1;
    render();
  }

  function handleKey(event) {
    if (items.length === 0) return;

    switch (event.key) {
      case 'ArrowDown':
        select(selected + 1);
        break;
      case 'ArrowUp':
        select(selected - 1);
        break;
      case 'Enter':
        // Without a selection the typed name is added as it is
        if (selected === -1) return;
        pick(items[selected].login);
        break;
      case 'Escape':
        close();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation(); // Escape would also leave fullscreen
  }

  /** Moves the selection; beyond either end it is back in the field (-1). */
  function select(index) {
    const count = items.length + 1;
    selected = ((index + 1 + count) % count) - 1;
    [...list.children].forEach((row, position) => {
      row.classList.toggle('is-selected', position === selected);
      row.setAttribute('aria-selected', String(position === selected));
    });
    // The keyboard focus stays in the field — this tells screen readers what is selected
    input.setAttribute('aria-activedescendant', list.children[selected]?.id ?? '');
  }

  function pick(login) {
    close();
    onPick(login);
  }

  function close() {
    clearTimeout(searchTimer);
    searchId++;
    items = [];
    selected = -1;
    render();
  }

  function render() {
    list.replaceChildren(...items.map(createRow));
    list.classList.toggle('hidden', items.length === 0);
    input.setAttribute('aria-expanded', String(items.length > 0));
    input.removeAttribute('aria-activedescendant');
  }

  function createRow({ login, displayName, live }) {
    const row = document.createElement('li');
    row.className = 'search-result';
    row.id = `search-result-${login}`;
    row.dataset.login = login;
    row.setAttribute('role', 'option');

    const name = document.createElement('span');
    name.className = 'search-result-name';
    // Names in other scripts say nothing about the login that ends up in the list
    const isSameName = displayName?.toLowerCase() === login;
    name.textContent =
      isSameName || !displayName ? (displayName ?? login) : `${displayName} (${login})`;
    row.append(createAvatar(login), name);

    if (live) {
      const badge = document.createElement('span');
      badge.className = 'live-badge';
      badge.textContent = 'LIVE';
      row.append(badge);
    }

    return row;
  }

  return { close };
}

/** No suggestions on a failure — the typed name can still be added. */
async function fetchSuggestions(query) {
  try {
    const response = await fetch(`${SEARCH_URL}?q=${encodeURIComponent(query)}`);

    return response.ok ? await response.json() : [];
  } catch {
    return [];
  }
}
