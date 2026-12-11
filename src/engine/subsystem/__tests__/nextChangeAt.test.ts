import { describe, expect, it } from "vitest";
import type { FeatureReadContext } from "../../core/featureReadContext.js";
import {
  characterConditionExpirySubsystem,
  sceneConditionExpirySubsystem,
} from "../conditionExpiry.js";
import { staminaSubsystem } from "../stamina.js";
import { nextSunChangeAt } from "../sun.js";

const DAY = "1923-10-17";

describe("sun.nextChangeAt", () => {
  it("is the next minute the rounded level differs", () => {
    // 5 → 4 at 15:01, 4 → 3 at 17:31, 3 → 2 at 18:31, 2 → 1 at 19:31.
    expect(nextSunChangeAt(`${DAY}T14:30:00`)).toBe(`${DAY}T15:01:00`);
    expect(nextSunChangeAt(`${DAY}T15:01:30`)).toBe(`${DAY}T17:31:00`);
    expect(nextSunChangeAt(`${DAY}T19:00:00`)).toBe(`${DAY}T19:31:00`);
  });

  it("at the very instant of a change, is one second later (the lighting observer reads the previous step)", () => {
    expect(nextSunChangeAt(`${DAY}T17:31:00`)).toBe(`${DAY}T17:31:01`);
  });

  it("from deep night, is the first change of the dawn", () => {
    const at = nextSunChangeAt(`${DAY}T23:00:00`);
    expect(at).not.toBeNull();
    expect((at ?? "") > `${DAY}T23:00:00`).toBe(true);
    expect((at ?? "") < "1923-10-18T07:00:00").toBe(true);
  });
});

function conditionCtx(
  conditions: Array<{ id: string; expiresAt?: string }>
): FeatureReadContext {
  return {
    gameDateTime: `${DAY}T09:00:00`,
    getCharacter: () => ({ status: { conditions } }),
    getSceneConditions: () => conditions,
  } as unknown as FeatureReadContext;
}

describe("conditionExpiry.nextChangeAt", () => {
  it("is the earliest expiresAt", () => {
    const ctx = conditionCtx([
      { id: "a", expiresAt: `${DAY}T10:00:00` },
      { id: "b" },
      { id: "c", expiresAt: `${DAY}T09:20:30` },
    ]);
    expect(characterConditionExpirySubsystem.nextChangeAt?.("npc", ctx)).toBe(
      `${DAY}T09:20:30`
    );
    expect(sceneConditionExpirySubsystem.nextChangeAt?.("SCN_a", ctx)).toBe(
      `${DAY}T09:20:30`
    );
  });

  it("is null when nothing expires", () => {
    const ctx = conditionCtx([{ id: "b" }]);
    expect(
      characterConditionExpirySubsystem.nextChangeAt?.("npc", ctx)
    ).toBeNull();
  });
});

function staminaCtx(
  state: {
    fatigue: number;
    fatigueLevel: 0 | 1 | 2;
    exhaustedDrainMinutes: number;
  },
  temperature = 20
): FeatureReadContext {
  return {
    gameDateTime: `${DAY}T09:00:00`,
    getFeatureState: () => state,
    getCharacterLocationId: () => "SCN_a",
    getEnvironmentReading: () => ({ temperature }),
  } as unknown as FeatureReadContext;
}

describe("stamina.nextChangeAt", () => {
  it("is when fatigue crosses TIRED_THRESHOLD (480) at the present rate", () => {
    const ctx = staminaCtx({
      fatigue: 420,
      fatigueLevel: 0,
      exhaustedDrainMinutes: 0,
    });
    expect(staminaSubsystem.nextChangeAt?.("npc", ctx)).toBe(`${DAY}T10:00:00`);
  });

  it("comes sooner in a hostile temperature", () => {
    const ctx = staminaCtx(
      { fatigue: 420, fatigueLevel: 0, exhaustedDrainMinutes: 0 },
      0
    );
    // 2× accumulation: the 60 minutes left take 30.
    expect(staminaSubsystem.nextChangeAt?.("npc", ctx)).toBe(`${DAY}T09:30:00`);
  });

  it("when tired, is the crossing of EXHAUSTED_THRESHOLD (960)", () => {
    const ctx = staminaCtx({
      fatigue: 900,
      fatigueLevel: 1,
      exhaustedDrainMinutes: 0,
    });
    expect(staminaSubsystem.nextChangeAt?.("npc", ctx)).toBe(`${DAY}T10:00:00`);
  });

  it("when exhausted, is the next drain check", () => {
    const ctx = staminaCtx({
      fatigue: 1000,
      fatigueLevel: 2,
      exhaustedDrainMinutes: 2,
    });
    expect(staminaSubsystem.nextChangeAt?.("npc", ctx)).toBe(`${DAY}T09:04:00`);
  });
});
