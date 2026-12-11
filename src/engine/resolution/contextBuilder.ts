// src/engine/resolution/contextBuilder.ts
//
// Builds the single EngineResolutionContext (plan D7, two-tier since M3).
// Called only when an action resolution trigger exists. Everything comes from
// the same tick-start DGSM state; forbidden inputs (renderer text, RoleSim
// thoughts, unflushed deltas) simply have no path in.
//
// Two tiers:
//   Tier 1 (`state.graph`)  — the world SKELETON: macro locations plus
//     geography (top-level node scenes, roads) and the edges between them. An
//     edge authored on an interior scene is lifted to that scene's parent;
//     interior edges within one location are omitted. Static — blocked state
//     rides separately in `state.blockedEdges` (volatile).
//   Tier 2 (`state.places`) — full snapshots of only the INVOLVED places:
//     where a triggering actor stands, what an objectRef points at, and where
//     a referenced item is held. Interior scenes appear only here.
//
// `state.itemHolders`, `state.placeKinds` and `state.connectionIds` are
// FULL-world lookup maps: the validator reads them rather than the trimmed
// prompt sections, so prompt trimming never narrows what counts as a real
// reference. They are never rendered into the prompt.

import type { DynamicGameStateManager } from "../../state/DynamicGameState.js";
import { diffMinutes } from "../../state/gameClock.js";
import { citedIds, isInPlainView } from "../../state/perceivedLocation.js";
import type {
  CharacterPosition,
  RoadNode,
  TownTopology,
} from "../../state/topologyTypes.js";
import type { DynamicScene, Item, SceneConnection } from "../../state/types.js";
import type { ActionCommand, EngineAction } from "../actions/types.js";
import { ACTION_SCHEMA_VERSION } from "../actions/types.js";
import type { GameTime } from "../core/types.js";
import {
  type UnattendedProcess,
  itemWhereabouts,
} from "../processes/unattendedProcesses.js";
import { catalogSkillName } from "../rules/skillCatalog.js";
import {
  type PlaceLookup,
  WalkGraph,
  pointOf,
  straightLineMeters,
} from "../shared/placeDistance.js";
import type {
  BlockedEdge,
  CharacterSnapshot,
  DeterministicResult,
  EngineResolutionContext,
  ItemSnapshot,
  ObjectiveWorldEvent,
  PlaceKind,
  PlaceSnapshot,
  ResolutionTrigger,
  Surroundings,
  UnattendedProcessSnapshot,
  WorldGraph,
  WorldInvariant,
} from "./types.js";

/** Code-side invariants restated to the Engine and enforced by the validator
 *  regardless of what the model outputs. */
export const WORLD_INVARIANTS: WorldInvariant[] = [
  {
    id: "unique-item-ownership",
    description:
      "An item exists in exactly one place (one scene or one character inventory).",
  },
  {
    id: "real-references",
    description:
      "Every characterId/sceneId/itemId in a delta or occurrence must exist in the world (the graph is a skeleton: interior scenes and their contents are real even when only their macro location is drawn; the involved ones appear under Detailed Places).",
  },
  {
    id: "dead-actors-act-no-more",
    description:
      "A dead character's actions terminate; no new effects originate from them.",
  },
  {
    id: "sourced-changes",
    description:
      "Every model-authored delta names the source action that caused it.",
  },
  {
    id: "single-transition",
    description: "Each action gets at most one transition per resolution.",
  },
  {
    id: "engine-owned-timing",
    description:
      "The Engine sets resolvedDurationSeconds (whole seconds) only for a non-movement action when it starts; code derives movement and speaking time, every action's durationSeconds and every nextWakeAt. The actor's proposal is advisory.",
  },
];

export interface BuildContextParams {
  dgsm: DynamicGameStateManager;
  tickId: string;
  tickStartTime: GameTime;
  durationSeconds: number;
  triggers: ResolutionTrigger[];
  newCommands: ActionCommand[];
  activeActions: EngineAction[];
  objectiveWorldEvents?: ObjectiveWorldEvent[];
  deterministicResults?: DeterministicResult[];
  /** Narration language for everything the session writes. Default English. */
  narrationLanguage?: string;
  /** Settlements only: the unattended processes it looks at (design
   *  2026-11-20 §6). Their places are involved places, so the thing, what
   *  is around it and who could perceive it are all in the request. */
  dueProcesses?: UnattendedProcess[];
  /** Settlements only: per settling action, what touched it since it
   *  started (OccurrenceHistory). */
  sinceStarted?: Record<string, Array<{ at: GameTime; facts: string[] }>>;
}

