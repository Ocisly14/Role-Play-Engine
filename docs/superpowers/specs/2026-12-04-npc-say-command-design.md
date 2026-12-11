# NPC 的说话单独成命令（与玩家同一格式）— 设计说明

> 日期：2026-12-04
> 关联：[台词随动作做完说出](2026-12-03-words-at-action-end-design.md)
> 状态：已实现，待审查

## 1. 问题

「台词随动作做完说出」上线后，`gh-space-hide` 付费重跑（DeepSeek，2026-12-03，`logs/agent-decisions-2026-12-03T18-59-24-342Z.json`）里已经没有人重复说同一句话，但出现了一个新问题：

- **case #1**：Dolores 的命令是「两手摊在桌上，身子前倾，用讲老故事的慢腔把码头的事说给他听，一边留意他的眼神」，附带一大段台词。
  - Decisions 判 `speechOnly` = 0，因为描述里有姿态和目光。
  - 时长判 120 秒（角色自报 2 分钟）。台词要等两分钟才送达。
  - 因为不是单纯说话，Vance 不会等她说完，插了一句 "Take your time"。
  - 这句话触发前提检查（概率 0.44 < 0.5），她的动作被打断，话没说出口。
  - 她重说一遍，又是 120 秒。6 分钟里这个故事一次也没送达。
- **三个 case 都有这个现象**：「说话 + 小动作」几乎都判成 60–120 秒，每轮对话要等 1–2 分钟。

根源在 NPC 的输出格式。NPC 只有一个 `act`：

- `description` 写做什么，`utterance` 是可选的原话，`proposedDurationTicks` 至少 1 分钟。
- 字段说明明确鼓励把「伴随的姿态和一句话」写进同一个 act。

于是一句话几乎总和姿态、目光、手势捆在一起。「这是不是单纯说话」只能交给 Decisions 从描述里猜，一猜错，台词就被压到动作结束。

玩家那边早就是分开的（`src/player/playerCommands.ts`）：`say`（对谁说 + 原话 + 可选语言）、`act`、`move`、`sleep`。`say` 的描述由代码生成，只有「我对 X 说话。」。

## 2. 决定

**给 NPC 加一个 `say` 命令，格式与玩家的 `say` 相同。说话单独成命令后，它就是单纯说话；这一点由命令类型决定，不再推断。**

| | `say`（新） | `act`（保留） |
| --- | --- | --- |
| 用途 | 只是说话 | 做事；可以在做完时附一句话 |
| 字段 | `to`（对谁说，可为空）、`words`（原话）、可选 `language` | 不变：`description`、`objectRefs`、`proposedDurationTicks`、`skillId`、`language`、`utterance` |
| 时长 | 不报；代码按 `speechSeconds(words)` 计时 | 由开始判定决定 |
| 台词送达 | 说完即送达 | 动作做完时送达（现行规则） |
| 听完再答 | 有（`wordsOnly`） | 没有 |

### 2.1 命令上的标记

`ActionCommand` 加一个受信任的字段 `say: true`，由信任边界根据工具名（或玩家输入的 `kind`）写入，模型不能自己填。`EngineAction.wordsOnly` 改为直接取 `command.say`，不再从 `timingReason` 反推。

### 2.2 `say` 的字段

- `to`：说话对象的引用（与 `objectRefs` 相同，只能是本 tick 看得见的人的标签），可以为空，表示对在场的人说。
- `words`：原话，必填。
- `language`：用学来的外语说时填写；母语不填。与玩家相同，填了就声明 Languages 技能。
- 没有描述字段，也没有语气字段：描述由代码生成，与玩家相同（「我对 X 说话。」）。怎么说的，体现在话本身里。

### 2.3 引擎处理

- **开始判定（Decisions 路径，`DECISIONS_STARTS=on`）**：`say` 命令不问 `duration:`、`leaves:` 和对抗方（`speechOnly:` 已整个删除）。带 `language` 时照常问检定难度。一步里新命令只有母语 `say` 时，没有问题可问，不发请求，直接生成开始行。
- **开始判定（LLM 路径）**：校验器要求 `say` 的条目不写 `resolvedDurationTicks`。检定只允许 Languages。
- **finalize**：`say` 按 `speechSeconds` 计时，`timingReason` 用 `SPOKEN_TIMING_REASON`。
- **单纯说话的定义随之调整**：上一份设计里的裁定是「单纯说话＝有台词、没有移动、不带检定、没有对抗方」。改为：**单纯说话就是 `say` 命令**。用学来的外语说一句话，带 Languages 检定，仍然按说话秒数计时，说完即送达，由检定决定对方听不听得懂。

