// src/roleSim/wakeSchedule.ts
//
// When each character next looks at the world of their own accord. The world
// steps from event to event, not by the minute, so "every idle character
// decides every step" would mean a decision a second when the steps are a
// second apart, and none for an hour when they are an hour apart. Instead a
// character is woken by what reaches them (the controller's perceivers), by
// their own action ending, or by the time written here:
//   - an idle character looks again IDLE_RECHECK_SECONDS after they last
//     decided;
//   - the actor of an interaction that just ended waits up to
//     RESPONSE_GRACE_SECONDS for the answer before deciding (a deferral: what
//     reaches them meanwhile is held, and the answer wakes them at once);
//   - nobody decides more than MAX_DECISIONS_PER_MINUTE times in a minute;
//   - someone being spoken to listens: they are not woken before the words
//     land (an answer decided at the first syllable talks over the rest).
// The schedule is an EventSource: the engine steps to the earliest wake.

import type { EventSource } from "../engine/core/nextEvent.js";
import type { GameDateTime } from "../engine/core/types.js";
import { addSeconds, diffSeconds } from "../state/gameClock.js";

/** An idle character with nothing reaching them looks again this long after
 *  they last decided. */
export const IDLE_RECHECK_SECONDS = 60;
/** How long the actor of an ended interaction waits for an answer before
 *  deciding without one. */
export const RESPONSE_GRACE_SECONDS = 10;
/** No character decides more often than this within any sixty seconds. */
export const MAX_DECISIONS_PER_MINUTE = 6;

export interface WakeDue {
  characterId: string;
  /** Woken by a deferral running out (or the rate limit lifting): decide
   *  with what was held, never skipped as busy or by the wake gate. */
  deferred: boolean;
}

interface Wake {
  at: GameDateTime;
  deferred: boolean;
}

interface WakeScheduleSnapshot {
  wakes: Record<string, Wake>;
  decisions: Record<string, GameDateTime[]>;
  /** listener → speaker's action id → when those words land. */
  listens?: Record<string, Record<string, GameDateTime>>;
}

/** The first whole minute strictly after `at`. */
function nextWholeMinute(at: GameDateTime): GameDateTime {
  const secs = Number(at.slice(17, 19));
  return addSeconds(at, 60 - secs);
}

export class WakeSchedule implements EventSource {
  readonly name = "character-wakes";
  private readonly wakes = new Map<string, Wake>();
  /** Each character's decisions within the last minute, oldest first. */
  private readonly decisions = new Map<string, GameDateTime[]>();
  /** Who is being spoken to: listener → speaker's action → when the words
   *  land. */
  private readonly listens = new Map<string, Map<string, GameDateTime>>();

  /** Someone is speaking to them: not woken before `until` (that line's
   *  speechDueAt). Several lines at once: they wait for the last. */
  listen(
    characterId: string,
    speakerActionId: string,
    until: GameDateTime
  ): void {
    const lines = this.listens.get(characterId) ?? new Map();
    lines.set(speakerActionId, until);
    this.listens.set(characterId, lines);
  }

  /** That line will not land (its speaker was cut off): stop waiting for it.
   *  Returns who was listening to it and now listens to nothing. */
  release(speakerActionId: string): string[] {
    const freed: string[] = [];
    for (const [characterId, lines] of this.listens) {
      if (!lines.delete(speakerActionId)) continue;
      if (lines.size === 0) {
        this.listens.delete(characterId);
        freed.push(characterId);
      }
    }
    return freed;
  }

  /** Whether they are still waiting for words to land at `now`. Lines that
   *  have landed are forgotten. */
  isListening(characterId: string, now: GameDateTime): boolean {
    const lines = this.listens.get(characterId);
    if (!lines) return false;
    for (const [actionId, until] of lines) {
      if (until <= now) lines.delete(actionId);
    }
    if (lines.size === 0) {
      this.listens.delete(characterId);
      return false;
    }
    return true;
  }

  /** Wake them at `at`, or earlier if already due earlier. A deferral is
   *  never brought forward by this — only what reaches them ends it. */
  wakeAt(characterId: string, at: GameDateTime): void {
    const current = this.wakes.get(characterId);
    if (current?.deferred) return;
    if (current && current.at <= at) return;
    this.wakes.set(characterId, { at, deferred: false });
  }

