import { describe, expect, it } from "vitest";
import { MIN_SPEECH_SECONDS, speechSeconds } from "../speechTime.js";

describe("speechSeconds", () => {
  it("17 Han characters and 3 full-width marks take 5 seconds", () => {
    // 17/4 + 3/15 = 4.45 → 5
    expect(speechSeconds("哎哟，谁把杯子碰下去了？坐着别动，别用手")).toBe(5);
  });

  it("is never under MIN_SPEECH_SECONDS", () => {
    expect(speechSeconds("嗯")).toBe(MIN_SPEECH_SECONDS);
    expect(speechSeconds("")).toBe(MIN_SPEECH_SECONDS);
  });

  it("reads Latin text at fifteen characters a second, ignoring spaces", () => {
    // "Is anyone here? I'd like a coffee." → 28 non-space characters → 2
    expect(speechSeconds("Is anyone here? I'd like a coffee.")).toBe(2);
    expect(speechSeconds("a".repeat(46))).toBe(4);
  });
});
