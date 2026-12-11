// src/engine/actions/speechTime.ts
//
// How long a line takes to say. Code's, never the Engine's: words are heard
// when they are said, so the time they take is the time until they land.

/** Han ideographs, kana and Hangul — the scripts read a character at a time.
 *  Full-width punctuation is not among them. */
const CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_PER_SECOND = 4;
const OTHER_PER_SECOND = 15;
export const MIN_SPEECH_SECONDS = 2;

/** Seconds it takes to say `utterance`: CJK characters at four a second,
 *  every other non-space character at fifteen, rounded up, never under
 *  MIN_SPEECH_SECONDS. */
export function speechSeconds(utterance: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of utterance) {
    if (/\s/.test(ch)) continue;
    if (CJK_RE.test(ch)) cjk++;
    else other++;
  }
  const seconds = Math.ceil(cjk / CJK_PER_SECOND + other / OTHER_PER_SECOND);
  return Math.max(MIN_SPEECH_SECONDS, seconds);
}
