// ═══════════════════════════════════════════════════════════════════
// Live notifications — which channels just went live
// ═══════════════════════════════════════════════════════════════════

// A stream that some check saw live this recently is not news: it came back after a lost connection
// or restart, or the other source already reported it
const RESTART_GRACE_MS = 10 * 60_000;

/**
 * Compares each successful check of a source (own channels, followed channels) with the one
 * before and reports the channels that went from offline to live. The first check of a source
 * is the baseline: what is live at start-up or right after connecting is not news either.
 *
 * @param {(streams: object[]) => void} notify gets every channel that went live in one check
 */
export function createLiveNotifier(notify) {
  /** Source → Map login → { live, stream } of its last successful check. */
  const sources = new Map();
  /** Login → when a check of any source last saw it live. */
  const lastSeenLiveAt = new Map();

  return {
    /**
     * A successful check of `source`: every channel it checked, with its stream when live.
     *
     * @param {string} source
     * @param {Map<string, object|null>} results login → stream details, null when offline
     */
    update(source, results) {
      const previous = sources.get(source);
      const current = new Map(
        [...results].map(([login, stream]) => [login, { live: stream !== null, stream }]),
      );
      sources.set(source, current);

      const now = Date.now();
      const wentLive = previous
        ? [...current]
            .filter(([login, { live }]) => live && previous.get(login)?.live === false)
            .filter(([login]) => now - (lastSeenLiveAt.get(login) ?? -Infinity) >= RESTART_GRACE_MS)
            .map(([login, { stream }]) => ({ ...stream, login }))
        : [];
      for (const [login, { live }] of current) {
        if (live) lastSeenLiveAt.set(login, now);
      }

      if (wentLive.length > 0) notify(wentLive);
    },

    /** The source is gone (e.g. follows disconnected) — its next check is a new baseline. */
    reset(source) {
      sources.delete(source);
    },
  };
}
