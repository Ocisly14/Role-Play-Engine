// src/engine/resolution/types.ts
//
// Contracts of the unified World Action Engine resolution phase (plan D7 /
// Phase 7, two-tier context since M3). The Engine receives one verifiable,
// replayable EngineResolutionContext per triggered tick: Tier 1 is the whole
// world as a graph (every place and every connection, no prose), Tier 2 is
// the full snapshot of only the places this tick's actions touch. Characters
// stay complete, and the validation lookup (`state.itemHolders` plus the
// graph) is built from the FULL state, so what the prompt trims never
// narrows what the validator accepts.

import type { CharacterPosition } from "../../state/topologyTypes.js";
import type {
  ActionCommand,
  EngineAction,
  TickResolution,
} from "../actions/types.js";
import type {
  CharacterCondition,
  FeatureEvent,
  GameTime,
  SceneCondition,
} from "../core/types.js";

// ==================== Snapshots ====================

export interface ItemSnapshot {
  id: string;
  name: string;
  description?: string;
  type?: string;
  /** "scene:<placeId>" or a character id — same grammar as DGSM item moves. */
  holder: string;
  /** Where it is within its place (absent for a fixture or a held item). */
  placement?: string;
  /** The item it sits in, when that can hide it. */
  container?: string;
  /** How many identical things it stands for (absent = one). */
  quantity?: number;
  /** The Engine is all-knowing: an item sitting in a container is listed
   *  too, flagged — it is there, but out of plain view. Characters see it
   *  only by noticing it or finding it. */
  unnoticed?: boolean;
  damaged?: boolean;
  properties?: Record<string, unknown>;
}

export type PlaceKind = "scene" | "road";

/** Tier 1: the world SKELETON — macro locations plus geography (top-level
 *  node scenes and roads), no interior scenes. An edge whose authored
 *  endpoint is an interior scene is lifted to that scene's parent (the
 *  connectionId stays the authored one), and edges between two scenes of the
 *  same parent are omitted. Static by construction: blocked state travels
 *  separately (volatile), so this section stays byte-identical across ticks
 *  for prompt caching. */
export interface WorldGraph {
  /** Geography nodes only: top-level scenes (kind "scene") and roads, by
   *  id and name. No prose: the skeleton is for finding the way and the
   *  connection ids, and the town's whole outdoor description (two thirds
   *  of the request, measured) was read by nothing — the places a tick
   *  involves carry their full text under Detailed Places. */
  places: Array<{
    id: string;
    kind: PlaceKind;
    name: string;
    parentLocationId?: string;
  }>;
  edges: Array<{
    /** The authored connection id (`connection.*`) — the handle connectionBlock /
     *  connectionConcealed operations take. */
    connectionId: string;
    /** Skeleton node: the declaring place, lifted to its macro location when
     *  the declaring place is an interior scene. */
    from: string;
    to: string;
    /** Full-length walk time; set on road endpoint edges. */
    travelTimeMinutes?: number;
    /** Physically obscured (a door behind a bookshelf). */
    concealed?: boolean;
  }>;
}

/** A currently impassable edge, addressed by the authored ids (volatile —
 *  rendered outside the cached graph so blocking a road does not invalidate
 *  the stable prompt half). */
export interface BlockedEdge {
  connectionId: string;
  from: string;
  to: string;
  reason: string;
}

/** Tier 2: the full snapshot of one INVOLVED place — a scene or road an
 *  action touches this tick. */
export interface PlaceSnapshot {
  id: string;
  kind: PlaceKind;
  name: string;
  /** The place itself (schema v3). */
  setting: string;
  parentLocationId?: string;
  indoor?: boolean;
  conditions: SceneCondition[];
  itemIds: string[];
  connections: Array<{
    connectionId: string;
    targetId: string;
    description?: string;
    /** Physically obscured (a door behind a bookshelf). */
    concealed?: boolean;
    blockedReason?: string;
  }>;
  environment: {
    temperature: number;
    illumination: number;
    oxygen: number;
    noise: number;
    airborneHazards: string[];
  };
  presentCharacterIds: string[];
}

export interface CharacterSnapshot {
  id: string;
  name: string;
  occupation?: string;
  appearance?: string;
  /** What a stranger calls them at first sight (profile `epithet`). */
  epithet?: string;
  alive: boolean;
  attributes: Record<string, number>;
  skills: Record<string, number>;
  hp: number;
  maxHp: number;
  san: number;
  maxSan: number;
  fatigue: number;
  maxFatigue: number;
  position: CharacterPosition | null;
  /** Resolved location id ("" when position is unknown). */
  locationId: string;
  /**
   * Free text: where they are WITHIN `locationId` — "at the workbench, back
   * to the door". Narrative only. No reachability is computed from it and
   * nobody is stopped by it; you weigh it like everything else. Absent =
   * nothing worth saying.
   */
  spot?: string;
  conditions: CharacterCondition[];
  inventoryItemIds: string[];
}

