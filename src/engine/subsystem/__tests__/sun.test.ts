import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { FeatureReadContext } from "../../core/featureReadContext.js";
import type { StateChange } from "../../core/types.js";
import { sunSubsystem } from "../sun.js";

interface FakeScene {
  id: string;
  indoor?: boolean;
  items?: Array<{ id: string; isLightSource?: boolean; lightLevel?: number }>;
}

function ctx(
  scenes: FakeScene[],
  tickTime: string,
  illumination: Record<string, number> = {}
): FeatureReadContext {
  const byId = new Map(scenes.map((s) => [s.id, s]));
  return {
    tickTime,
    getSceneIds: () => [...byId.keys()],
    getScene: (id: string) => byId.get(id),
    getRoadIds: () => [],
    getEnvironmentReading: (id: string) => ({
      temperature: 20,
      illumination: illumination[id] ?? 3,
      oxygen: 1,
      noise: 0,
      airborneHazards: [],
    }),
  } as unknown as FeatureReadContext;
}

function contributions(out: StateChange[], locationId: string): number[] {
  return out.flatMap((c) =>
    c.kind === "environment.contribute" && c.locationId === locationId
      ? [c.value]
      : []
  );
}

const kitchen = (lit: boolean): FakeScene => ({
  id: "SCN_kitchen",
  indoor: true,
  items: [{ id: "lamp", isLightSource: lit, lightLevel: 3 }],
});

describe("sun subsystem — light sources", () => {
  it("an indoor room is lit by its lamp and gets no sun", () => {
    const out = sunSubsystem.onTick("global", ctx([kitchen(true)], "12:00"));
    expect(contributions(out, "SCN_kitchen")).toEqual([3]);
  });

  it("a smashed lamp (isLightSource false) contributes nothing", () => {
    const out = sunSubsystem.onTick("global", ctx([kitchen(false)], "12:00"));
    expect(contributions(out, "SCN_kitchen")).toEqual([]);
  });

  it("an outdoor place gets the sun, and moonlight on top at night", () => {
    const street: FakeScene = { id: "SCN_street", indoor: false };
    const noon = sunSubsystem.onTick("global", ctx([street], "12:30"));
    expect(contributions(noon, "SCN_street")).toEqual([5]);
    const night = sunSubsystem.onTick("global", ctx([street], "23:00"));
    expect(contributions(night, "SCN_street")).toEqual([1, 2]);
  });
});

describe("sun subsystem — [Lighting] observer", () => {
  it("writes a pitch-black condition for a reading of 1", () => {
    const out = sunSubsystem.onTick(
      "global",
      ctx([kitchen(false)], "12:00", { SCN_kitchen: 1 })
    );
    const added = out.filter(
      (c) => c.kind === "scene.addCondition" && c.sceneId === "SCN_kitchen"
    );
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      condition: { description: "[Lighting] Pitch black" },
    });
  });

  it("only clears the condition for a normal reading", () => {
    const out = sunSubsystem.onTick(
      "global",
      ctx([kitchen(true)], "12:00", { SCN_kitchen: 3 })
    );
    const forKitchen = out.filter(
      (c) =>
        (c.kind === "scene.addCondition" ||
          c.kind === "scene.removeCondition") &&
        c.sceneId === "SCN_kitchen"
    );
    expect(forKitchen.map((c) => c.kind)).toEqual(["scene.removeCondition"]);
  });
});

describe("Bluebird demo rooms", () => {
  // Indoor rooms get no sun, so a room with no light-source item has no
  // light at all as far as code is concerned — whatever its windows say.
  it.each([
    "SCN_bluebird_dining",
    "SCN_bluebird_kitchen",
    "SCN_bluebird_upstairs",
  ])("%s carries at least one light source", (id) => {
    const place = JSON.parse(
      readFileSync(`testmods/grayhaven/Grayhaven_Scenarios/${id}.json`, "utf8")
    ) as { indoor?: boolean; references: { items: FakeScene["items"] } };
    expect(place.indoor).toBe(true);
    expect(
      (place.references.items ?? []).some((item) => item.isLightSource)
    ).toBe(true);
  });
});
