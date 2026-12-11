import { describe, expect, it } from "vitest";
import { addSeconds, diffSeconds, earlierOf } from "../gameClock.js";

describe("gameClock — seconds", () => {
  it("addSeconds crosses minute, hour and day", () => {
    expect(addSeconds("1985-07-08T23:59:50", 15)).toBe("1985-07-09T00:00:05");
    expect(addSeconds("1985-07-08T19:00:00", -1)).toBe("1985-07-08T18:59:59");
    expect(addSeconds("1984-02-28T23:59:59", 1)).toBe("1984-02-29T00:00:00");
  });

  it("addSeconds refuses a fractional delta", () => {
    expect(() => addSeconds("1985-07-08T19:00:00", 1.5)).toThrow();
  });

  it("diffSeconds counts seconds across days", () => {
    expect(diffSeconds("1985-07-09T00:00:05", "1985-07-08T23:59:50")).toBe(15);
    expect(diffSeconds("1985-07-08T23:59:50", "1985-07-09T00:00:05")).toBe(-15);
  });

  it("earlierOf picks the earlier instant", () => {
    expect(earlierOf("1985-07-08T19:00:10", "1985-07-08T19:00:05")).toBe(
      "1985-07-08T19:00:05"
    );
  });
});
