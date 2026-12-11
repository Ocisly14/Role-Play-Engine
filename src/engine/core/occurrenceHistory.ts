// src/engine/core/occurrenceHistory.ts
//
// What has happened while an action was under way. A command is written
// from what its actor last saw; by the time it is settled the world may have
// moved — the cup it reaches for was taken, the person it answers has left.
// The settlement reads the world as it is now, but "now" alone does not say
// what changed since the actor looked. This keeps each step's rows that
// touch some live action (never an onset — a beginning is not a result), for
// as long as an action that started before them is still live, so the
// settlement can be shown, per action, what touched it since it began.

import { isOnset } from "../actions/onsetOccurrences.js";
import type { EngineAction, Occurrence } from "../actions/types.js";
import type { GameDateTime } from "./types.js";

/** At most this many rows per settling action — the most recent. */
export const SINCE_STARTED_MAX_ROWS = 20;

interface HistoryEntry {
  at: GameDateTime;
  occurrence: Occurrence;
}

/** Whether this occurrence concerns this action: it involves the action's
 *  actor or a character the command names, or one of its facts refers to an
 *  item or place the command names. What the action itself sourced does not
 *  count — that is its own progress, not a change to its premise. */
export function touches(action: EngineAction, occurrence: Occurrence): boolean {
  if (occurrence.sourceActionIds.includes(action.id)) return false;
  const { command } = action;
  const people = new Set<string>([command.actorId]);
  const things = new Set<string>();
  for (const ref of command.objectRefs) {
    if (ref.kind === "character") people.add(ref.id);
    else things.add(ref.id);
  }
  if (occurrence.participants.some((p) => people.has(p.characterId))) {
    return true;
  }
  return occurrence.facts.some((fact) =>
    fact.entityRefs.some((ref) =>
      ref.kind === "character" ? people.has(ref.id) : things.has(ref.id)
    )
  );
}

export class OccurrenceHistory {
  private entries: HistoryEntry[] = [];

  /** Keep this step's rows that some live action may need to be shown.
   *  An onset is someone beginning something — nothing has happened yet —
   *  and is never kept. Without `live`, every other row is kept. */
  record(
    at: GameDateTime,
    occurrences: readonly Occurrence[],
    live?: readonly EngineAction[]
  ): void {
    for (const occurrence of occurrences) {
      if (isOnset(occurrence)) continue;
      if (live && !live.some((action) => touches(action, occurrence))) {
        continue;
      }
      this.entries.push({ at, occurrence });
    }
  }

  /** The occurrences after `since` (exclusive) that touch the action, oldest
   *  first; at most `limit`, the most recent kept. */
  touching(
    action: EngineAction,
    since: GameDateTime,
    limit: number
  ): HistoryEntry[] {
    const hits = this.entries.filter(
      (e) => e.at > since && touches(action, e.occurrence)
    );
    return limit > 0 ? hits.slice(-limit) : [];
  }

  /** Forget everything before `at` — nothing still live started earlier. */
  pruneBefore(at: GameDateTime): void {
    this.entries = this.entries.filter((e) => e.at >= at);
  }

  clear(): void {
    this.entries = [];
  }

  get size(): number {
    return this.entries.length;
  }

  serialize(): HistoryEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  static hydrate(raw: unknown): OccurrenceHistory {
    const history = new OccurrenceHistory();
    if (!Array.isArray(raw)) return history;
    for (const e of raw) {
      if (
        e &&
        typeof e === "object" &&
        typeof (e as HistoryEntry).at === "string" &&
        (e as HistoryEntry).occurrence &&
        typeof (e as HistoryEntry).occurrence === "object"
      ) {
        history.entries.push(e as HistoryEntry);
      }
    }
    return history;
  }
}

/** The settlement's view of one entry: when, and what its facts say. */
export function sinceStartedRows(
  entries: readonly HistoryEntry[]
): Array<{ at: GameDateTime; facts: string[] }> {
  return entries.map(({ at, occurrence }) => ({
    at,
    facts: occurrence.facts.map((f) =>
      f.type === "utterance" ? `said: "${f.content}"` : f.content
    ),
  }));
}
