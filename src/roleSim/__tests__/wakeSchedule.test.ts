import { describe, expect, it } from "vitest";
import { MAX_DECISIONS_PER_MINUTE, WakeSchedule } from "../wakeSchedule.js";

const T = (s: string) => `1985-07-08T19:${s}`;

describe("WakeSchedule", () => {
  it("wakeAt keeps the earlier time; nextAt is the earliest wake", () => {
    const s = new WakeSchedule();
    s.wakeAt("a", T("01:00"));
    s.wakeAt("a", T("00:30"));
    s.wakeAt("a", T("02:00"));
    s.wakeAt("b", T("00:45"));
    expect(s.nextAt(T("00:00"))).toBe(T("00:30"));
    expect(s.dueAt(T("00:30"))).toEqual([
      { characterId: "a", deferred: false },
    ]);
    expect(s.nextAt(T("00:30"))).toBe(T("00:45"));
  });

  it("an idle recheck never brings a deferral forward", () => {
    const s = new WakeSchedule();
    s.defer("a", T("00:10"));
    s.wakeAt("a", T("00:05"));
    expect(s.dueAt(T("00:05"))).toEqual([]);
    expect(s.deferredUntil("a")).toBe(T("00:10"));
    expect(s.dueAt(T("00:10"))).toEqual([{ characterId: "a", deferred: true }]);
    expect(s.deferredUntil("a")).toBeUndefined();
  });

  it("nextAt is null with nothing scheduled", () => {
    expect(new WakeSchedule().nextAt(T("00:00"))).toBeNull();
  });

  it("a seventh decision inside one minute is refused and pushed to the next whole minute", () => {
    const s = new WakeSchedule();
    for (let i = 0; i < MAX_DECISIONS_PER_MINUTE; i++) {
      expect(s.recordDecision("a", T(`00:0${i}`))).toBe(true);
    }
    expect(s.recordDecision("a", T("00:30"))).toBe(false);
    expect(s.deferredUntil("a")).toBe(T("01:00"));
    // A minute after the first, the window has room again.
    expect(s.recordDecision("a", T("01:00"))).toBe(true);
  });

  it("lastDecidedAt is the latest decision, limited or not", () => {
    const s = new WakeSchedule();
    s.recordDecision("a", T("00:00"));
    s.noteDecision("a", T("00:20"));
    expect(s.lastDecidedAt("a")).toBe(T("00:20"));
  });

  it("round-trips through serialize/hydrate with pending wakes intact", () => {
    const s = new WakeSchedule();
    s.wakeAt("a", T("01:00"));
    s.defer("b", T("00:10"));
    s.recordDecision("a", T("00:00"));
    const back = WakeSchedule.hydrate(
      JSON.parse(JSON.stringify(s.serialize()))
    );
    expect(back.nextAt(T("00:00"))).toBe(T("00:10"));
    expect(back.deferredUntil("b")).toBe(T("00:10"));
    expect(back.lastDecidedAt("a")).toBe(T("00:00"));
    expect(back.dueAt(T("01:00"))).toEqual([
      { characterId: "a", deferred: false },
      { characterId: "b", deferred: true },
    ]);
  });

  it("a listener listens until the last line addressed to them lands", () => {
    const s = new WakeSchedule();
    s.listen("b", "act_1", T("00:06"));
    s.listen("b", "act_2", T("00:20"));
    expect(s.isListening("b", T("00:05"))).toBe(true);
    expect(s.isListening("b", T("00:06"))).toBe(true);
    expect(s.isListening("b", T("00:20"))).toBe(false);
    expect(s.isListening("c", T("00:00"))).toBe(false);
  });

  it("release frees only those who were waiting for that line alone", () => {
    const s = new WakeSchedule();
    s.listen("b", "act_1", T("00:30"));
    s.listen("c", "act_1", T("00:30"));
    s.listen("c", "act_2", T("00:40"));
    expect(s.release("act_1")).toEqual(["b"]);
    expect(s.isListening("b", T("00:01"))).toBe(false);
    expect(s.isListening("c", T("00:01"))).toBe(true);
    expect(s.release("act_x")).toEqual([]);
  });

  it("listens survive serialize/hydrate", () => {
    const s = new WakeSchedule();
    s.listen("b", "act_1", T("00:30"));
    const back = WakeSchedule.hydrate(
      JSON.parse(JSON.stringify(s.serialize()))
    );
    expect(back.isListening("b", T("00:10"))).toBe(true);
    expect(back.release("act_1")).toEqual(["b"]);
  });

  it("hydrate of garbage is an empty schedule", () => {
    expect(WakeSchedule.hydrate(undefined).nextAt(T("00:00"))).toBeNull();
    expect(WakeSchedule.hydrate("x").nextAt(T("00:00"))).toBeNull();
  });
});
