// The Decisions provider caches only an identical leading run of at least
// ~1024 tokens. What changes every minute must therefore come LAST; with the
// commands first, consecutive requests parted ways within 124–348 characters
// and none of them read the cache.

import { describe, expect, it } from "vitest";
import {
  perceiversInput,
  settlementInput,
  startsInput,
} from "../decisionsInputs.js";
import type { EngineResolutionContext } from "../types.js";

function context(): EngineResolutionContext {
  const command = {
    commandId: "c1",
    actorId: "npc_1",
    issuedAt: "1923-04-02T09:00:00",
    issuedSceneId: "SCN_hall",
    description: "I count the till.",
    objectRefs: [],
    proposedDurationSeconds: 120,
  };
  return {
    state: {
      graph: { places: [], edges: [] },
      blockedEdges: [],
      places: [
        { id: "SCN_hall", kind: "scene", name: "Hall", setting: "A hall." },
      ],
      placeKinds: { SCN_hall: "scene" },
      connectionIds: [],
      items: [{ id: "item.till", name: "till", holder: "scene:SCN_hall" }],
      itemHolders: { "item.till": "scene:SCN_hall" },
      characters: [
        {
          id: "npc_1",
          name: "Ann",
          alive: true,
          locationId: "SCN_hall",
          conditions: [],
          skills: {},
        },
      ],
    },
    actions: {
      newCommands: [command],
      activeActions: [
        { id: "action_c1", command, status: "active", progressSeconds: 120 },
      ],
    },
    trigger: {
      triggers: [{ actionIds: ["action_c1"], reason: "duration_reached" }],
      actionIds: ["action_c1"],
    },
    events: { objectiveWorldEvents: [], deterministicResults: [] },
  } as unknown as EngineResolutionContext;
}

const order = (text: string, headers: string[]) =>
  headers.map((h) => text.indexOf(`## ${h}`));

describe("Decisions inputs put what changes every minute last", () => {
  it("starts: places, items and people before the new commands", () => {
    const [text] = startsInput(context());
    const at = order(text, [
      "Places",
      "Items there",
      "People there",
      "New Commands",
    ]);
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("settlement: the ending actions come last", () => {
    const [text] = settlementInput(context());
    const at = order(text, [
      "Places",
      "Items there",
      "People there",
      "Objective Events",
      "Ending Actions",
    ]);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("perceivers: grading and places first, people and actions last", () => {
    const [text] = perceiversInput(context());
    const at = order(text, [
      "Grading",
      "Where It Happened",
      "Surroundings",
      "People",
      "Ending Actions",
    ]);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
});