/** Perception's view of the world around one minute's events (design §6.7). */
export interface Surroundings {
  /** One entry per place an action being settled took place in. */
  origins: Array<{
    placeId: string;
    /** Every living character: where they stand and how far — `meters`, the
     *  straight line between the two places' points, when both have one;
     *  otherwise `walkMinutes` by the ways that join them (null = not
     *  joined). See SURROUNDINGS_MEANING. */
    characters: Array<{
      characterId: string;
      locationId: string;
      meters?: number;
      walkMinutes?: number | null;
    }>;
  }>;
  /** The places those characters stand in that are not already among the
   *  detailed places. A window onto the lane is often described on the
   *  listener's side, so their side is shown too. */
  places: PlaceSnapshot[];
}

// ==================== Context ====================

export type ResolutionTriggerReason =
  | "new_action"
  | "duration_reached"
  | "replacement"
  | "interrupted"
  /** An unattended process is due (or is looked at early because this
   *  minute's settlement touches where it is): `actionIds` is empty and
   *  `processIds` names them. */
  | "process_due";

export interface ResolutionTrigger {
  actionIds: string[];
  reason: ResolutionTriggerReason;
  /** `process_due` only: the due processes' ids (`PROC_<itemId>`). */
  processIds?: string[];
}

/** A due unattended process as the settlement reads it (design
 *  2026-11-20 §6.2). What the thing is like now is its item's description;
 *  the times say how long it has been left. */
export interface UnattendedProcessSnapshot {
  processId: string;
  itemId: string;
  itemName: string;
  /** The place the thing is at (its carrier's place when carried). */
  placeId?: string;
  /** `scene:<placeId>` or the carrier's npc id. */
  holder: string;
  /** The last time a character's action changed it. */
  untouchedSince: string;
  /** Minutes from `untouchedSince` to this settlement's minute. */
  untouchedMinutes: number;
  lastCheckedAt?: string;
  /** Its item's description now — the state the last settlement left. */
  description?: string;
}

export interface WorldInvariant {
  id: string;
  description: string;
}

/** Objective event that already took effect this tick before the resolution
 *  phase (scripted/world events, interruption signals). */
export interface ObjectiveWorldEvent {
  kind: "interruption" | "world_event";
  actionId?: string;
  description: string;
  event?: FeatureEvent;
}

/** Trusted deterministic result computed before the session (beyond the
 *  skill rolls already carried on the commands themselves). */
export interface DeterministicResult {
  label: string;
  data: Record<string, unknown>;
}

export interface EngineResolutionContext {
  trigger: {
    triggers: ResolutionTrigger[];
    /** Union of all triggering action ids. */
    actionIds: string[];
  };

  tick: {
    tickId: string;
    tickStartTime: GameTime;
    /** Seconds this step advances the clock (the time to the next event). */
    durationSeconds: number;
  };

  rules: {
    resolutionGuide: "src/engine/rules/world-action-resolution.md";
    outputSchemaVersion: number;
    worldInvariants: WorldInvariant[];
    /** The language every string this session WRITES is composed in — the
     *  narration language, not the tongue characters speak in (that is
     *  `declaredLanguage` on a command). Absent means English: the world data
     *  it reads may be in any language, and without this the session simply
     *  imitated whichever language the surrounding context leaned toward. */
    narrationLanguage?: string;
  };