interface PlaceEntry {
  kind: PlaceKind;
  place: DynamicScene | RoadNode;
}

export function buildEngineResolutionContext(
  params: BuildContextParams
): EngineResolutionContext {
  const { dgsm } = params;
  const state = dgsm.getState();
  const scenes: Map<string, DynamicScene> = state.scenes ?? new Map();
  const roads: Map<string, RoadNode> = state.roads ?? new Map();

  // ── One id-addressed index over every place, kind attached. ──
  const placeById = new Map<string, PlaceEntry>();
  for (const scene of scenes.values()) {
    placeById.set(scene.id, { kind: "scene", place: scene });
  }
  for (const road of roads.values()) {
    placeById.set(road.id, { kind: "road", place: road });
  }

  // ── Full-world item→holder map (validation lookup, never trimmed). ──
  const itemHolders: Record<string, string> = {};
  for (const [placeId, entry] of placeById) {
    for (const item of entry.place.items ?? []) {
      itemHolders[item.id] = `scene:${placeId}`;
    }
  }
  for (const [npcId, inventory] of Object.entries(state.npcInventories ?? {})) {
    for (const item of inventory ?? []) {
      itemHolders[item.id] = npcId;
    }
  }

  // ── Full-world validation lookups (never trimmed, never rendered). ──
  const placeKinds: Record<string, PlaceKind> = {};
  for (const [placeId, entry] of placeById) {
    placeKinds[placeId] = entry.kind;
  }
  const connectionIds: string[] = [];
  const concealedConnectionIds: string[] = [];
  for (const entry of placeById.values()) {
    for (const connection of entry.place.connections ?? []) {
      connectionIds.push(connection.id);
      if (connection.concealed) concealedConnectionIds.push(connection.id);
    }
  }

  // ── Tier 1: the skeleton graph, plus the volatile blocked-edge list. ──
  // An interior scene's edge is lifted to its topology attachment (the node
  // scene or road its building hangs off); edges that collapse into a
  // self-edge vanish from the skeleton — a building's own doorway onto its
  // street is already carried by the street's prose and by Tier 2.
  // Top-level scenes and roads stand for themselves.
  const topology = dgsm.getTopology?.() ?? null;
  const liftToSkeleton = (id: string): string => {
    const entry = placeById.get(id);
    if (entry?.kind !== "scene") return id;
    if (!topology || topology.nodeSceneIds.has(id)) return id;
    const attachment = topology.sceneToParent.get(id);
    if (!attachment) return id;
    return attachment.type === "scene" ? attachment.sceneId : attachment.roadId;
  };
  // Skeleton edges run between skeleton nodes only — roads and geography
  // node scenes. An edge still touching an interior scene after lifting is
  // Tier 2 detail, not skeleton.
  const isSkeletonNode = (id: string): boolean =>
    placeById.get(id)?.kind === "road" ||
    (topology?.nodeSceneIds.has(id) ?? false);
  const edges: WorldGraph["edges"] = [];
  const blockedEdges: BlockedEdge[] = [];
  const seenBlockedPairs = new Set<string>();
  const pushEdge = (
    ownerId: string,
    connection: SceneConnection,
    travelTimeMinutes?: number
  ): void => {
    // Blocked state is collected over the AUTHORED endpoints (every
    // connection, including interior ones the skeleton drops), deduplicated
    // on the symmetric pair so a two-way exit reports once.
    const blockedReason = dgsm.getConnectionBlockReason(
      ownerId,
      connection.targetId
    );
    if (blockedReason !== undefined) {
      const pairKey = [ownerId, connection.targetId].sort().join("::");
      if (!seenBlockedPairs.has(pairKey)) {
        seenBlockedPairs.add(pairKey);
        blockedEdges.push({
          connectionId: connection.id,
          from: ownerId,
          to: connection.targetId,
          reason: blockedReason,
        });
      }
    }
    const from = liftToSkeleton(ownerId);
    const to = liftToSkeleton(connection.targetId);
    if (from === to) return;
    if (!isSkeletonNode(from) || !isSkeletonNode(to)) return;
    edges.push({
      connectionId: connection.id,
      from,
      to,
      ...(travelTimeMinutes !== undefined ? { travelTimeMinutes } : {}),
      ...(connection.concealed ? { concealed: true } : {}),
    });
  };
  for (const scene of scenes.values()) {
    for (const connection of scene.connections ?? []) {
      pushEdge(scene.id, connection);
    }
  }
  for (const road of roads.values()) {
    for (const connection of road.connections ?? []) {
      // Endpoint edges carry the full-length walk time; an access point is a
      // step off the road, not the road.
      pushEdge(
        road.id,
        connection,
        connection.role === "access" ? undefined : road.travelTimeMinutes
      );
    }
  }
  const graph: WorldGraph = {
    places: [...placeById.entries()]
      .filter(
        ([, entry]) =>
          entry.kind === "road" ||
          !(entry.place as DynamicScene).parentLocationId
      )
      .map(([id, entry]) => ({
        id,
        kind: entry.kind,
        name: entry.place.name,
        ...(entry.place.parentLocationId !== undefined
          ? { parentLocationId: entry.place.parentLocationId }
          : {}),
      })),
    edges,
  };

  // ── The involved set: the triggering actors' places, the places their
  //    objectRefs point at, the holder places of referenced items — and the
  //    people a command names, so what they are carrying is IN the request.
  //
  //    That last one replaced a tool. `inventoryValidation` existed to answer
  //    "who holds this, and can the actor reach it" for something the prompt
  //    did not show, and every answer cost a turn: the model paid a full
  //    round trip of the whole world context to be told one holder. Putting
  //    the named person's pockets in the request costs a few hundred tokens
  //    and answers it before it is asked. ──
  const commands: ActionCommand[] = [
    ...params.newCommands,
    ...params.activeActions.map((action) => action.command),
  ];
  const involvedPlaceIds = new Set<string>();
  const involvedActorIds = new Set<string>();
  for (const command of commands) {
    involvedActorIds.add(command.actorId);
    const position = dgsm.getCharacterPosition(command.actorId);
    if (position) involvedPlaceIds.add(dgsm.resolveLocationId(position));
    for (const ref of command.objectRefs ?? []) {
      if (ref.kind === "scene") {
        involvedPlaceIds.add(ref.id);
      } else if (ref.kind === "character") {
        // Named in a command, so their pockets are part of what this tick is
        // about — whether they are the target of a theft, the recipient of a
        // gift, or simply the person being asked for the key.
        involvedActorIds.add(ref.id);
      } else if (ref.kind === "item") {
        const holder = itemHolders[ref.id];
        if (holder === undefined) continue;
        if (holder.startsWith("scene:")) {
          involvedPlaceIds.add(holder.slice("scene:".length));
        } else {
          // Held by a person. Their inventory is the only place this item can
          // be shown from, and until now nothing pulled them in: the item was
          // real enough to pass the citation boundary and absent from every
          // rendered section of the request.
          involvedActorIds.add(holder);
        }
      }
    }
  }

  // ── Due unattended processes: where each thing is joins the involved
  //    set — the place it lies in, or the person carrying it. ──
  const processes: UnattendedProcessSnapshot[] = [];
  const processOrigins: Array<{
    placeId: string;
    position: CharacterPosition;
  }> = [];
  for (const p of params.dueProcesses ?? []) {
    const where = itemWhereabouts(dgsm, p.itemId);
    if (!where) continue;
    if (where.holder.startsWith("scene:")) {
      involvedPlaceIds.add(where.holder.slice("scene:".length));
    } else {
      involvedActorIds.add(where.holder);
    }
    if (where.placeId) {
      involvedPlaceIds.add(where.placeId);
      const entry = placeById.get(where.placeId);
      if (entry) {
        processOrigins.push({
          placeId: where.placeId,
          position:
            entry.kind === "road"
              ? {
                  type: "road",
                  roadId: where.placeId,
                  position: where.item.position ?? 0.5,
                }
              : { type: "scene", sceneId: where.placeId },
        });
      }
    }
    processes.push({
      processId: p.id,
      itemId: p.itemId,
      itemName: where.item.name,
      ...(where.placeId ? { placeId: where.placeId } : {}),
      holder: where.holder,
      untouchedSince: p.untouchedSince,
      untouchedMinutes: Math.max(
        0,
        diffMinutes(params.tickStartTime, p.untouchedSince)
      ),
      ...(p.lastCheckedAt ? { lastCheckedAt: p.lastCheckedAt } : {}),
      ...(where.item.description
        ? { description: where.item.description }
        : {}),
    });
  }

  // ── Tier 2: full snapshots of the involved places. ──
  const places: PlaceSnapshot[] = [];
  for (const placeId of involvedPlaceIds) {
    const entry = placeById.get(placeId);
    if (!entry) continue;
    places.push(snapshotPlace(dgsm, placeId, entry));
  }

  // ── Items: the involved places' items + the involved actors' pockets. ──
  const items: ItemSnapshot[] = [];
  for (const placeId of involvedPlaceIds) {
    const entry = placeById.get(placeId);
    const cited = citedIds(entry?.place.setting);
    for (const item of entry?.place.items ?? []) {
      items.push(
        snapshotItem(item, `scene:${placeId}`, !isInPlainView(item, cited))
      );
    }
  }
  for (const actorId of involvedActorIds) {
    for (const item of state.npcInventories?.[actorId] ?? []) {
      items.push(snapshotItem(item, actorId, false));
    }
  }

  // ── Characters: ALL characters, real values (skills, stats, knowledge). ──
  const characters: CharacterSnapshot[] = state.npcCharacters.map((npc) => {
    const position = dgsm.getCharacterPosition(npc.id);
    const spot = dgsm.getCharacterSpot(npc.id);
    return {
      id: npc.id,
      name: npc.name,
      ...(npc.occupation !== undefined ? { occupation: npc.occupation } : {}),
      ...(npc.appearance !== undefined ? { appearance: npc.appearance } : {}),
      ...(npc.epithet !== undefined ? { epithet: npc.epithet } : {}),
      alive: dgsm.isNpcAlive(npc.id),
      attributes: { ...npc.attributes } as unknown as Record<string, number>,
      skills: Object.fromEntries(
        Object.entries(npc.skills ?? {}).filter(([name]) =>
          catalogSkillName(name)
        )
      ),
      hp: npc.status.hp,
      maxHp: npc.status.maxHp,
      san: npc.status.san,
      maxSan: npc.status.maxSan,
      fatigue: npc.status.fatigue,
      maxFatigue: npc.status.maxFatigue,
      position,
      locationId: position ? dgsm.resolveLocationId(position) : "",
      ...(spot ? { spot } : {}),
      conditions: npc.status.conditions ?? [],
      inventoryItemIds: dgsm.getNpcInventory(npc.id).map((i) => i.id),
      // Relationships are deliberately absent. They are subjective reading,
      // not world state: the Renderer uses them to decide whether a viewer
      // knows a face, and the character keeps their own `relationship`
      // memories. Putting affinity in front of the adjudicator invites
      // outcomes that turn on who likes whom rather than on objective
      // constraints.
    };
  });

  // ── Surroundings: settlements only — a start has no result to perceive
  //    yet. From each place an action being settled took place in: every
  //    living character, how far in a straight line (or, where a place has
  //    no point, by the ways that join them), and the places they stand
  //    in. ──
  const settles = params.triggers.some((t) => t.reason !== "new_action");
  const surroundings = settles
    ? buildSurroundings(dgsm, {
        settlingActorIds: params.activeActions
          .filter((a) =>
            params.triggers.some((t) => t.actionIds.includes(a.id))
          )
          .map((a) => a.command.actorId),
        extraOrigins: processOrigins,
        characters,
        detailedPlaceIds: involvedPlaceIds,
        placeById,
        topology,
      })
    : undefined;

  return {
    trigger: {
      triggers: params.triggers,
      actionIds: [...new Set(params.triggers.flatMap((t) => t.actionIds))],
    },
    tick: {
      tickId: params.tickId,
      tickStartTime: params.tickStartTime,
      durationSeconds: params.durationSeconds,
    },
    rules: {
      resolutionGuide: "src/engine/rules/world-action-resolution.md",
      outputSchemaVersion: ACTION_SCHEMA_VERSION,
      worldInvariants: WORLD_INVARIANTS,
      narrationLanguage: params.narrationLanguage,
    },
    state: {
      graph,
      blockedEdges,
      places,
      items,
      itemHolders,
      placeKinds,
      connectionIds,
      concealedConnectionIds,
      vehicles: (dgsm.getVehicles?.() ?? []).map((v) => ({
        id: v.id,
        name: v.name,
        interiorSceneId: v.interiorSceneId,
        position: v.position,
      })),
      characters,
      ...(surroundings ? { surroundings } : {}),
    },
    actions: {
      newCommands: params.newCommands,
      activeActions: params.activeActions,
      ...(params.sinceStarted ? { sinceStarted: params.sinceStarted } : {}),
    },
    events: {
      objectiveWorldEvents: params.objectiveWorldEvents ?? [],
      deterministicResults: params.deterministicResults ?? [],
    },
    ...(processes.length > 0 ? { processes } : {}),
  };
}

