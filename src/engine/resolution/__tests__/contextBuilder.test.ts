// Two-tier context: Tier 1 is the macro skeleton (interior edges within one
// location vanish from it); Tier 2 carries full snapshots of only the
// involved places; the full-world lookup surfaces (itemHolders, placeKinds,
// connectionIds) are never trimmed; characters stay complete.

import { buildTopology } from "@/state/topologyTypes.js";
import { describe, expect, it } from "vitest";
import type { DynamicGameStateManager } from "../../../state/DynamicGameState.js";
import type { ActionCommand, EngineAction } from "../../actions/types.js";
import { buildEngineResolutionContext } from "../contextBuilder.js";

function makeDgsm(): DynamicGameStateManager {
  const scenes = new Map(
    ["SCN_1", "SCN_2", "SCN_FAR"].map((id) => [
      id,
      {
        id,
        name: id,
        setting: `about ${id}`,
        parentLocationId: "L1",
        items: id === "SCN_1" ? [{ id: "lamp", name: "lamp" }] : [],
        conditions: [],
        connections:
          id === "SCN_1"
            ? [
                {
                  id: "connection.scn1.door",
                  targetId: "SCN_2",
                  description: "a door",
                },
              ]
            : [],
      },
    ])
  );
  const npcs = [
    makeNpc("npc_1", "SCN_1"),
    makeNpc("npc_2", "SCN_2"),
    makeNpc("npc_far", "SCN_FAR"),
  ];
  return {
    getState: () => ({
      scenes,
      npcCharacters: npcs,
      npcInventories: {
        npc_1: [{ id: "pick", name: "lockpicks" }],
        npc_far: [{ id: "ledger", name: "the ledger" }],
      },
    }),
    getEnvironmentReading: () => ({
      temperature: 20,
      illumination: 3,
      oxygen: 1,
      noise: 0,
      airborneHazards: [],
    }),
    getSceneConditions: () => [],
    getTopology: () => buildTopology(scenes, new Map()),
    getConnectionBlockReason: (from: string, to: string) =>
      from === "SCN_1" && to === "SCN_2" ? "rubble" : undefined,
    getCharactersInScene: (sceneId: string) =>
      npcs.filter((n) => n.__scene === sceneId).map((n) => n.id),
    getCharacterSpot: () => null,
    getCharacterPosition: (id: string) => {
      const npc = npcs.find((n) => n.id === id);
      return npc ? { type: "scene", sceneId: npc.__scene } : null;
    },
    resolveLocationId: (p: { sceneId: string }) => p.sceneId,
    isNpcAlive: () => true,
    getNpcInventory: (id: string) =>
      id === "npc_1"
        ? [{ id: "pick", name: "lockpicks" }]
        : id === "npc_far"
          ? [{ id: "ledger", name: "the ledger" }]
          : [],
  } as unknown as DynamicGameStateManager;
}

function makeNpc(id: string, scene: string) {
  return {
    id,
    name: id,
    __scene: scene,
    attributes: { STR: 50 },
    skills: { "Stealth & Security": 60, Social: 45 },
    status: {
      hp: 10,
      maxHp: 12,
      san: 40,
      maxSan: 60,
      fatigue: 1,
      maxFatigue: 10,
      conditions: [],
    },
  };
}

const cmd: ActionCommand = {
  commandId: "c1",
  actorId: "npc_1",
  issuedAt: "1923-04-02T09:15:00",
  issuedSceneId: "SCN_1",
  description: "act",
  objectRefs: [],
  proposedDurationSeconds: 60,
};

const active: EngineAction = {
  id: "action_live",
  command: { ...cmd, commandId: "live", actorId: "npc_2" },
  status: "active",
  submittedAt: "t",
  progressSeconds: 180,
};

