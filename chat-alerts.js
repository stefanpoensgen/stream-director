// ═══════════════════════════════════════════════════════════════════
// Chat alerts — highlight words, and a sound and a flashing taskbar button when the chat
// mentions the user (or a highlight word) while the chat window is in the background
// ═══════════════════════════════════════════════════════════════════

const STORAGE_KEY = 'stream-director-chat-alerts';
const DEFAULT_SETTINGS = { words: [], sound: true };
const WORD_SEPARATOR = ',';
// A word only counts as a whole word: not inside a longer one ("art" in "start")
const WORD_CHARACTER = String.raw`[\p{L}\p{N}_]`;
// One sound for a burst of messages, not one each
const SOUND_COOLDOWN_MS = 2000;
// Two short sine tones, rising: [frequency in Hz, start in s]
const CHIME_TONES = [
  [880, 0],
  [1320, 0.09],
];
const CHIME_TONE_DURATION_S = 0.16;
const CHIME_ATTACK_S = 0.01; // a fade-in this short still avoids a click
const CHIME_VOLUME = 0.15;
const SILENT_GAIN = 0.0001; // an exponential fade cannot reach zero

/** { words: string[] (lower case), sound: boolean } — kept in this profile's localStorage. */
export function loadAlertSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    const words = Array.isArray(saved?.words)
      ? parseHighlightWords(saved.words.join(WORD_SEPARATOR))
      : [];

    return { words, sound: saved?.sound !== false };
  } catch {
    return { ...DEFAULT_SETTINGS, words: [] };
  }
}

export function saveAlertSettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* storage full or unavailable */
  }
}

/** "Giveaway, my nick ,," → ["giveaway", "my nick"] */
export function parseHighlightWords(text) {
  const words = text
    .split(WORD_SEPARATOR)
    .map((word) => word.trim().toLowerCase())
    .filter(Boolean);

  return [...new Set(words)];
}

export function formatHighlightWords(words) {
  return words.join(`${WORD_SEPARATOR} `);
}

/** Matches any of `words` as a whole word or phrase, ignoring case. Null when there are none. */
export function createHighlightPattern(words) {
  if (words.length === 0) return null;

  const alternatives = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

  return new RegExp(`(?<!${WORD_CHARACTER})(?:${alternatives})(?!${WORD_CHARACTER})`, 'iu');
}

/** A short chime, at most once per cooldown. */
export function createAlertSound() {
  let context = null;
  let lastPlayedAt = -Infinity;

  return {
    play() {
      const now = performance.now();
      if (now - lastPlayedAt < SOUND_COOLDOWN_MS) return;
      lastPlayedAt = now;

      context ??= new AudioContext();
      const start = context.currentTime;
      for (const [frequency, offset] of CHIME_TONES) {
        const oscillator = new OscillatorNode(context, { frequency });
        const gain = new GainNode(context, { gain: 0 });
        gain.gain.setValueAtTime(0, start + offset);
        gain.gain.linearRampToValueAtTime(CHIME_VOLUME, start + offset + CHIME_ATTACK_S);
        gain.gain.exponentialRampToValueAtTime(SILENT_GAIN, start + offset + CHIME_TONE_DURATION_S);
        oscillator.connect(gain).connect(context.destination);
        oscillator.start(start + offset);
        oscillator.stop(start + offset + CHIME_TONE_DURATION_S);
      }
    },
  };
}
