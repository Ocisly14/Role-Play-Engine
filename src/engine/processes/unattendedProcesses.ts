// src/engine/processes/unattendedProcesses.ts
//
// Unattended processes (design:
// docs/superpowers/specs/2026-11-20-unattended-processes-design.md): a thing
// left changing by itself — a pot on a lit burner — is remembered, and a
// settlement comes back to it when enough time has passed for something to
// have come of it. Without this the world froze a thing at the last sentence
// anyone wrote about it: nothing but an ending action can source a change.
//
// A process records only WHICH item, WHEN to look again and SINCE WHEN nobody
// has touched it. What the thing is like now is the item's own description,
// which the settlement that last touched it already wrote — so the question
// of whether to record one is a pick from a closed set (Decisions), and
// nothing here writes prose.
//
// The records are bookkeeping, like an action's lifecycle: they live in the
// global feature-state bucket, are written after the tick's flush, and are
// persisted with the rest of the game state.

import type { DynamicGameStateManager } from "../../state/DynamicGameState.js";
import { addSeconds, diffMinutes } from "../../state/gameClock.js";
import type { Item } from "../../state/types.js";
import type { SourcedWorldDelta, WorldDelta } from "../actions/types.js";

export const UNATTENDED_PROCESS_FEATURE_ID = "unattendedProcess";
const SCOPE = "global" as const;
export const PROCESS_ID_PREFIX = "PROC_";
/** Process settlements since `untouchedSince` before the record is dropped —
 *  the guard against one pot being watched all day. Decisions should have
 *  answered "no longer changing" long before. */
export const MAX_UNATTENDED_CHECKS = 8;
/** Consecutive failed Decisions re-asks before a process simply carries on
 *  at the `dueAt` it already had. */
export const MAX_JUDGEMENT_RETRIES = 3;
/** A process is looked at early, because this minute's settlement acts at
 *  its place, only once this many minutes have passed since it was last
 *  looked at. Otherwise a cook talking beside the pot would settle the pot
 *  every minute — and no settlement in that room could skip its change
 *  phases again. An action naming the item pulls it in regardless. */
export const EARLY_LOOK_MIN_MINUTES = 10;

export interface UnattendedProcess {
  /** `PROC_<itemId>` — one process per item at most. */
  id: string;
  itemId: string;
  /** The last time a character's action changed this item. */
  untouchedSince: string;
  /** When a settlement next looks at it. */
  dueAt: string;
  /** The last process settlement of it; absent before the first. */
  lastCheckedAt?: string;
  /** Process settlements since `untouchedSince`. */
  checks: number;
  /** The last Decisions question about it failed; it is re-asked next
   *  minute without a settlement, and is not due meanwhile. */
  needsJudgement?: boolean;
  judgementFailures?: number;
}

export const processIdFor = (itemId: string): string =>
  `${PROCESS_ID_PREFIX}${itemId}`;

export const isProcessId = (id: string): boolean =>
  id.startsWith(PROCESS_ID_PREFIX);

// ==================== The store ====================

export function listProcesses(
  dgsm: DynamicGameStateManager
): UnattendedProcess[] {
  return dgsm
    .getAllScopedFeatureStates<UnattendedProcess>(
      UNATTENDED_PROCESS_FEATURE_ID,
      SCOPE
    )
    .map((e) => e.state);
}

export function getProcess(
  dgsm: DynamicGameStateManager,
  itemId: string
): UnattendedProcess | undefined {
  return dgsm.getScopedFeatureState<UnattendedProcess>(
    UNATTENDED_PROCESS_FEATURE_ID,
    SCOPE,
    itemId
  );
}

export function putProcess(
  dgsm: DynamicGameStateManager,
  process: UnattendedProcess
): void {
  dgsm.setScopedFeatureState(
    UNATTENDED_PROCESS_FEATURE_ID,
    SCOPE,
    process.itemId,
    process
  );
}

export function dropProcess(
  dgsm: DynamicGameStateManager,
  itemId: string
): void {
  dgsm.removeScopedFeatureState(UNATTENDED_PROCESS_FEATURE_ID, SCOPE, itemId);
}

// ==================== Where things are ====================

export interface ItemWhereabouts {
  item: Item;
  /** `scene:<placeId>` or the npc id carrying it. */
  holder: string;
  /** The place it is at — the carrier's place for a carried thing. */
  placeId?: string;
}

/** Where a holder string is: the place itself, or where its carrier stands. */
function placeOfHolder(
  dgsm: DynamicGameStateManager,
  holder: string
): string | undefined {
  if (holder.startsWith("scene:")) return holder.slice("scene:".length);
  const position = dgsm.getCharacterPosition(holder);
  return position ? dgsm.resolveLocationId(position) : undefined;
}

export function itemWhereabouts(
  dgsm: DynamicGameStateManager,
  itemId: string
): ItemWhereabouts | undefined {
  const item = dgsm.getItem(itemId);
  const holder = dgsm.getItemHolder(itemId);
  if (!item || !holder) return undefined;
  const placeId = placeOfHolder(dgsm, holder);
  return { item, holder, ...(placeId ? { placeId } : {}) };
}

// ==================== Which are due ====================

/**
 * The processes a settlement this minute must look at: those whose `dueAt`
 * has come (and that are not waiting on a re-ask), plus — when there is a
 * settlement this minute anyway — those at a place an action being settled
 * took place in, or on an item one of those actions names. Someone lifting
 * the lid at 2:59 must find what three hours did to the soup, not the
 * sentence written when it was left.
 */