function buildSurroundings(
  dgsm: DynamicGameStateManager,
  params: {
    settlingActorIds: string[];
    /** Places a due process is at: perception is graded from there too. */
    extraOrigins?: Array<{ placeId: string; position: CharacterPosition }>;
    characters: CharacterSnapshot[];
    detailedPlaceIds: ReadonlySet<string>;
    placeById: Map<string, PlaceEntry>;
    topology: TownTopology | null;
  }
): Surroundings {
  const byId = new Map(params.characters.map((c) => [c.id, c]));
  const originPositions = new Map<
    string,
    NonNullable<CharacterSnapshot["position"]>
  >();
  for (const actorId of params.settlingActorIds) {
    const actor = byId.get(actorId);
    if (actor?.position && actor.locationId) {
      if (!originPositions.has(actor.locationId)) {
        originPositions.set(actor.locationId, actor.position);
      }
    }
  }
  for (const { placeId, position } of params.extraOrigins ?? []) {
    if (!originPositions.has(placeId)) originPositions.set(placeId, position);
  }
  const living = params.characters.filter((c) => c.alive && c.position);
  // Optional calls, like getTopology above: a partial manager (tests, tools)
  // simply has no points and no ways.
  const lookup: PlaceLookup = {
    scene: (id) => dgsm.getScene?.(id),
    road: (id) => dgsm.getRoad?.(id),
    vehicleByInterior: (id) => dgsm.getVehicleByInterior?.(id),
  };
  let walkGraph: WalkGraph | null = null;
  const walk = (): WalkGraph => {
    walkGraph ??= new WalkGraph(
      (dgsm.getAllSceneIds?.() ?? [])
        .map((id) => lookup.scene(id))
        .filter((s): s is NonNullable<typeof s> => !!s),
      params.topology ? [...params.topology.roads.values()] : [],
      lookup
    );
    return walkGraph;
  };
  const origins: Surroundings["origins"] = [];
  for (const [placeId, from] of originPositions) {
    const here = pointOf(from, lookup);
    origins.push({
      placeId,
      characters: living.map((c) => {
        const base = { characterId: c.id, locationId: c.locationId };
        if (c.locationId === placeId) return { ...base, meters: 0 };
        const there = c.position ? pointOf(c.position, lookup) : null;
        if (here && there) {
          return {
            ...base,
            meters: Math.round(straightLineMeters(here, there)),
          };
        }
        const minutes = c.position ? walk().minutes(from, c.position) : null;
        return {
          ...base,
          walkMinutes: minutes === null ? null : Math.round(minutes),
        };
      }),
    });
  }
  const places: PlaceSnapshot[] = [];
  const seen = new Set<string>();
  for (const c of living) {
    const id = c.locationId;
    if (!id || seen.has(id) || params.detailedPlaceIds.has(id)) continue;
    seen.add(id);
    const entry = params.placeById.get(id);
    if (entry) places.push(snapshotPlace(dgsm, id, entry));
  }
  return { origins, places };
}

