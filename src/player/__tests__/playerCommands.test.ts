import type { DynamicNPCProfile } from "@/state/types.js";
import { describe, expect, it } from "vitest";
import {
  type BuildInputDeps,
  type MentionLabel,
  buildPlayerActArgs,
  strangerLabel,
} from "../playerCommands.js";

function deps(
  entries: MentionLabel[],
  language: "zh" | "en" = "zh"
): BuildInputDeps {
  return {
    labels: new Map(entries.map((e) => [e.handle, e])),
    nativeLanguages: ["中文"],
    language,
  };
}

const PLACE: MentionLabel = {
  handle: "SCN_main_north",
  label: "主街北口",
  kind: "scene",
};
const WOMAN: MentionLabel = {
  handle: "stranger_a",
  label: "柜台后的女人",
  kind: "character",
};
const CROWBAR: MentionLabel = {
  handle: "ITEM_crowbar",
  label: "撬棍",
  kind: "item",
};
const DRAWER: MentionLabel = {
  handle: "item.drawer",
  label: "抽屉",
  kind: "item",
};

function args(
  r: ReturnType<typeof buildPlayerActArgs>
): Record<string, unknown> {
  if (!r.ok) throw new Error(`expected ok, got: ${r.reason}`);
  return r.rawArgs;
}