describe("buildEngineResolutionContext", () => {
  const context = buildEngineResolutionContext({
    dgsm: makeDgsm(),
    tickId: "tick_9",
    tickStartTime: "1923-04-02T09:15:00",
    durationSeconds: 60,
    triggers: [
      { actionIds: ["action_c1"], reason: "new_action" },
      { actionIds: ["action_live"], reason: "duration_reached" },
    ],
    newCommands: [cmd],
    activeActions: [active],
  });

  it("keeps interior scenes out of the skeleton but in the full-world lookups", () => {
    // No junctions or roads here, so the skeleton lists no geography nodes —
    // the interior scenes live under placeKinds, not in the graph.
    expect(context.state.graph.places).toEqual([]);
    expect(context.state.placeKinds).toEqual({
      SCN_1: "scene",
      SCN_2: "scene",
      SCN_FAR: "scene",
    });
    expect(context.state.connectionIds).toEqual(["connection.scn1.door"]);
    // The far-away idle character is present too.
    expect(context.state.characters.map((c) => c.id).sort()).toEqual([
      "npc_1",
      "npc_2",
      "npc_far",
    ]);
    // The full-world holder map is never trimmed — npc_far's ledger is in it
    // even though nothing this tick involves him.
    expect(context.state.itemHolders).toEqual({
      lamp: "scene:SCN_1",
      pick: "npc_1",
      ledger: "npc_far",
    });
  });

  it("snapshots only the involved places in Tier 2", () => {
    // npc_1 (new command) stands in SCN_1; npc_2 (active action) in SCN_2.
    // SCN_FAR involves no action and gets no detailed snapshot.
    expect(context.state.places.map((p) => p.id).sort()).toEqual([
      "SCN_1",
      "SCN_2",
    ]);
    // Items: the involved places' floors plus the involved actors' pockets.
    expect(
      context.state.items.map((i) => `${i.id}@${i.holder}`).sort()
    ).toEqual(["lamp@scene:SCN_1", "pick@npc_1"]);
  });

  it("carries real skill values, positions and blocked connections", () => {
    const npc1 = context.state.characters.find((c) => c.id === "npc_1");
    expect(npc1?.skills).toEqual({ "Stealth & Security": 60 });
    expect(npc1?.locationId).toBe("SCN_1");
    const scn1 = context.state.places.find((s) => s.id === "SCN_1");
    expect(scn1?.kind).toBe("scene");
    expect(scn1?.connections[0]).toMatchObject({
      connectionId: "connection.scn1.door",
      targetId: "SCN_2",
      blockedReason: "rubble",
    });
    expect(scn1?.presentCharacterIds).toEqual(["npc_1"]);
    // The interior SCN_1→SCN_2 edge (both in L1) is dropped from the
    // skeleton; its blocked state still surfaces in the volatile list,
    // addressed by the authored endpoints.
    expect(context.state.graph.edges).toEqual([]);
    expect(context.state.blockedEdges).toEqual([
      {
        connectionId: "connection.scn1.door",
        from: "SCN_1",
        to: "SCN_2",
        reason: "rubble",
      },
    ]);
  });

  it("unions trigger action ids and stamps the tick frame", () => {
    expect(context.trigger.actionIds.sort()).toEqual([
      "action_c1",
      "action_live",
    ]);
    expect(context.tick).toEqual({
      tickId: "tick_9",
      tickStartTime: "1923-04-02T09:15:00",
      durationSeconds: 60,
    });
    expect(context.rules.worldInvariants.length).toBeGreaterThan(0);
    expect(context.actions.newCommands).toEqual([cmd]);
    expect(context.actions.activeActions).toEqual([active]);
  });
});

// `inventoryValidation` used to answer "who holds this, can the actor reach
// it" — one full-world round trip per question. The answer is put in the
// request instead, which costs a few hundred tokens and arrives before the
// question.
describe("a command that names a person brings their pockets", () => {
  function build(objectRefs: ActionCommand["objectRefs"]) {
    return buildEngineResolutionContext({
      dgsm: makeDgsm(),
      tickId: "tick_9",
      tickStartTime: "1923-04-02T09:15:00",
      durationSeconds: 60,
      triggers: [{ actionIds: ["action_c1"], reason: "new_action" }],
      newCommands: [{ ...cmd, objectRefs }],
      activeActions: [],
    });
  }

  it("snapshots the inventory of a character the command points at", () => {
    const context = build([{ kind: "character", id: "npc_far" }]);
    expect(context.state.items).toContainEqual(
      expect.objectContaining({ id: "ledger", holder: "npc_far" })
    );
  });

  it("snapshots an item held by someone the tick does not otherwise involve", () => {
    // The id passes the citation boundary because it names something real,
    // and until the holder was pulled in it appeared in no rendered section
    // of the request at all.
    const context = build([{ kind: "item", id: "ledger" }]);
    expect(context.state.items).toContainEqual(
      expect.objectContaining({ id: "ledger", holder: "npc_far" })
    );
  });

  it("leaves an uninvolved person's pockets out", () => {
    const context = build([]);
    expect(context.state.items.map((i) => i.id)).not.toContain("ledger");
  });
});

describe("sinceStarted", () => {
  it("the settlement context carries sinceStarted for each settling action", () => {
    const since = {
      action_live: [
        { at: "1923-04-02T09:14:30", facts: ["npc_1 takes the lamp."] },
      ],
    };
    const context = buildEngineResolutionContext({
      dgsm: makeDgsm(),
      tickId: "tick_10",
      tickStartTime: "1923-04-02T09:15:00",
      durationSeconds: 60,
      triggers: [{ actionIds: ["action_live"], reason: "duration_reached" }],
      newCommands: [],
      activeActions: [active],
      sinceStarted: since,
    });
    expect(context.actions.sinceStarted).toEqual(since);
  });
});
