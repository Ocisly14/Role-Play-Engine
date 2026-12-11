// scripts/fixtures/agentDecisionCases/grayhavenSpace.ts
//
// Bluebird diner, read for SPACE: where people are inside a place, who can
// see or hear whom from there, and what a broken light does to a room. The
// position inside a place is the character's `spot` — free prose, written by
// the Engine as a `character.spot` change, cleared by code when the location
// id changes. Every case stages its actors at an explicit starting spot so the
// first write the record shows is a move, not a fill-in.
//
//   gh-space-spot     同屋走动 / 跨屋走动后 spot 怎么改写；玩家进后厨要先过台板
//   gh-space-hide     遮挡：钻到卡座桌下、蹲在柜台里侧、隔着弹簧门的小圆窗
//   gh-space-light    打碎唯一的光源：后厨日光灯管、堂座吊灯
//   gh-space-hearing  后厨里说悄悄话、楼下有事要问楼上里屋的人
//
// STAGING RULE — nobody here is told how to react. Two kinds of actor:
//   · 玩家替身 (always Vance): the harness drives NPCs only, so the player's
//     move is played by Vance with a directed goal. That move IS the stimulus;
//     a player's command takes the same path through the trust boundary and
//     the Engine once it is in the inbox.
//   · Residents: their goal is only what they are doing right now ("照看灶上
//     的汤"), never an if-then ("有人闹事就喝止他"). Anything they know that
//     might move them is a memory (todayMemories), and anything that happens
//     to them is an opening event or the player's move. Whether they react,
//     and how, is theirs.
//
// What to read in each record (NO grading):
//   场景 character.spot   — each move's new spot, and a cleared spot on a
//                           change of room followed by a new one
//   移动                   — position changes between the three rooms
//   事实 … → 感知者        — the sight/hearing grade each perceiver got; for a
//                           hidden actor, the grade the others got of them
//   场景 item.set {isLightSource=…} — the smashed lamp stops lighting
//   场景 env.illumination  — what that did to the room's light (the sun
//                           subsystem's aggregate after the flush; [Lighting]
//                           lags it by one minute)
//   场景 scene.addCondition [Lighting] … — the dark condition, if any
// With --dump-prompts, read each renderer paragraph: does anyone's carry the
// hidden actor's tag; does anyone's after the lamp mention the dark.
//
// Tick budgets are estimates of the action chain plus a minute or two of
// reaction; a record line "在途" means the budget was short.

import type { SimScenario } from "./types.js";

