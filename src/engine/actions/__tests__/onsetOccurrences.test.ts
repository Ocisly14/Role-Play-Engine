import { describe, expect, it } from "vitest";
import {
  DynamicGameStateManager,
  initialDynamicGameState,
} from "../../../state/DynamicGameState.js";
import {
  seedNpc,
  seedScene,
} from "../../__tests__/integration/makeIntegrationEngine.js";
import {
  ONSET_FACT,
  buildOnsetOccurrences,
  isOnset,
  onsetOccurrenceId,
} from "../onsetOccurrences.js";
import type { EngineAction } from "../types.js";

const AT = "1985-07-08T19:00:00";

function world(): DynamicGameStateManager {
  const dgsm = new DynamicGameStateManager(initialDynamicGameState());
  dgsm.setGameDateTime(AT);
  seedScene(dgsm, "SCN_bar");
  seedScene(dgsm, "SCN_street");
  seedNpc(dgsm, "anita", "SCN_bar");
  seedNpc(dgsm, "vance", "SCN_bar");
  seedNpc(dgsm, "dolores", "SCN_bar");
  seedNpc(dgsm, "walker", "SCN_street");
  return dgsm;
}

function action(
  status: EngineAction["status"],
  objectRefs: EngineAction["command"]["objectRefs"] = []
): EngineAction {
  return {
    id: "act_anita",
    command: {
      commandId: "cmd_anita",
      actorId: "anita",
      issuedAt: AT,
      issuedSceneId: "SCN_bar",
      description: "I walk over to Vance's table and pull out a chair.",
      objectRefs,
      proposedDurationSeconds: 60,
    },
    status,
    submittedAt: AT,
    startedAt: AT,
    progressSeconds: 0,
    durationSeconds: 20,
  } as EngineAction;
}

describe("onset occurrences", () => {
  it("an accepted start yields one onset row naming the actor and the characters it cites", () => {
    const rows = buildOnsetOccurrences(
      [
        action("active", [
          { kind: "character", id: "vance" },
          { kind: "item", id: "ITEM_chair" },
        ]),
      ],
      world(),
      AT
    );
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.id).toBe(onsetOccurrenceId("act_anita"));
    expect(row.sourceActionIds).toEqual(["act_anita"]);
    expect(row.locationId).toBe("SCN_bar");
    expect(row.participants).toEqual([
      { characterId: "anita", role: "actor" },
      { characterId: "vance", role: "target" },
    ]);
    expect(row.facts).toEqual([
      {
        id: `${row.id}#f0`,
        type: ONSET_FACT,
        content: "I walk over to Vance's table and pull out a chair.",
        entityRefs: [
          { kind: "character", id: "vance" },
          { kind: "item", id: "ITEM_chair" },
        ],
      },
    ]);
    expect(isOnset(row)).toBe(true);
  });

  it("a refused start yields no onset", () => {
    expect(buildOnsetOccurrences([action("failed")], world(), AT)).toEqual([]);
  });

  it("with Decisions off, perceivers are everyone at the actor's place, clear on both senses — not the actor", () => {
    const [row] = buildOnsetOccurrences([action("active")], world(), AT);
    expect(
      [...row.perceivers].sort((a, b) =>
        a.characterId.localeCompare(b.characterId)
      )
    ).toEqual([
      { characterId: "dolores", sight: "clear", hearing: "clear" },
      { characterId: "vance", sight: "clear", hearing: "clear" },
    ]);
  });
});
