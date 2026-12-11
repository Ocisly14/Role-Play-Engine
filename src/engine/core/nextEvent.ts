// src/engine/core/nextEvent.ts
//
// When the world next changes. There is no event queue to keep in step with
// the state: each step, every part of the world that will change by itself
// later — an action running out, a walker reaching the end of a step, a
// process coming due, a character's next look at the world — is asked when,
// and the clock jumps to the earliest answer.

import { addSeconds, diffSeconds } from "../../state/gameClock.js";
import type { GameTime } from "./types.js";

/** No step is shorter: two things a second apart are two steps, two things
 *  in the same second are one. */
export const MIN_STEP_SECONDS = 1;
/** No step is longer, even when nothing is due: a ceiling on how far a
 *  source that misjudged its own time can be overrun. */
export const MAX_STEP_SECONDS = 3600;
/** What a source that cannot say counts as — a minute, as the world stepped
 *  before it was event-driven. */
export const DEFAULT_SOURCE_SECONDS = 60;

export interface EventSource {
  readonly name: string;
  /** The next instant this source changes something. `null`: nothing ahead.
   *  `undefined`: it cannot say (counts as DEFAULT_SOURCE_SECONDS). A time at
   *  or before `now` means "as soon as possible". */
  nextAt(now: GameTime): GameTime | null | undefined;
}

export interface NextEvent {
  at: GameTime;
  /** Every source whose own time is the chosen instant. */
  due: string[];
}

/** The earliest time any source names, kept within
 *  [now + MIN_STEP_SECONDS, now + MAX_STEP_SECONDS]. */
export function nextEventAt(
  now: GameTime,
  sources: readonly EventSource[]
): NextEvent {
  let best = MAX_STEP_SECONDS;
  const offsets: Array<{ name: string; seconds: number }> = [];
  for (const source of sources) {
    const at = source.nextAt(now);
    if (at === null) continue;
    const seconds = Math.min(
      MAX_STEP_SECONDS,
      Math.max(
        MIN_STEP_SECONDS,
        at === undefined ? DEFAULT_SOURCE_SECONDS : diffSeconds(at, now)
      )
    );
    offsets.push({ name: source.name, seconds });
    if (seconds < best) best = seconds;
  }
  return {
    at: addSeconds(now, best),
    due: offsets.filter((o) => o.seconds === best).map((o) => o.name),
  };
}