### 2.4 `act` 上的台词

- `utterance` 保留，语义不变：做完时说出。用来表达「递过杯子说『趁热』」这类话。
- **去掉 `speechOnly` 推断**：`act` 永远按它所做之事计时，`wordsOnly` 只来自 `say`。只说话却用了 `act` 时，Decisions 照常判时长（最短 5 秒），台词在结束时送达，只是不享受「听完再答」。这样只有一条路会进入单纯说话，不会出现两种判定互相矛盾。
- 用户提示词那句「要先说就单独说一句」改为「要先说，就先用 say」。

### 2.5 玩家

玩家的 `say` 走同一条路：`buildPlayerActArgs` 在 `say` 分支写 `say: true`。玩家的界面和请求格式都不变。

### 2.6 不变的部分

- 「立即回话」（`replyNow`，只在玩家对 NPC 说话时提供）不动。它本来就是单独的话。
- `move` 暂不拆出：NPC 移动仍然在 `act` 里写去哪个地点。
- 「听完再答」的机制不动，只是触发它的命令从「推断为单纯说话」改为 `say`。

## 3. 提示词与 schema 修改

1. `roleSim/tools/schemas.ts`：
   - 新增 `sayTool`（`to`、`words`、`language`）。
   - `act` 的 `description` 字段删去「随口一句话不需要单独成 act」这类鼓励捆绑的话。
   - `act` 的 `utterance` 说明改为「只在做完这件事时才说的话；单纯说话用 say」。
2. `roleSim/tools/` 新增 `say.ts` 文档，`act.ts` 文档相应改写。
3. `toolDispatcher.ts` 的 `TERMINAL_TOOLS` 和 `schemas.ts` 的 `AGENT_TOOLS` 加入 `say`（`MANUAL_DIALOGUE_TOOLS` 由 `AGENT_TOOLS` 派生，`say` 不加 `replyNow`），`PLAYER_DELEGATED_TOOLS` 同步加入。
4. `systemPrompt.ts`：说服、盘问一类改为「用 say 说出原话」。
5. `userPromptBuilder.ts:330`：改为「要先说，就先用 say」。
6. 引擎的阶段 schema 不变，不需要跑 `probe-strict-schema`。开始判定提示词和 `decisionsInputs.ts` 里要说明 `say` 命令已由代码计时。

## 4. 风险

- **拆得更碎**：模型可能把一个回合拆成「说一句 → 做一下 → 再说一句」，决定次数和花费上升。`MAX_DECISIONS_PER_MINUTE`（6）能兜底，但需要付费重跑来看实际情况。
- **漏掉动作**：模型可能只用 `say`，把本该做的事（倒咖啡）丢掉。在提示词里写明「做事用 act」。
- **对话节奏**：双方都只用 `say` 时，对话会以秒为单位推进，模拟步数会变多。这正是想要的效果，但要看花费。

## 5. 测试

- 信任边界：`say` 工具调用生成的命令带 `say: true`，描述由代码生成；模型不能在 `act` 里写入 `say`。
- 开始判定：
  - Decisions 路径对 `say` 不问 `speechOnly` 和 `duration`。
  - LLM 路径下 `say` 不写时长能通过校验，写了会被拒。
  - 带 `language` 的 `say` 照常判检定难度，时长仍是 `speechSeconds`。
- `wordsOnly` 只来自 `say`：`act` + `utterance` 即使只有一句话也是 false。
- 听完再答：`say` 期间对方不决定；`act` + `utterance` 期间对方照常决定。
- 玩家：`say` 输入生成的命令带 `say: true`。
- 回归：`gh-space-hide` 付费重跑（需征得同意），看 Dolores 的故事是否在说完时送达、对话节奏和花费的变化。

## 6. 待定

- **`say` 要不要跳过开始判定**：实现时的结果是，Decisions 路径下母语 `say` 实际上由代码直接开始（没有问题可问，就不发请求）；LLM 路径照旧经过开始判定。这和改动前一致：以前 Decisions 只问 `speechOnly`，同样不管「能不能说出口」。被堵住嘴、昏迷时说话的情况，暂时没有人拦。
- **前提检查**：只要是别人的一句话（没有动手，也没有离开），就不该让一个正在进行的动作「做不下去」（问题 B）。`say` 只持续几秒，被打断的窗口小了很多，但长的 `act` 仍然可能被一句插话打断。这一点另作处理，不在本设计内。