  state: {
    /** Tier 1 — the world skeleton: macro locations + geography. Static. */
    graph: WorldGraph;
    /** Currently blocked edges, world-wide. Volatile companion to `graph`. */
    blockedEdges: BlockedEdge[];
    /** Tier 2 — full snapshots of the involved places only. */
    places: PlaceSnapshot[];
    /** Items at the involved places plus the involved actors' inventories. */
    items: ItemSnapshot[];
    /** FULL-world item-id → holder map. Validation reads this (never the
     *  trimmed `items` list), so an item at an uninvolved place is still a
     *  real reference. Not rendered into the prompt. */
    itemHolders: Record<string, string>;
    /** FULL-world place-id → kind map. Validation reads this (never the
     *  skeleton graph, which carries no interior scenes). Not rendered. */
    placeKinds: Record<string, PlaceKind>;
    /** Vehicles: id, name, interior scene and current stand. */
    vehicles?: Array<{
      id: string;
      name: string;
      interiorSceneId: string;
      position: unknown;
    }>;
    /** Every authored connection id in the world. Validation lookup for
     *  connectionBlock/connectionConcealed targets. Not rendered. */
    connectionIds: string[];
    /** The subset of `connectionIds` physically concealed right now. Not
     *  rendered (the places carry the flag); validation lookup for
     *  `viaConcealedConnectionId`. */
    concealedConnectionIds?: string[];
    /** ALL characters, untrimmed. */
    characters: CharacterSnapshot[];
    /** Settlements only: where everyone else is, seen from each place an
     *  action that is settling took place in. What perception reads — the
     *  descriptions say what lies between (doors, windows, walls), the
     *  minutes say how far; nothing validates against it. */
    surroundings?: Surroundings;
  };

  actions: {
    newCommands: ActionCommand[];
    activeActions: EngineAction[];
    /** Settlements only: per settling action, what touched it since it
     *  started (its actor, the people and things its command names), oldest
     *  first. The command was written from what the actor saw before these. */
    sinceStarted?: Record<string, Array<{ at: GameTime; facts: string[] }>>;
  };

  events: {
    objectiveWorldEvents: ObjectiveWorldEvent[];
    deterministicResults: DeterministicResult[];
  };

  /** Settlements only: the unattended processes this settlement looks at.
   *  Absent or empty when none is due. */
  processes?: UnattendedProcessSnapshot[];
}

// ==================== Errors ====================

/**
 * One thing the Engine got wrong, addressed at the element that must change.
 *
 * The address keeps corrective feedback precise: the Engine is told "fix
 * characterChanges[2]" rather than only "this submission is bad". The model
 * still resubmits the complete resolution, preserving every correct element.
 */
export interface ResolutionError {
  target:
    | { kind: "action"; actionId: string }
    | { kind: "characterChange"; index: number }
    | { kind: "sceneChange"; index: number }
    | { kind: "itemChange"; index: number }
    /** Addressed by the actions the row cites, never by index. Measured:
     *  told `occurrence:0` was wrong, the model corrected a different row
     *  59 times out of 89; it uses an actionId as an address correctly. */
    | { kind: "occurrence"; actionIds: string[] }
    /** Wrong about the submission as a whole — a triggering action with no
     *  transition, an ended action with no occurrence citing it. */
    | { kind: "resolution" };
  /** What is wrong, stated as fact, and what would make it right. */
  message: string;
}

/** How a ResolutionError is addressed in corrective feedback. */
export function formatErrorTarget(target: ResolutionError["target"]): string {
  switch (target.kind) {
    case "action":
      return `action:${target.actionId}`;
    case "resolution":
      return "resolution";
    case "occurrence":
      return `occurrence:${target.actionIds.join("+")}`;
    default:
      return `${target.kind}:${target.index}`;
  }
}

// ==================== Engine output ====================

/**
 * Either the Engine produced a resolution that satisfies every contract, or
 * it produced nothing at all.
 *
 * There is no partial application. A resolution that still violates the
 * contract after corrective resubmissions is an ENGINE fault, not an event in the world:
 * dropping the invalid parts and keeping the rest writes a half-true world
 * and hides the fault. The tick applies nothing instead, the actions keep the
 * state they had, and the failure stays loud.
 */
export type WorldActionEngineResult =
  | {
      ok: true;
      resolution: TickResolution;
      /** Movement-leg runtime annotations per actionId. */
      movementInits: Record<
        string,
        {
          route: string[];
          vehicleId?: string;
          passBlockedConnectionId?: string;
          viaConcealedConnectionId?: string;
        }
      >;
      /** The bar the Engine set for an action as it starts, per actionId. */
      checkInits: Record<
        string,
        {
          requiredLevel: "regular" | "hard" | "extreme";
          opposedBy?: Array<{ characterId: string; skillId: string }>;
        }
      >;
      /** Structured trace of the session's code-tool calls. */
      codeToolInvocations: import("../tools/codeTool.js").CodeToolInvocation[];
    }
  | {
      ok: false;
      /** Why the session produced nothing usable. */
      failure: string;
      /** Whatever was still wrong when the correction budget ran out; empty when
       *  the session failed before any submission (model error). */
      errors: ResolutionError[];
      codeToolInvocations: import("../tools/codeTool.js").CodeToolInvocation[];
    };