function snapshotPlace(
  dgsm: DynamicGameStateManager,
  placeId: string,
  entry: PlaceEntry
): PlaceSnapshot {
  const { kind, place } = entry;
  const env = dgsm.getEnvironmentReading(placeId);
  const scene = kind === "scene" ? (place as DynamicScene) : undefined;
  const presentCharacterIds =
    kind === "scene"
      ? dgsm.getCharactersInScene(placeId)
      : dgsm.getCharactersOnRoad(placeId).map((c) => c.characterId);
  return {
    id: placeId,
    kind,
    name: place.name,
    setting: place.setting,
    ...(place.parentLocationId !== undefined
      ? { parentLocationId: place.parentLocationId }
      : {}),
    ...(scene?.indoor !== undefined ? { indoor: scene.indoor } : {}),
    conditions: dgsm.getSceneConditions(placeId),
    itemIds: (place.items ?? []).map((i) => i.id),
    connections: (place.connections ?? []).map((c) => {
      const blockedReason = dgsm.getConnectionBlockReason(placeId, c.targetId);
      return {
        connectionId: c.id,
        targetId: c.targetId,
        ...(c.description !== undefined ? { description: c.description } : {}),
        ...(c.concealed ? { concealed: true } : {}),
        ...(blockedReason !== undefined ? { blockedReason } : {}),
      };
    }),
    environment: {
      temperature: env.temperature,
      illumination: env.illumination,
      oxygen: env.oxygen,
      noise: env.noise,
      airborneHazards: [...env.airborneHazards],
    },
    presentCharacterIds,
  };
}

function snapshotItem(
  item: Item,
  holder: string,
  unnoticed: boolean
): ItemSnapshot {
  return {
    id: item.id,
    name: item.name,
    ...(item.description !== undefined
      ? { description: item.description }
      : {}),
    holder,
    ...(item.placement !== undefined ? { placement: item.placement } : {}),
    ...(item.container !== undefined ? { container: item.container } : {}),
    ...(item.quantity !== undefined ? { quantity: item.quantity } : {}),
    ...(unnoticed ? { unnoticed: true } : {}),
  };
}