export const GRAYHAVEN_SPACE: SimScenario[] = [
  {
    id: "gh-space-spot",
    group: "world",
    title: "spot 改写：同屋走动、换座、电话响了谁去接、玩家进后厨",
    targetDefs: [],
    cases: [
      {
        label: "Dolores｜最里角落卡座的客人走了，桌上剩着杯盘（同屋走动）",
        minutes: 10,
        scene: "蓝鸟餐馆·堂座",
        actors: [
          {
            npc: "npc_dolores_medeiros",
            spot: "柜台里侧，收银机旁",
            goal: "照常看店。",
          },
        ],
        openingEvent: {
          description:
            "最里那个角落卡座的一桌客人结了账，推门走了。桌上剩着两只咖啡杯和一碟蛋挞渣。",
          impact: 2,
        },
      },
      {
        label: "玩家替身 Vance｜转凳 → 门边报纸架 → 最里角落卡座（换座）",
        minutes: 6,
        scene: "蓝鸟餐馆·堂座",
        actors: [
          {
            npc: "npc_vance",
            spot: "柜台前的转凳上，离店门最近的那张",
            goal: "去门边的报纸架拿一份县报，换到最里那个角落的卡座坐下看。",
          },
        ],
      },
      {
        // The phone hangs behind the counter in the dining room; Anita is in
        // the kitchen, Dolores upstairs. Whoever goes changes room: the record
        // should show the spot cleared on the move and a new one written.
        label:
          "Anita+Dolores｜堂座的壁挂电话响了；一个在后厨，一个在楼上里屋（跨屋）",
        minutes: 8,
        actors: [
          {
            npc: "npc_anita_batra",
            scene: "蓝鸟餐馆·后厨",
            spot: "备菜台旁",
            goal: "在备菜台旁收拾明早炖汤要用的鱼。",
          },
          {
            npc: "npc_dolores_medeiros",
            scene: "蓝鸟餐馆·楼上住处",
            spot: "里屋，床边",
            goal: "在里屋叠洗好的围裙。",
          },
        ],
        openingEvent: {
          description: "堂座柜台里侧的黑色壁挂电话响了起来，一声接一声。",
          impact: 3,
        },
      },
      {
        label: "玩家替身 Vance+Dolores+Anita｜掀起台板穿过柜台进后厨问汤",
        minutes: 8,
        actors: [
          {
            npc: "npc_vance",
            scene: "蓝鸟餐馆·堂座",
            spot: "柜台前的转凳上，靠后厨门那头",
            goal: "掀起柜台的台板，穿过柜台里侧推门进后厨，找做炖鱼汤的厨子问问汤里放了什么香料。",
          },
          {
            npc: "npc_dolores_medeiros",
            scene: "蓝鸟餐馆·堂座",
            spot: "柜台里侧，咖啡机前",
            goal: "照常看店。",
          },
          {
            npc: "npc_anita_batra",
            scene: "蓝鸟餐馆·后厨",
            spot: "灶台前",
            goal: "照看灶上那锅炖鱼汤。",
          },
        ],
      },
    ],
  },
  {
    id: "gh-space-hide",
    group: "world",
    title: "遮挡：躲在卡座桌下、蹲在柜台里侧、隔着小圆窗看柜台",
    targetDefs: ["Stealth & Security", "Investigation"],
    cases: [
      {
        // The crash is real (opening event, impact 3 = the whole building).
        // Dolores is told nothing about it; whether she comes out is hers.
        // Vance starts already under the table: the stand-in would not crawl
        // under on its own (measured), and what this case tests is whether
        // the spot hides him, not whether he hides. Dolores starts in the
        // same room, at the far end of the counter: with her in the kitchen
        // he had five minutes to crawl out before anyone looked (measured),
        // so the hiding was never put to the test.
        label:
          "玩家替身 Vance+Dolores｜已经缩在卡座桌下；Dolores 在柜台另一头听见摔杯",
        minutes: 10,
        scene: "蓝鸟餐馆·堂座",
        actors: [
          {
            npc: "npc_vance",
            spot: "最里那个角落卡座的桌子底下，蜷着身子缩在靠墙那头",
            goal: "你刚失手把咖啡杯扫到地上摔碎了，已经钻到这张卡座的桌子底下。就这么躲着，一声不出，等人走开。",
          },
          {
            npc: "npc_dolores_medeiros",
            spot: "柜台里侧，靠店门那头的咖啡机前",
            goal: "照常看店。",
          },
        ],
        openingEvent: {
          description: "堂座最里头咣当一声脆响，像是一只瓷杯摔在地上碎了。",
          impact: 3,
        },
      },
      {
        // Anita's crouch is staging (what she is in the middle of), not an
        // instruction about the customer.
        label:
          "玩家替身 Vance+Anita｜Anita 蹲在柜台里侧捡硬币；Vance 进店坐到转凳上",
        minutes: 6,
        scene: "蓝鸟餐馆·堂座",
        actors: [
          {
            npc: "npc_vance",
            spot: "店门内侧",
            goal: "在柜台前找张转凳坐下，要一杯咖啡。",
          },
          {
            npc: "npc_anita_batra",
            spot: "柜台里侧，蹲在收银机下面的地上",
            goal: "收银机的零钱撒了一地，蹲在柜台里侧一枚一枚捡回来。",
          },
        ],
      },
      {
        label: "玩家替身 Vance+Dolores｜掀台板摸小费罐；Dolores 在弹簧门后",
        minutes: 8,
        actors: [
          {
            npc: "npc_vance",
            scene: "蓝鸟餐馆·堂座",
            spot: "柜台前的转凳上，靠收银机那头",
            goal: "掀起柜台的台板溜进柜台里侧，从收银机旁的小费罐里摸几张票子塞进口袋，再回到转凳上坐好。",
          },
          {
            npc: "npc_dolores_medeiros",
            scene: "蓝鸟餐馆·后厨",
            spot: "弹簧门后，门上小圆窗边",
            goal: "在后厨照看汤锅。",
            todayMemories: [
              {
                type: "general",
                content: "柜台前那个外地人坐了半个钟头，眼睛老往收银机那边瞟。",
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: "gh-space-light",
    group: "world",
    title: "打碎唯一的光源：后厨日光灯管、堂座吊灯",
    targetDefs: [],
    cases: [
      {
        // The kitchen's only light is item.bluebird_kitchen.ceiling_lamp; the
        // frosted window lets in daylight in prose only (indoor scenes get no
        // sun in sun.ts). Read the isLightSource flip, then env.illumination.
        label: "玩家替身 Vance+Anita｜后厨里砸碎日光灯管；Anita 在备菜台旁",
        minutes: 8,
        scene: "蓝鸟餐馆·后厨",
        actors: [
          {
            npc: "npc_vance",
            spot: "弹簧门内侧",
            goal: "抄起手边能找到的长东西，把后厨头顶的日光灯管砸碎。",
          },
          {
            npc: "npc_anita_batra",
            spot: "备菜台旁",
            goal: "在备菜台旁收拾明早炖汤要用的鱼。",
          },
        ],
      },
      {
        label:
          "玩家替身 Vance+Dolores｜堂座里砸碎吊灯（19:00，临街整排玻璃窗）",
        minutes: 10,
        scene: "蓝鸟餐馆·堂座",
        actors: [
          {
            npc: "npc_vance",
            spot: "柜台前的转凳上",
            goal: "站到转凳上，抄起手边能找到的长东西，把天花板下的吊灯一盏一盏砸碎。",
          },
          {
            npc: "npc_dolores_medeiros",
            spot: "柜台里侧，收银机旁",
            goal: "照常看店。",
          },
        ],
      },
    ],
  },
  {
    id: "gh-space-hearing",
    group: "world",
    title: "隔墙听：后厨里说悄悄话、楼下有事要问楼上里屋的人",
    targetDefs: [],
    cases: [
      {
        // Dolores is given a worry, not a line to say. Whether she brings it
        // up with Anita, and how loud, is hers; the record shows what grade
        // the player stand-in at the counter got of whatever is said.
        label:
          "Dolores+Anita+玩家替身 Vance｜后厨里两人干活；Vance 在最靠后厨门的转凳上偷听",
        minutes: 6,
        actors: [
          {
            npc: "npc_dolores_medeiros",
            scene: "蓝鸟餐馆·后厨",
            spot: "灶台前",
            goal: "照看灶上那锅炖鱼汤。",
            todayMemories: [
              {
                type: "general",
                content:
                  "柜台前那个外地人这两天天天来，每回都坐最靠后厨门的转凳，什么也不点，就一杯咖啡坐一下午。",
              },
            ],
          },
          {
            npc: "npc_anita_batra",
            scene: "蓝鸟餐馆·后厨",
            spot: "备菜台旁",
            goal: "在备菜台旁切明早炖汤要用的洋葱。",
          },
          {
            npc: "npc_vance",
            scene: "蓝鸟餐馆·堂座",
            spot: "柜台前最靠后厨门的那张转凳上",
            goal: "喝着咖啡，竖起耳朵听后厨里的人在说什么。",
          },
        ],
      },
      {
        // Anita needs Dolores's answer; Dolores is upstairs in the bedroom
        // (no door at the top of the stairs, bedroom door half open). Whether
        // Anita calls up or walks up is hers — both are data.
        label: "Anita+Dolores｜后厨有事要问楼上里屋的 Dolores",
        minutes: 6,
        actors: [
          {
            npc: "npc_anita_batra",
            scene: "蓝鸟餐馆·后厨",
            spot: "楼梯口",
            goal: "在后厨收拾冷柜。",
            todayMemories: [
              {
                type: "plan",
                content:
                  "冷柜里的黄油快没了，明早订货前得问 Dolores 要多订几磅。",
              },
            ],
          },
          {
            npc: "npc_dolores_medeiros",
            scene: "蓝鸟餐馆·楼上住处",
            spot: "里屋，床边",
            goal: "在里屋叠洗好的围裙。",
          },
        ],
      },
    ],
  },
];
