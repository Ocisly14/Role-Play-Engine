// What a stranger calls someone is their appearance at a glance: the Engine
// writes it with every appearance rewrite, and a condition may carry one of
// its own that lasts as long as the condition does.

import { describe, expect, it } from "vitest";
import type { DynamicGameStateManager } from "../../../state/DynamicGameState.js";
import type { SourcedWorldDelta } from "../../actions/types.js";
import { Applier } from "../applier.js";

function makeDgsm() {
  const appearance: unknown[][] = [];
  const conditions: unknown[] = [];
  const dgsm = {
    getNpcProfile: () => ({ status: { conditions: [] } }),
    setCharacterAppearance: (...args: unknown[]) => appearance.push(args),
    addCharacterCondition: (_id: string, condition: unknown) =>
      conditions.push(condition),
    setCharacterSpot: () => undefined,
  } as unknown as DynamicGameStateManager;
  return { dgsm, appearance, conditions };
}

const sourced = (operation: unknown): SourcedWorldDelta => ({
  source: { kind: "action", actionId: "action_1" },
  delta: {
    domain: "character",
    characterId: "npc_1",
    operation,
  } as SourcedWorldDelta["delta"],
});

describe("Applier — epithets", () => {
  it("writes the epithet with the appearance it goes with", () => {
    const { dgsm, appearance } = makeDgsm();
    new Applier(dgsm, new Map()).flush([], "1985-07-08T19:00:00", [
      sourced({
        kind: "setAppearance",
        appearance: "tall, beard shaved, in a fisherman's slicker",
        epithet: "the tall man in a fisherman's slicker",
      }),
    ]);
    expect(appearance).toEqual([
      [
        "npc_1",
        "tall, beard shaved, in a fisherman's slicker",
        "the tall man in a fisherman's slicker",
      ],
    ]);
  });

  it("keeps a condition's epithet, and drops the null a strict schema writes for none", () => {
    const { dgsm, conditions } = makeDgsm();
    new Applier(dgsm, new Map()).flush([], "1985-07-08T19:00:00", [
      sourced({
        kind: "addCondition",
        condition: {
          id: "bleeding",
          description: "bleeding from the scalp; cannot see",
          epithet: "the man with blood down his face",
        },
      }),
      sourced({
        kind: "addCondition",
        condition: {
          id: "concussed",
          description: "concussed; cannot keep a thought",
          epithet: null,
        },
      }),
    ]);
    expect(conditions).toEqual([
      {
        id: "bleeding",
        description: "bleeding from the scalp; cannot see",
        epithet: "the man with blood down his face",
      },
      { id: "concussed", description: "concussed; cannot keep a thought" },
    ]);
  });
});