export function dueProcesses(
  dgsm: DynamicGameStateManager,
  now: string,
  early?: { placeIds: ReadonlySet<string>; itemIds: ReadonlySet<string> }
): UnattendedProcess[] {
  const out: UnattendedProcess[] = [];
  for (const p of listProcesses(dgsm)) {
    const where = itemWhereabouts(dgsm, p.itemId);
    if (!where) continue; // its item is gone; the bookkeeping sweep drops it
    const lastLook = p.lastCheckedAt ?? p.untouchedSince;
    const nearby =
      early !== undefined &&
      (early.itemIds.has(p.itemId) ||
        (where.placeId !== undefined &&
          early.placeIds.has(where.placeId) &&
          diffMinutes(now, lastLook) >= EARLY_LOOK_MIN_MINUTES));
    if (isDueOnItsOwn(p, now) || nearby) out.push(p);
  }
  return out;
}

/** Its own time has come — as opposed to being looked at early. Only these
 *  count toward `MAX_UNATTENDED_CHECKS`: an early look rides on a settlement
 *  someone's action caused, which is not the runaway the cap guards. */
export function isDueOnItsOwn(p: UnattendedProcess, now: string): boolean {
  return !p.needsJudgement && p.dueAt <= now;
}

// ==================== Which items to ask about ====================

type SourcedDelta = SourcedWorldDelta<WorldDelta>;

/**
 * The places a settlement touched, for the question "is anything here left
 * changing by itself?": where an item it changed is (a move counts at both
 * ends, a creation where it was made), every place it changed, and where each
 * process it checked is. Read AFTER the flush, so a moved item is found where
 * it now is.
 */
export function relevantPlaceIds(
  dgsm: DynamicGameStateManager,
  changes: {
    itemChanges: readonly SourcedDelta[];
    sceneChanges: readonly SourcedDelta[];
  },
  checkedItemIds: readonly string[]
): Set<string> {
  const places = new Set<string>();
  const add = (id: string | undefined) => {
    if (id) places.add(id);
  };
  for (const { delta } of changes.itemChanges) {
    if (delta.domain !== "item") continue;
    const op = delta.operation;
    if (op.kind === "create") {
      add(placeOfHolder(dgsm, op.location));
    } else if (op.kind === "move") {
      add(placeOfHolder(dgsm, op.from));
      add(placeOfHolder(dgsm, op.to));
    } else if (op.kind !== "destroy" && delta.itemId) {
      add(itemWhereabouts(dgsm, delta.itemId)?.placeId);
    }
  }
  for (const { delta } of changes.sceneChanges) {
    if (delta.domain === "scene") add(delta.sceneId);
  }
  for (const itemId of checkedItemIds) {
    add(itemWhereabouts(dgsm, itemId)?.placeId);
  }
  return places;
}

/** Every item at these places — lying there or carried by someone standing
 *  there. The thing left changing is often not the thing changed: turning
 *  the flame up changes the range, and the pot on it is what will burn. */
export function itemsAtPlaces(
  dgsm: DynamicGameStateManager,
  placeIds: ReadonlySet<string>
): string[] {
  const out = new Set<string>();
  for (const placeId of placeIds) {
    const place = dgsm.getScene(placeId) ?? dgsm.getRoad(placeId);
    for (const item of place?.items ?? []) out.add(item.id);
  }
  const state = dgsm.getState();
  for (const npc of state.npcCharacters) {
    const position = dgsm.getCharacterPosition(npc.id);
    if (!position || !placeIds.has(dgsm.resolveLocationId(position))) continue;
    for (const item of state.npcInventories?.[npc.id] ?? []) out.add(item.id);
  }
  return [...out];
}

// ==================== The record ====================

export interface ProcessJudgement {
  changing: boolean;
  /** Seconds until it has changed enough to be worth noticing. */
  seconds: number;
}

/**
 * What one item's record becomes after Decisions answered for it; null means
 * no record. A character's action touching the item restarts its clock;
 * anything else — the process's own settlement, or the item not being
 * changed at all — keeps `untouchedSince` and the check count.
 */
export function nextProcessRecord(params: {
  itemId: string;
  existing?: UnattendedProcess;
  judgement: ProcessJudgement;
  now: string;
  touchedByActor: boolean;
}): UnattendedProcess | null {
  const { itemId, existing, judgement, now, touchedByActor } = params;
  if (!judgement.changing) return null;
  const restart = touchedByActor || existing === undefined;
  return {
    id: processIdFor(itemId),
    itemId,
    untouchedSince: restart ? now : existing.untouchedSince,
    dueAt: addSeconds(now, Math.max(1, Math.round(judgement.seconds))),
    ...(!restart && existing.lastCheckedAt
      ? { lastCheckedAt: existing.lastCheckedAt }
      : {}),
    checks: restart ? 0 : existing.checks,
  };
}

/** A settlement that looked at this process went through. Counted before
 *  Decisions is asked, so a failed question cannot make the same stretch of
 *  time be lived through twice. */
export function markChecked(
  process: UnattendedProcess,
  now: string,
  /** False for an early look: it updates when it was last seen, not the
   *  count the cap reads. */
  countIt = true
): UnattendedProcess {
  return {
    ...process,
    lastCheckedAt: now,
    checks: process.checks + (countIt ? 1 : 0),
  };
}

/** The Decisions question about this process failed: re-ask next minute,
 *  without a settlement — until the retries run out, after which it carries
 *  on at the `dueAt` it already had. */
export function markNeedsJudgement(
  process: UnattendedProcess
): UnattendedProcess {
  const failures = (process.judgementFailures ?? 0) + 1;
  if (failures >= MAX_JUDGEMENT_RETRIES) {
    const { needsJudgement: _n, judgementFailures: _f, ...rest } = process;
    return rest;
  }
  return { ...process, needsJudgement: true, judgementFailures: failures };
}