describe("buildPlayerActArgs", () => {
  it("move builds a walk toward the place, with no estimate of its own", () => {
    const zh = args(
      buildPlayerActArgs({ kind: "move", to: "SCN_main_north" }, deps([PLACE]))
    );
    expect(zh.description).toBe("我走向主街北口。");
    expect(zh.objectRefs).toEqual([{ id: "SCN_main_north" }]);
    expect(zh).not.toHaveProperty("proposedDurationSeconds");
    const en = args(
      buildPlayerActArgs(
        { kind: "move", to: "SCN_main_north" },
        deps([PLACE], "en")
      )
    );
    expect(en.description).toBe("I walk to 主街北口.");
  });

  it("move to a handle not in labels fails naming it", () => {
    const r = buildPlayerActArgs({ kind: "move", to: "SCN_nowhere" }, deps([]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("SCN_nowhere");
  });

  it("say to one person keeps the words verbatim, no skillId", () => {
    const a = args(
      buildPlayerActArgs(
        { kind: "say", to: ["stranger_a"], words: "  你好，请问几点了？ " },
        deps([WOMAN])
      )
    );
    expect(a.utterance).toBe("你好，请问几点了？");
    expect(a.description).toBe("我对柜台后的女人说话。");
    expect(a.objectRefs).toEqual([{ id: "stranger_a" }]);
    expect(a).not.toHaveProperty("skillId");
    // Words alone: the command's kind says so, not its description.
    expect(a.say).toBe(true);
  });

  it("an act with words and nothing done is a say; with something done it is not", () => {
    const wordsOnly = args(
      buildPlayerActArgs(
        { kind: "act", text: " ", utterance: "有人吗" },
        deps([])
      )
    );
    expect(wordsOnly.say).toBe(true);
    const doing = args(
      buildPlayerActArgs(
        { kind: "act", text: "我把杯子放到台面上", utterance: "趁热" },
        deps([])
      )
    );
    expect(doing).not.toHaveProperty("say");
  });

  it("say without an addressee", () => {
    const a = args(
      buildPlayerActArgs({ kind: "say", to: [], words: "有人吗" }, deps([]))
    );
    expect(a.description).toBe("我开口说话。");
    expect(a.objectRefs).toEqual([]);
  });

  it("say in a non-native language declares Languages; native or omitted does not", () => {
    const d = deps([WOMAN]);
    const foreign = args(
      buildPlayerActArgs(
        { kind: "say", to: [], words: "hello", language: "English" },
        d
      )
    );
    expect(foreign.skillId).toBe("Languages");
    expect(foreign.language).toBe("English");
    for (const language of ["中文", undefined]) {
      const a = args(
        buildPlayerActArgs({ kind: "say", to: [], words: "你好", language }, d)
      );
      expect(a).not.toHaveProperty("skillId");
      expect(a).not.toHaveProperty("language");
    }
  });

  it("say with empty words fails", () => {
    expect(
      buildPlayerActArgs({ kind: "say", to: [], words: "  " }, deps([]))
    ).toEqual({ ok: false, reason: "empty words" });
  });

  it("act replaces tokens with labels and dedupes refs in order", () => {
    const r = buildPlayerActArgs(
      { kind: "act", text: "我用@[ITEM_crowbar]撬开@[item.drawer]" },
      deps([CROWBAR, DRAWER])
    );
    const a = args(r);
    expect(a.description).toBe("我用撬棍撬开抽屉");
    expect(a.objectRefs).toEqual([
      { id: "ITEM_crowbar" },
      { id: "item.drawer" },
    ]);
    expect(a).not.toHaveProperty("skillId");
    const twice = args(
      buildPlayerActArgs(
        {
          kind: "act",
          text: "@[ITEM_crowbar]和@[ITEM_crowbar]",
          skillId: "Mechanics",
        },
        deps([CROWBAR])
      )
    );
    expect(twice.objectRefs).toEqual([{ id: "ITEM_crowbar" }]);
    expect(twice.skillId).toBe("Mechanics");
  });

  it("unknown handle in text is kept as literal text and reported", () => {
    const r = buildPlayerActArgs(
      { kind: "act", text: "我对@[nobody]挥手" },
      deps([])
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.rawArgs.description).toBe("我对@[nobody]挥手");
      expect(r.rawArgs.objectRefs).toEqual([]);
      expect(r.unknownHandles).toEqual(["nobody"]);
    }
  });

  it("act with empty text fails", () => {
    expect(buildPlayerActArgs({ kind: "act", text: " " }, deps([]))).toEqual({
      ok: false,
      reason: "empty action",
    });
  });

  it("sleep sets the flag", () => {
    const zh = args(buildPlayerActArgs({ kind: "sleep" }, deps([])));
    expect(zh.sleep).toBe(true);
    expect(zh.description).toBe("我躺下睡觉。");
    expect(zh.objectRefs).toEqual([]);
    const en = args(buildPlayerActArgs({ kind: "sleep" }, deps([], "en")));
    expect(en.description).toBe("I lie down to sleep.");
  });
});

describe("strangerLabel", () => {
  const base = (extra: Partial<DynamicNPCProfile>) =>
    ({ id: "npc", name: "Real Name", ...extra }) as DynamicNPCProfile;

  it("uses the authored epithet, never the name or the whole appearance", () => {
    const dolores = base({
      epithet: "银发盘髻的老妇人",
      appearance:
        "银发盘髻，围裙浆得笔挺；看上去慈祥，端盘子和赶人坐下吃饭时手劲却大得惊人。",
    });
    expect(strangerLabel(dolores, "zh")).toBe("银发盘髻的老妇人");
    expect(strangerLabel(dolores, "en")).toBe("银发盘髻的老妇人");
  });

  it("a condition's epithet is used while it lasts, and goes with it", () => {
    const vance = base({ epithet: "穿得过分整洁的中年男人" });
    const soaked = {
      ...vance,
      status: {
        conditions: [
          { id: "old", description: "x" },
          { id: "bleeding", description: "y", epithet: "满脸是血的男人" },
        ],
      },
    } as unknown as DynamicNPCProfile;
    expect(strangerLabel(soaked, "zh")).toBe("满脸是血的男人");
    const healed = {
      ...vance,
      status: { conditions: [{ id: "old", description: "x" }] },
    } as unknown as DynamicNPCProfile;
    expect(strangerLabel(healed, "zh")).toBe("穿得过分整洁的中年男人");
  });

  it("without an epithet, zh takes only the appearance's first clause", () => {
    // The rest runs on to what nobody sees at first sight.
    expect(
      strangerLabel(
        base({
          appearance:
            "瘦小，总穿大一号的哥哥旧夹克；口袋里有哮喘吸入器和一本卷角的平装科幻小说。",
        }),
        "zh"
      )
    ).toBe("瘦小的人");
    expect(strangerLabel(base({ appearance: "高个子的男人" }), "zh")).toBe(
      "高个子的男人"
    );
    // An occupation is not something seen: it is never a stranger's label.
    expect(strangerLabel(base({ occupation: "面包师" }), "zh")).toBe("陌生人");
  });

  it("without an epithet, en takes only the appearance's first clause", () => {
    expect(
      strangerLabel(
        base({ appearance: "tall man, grey coat; carries a revolver" }),
        "en"
      )
    ).toBe("the tall man");
    expect(strangerLabel(base({}), "en")).toBe("an unfamiliar person");
  });
});
