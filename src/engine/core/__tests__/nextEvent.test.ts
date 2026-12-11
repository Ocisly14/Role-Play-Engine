import { describe, expect, it } from "vitest";
import { addSeconds } from "../../../state/gameClock.js";
import {
  DEFAULT_SOURCE_SECONDS,
  type EventSource,
  MAX_STEP_SECONDS,
  MIN_STEP_SECONDS,
  nextEventAt,
} from "../nextEvent.js";

const T0 = "1985-07-08T19:00:00";
const src = (
  name: string,
  seconds: number | null | undefined
): EventSource => ({
  name,
  nextAt: (now) =>
    seconds === null || seconds === undefined
      ? seconds
      : addSeconds(now, seconds),
});

describe("nextEventAt", () => {
  it("takes the earliest source and clamps to [MIN, MAX]", () => {
    expect(nextEventAt(T0, [src("a", 40), src("b", 10)]).at).toBe(
      addSeconds(T0, 10)
    );
    expect(nextEventAt(T0, [src("a", 0)]).at).toBe(
      addSeconds(T0, MIN_STEP_SECONDS)
    );
    expect(nextEventAt(T0, [src("a", -30)]).at).toBe(
      addSeconds(T0, MIN_STEP_SECONDS)
    );
    expect(nextEventAt(T0, [src("a", 7200)]).at).toBe(
      addSeconds(T0, MAX_STEP_SECONDS)
    );
  });

  it("an unknown source counts as DEFAULT_SOURCE_SECONDS", () => {
    expect(nextEventAt(T0, [src("a", undefined), src("b", 600)]).at).toBe(
      addSeconds(T0, DEFAULT_SOURCE_SECONDS)
    );
  });

  it("null sources only: the step is MAX_STEP_SECONDS", () => {
    expect(nextEventAt(T0, [src("a", null)]).at).toBe(
      addSeconds(T0, MAX_STEP_SECONDS)
    );
    expect(nextEventAt(T0, []).at).toBe(addSeconds(T0, MAX_STEP_SECONDS));
  });

  it("names every source due at the chosen instant", () => {
    expect(
      nextEventAt(T0, [src("a", 10), src("b", 10), src("c", 20)]).due
    ).toEqual(["a", "b"]);
  });
});