  /** Hold their decision until `until`: no idle recheck wakes them before
   *  then. A later deferral replaces an earlier one. */
  defer(characterId: string, until: GameDateTime): void {
    const current = this.wakes.get(characterId);
    if (current?.deferred && current.at >= until) return;
    this.wakes.set(characterId, { at: until, deferred: true });
  }

  /** The time their deferral runs to, if one is in force. */
  deferredUntil(characterId: string): GameDateTime | undefined {
    const wake = this.wakes.get(characterId);
    return wake?.deferred ? wake.at : undefined;
  }

  /** Drop whatever wake they have — they are being woken now, or are busy
   *  and need no idle recheck. */
  clear(characterId: string): void {
    this.wakes.delete(characterId);
  }

  /** Everyone whose wake has come, removed from the schedule. */
  dueAt(now: GameDateTime): WakeDue[] {
    const due: WakeDue[] = [];
    for (const [characterId, wake] of this.wakes) {
      if (wake.at > now) continue;
      due.push({ characterId, deferred: wake.deferred });
      this.wakes.delete(characterId);
    }
    return due;
  }

  /** When they last decided, if within the last minute's record. */
  lastDecidedAt(characterId: string): GameDateTime | undefined {
    return this.decisions.get(characterId)?.at(-1);
  }

  /** Note a decision at `at` without the rate limit (the player's own,
   *  which the player paces). */
  noteDecision(characterId: string, at: GameDateTime): void {
    const recent = (this.decisions.get(characterId) ?? []).filter(
      (t) => diffSeconds(at, t) < 60
    );
    recent.push(at);
    this.decisions.set(characterId, recent);
  }

  /** Count a decision at `at`. Over MAX_DECISIONS_PER_MINUTE within sixty
   *  seconds: refused (false), and they are woken — as a deferral, so what
   *  they were shown is still delivered — at the next whole minute. */
  recordDecision(characterId: string, at: GameDateTime): boolean {
    const recent = (this.decisions.get(characterId) ?? []).filter(
      (t) => diffSeconds(at, t) < 60
    );
    if (recent.length >= MAX_DECISIONS_PER_MINUTE) {
      this.decisions.set(characterId, recent);
      this.defer(characterId, nextWholeMinute(at));
      return false;
    }
    recent.push(at);
    this.decisions.set(characterId, recent);
    return true;
  }

  nextAt(_now: GameDateTime): GameDateTime | null {
    let best: GameDateTime | null = null;
    for (const wake of this.wakes.values()) {
      if (best === null || wake.at < best) best = wake.at;
    }
    return best;
  }

  serialize(): WakeScheduleSnapshot {
    return {
      wakes: Object.fromEntries(this.wakes),
      decisions: Object.fromEntries(this.decisions),
      listens: Object.fromEntries(
        [...this.listens].map(([id, lines]) => [id, Object.fromEntries(lines)])
      ),
    };
  }

  static hydrate(raw: unknown): WakeSchedule {
    const schedule = new WakeSchedule();
    if (!raw || typeof raw !== "object") return schedule;
    const snapshot = raw as Partial<WakeScheduleSnapshot>;
    for (const [id, wake] of Object.entries(snapshot.wakes ?? {})) {
      if (wake && typeof wake.at === "string") {
        schedule.wakes.set(id, {
          at: wake.at,
          deferred: wake.deferred === true,
        });
      }
    }
    for (const [id, lines] of Object.entries(snapshot.listens ?? {})) {
      if (!lines || typeof lines !== "object") continue;
      const map = new Map<string, GameDateTime>();
      for (const [actionId, until] of Object.entries(lines)) {
        if (typeof until === "string") map.set(actionId, until);
      }
      if (map.size > 0) schedule.listens.set(id, map);
    }
    for (const [id, times] of Object.entries(snapshot.decisions ?? {})) {
      if (Array.isArray(times)) {
        schedule.decisions.set(
          id,
          times.filter((t): t is string => typeof t === "string")
        );
      }
    }
    return schedule;
  }
}
