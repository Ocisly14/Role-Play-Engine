import { describe, expect, it } from "vitest";
import { interpolateClock } from "../playConstants";

const base = {
  state: "running",
  currentDateTime: "1923-10-17T08:00:00",
  nextEventAt: "1923-10-17T08:00:30",
  speed: 2,
};

describe("interpolateClock", () => {
  it("the play page clock moves between steps at the chosen speed", () => {
    // 2×: two game seconds per real second.
    expect(interpolateClock(base, 5_000)).toBe("1923-10-17T08:00:10");
  });

  it("never runs past the next step", () => {
    expect(interpolateClock(base, 60_000)).toBe("1923-10-17T08:00:30");
  });

  it("stands still when stopped, following through, or with no next step", () => {
    expect(interpolateClock({ ...base, state: "paused" }, 5_000)).toBe(
      base.currentDateTime
    );
    expect(interpolateClock({ ...base, followingThrough: true }, 5_000)).toBe(
      base.currentDateTime
    );
    expect(interpolateClock({ ...base, nextEventAt: undefined }, 5_000)).toBe(
      base.currentDateTime
    );
    expect(interpolateClock({ ...base, speed: 0 }, 5_000)).toBe(
      base.currentDateTime
    );
  });
});
