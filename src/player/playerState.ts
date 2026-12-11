import { ISO_DATETIME_RE } from "../state/gameClock.js";
import type { BoardLink } from "./playerBoard.js";
import { type VisitedMap, emptyVisited } from "./visitedMap.js";

export const PLAYER_STATE_KEY = "_player";

export type PlayerMode = "manual" | "delegated";

/** The play page's clock: how many in-world minutes pass per real minute
 *  while the player has nothing in flight. 0 is stopped — the world then
 *  moves only to follow the player's own act through. */
export const PLAYER_SPEEDS = [0, 1, 2, 4] as const;
export type PlayerSpeed = (typeof PLAYER_SPEEDS)[number];

export function isPlayerSpeed(v: unknown): v is PlayerSpeed {
  return (PLAYER_SPEEDS as readonly unknown[]).includes(v);
}

export type PlayerPending =
  | {
      kind: "decision";
      since: string;
      reason:
        | "woken"
        | "failed"
        | "idle"
        | "rejected"
        | "reaction"
        | "no_reaction";
      rejection?: string;
    }
  | {
      kind: "consult";
      since: string;
      question: string;
    }
  | { kind: "dead"; since: string };

export interface FriendNote {
  gameDateTime: string;
  question?: string;
  answer: string;
}

export interface PlayerDialogueReply {
  handle: string;
  label: string;
  words: string;
}

export interface PlayerDialogue {
  /** Engine action id of the line that opens this exchange. */
  id: string;
  gameDateTime: string;
  location: string;
  words: string;
  spokenAt?: string;
  status: "waiting" | "complete" | "unspoken";
  replies: PlayerDialogueReply[];
}

export interface PlayerReactionWait {
  /** Characters who perceived the interaction. Internal world ids. */
  characterIds: string[];
  until: string;
}

export interface PlayerState {
  characterId: string;
  mode: PlayerMode;
  pending: PlayerPending | null;
  visited: VisitedMap;
  friendLog: FriendNote[];
  dialogue: PlayerDialogue[];
  reactionWait?: PlayerReactionWait;
  /** The play page's speed clock; absent until the play page is first
   *  opened. While it is set, the world advances only to follow the player's
   *  act through or at this speed — never on the runner's own interval. */
  speed?: PlayerSpeed;
  lastReactionAt?: string;
  forceWake: boolean;
  /** Real character id -> first rendered encounter. Kept in the save only. */
  met: Record<string, string>;
  /** Private notes indexed by real ids. Exposed as handles through the board. */
  boardLinks: BoardLink[];
}

export function createPlayerState(characterId: string): PlayerState {
  return {
    characterId,
    mode: "manual",
    pending: null,
    visited: emptyVisited(),
    friendLog: [],
    dialogue: [],
    forceWake: false,
    met: {},
    boardLinks: [],
  };
}

/** Manual: a question the character asked becomes a decision the player
 *  makes. Delegated: a decision waiting on the player is handed to the
 *  character — nothing waits any more, and the character is woken to decide
 *  next tick (delegated pauses only on `askFriend`). A death stays. */
export function switchMode(s: PlayerState, mode: PlayerMode): PlayerState {
  if (mode === s.mode) return s;
  let pending = s.pending;
  let forceWake = s.forceWake;
  if (mode === "manual" && pending?.kind === "consult") {
    pending = {
      kind: "decision",
      reason: "woken",
      since: pending.since,
    };
  } else if (mode === "delegated" && pending?.kind === "decision") {
    pending = null;
    forceWake = true;
  }
  return { ...s, mode, pending, forceWake, reactionWait: undefined };
}

/** A saved state carrying a field this version no longer has (the manual
 *  step `queue` of earlier saves) still passes; `hydratePlayerState` drops
 *  the field. */
type AddedFields = Pick<PlayerState, "met" | "boardLinks" | "dialogue">;
type SavedPlayerState = Omit<PlayerState, keyof AddedFields> &
  Partial<AddedFields>;

export function isPlayerState(v: unknown): v is SavedPlayerState {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  const visited = o.visited as Record<string, unknown> | null | undefined;
  const reactionWait = o.reactionWait as
    | Partial<PlayerReactionWait>
    | null
    | undefined;
  return (
    typeof o.characterId === "string" &&
    (o.mode === "manual" || o.mode === "delegated") &&
    Array.isArray(o.friendLog) &&
    (o.dialogue === undefined || Array.isArray(o.dialogue)) &&
    (reactionWait === undefined ||
      (reactionWait !== null &&
        typeof reactionWait.until === "string" &&
        ISO_DATETIME_RE.test(reactionWait.until) &&
        Array.isArray(reactionWait.characterIds) &&
        reactionWait.characterIds.every((id) => typeof id === "string"))) &&
    typeof o.forceWake === "boolean" &&
    (o.met === undefined ||
      (o.met !== null &&
        typeof o.met === "object" &&
        !Array.isArray(o.met) &&
        Object.values(o.met).every((date) => typeof date === "string"))) &&
    (o.boardLinks === undefined ||
      (Array.isArray(o.boardLinks) &&
        o.boardLinks.every(
          (link) =>
            link &&
            typeof link.id === "string" &&
            typeof link.a === "string" &&
            typeof link.b === "string" &&
            typeof link.label === "string"
        ))) &&
    (o.pending === null ||
      (typeof o.pending === "object" && o.pending !== null)) &&
    typeof visited === "object" &&
    visited !== null &&
    typeof visited.scenes === "object" &&
    visited.scenes !== null &&
    typeof visited.roads === "object" &&
    visited.roads !== null
  );
}

/** A saved state as this version keeps it: fields earlier versions wrote
 *  and this one no longer has are dropped. */
export function hydratePlayerState(saved: SavedPlayerState): PlayerState {
  const {
    queue: _legacyQueue,
    manualClock,
    speed,
    ...rest
  } = saved as SavedPlayerState & {
    queue?: unknown;
    /** The run/pause clock of earlier saves; it became the speed clock. */
    manualClock?: unknown;
  };
  // A loaded session waits for the player, whatever speed it was saved at.
  const clockOn = speed !== undefined || manualClock !== undefined;
  return {
    ...rest,
    ...(clockOn ? { speed: 0 as const } : {}),
    met: rest.met ?? {},
    boardLinks: rest.boardLinks ?? [],
    dialogue: rest.dialogue ?? [],
  };
}
