// Phase 4D — Wake-word matching helpers (client-side).
//
// Mirrors the server-side fuzzy matcher in `src/ai/aiParticipant.js`. Useful
// when a consumer wants to react to "Hey Hebbs" client-side without
// spawning the AI participant (e.g. UI affordances, custom routing,
// analytics). For "Hey Hebbs" → server-side AI assistant flow, just
// `room.aiParticipant.invite()` and the server handles routing.
//
//   import { findWakeCommand, isHebbsLike } from '@hebbs/sdk';
//   room.on('transcription', (e) => {
//     const m = findWakeCommand(e.text);
//     if (m) console.log('user wants to ask:', m.command);
//   });

const HEBBS_TARGET = 'hebbs';
const PREFIX_WORDS = new Set(['hey', 'ok', 'okay', 'hi', 'yo']);

// Tiny Levenshtein. Words are short (<10 chars).
export function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  const curr = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
  }
  return prev[b.length];
}

/**
 * Returns true if `token` is plausibly a mishearing of "hebbs".
 * Anchored on h-prefix + labial consonant (b/p/v/f) + Levenshtein ≤ 2,
 * with a special-case for 3-letter mishearings ("hep" / "hef" / "hub").
 *
 * Catches: hebbs, hebs, hebbes, hubbs, hubs, hibs, hibbs, hhebs, hebbz,
 *          hep, hef, heb, hub, hib (length 3 with vowel+labial)
 * Rejects: hens, hers, help, head, heap, hive, have, him, ham, hum,
 *          half, hello, happy
 */
export function isHebbsLike(token) {
  if (!token) return false;
  const t = String(token).toLowerCase();
  if (t === HEBBS_TARGET) return true;
  if (t.length < 3 || t.length > 7) return false;
  if (t[0] !== 'h') return false;
  if (!/[bpvf]/.test(t)) return false;
  if (t.length === 3 && /^h[aeiouy][bpvf]$/.test(t)) return true;
  return editDistance(t, HEBBS_TARGET) <= 2;
}

/**
 * Find the first wake-word-like token in `text` followed by a command.
 * Returns:
 *   { command, matchedToken, prefix }
 * or null if no wake-word-with-command was found.
 *
 * Examples:
 *   "Hey Hebbs, what time is it"   → { command: "what time is it", matchedToken: "Hebbs", prefix: "hey" }
 *   "Hep, summarize the call"      → { command: "summarize the call", matchedToken: "Hep", prefix: null }
 *   "Hey Hebbs."                   → null  (no command — see isBareWakeUtterance)
 */
export function findWakeCommand(text) {
  if (!text || typeof text !== 'string') return null;
  const re = /[a-zA-Z'’]+/g;
  const tokens = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    tokens.push({ word: m[0], idx: m.index, end: m.index + m[0].length });
  }
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isHebbsLike(tokens[i].word)) continue;
    let cmdStart = tokens[i].end;
    if (i + 1 < tokens.length && tokens[i + 1].word.toLowerCase() === 'ai') {
      cmdStart = tokens[i + 1].end;
    }
    while (cmdStart < text.length && /[\s,.:!?\-]/.test(text[cmdStart])) cmdStart += 1;
    const command = text.slice(cmdStart).trim();
    if (!command) continue;
    const prefix = i > 0 && PREFIX_WORDS.has(tokens[i - 1].word.toLowerCase())
      ? tokens[i - 1].word.toLowerCase() : null;
    return { command, matchedToken: tokens[i].word, prefix };
  }
  return null;
}

/**
 * Returns true if `text` is essentially "just the wake word" with no
 * command — the user said "Hey Hebbs." and is waiting for ack. Useful
 * for arming a follow-up listener.
 */
export function isBareWakeUtterance(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  const toks = trimmed.toLowerCase().match(/[a-z'’]+/g) || [];
  if (toks.length === 0 || toks.length > 3) return false;
  const last = toks[toks.length - 1];
  if (!isHebbsLike(last)) return false;
  for (let i = 0; i < toks.length - 1; i += 1) {
    if (!PREFIX_WORDS.has(toks[i])) return false;
  }
  return true;
}
