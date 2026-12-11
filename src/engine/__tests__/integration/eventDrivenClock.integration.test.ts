// The world steps to its next event, not by the minute: eight quiet hours
// across sunset take a handful of steps, and every change of the light is
// one of them.

import { describe, expect, it } from "vitest";
import { addSeconds } from "../../../state/gameClock.js";
import { SubsystemRegistry } from "../../subsystem/registry.js";
import { sunSubsystem } from "../../subsystem/sun.js";
import { makeIntegrationEngine, seedScene } from "./makeIntegrationEngine.js";

const START = "1923-10-17T15:00:00";
const END = addSeconds(START, 8 * 3600);

async function runEightHours(everySeconds: number | null) {
  const registry = new SubsystemRegistry();
  registry.register(sunSubsystem);
  const { dgsm, engine } = makeIntegrationEngine({
    subsystemRegistry: registry,
    initialTime: START,
    everySeconds,
  });
  seedScene(dgsm, "SCN_yard", { indoor: false });
  const steps: string[] = [];
  engine.on("tickCompleted", (r) => {
    steps.push(r.gameDateTime);
  });
  let guard = 0;
  while (dgsm.getGameDateTime() < END && guard++ < 1000) await engine.tick();
  const lighting = (dgsm.getScene("SCN_yard")?.conditions ?? [])
    .filter((c) => c.featureId === "sun")
    .map((c) => c.description);
  return { steps, lighting };
}

describe("event-driven clock", () => {
  it("eight quiet hours across sunset: every change of the light is a step, and far fewer than 480 steps", async () => {
    const driven = await runEightHours(null);
    // The sun's level changes at 15:01, 17:31, 18:31 and 19:31; the
    // lighting observer writes its condition one second later.
    for (const hm of ["15:01", "17:31", "18:31", "19:31"]) {
      expect(driven.steps).toContain(`1923-10-17T${hm}:00`);
      expect(driven.steps).toContain(`1923-10-17T${hm}:01`);
    }
    expect(driven.steps.length).toBeLessThan(30);

    const minuteByMinute = await runEightHours(60);
    expect(minuteByMinute.steps.length).toBeGreaterThan(400);
    expect(driven.lighting).toEqual(minuteByMinute.lighting);
  });
});
