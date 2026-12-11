# 事件驱动时间 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除台词迟到、对话交叉和前提过时。手段是把引擎的固定一分钟 tick 换成「时钟跳到下一件事」的事件驱动推进，让动作开始、台词说完都成为别人能察觉的事件，并加上「听完再答」和「前提检查」两条规则。

**Architecture:** 不引入持久的事件队列。每一步结束时，引擎向所有「会在将来某刻发生变化」的来源（动作结束、移动的下一段、无人照看过程、脚本事件、子系统阈值、角色的唤醒时刻、收件箱）询问下一个时刻，取最早的那个作为下一步的时刻（拉取式，`nextEventAt`）。每一步照旧走现有流水线（开始判定 → 推进 → 结算 → 子系统 → 落盘），只是推进量从「1 分钟」变成「到下一件事的秒数」。动作开始和台词说完由代码生成事件，察觉者由 Decisions 判定，不增加 LLM 文字调用。

**Tech Stack:** TypeScript, pnpm, vitest, OpenAI Decisions API（`DECISIONS_*` 开关）, 现有 World Action Engine。

**Spec:** 没有单独的 spec 文件，设计取自 2026-12-02 的讨论，浓缩在下面的「设计」一节。实现者以本节为准。

---

## 设计

### 1. 时钟

- `gameDateTime` 仍是唯一的时间字段，精确到秒（`gameClock.ts` 已支持 `HH:MM:SS`）。
- 一「步」（代码里仍叫 tick，`TickEngine.tick()`、`TickReport` 不改名）= 从当前时刻推进到下一个事件时刻。`TickReport` 新增 `elapsedSeconds`。
- 下一个事件时刻 = 所有事件来源报告的最早时刻，夹在 `[now + MIN_STEP_SECONDS, now + MAX_STEP_SECONDS]` 之间。没有实现 `nextAt` 的来源一律视为 `now + 60s`，所以任何还没改造的部分都会让行为退化成每分钟一步，而不是被跳过。
- 做决定不占游戏时间。角色在时刻 t 做的决定，下一步在 t 做开始判定（现在的「命令在角色做决定的那一分钟判定」原样保留，只是精确到秒）。

### 2. 事件来源（拉取式，无持久队列）

| 来源 | 下一个时刻 |
|---|---|
| 进行中的动作 | `startedAt + durationSeconds` |
| 台词 | `action.speechDueAt`（未送达时） |
| 移动 | 当前路段剩余秒数 |
| 待处理打断 / 非空收件箱 | `now`（下限为 `MIN_STEP_SECONDS`） |
| 被退回的命令 | 命令的 `notBefore` |
| 无人照看过程 | `dueAt` |
| 脚本事件 | 有待完成的事件时，`now + 60s` 或其 `scheduledCompleteAt` |
| 子系统 | `AnchorSubsystem.nextChangeAt?()`；未实现时为 `now + 60s` |
| 角色唤醒 | 控制器的 `WakeSchedule`：空闲复查、推迟唤醒 |

### 3. 动作开始是事件

开始判定接受一条命令后，代码生成一条 `onset` occurrence：事实类型 `onset`，内容是命令的 `description`（标为意图），参与者是行动者和命令点名的角色，察觉者由 Decisions 判定（`DECISIONS_PERCEIVERS=on`；关闭时只算同一地点的人，视觉和听觉都是 `clear`）。渲染器把 `onset` 写成「正开始做」，不写结果。点名了某人的 onset 算作互动（唤醒、玩家快进都认）。

### 4. 台词是独立事件

- 带 `utterance` 的动作在开始时由代码算出台词时长 `speechSeconds(utterance)`，记为 `speechDueAt = startedAt + speechSeconds`。
- 到 `speechDueAt` 时，代码生成台词 occurrence：原话照抄，`targetIds` 取命令点名的角色，察觉者由 Decisions 判定（含「是否听清原话」）。动作本身不受影响，照常走到自己的结束时刻。
- 结算的 occurrences 阶段不再写台词行。`pure_speech` 结束不产生 occurrence。
- `DECISIONS_STARTS=on` 时，开始判定多问一个谓词「除了说话还做别的事吗」，答「否」的动作时长就是 `speechSeconds`。

### 5. 唤醒

- 控制器维护 `WakeSchedule`：每个角色的下一次「看一眼」时刻。空闲角色每 `IDLE_RECHECK_SECONDS` 复查一次（等价于现在空闲角色每分钟过一次唤醒判定）。
- 一步里要做决定的人 = 这一步的察觉者 + 动作结束的人 + 唤醒时刻已到的人。现在「空闲的人每步都过一遍」的做法去掉，否则一分钟里的多步对话会把空闲 NPC 也过很多遍。
- **等回答**：说完话的人推迟到 `t + RESPONSE_GRACE_SECONDS` 再决定；宽限期内有新事件送到他那里，就提前决定。
- **听完再答**：一句对某人说的话（`target` 是他，或者没有 `target` 而他听得清）开口之后、送达之前，这个人不被唤醒，期间送到他那里的事件先存着，到那句话送达时连同原话一起交给他。唯一的例外是有人对他动手（他是某个结果的 `target` / `directly_affected`），这时立即唤醒。说话的动作在送达前被打断，听的人在那一步就解除等待。等回答的人在宽限期内看到对方开口，就转为听完再答。
- 护栏：一个角色在一分钟游戏时间里最多做 `MAX_DECISIONS_PER_MINUTE` 次决定，超出的推迟到下一个整分。

### 8. 前提检查

每一步落盘之后，对每个还在进行、这一步没有结束的动作：如果这一步别人的结果或台词涉及它命令里点名的对象（角色、物品、地点）或它的行动者，就问 Decisions 一个谓词：「发生了这些之后，这个动作还能照原样做下去吗？」概率低于 `PREMISE_HOLDS_MIN` 的，在这一刻请求打断（`requestInterruption`，理由带上那几条 occurrence 的 id）。下一步按 `interrupted` 结算「做到这一刻为止做成了什么」，行动者照常被唤醒、按现状重新决定。onset 不参与检查（开始做还没改变任何东西）。Decisions 失败时不打断，由结算兜底：每个要结算的动作在上下文里附上「开始以来涉及它的事件」，规则要求按现状判。开关 `DECISIONS_PREMISE`（`off | shadow | on`，默认 `on`，vitest 里关闭）。

### 6. 节奏（runner）

- 快进（`followThrough`）：两步之间现实等待 1 ms。
- 速度档 s（1/2/4）：两步之间现实等待 `elapsedSeconds / s` 秒。1× 就是游戏一秒对现实一秒。
- `syncRealTime`：按挂钟等待 `elapsedSeconds` 秒。
- 已知近似：收件箱有命令时，下一步的推进量要等开始判定后才知道，这一段不按速度档等待。

### 7. 常量

| 名称 | 值 | 位置 |
|---|---|---|
| `MIN_STEP_SECONDS` | 1 | `engine/core/nextEvent.ts` |
| `MAX_STEP_SECONDS` | 阶段 2 前为 60，Task 6 之后为 3600 | 同上 |
| `DEFAULT_SOURCE_SECONDS` | 60 | 同上 |
| `IDLE_RECHECK_SECONDS` | 60 | `roleSim/wakeSchedule.ts` |
| `RESPONSE_GRACE_SECONDS` | 10 | 同上 |
| `MAX_DECISIONS_PER_MINUTE` | 6 | 同上 |
| `REQUEUE_DELAY_SECONDS` | 60 | `engine/core/tickOrchestrator.ts` |
| 台词语速 | CJK 每秒 4 字，其他文字每秒 15 个字符，最少 2 秒 | `engine/actions/speechTime.ts` |
| `PLAYER_RESPONSE_WINDOW_SECONDS` | 300 | `player/playerReactions.ts` |
| `PREMISE_HOLDS_MIN` | 0.5 | `resolution/decisionsFastPaths.ts` |
| `SINCE_STARTED_MAX_ROWS` | 20 | `resolution/contextBuilder.ts` |
| 秒级时长档 | 5, 10, 20, 30 秒，加在原 43 档之前 | `resolution/decisionsFastPaths.ts` |

## 三个问题怎么消除

### 台词迟到

**原因**：台词挂在动作上，要等动作结束才送出；而且一个 tick 就是一分钟。

**消除**：
- 台词有自己的时刻 `speechDueAt` = 开始时刻 + 按字数算的时长，与动作多长无关（Task 11、12）。
- 时钟直接跳到这个时刻（Task 5）。
- 只说话的动作，时长就是台词时长（Task 11）。
- 做决定不占游戏时间。

**结果**：从开口到被听见，只隔台词本身的长度。用例 2 会变成：

```
19:00:00  Vance 开始走到柜台坐下（onset：Anita 看到有人进来）
19:00:00  Anita 被叫醒，决定边捡边说「您先随便坐，我捡完就来」
19:00:05  台词送达 Vance（5 秒）。捡硬币照常进行，19:03:00 结束
19:00:20  Vance 坐下；他已经听到招呼，不会再问「店里还有人吗」
```

**残余**：没有结构性的延迟。

### 对话交叉

**原因**：回答还在路上时，对方已经做了新的决定。

**消除**：
- 回答在路上的时间缩短到台词本身的长度（Task 11、12）。
- 听完再答：被搭话的人在那句话送达之前不被唤醒（Task 13）。
- 等回答：说完话的人等 `RESPONSE_GRACE_SECONDS`；对方一开口，就转为等到对方说完（Task 7、13）。
- 每分钟决定次数上限，防止两人来回抢话（Task 7）。

**结果**：一对一对话里，不会有人在对方的回答送达之前做新的决定。用例 3 里 Vance 说「灯的事儿你还没答我呢」的情况不会再出现：Dolores 一开口回答，Vance 就进入听完再答，直到她的话送达。

**残余**：
- 两个人同时对 B 说话：B 等两句都送达再答。
- 宽限期内没人开口：B 自己决定，沉默本身就是信息。
- 一段话很长（比如 150 字，约 40 秒）：对方就真的要等 40 秒。台词写得太长是另一个问题，不在本计划内。

### 前提过时

**原因**：决定依据的是开始时看到的样子，结算时照命令字面执行；中间世界变了，没有任何环节去比对。

**消除**：
- 窗口变短：秒级时长档（Task 14），起身这类动作不再被拉长到整分钟。
- 前提检查：别人的结果或台词一涉及某个进行中动作的对象，就由 Decisions 判断还能不能照原样做，不能就在那一刻打断，行动者重新决定（Task 16）。
- 结算兜底：每个要结算的动作附上「开始以来涉及它的事件」，规则要求按现状判（Task 15）。

**结果**：用例 1 里，Vance 在 19:03:20 从桌下出来、站直，这是一条结果事件，涉及 Dolores 那个动作点名的人（Vance）。前提检查判定「把他从桌下拉出来」已不能照原样做，在 19:03:20 打断它。Dolores 按「他已经站着了」重新决定，例如扶住他的胳膊。

**残余**：前提检查是模型判断，不是硬保证。判错时由结算兜底，兜底同样是模型判断。

## Global Constraints

- 包管理器 pnpm；测试 vitest，测试放在源码旁的 `__tests__/`，用 `@/*` 别名。
- 不自动提交：整份计划的改动最后合成一次提交，并且要等用户审阅后再提交。下面各 Task 不含 commit 步骤。
- 不自动运行：每次跑测试、脚本都要先得到用户明确同意。付费脚本（`pnpm test:agent-decisions` 等）要先提出跑哪个用例、用什么命令。
- 验证集中做：每个阶段结束跑一次该阶段的测试，不做逐任务的冒烟测试。
- 不引入中心调度器：`WakeSchedule` 只记「某角色何时再看一眼世界」，不替角色决定做什么。
- 不改 `TickEngine` / `TickReport` / `tick()` 的名字，只改语义（一步 = 推进到下一个事件）。
- 不考虑兼容：旧存档、旧字段、旧环境变量一律不保留，不写迁移，也不为旧格式写测试。字段直接改名，被取代的代码直接删除。
- 改任何 phase schema 之前，先跑 `scripts/probe-strict-schema.ts`（花费少量调用，同样要先征得同意）。
- 新代码只用 `gameDateTime`，不再新增按分钟计的字段；对外给角色看的提议时长（`proposedDurationTicks`）保持分钟不变。

## Review Focus

1. **被退回的命令造成空转**：开始判定被拒后命令放回收件箱，如果来源只看「收件箱非空 → now」，时钟会每秒空转、每秒调一次模型。期望：放回的命令带 `notBefore = now + REQUEUE_DELAY_SECONDS`，在那之前不算事件。测试在 Task 5。
2. **长时间无事时跳过阈值**：全员睡 8 小时，时钟一步跳 3600 秒，日落、天气检查、状态到期不能被跳过或推迟。期望：这些时刻都成为步的边界，19:00 的光照条件与按分钟推进的结果一致。测试在 Task 6。
3. **同一秒两人同时开口**：两条台词同一时刻送达，两人都被叫醒、各自决定。期望：都送达，不重复送，不会在同一秒里无限来回。测试在 Task 7（决定上限）和 Task 12。
4. **重启时正在说话**：存档时 `speechDueAt` 未到、推迟唤醒未到。期望：读档后原话照样在原时刻送达，被推迟的人照样被叫醒。测试在 Task 7 和 Task 12。
5. **说话被打断，听的人一直等**：A 对 B 说一句 30 秒的话，第 10 秒 A 被推倒。期望：B 在 A 被打断的那一步解除听完再答，照常被唤醒；那句没说完的话不送达。测试在 Task 13。

---

## 阶段 1：时间以秒计（行为不变，每步固定 60 秒）

阶段结束时所有现有测试照常通过：这一阶段只换单位，步长仍是 60 秒。

### Task 1: gameClock 的秒级函数

**Files:**
- Modify: `src/state/gameClock.ts`
- Test: `src/state/__tests__/gameClock.test.ts`

**Interfaces:**
- Produces: `addSeconds(dt: string, secs: number): string`（整数秒，跨日正确）；`diffSeconds(a: string, b: string): number`（a − b，含秒）。

- [ ] **Step 1: 写测试**

```ts
it("addSeconds crosses minute, hour and day", () => {
  expect(addSeconds("1985-07-08T23:59:50", 15)).toBe("1985-07-09T00:00:05");
  expect(addSeconds("1985-07-08T19:00:00", -1)).toBe("1985-07-08T18:59:59");
});
it("addSeconds refuses a fractional delta", () => {
  expect(() => addSeconds("1985-07-08T19:00:00", 1.5)).toThrow();
});
it("diffSeconds counts seconds across days", () => {
  expect(diffSeconds("1985-07-09T00:00:05", "1985-07-08T23:59:50")).toBe(15);
});
```

- [ ] **Step 2: 实现两个函数**，复用文件里现有的 `daysFromCivil` / `civilFromDays`。

### Task 2: 动作时间改为秒

**Files:**
- Modify: `src/engine/actions/types.ts`（`EngineAction`、`ActionTransition`、`ACTION_SCHEMA_VERSION`）
- Modify: `src/engine/actions/actionStore.ts`
- Modify: `src/engine/core/tickOrchestrator.ts`（Phase 4b 推进、Phase 5 到期判断、`commitStarts`）
- Modify: `src/engine/resolution/contextBuilder.ts`、`decisionsFastPaths.ts`、`decisionsInputs.ts`（读写时长的地方）
- Modify: `src/roleSim/renderer/buildBundle.ts`、`llmRenderer.ts`（`formatObservedAction` 显示分钟 = 秒 / 60 取整）、`src/roleSim/renderer/types.ts`
- Modify: `src/player/playerReactions.ts`、`src/simulation/SimulationRunner.ts`（`currentAction`）
- Modify: `client/src/services/playerApi.ts`、`client/src/views/PlayPage.tsx`（「已进行 N 分钟」）
- Modify: `scripts/lib/decisionSim.ts`、`scripts/test-agent-decisions.ts`（记录字段）
- Test: 现有 `src/engine/**/__tests__`、`src/roleSim/**/__tests__`、`src/simulation/__tests__` 中用到这些字段的测试

**Interfaces:**
- Produces（替换旧字段，不保留旧名）:
  - `EngineAction.progressSeconds: number`（原 `progressMinutes`）
  - `EngineAction.durationSeconds?: number`（原 `resolvedDurationTicks`）
  - `ActionTransition.progressDeltaSeconds: number`（原 `progressDeltaMinutes`）
  - `PlayerView.currentAction: { description; progressSeconds; durationSeconds? }`
- 不变：LLM 开始判定的 schema 字段 `resolvedDurationTicks`（分钟），代码提交时乘 60；Decisions 的 `DURATION_BINS` 仍是分钟（Task 14 再改）；`ActionCommand.proposedDurationTicks` 仍是分钟。

- [ ] **Step 1: 改测试里的字段名和数值**（分钟 × 60），新增一条：

```ts
it("an action is due once progressSeconds reaches durationSeconds", async () => {
  // durationSeconds 120，两步之后的 transition 为 completed，progressDeltaSeconds 为 60
});
```

- [ ] **Step 2: 全仓替换字段**，用 `pnpm build:tsc` 找出遗漏。

### Task 3: 子系统、移动和脚本事件按经过的秒数推进

**Files:**
- Modify: `src/engine/core/featureReadContext.ts`（`tickDurationMinutes` → `elapsedSeconds`）
- Modify: `src/engine/subsystem/stamina.ts`（用 `elapsedSeconds / 60`，去掉 `Math.max(1, …)`）
- Modify: `src/engine/subsystem/weather.ts`（`minutesInState` 累加 `elapsedSeconds / 60`，允许小数）
- Modify: `src/engine/actions/movementRuntime.ts`（`minutesIntoStep` → `secondsIntoStep`）
- Modify: `src/engine/scriptedEvents/types.ts`、`src/engine/core/scriptedEventRunner.ts`（`currentTick` → `currentMinute`）
- Test: `src/engine/subsystem/__tests__/*`、`src/engine/actions/__tests__/movementRuntime*.test.ts`、`src/engine/core/__tests__/scriptedEventRunner*.test.ts`

**Interfaces:**
- Produces:
  - `FeatureReadContext.elapsedSeconds: number`
  - `advanceMovement(dgsm, actorId, state, elapsedSeconds: number): MovementAdvanceResult`：一次推进可以跨过多个路段边界；路段时长为 0 的照旧立即排空。
  - `secondsToNextStepBoundary(state: MovementRuntimeState): number | null`（Task 5 用）
  - 脚本事件：`RunInput.currentMinute: number` = `Math.floor(diffSeconds(now, sessionEpoch) / 60)`，`sessionEpoch` 是模块的起始时刻。`scheduledCompleteTick` 等字段改名为 `…Minute`，数值含义不变（原来就是分钟）。

- [ ] **Step 1: 写测试**

```ts
it("stamina spends 30 seconds as half a minute", () => { /* fatigue 增量 = 0.5 × accel */ });
it("weather checks a transition after 120 accumulated minutes of uneven steps", () => { /* 步长 50s,70s,… 累计到 7200s 时触发一次 */ });
it("advanceMovement crosses two short steps in one 90-second advance", () => { /* 两段各 40s：status moving→第三段，位置在第三段起点后 10s */ });
it("secondsToNextStepBoundary is the rest of the current step", () => { /* 60s 的段走了 20s → 40 */ });
it("a scripted delay of 5 minutes completes 300 seconds after firing, whatever the steps", () => {});
```

- [ ] **Step 2: 实现**。

### Task 4: 编排器按 `elapsedSeconds` 推进一步

**Files:**
- Modify: `src/engine/core/tickOrchestrator.ts`（`advanceClock`、Phase 4/4b、`runUnifiedOnTickPass` 的 ctx、文件头注释）
- Modify: `src/engine/core/tickEngine.ts`（`CreateTickEngineOptions.tickDurationMinutes` 删除）
- Modify: `src/engine/core/types.ts`（`TickReport.elapsedSeconds`）
- Modify: `src/engine/resolution/contextBuilder.ts`（`## Tick` 的 `durationMinutes` → `durationSeconds`）
- Modify: 所有 `createTickEngine(...)` 调用（`SimulationRunner.ts`、`makeIntegrationEngine.ts`、`scripts/lib/decisionSim.ts`）
- Test: `src/engine/__tests__/integration/*`

**Interfaces:**
- Consumes: Task 1–3。
- Produces: `OrchestratorDeps.stepSeconds?: () => number`（阶段 1 固定返回 60；Task 5 换成 `nextEventAt`）；`TickReport.elapsedSeconds: number`。

- [ ] **Step 1: 写测试**：集成测试中一步之后 `report.elapsedSeconds === 60`，时钟前进 60 秒；注入 `stepSeconds: () => 30` 时，两分钟的动作要 4 步才到期。
- [ ] **Step 2: 实现**。

### 阶段 1 验证

- [ ] 征得同意后运行 `pnpm build:tsc` 和 `pnpm test`。期望：全部通过（已知与本计划无关的失败：`buildingInteriors.test.ts`、`.superpowers/sdd` 旧副本、`scripts/image-stitcher/editor.test.mjs`）。
- [ ] 征得同意后运行 `pnpm smoke:module`（免费）。

---

## 阶段 2：时钟跳到下一件事

### Task 5: `nextEventAt` 和引擎内的事件来源

**Files:**
- Create: `src/engine/core/nextEvent.ts`
- Modify: `src/engine/core/tickOrchestrator.ts`（提供来源，用 `nextEventAt` 取代 `stepSeconds`；被退回的命令带 `notBefore`）
- Modify: `src/engine/actions/types.ts`（`ActionCommand.notBefore?: GameDateTime`）
- Modify: `src/engine/actions/commandInbox.ts`（`drain(now)` 只取 `notBefore <= now` 的命令）
- Modify: `src/engine/core/tickEngine.ts`
- Test: `src/engine/core/__tests__/nextEvent.test.ts`，以及集成测试

**Interfaces:**
- Produces:

```ts
export const MIN_STEP_SECONDS = 1;
export const MAX_STEP_SECONDS = 60; // Task 6 改为 3600
export const DEFAULT_SOURCE_SECONDS = 60;
export interface EventSource {
  readonly name: string;
  /** 下一个会发生变化的时刻；null = 没有将来的事件；undefined = 不知道（按 DEFAULT_SOURCE_SECONDS 算）。 */
  nextAt(now: GameDateTime): GameDateTime | null | undefined;
}
export function nextEventAt(now: GameDateTime, sources: readonly EventSource[]): { at: GameDateTime; due: string[] };
```

  - `TickEngine.peekNextEventAt(): GameDateTime`
  - `TickEngine.addEventSource(source: EventSource): Unsubscribe`（控制器的 `WakeSchedule` 用）
- 引擎内置来源：`actions`（`startedAt + durationSeconds`）、`movement`（`secondsToNextStepBoundary`）、`inbox`（最早的 `notBefore`，无则 `now`；空则 null）、`interruptions`（有则 now）、`processes`（最早的 `dueAt`）、`scripted`（Task 6 前返回 undefined）、`subsystems`（Task 6 前返回 undefined）。

- [ ] **Step 1: 写测试**

```ts
it("takes the earliest source and clamps to [MIN, MAX]", () => {
  expect(nextEventAt(T0, [src("a", "+40s"), src("b", "+10s")]).at).toBe(plus(T0, 10));
  expect(nextEventAt(T0, [src("a", "+0s")]).at).toBe(plus(T0, MIN_STEP_SECONDS));
  expect(nextEventAt(T0, [src("a", "+2h")]).at).toBe(plus(T0, MAX_STEP_SECONDS));
});
it("an unknown source counts as DEFAULT_SOURCE_SECONDS", () => {});
it("null sources only: the step is MAX_STEP_SECONDS", () => {});
it("names every source due at the chosen instant", () => { /* due 包含所有 at 相同的来源名 */ });
it("a command sent back by a rejected start judgement is not an event until notBefore", async () => {
  // 集成：注入的 decideStartsFn / resolveTickFn 拒绝开始判定 → 下一步的 elapsedSeconds 为 REQUEUE_DELAY_SECONDS，不是 1
});
```

- [ ] **Step 2: 实现**。编排器在一步内的顺序：排空收件箱并做开始判定（时刻 now）→ 用所有来源算 `nextEventAt` → 推进到该时刻 → 其余流水线不变。

### Task 6: 子系统和脚本事件报告自己的下一次变化

**Files:**
- Modify: `src/engine/subsystem/types.ts`（`AnchorSubsystem.nextChangeAt?`）
- Modify: `src/engine/subsystem/sun.ts`、`weather.ts`、`stamina.ts`、`conditionExpiry.ts`、`itemDamage.ts`
- Modify: `src/engine/core/scriptedEventRunner.ts`（`nextCheckAt`）
- Modify: `src/engine/core/tickOrchestrator.ts`（`subsystems` / `scripted` 来源接上）
- Modify: `src/engine/core/nextEvent.ts`（`MAX_STEP_SECONDS = 3600`）
- Test: 各子系统 `__tests__`，集成测试

**Interfaces:**
- Produces: `AnchorSubsystem.nextChangeAt?(anchorId: string, ctx: FeatureReadContext): GameDateTime | null`
  - sun：取整后的光照等级下一次变化的时刻。在 `computeSunLevel` 上按分钟向前扫描，最多 24 小时。
  - weather：`now + (TRANSITION_CHECK_INTERVAL_MINUTES − minutesInState)` 分钟。
  - stamina：疲劳越过下一个阈值（`TIRED_THRESHOLD` / `EXHAUSTED_THRESHOLD`）的时刻，按当前速率算。
  - conditionExpiry：最早的 `expiresAt`；没有则 null。
  - itemDamage：场景温度 > 200°C 时为 `now + 60s`，否则 null。
  - `ScriptedEventRunner.nextCheckAt(now): GameDateTime | null`：有 pending 事件时取最早的完成时刻；还有未触发的事件（`fireWhen` 依赖世界状态）时为 `now + 60s`；全部终结时为 null。

- [ ] **Step 1: 写测试**

```ts
it("an eight-hour sleep crosses sunset as a step boundary", async () => {
  // 集成：唯一的动作是 8 小时睡眠；记录每步的 gameDateTime；
  // 光照等级变化的每个时刻都在其中；步数远少于 480；19:00 之后的光照条件与按分钟推进的基线相同
});
it("sun.nextChangeAt is the next minute the rounded level differs", () => {});
it("conditionExpiry.nextChangeAt is the earliest expiresAt", () => {});
it("stamina.nextChangeAt is when fatigue crosses TIRED_THRESHOLD", () => {});
it("scripted nextCheckAt is null once every event is terminal", () => {});
```

- [ ] **Step 2: 实现**。

### Task 7: 控制器的唤醒时间表

**Files:**
- Create: `src/roleSim/wakeSchedule.ts`
- Modify: `src/roleSim/npcActionController.ts`（`processTickReport` 的 3、3b、4 段；`deferredWakes` 删除；注册为引擎事件来源；序列化）
- Modify: `src/simulation/SimulationRunner.ts`（随 `PENDING_DELIVERY_KEY` 一起存取唤醒时间表）
- Test: `src/roleSim/__tests__/wakeSchedule.test.ts`、`src/roleSim/__tests__/occurrenceRouting.test.ts`

**Interfaces:**
- Produces:

```ts
export const IDLE_RECHECK_SECONDS = 60;
export const RESPONSE_GRACE_SECONDS = 10;
export const MAX_DECISIONS_PER_MINUTE = 6;
export class WakeSchedule implements EventSource {
  wakeAt(characterId: string, at: GameDateTime): void;      // 取更早者
  defer(characterId: string, until: GameDateTime): void;    // 推迟唤醒，到期前不因空闲复查被叫醒
  dueAt(now: GameDateTime): string[];                       // 唤醒时刻已到的人，取出即清除
  recordDecision(characterId: string, at: GameDateTime): boolean; // 超出每分钟上限返回 false，并把其唤醒推到下一个整分
  nextAt(now: GameDateTime): GameDateTime | null;
  serialize(): unknown; static hydrate(raw: unknown): WakeSchedule;
}
```

- 规则：
  - 一步要决定的人 = 察觉者 ∪ 动作结束者 ∪ `dueAt(now)`。
  - 空闲角色在没有别的理由时，于 `lastDecidedAt + IDLE_RECHECK_SECONDS` 被唤醒。
  - 互动结束者 `defer(id, t + RESPONSE_GRACE_SECONDS)`，其间收到的事件照旧存进 `PendingDelivery`；若在宽限期内成为某个新事件的察觉者，就立刻决定（带上存下的事件）。

- [ ] **Step 1: 写测试**

```ts
it("an idle character is woken IDLE_RECHECK_SECONDS after it last decided, not every step", () => {});
it("the actor of an ended interaction decides at the answer, or after RESPONSE_GRACE_SECONDS", () => {});
it("a seventh decision inside one minute is pushed to the next whole minute", () => {});
it("round-trips through serialize/hydrate with pending wakes intact", () => {});
// occurrenceRouting.test.ts：把现有的「互动后下一分钟才决定」改成「10 秒宽限或对方回答时」
```

- [ ] **Step 2: 实现**。

### Task 8: runner 的节奏和玩家的时间窗口

**Files:**
- Modify: `src/simulation/SimulationRunner.ts`（`getNextTickDelayMs`）
- Modify: `src/player/playerReactions.ts`（`PLAYER_RESPONSE_WINDOW_SECONDS = 300`；`followThroughVerdict` 输入 `quietSeconds`）
- Modify: `client/src/views/PlayPage.tsx`（时钟在两步之间按速度档插值）
- Modify: `client/src/services/simulationApi.ts`（`SimulationStatus` 带上 `nextEventAt` 与 `speed`，供插值用）
- Test: `src/simulation/__tests__/playerRunner.test.ts`、`src/roleSim/__tests__/playerDecide.test.ts`

**Interfaces:**
- Consumes: `TickEngine.peekNextEventAt()`。
- Produces:
  - 两步之间的现实等待：快进时 1 ms；否则 `syncRealTime` 时为 `diffSeconds(next, now) × 1000` ms；速度 s 时为 `diffSeconds(next, now) × 1000 / s` ms；无玩家时沿用 `tickIntervalMs × diffSeconds(next, now) / 60`。
  - `followThroughVerdict({ …, quietSeconds })`：`quietSeconds > PLAYER_RESPONSE_WINDOW_SECONDS` 为 `quiet`。
  - `reactionWait.until = addSeconds(t, PLAYER_RESPONSE_WINDOW_SECONDS)`。

- [ ] **Step 1: 写测试**

```ts
it("at 2× a 30-second step waits 15 real seconds", () => { /* fake timers */ });
it("a follow-through ends 300 game seconds after the player's action, however many steps that is", () => {});
it("the play page clock moves between steps at the chosen speed", () => { /* 组件测试或纯函数 interpolateClock(status, nowMs) */ });
```

- [ ] **Step 2: 实现**。

### Task 9: 决策测试脚本按游戏时长运行

**Files:**
- Modify: `scripts/fixtures/agentDecisionCases/types.ts`（`ticks` → `minutes`）
- Modify: `scripts/fixtures/agentDecisionCases/*.ts`（数值不变，改字段名）
- Modify: `scripts/lib/decisionSim.ts`（循环到时钟越过 `start + minutes`；每步记录 `elapsedSeconds`）
- Modify: `scripts/test-agent-decisions.ts`、`pnpm lint:agent-cases` 的检查

**Interfaces:**
- Produces: 记录里的 `TickRecord` 增加 `gameDateTime`、`elapsedSeconds`。

- [ ] **Step 1: 征得同意后运行 `pnpm lint:agent-cases`**（免费）。期望：通过。

### 阶段 2 验证

- [ ] 征得同意后运行 `pnpm build:tsc`、`pnpm test`。
- [ ] 向用户提出付费验证：`MODEL_PROVIDER=deepseek pnpm test:agent-decisions --module grayhaven --only gh-space-hide --dump-prompts`。对比 2026-12-03 那次的记录：步数、模型调用数、每个角色的决定时刻。

---

## 阶段 3：动作开始是事件

### Task 10: onset occurrence

**Files:**
- Create: `src/engine/actions/onsetOccurrences.ts`
- Modify: `src/engine/resolution/decisionsFastPaths.ts`（`decideSourcePerceivers`）
- Modify: `src/engine/resolution/decisionsInputs.ts`（它的最小输入）
- Modify: `src/engine/core/tickOrchestrator.ts`（`commitStarts` 之后生成 onset，并入本步 `report.occurrences`）
- Modify: `src/roleSim/renderer/llmRenderer.ts`（`onset` 事实按意图渲染）、`src/engine/rules/` 下渲染相关文字
- Modify: `src/player/playerReactions.ts`（`interactionWitnesses`、`directedAtPlayer` 认 onset）
- Test: `src/engine/actions/__tests__/onsetOccurrences.test.ts`、`src/roleSim/renderer/__tests__/*`、`src/player/__tests__/playerReactions*.test.ts`

**Interfaces:**
- Produces:

```ts
export const ONSET_FACT = "onset";
export function buildOnsetOccurrences(started: readonly EngineAction[], dgsm: DynamicGameStateManager, at: GameDateTime): Occurrence[];
export async function decideSourcePerceivers(
  dgsm: DynamicGameStateManager,
  sources: ReadonlyArray<{ rowId: string; actorId: string; placeId: string; spot?: string; trace: string; words: boolean }>
): Promise<Map<string, OccurrencePerceiver[]> | null>; // null = 请求失败，调用方退回同地点 clear
```

  - onset 行：`sourceActionIds: [action.id]`；`participants`：行动者 `actor`，命令 `objectRefs` 中的角色 `target`；一条 `onset` 事实，内容为 `command.description`，`entityRefs` 取 `objectRefs`；行动者本人不在 `perceivers` 里（他知道自己在做什么）。
  - 被拒绝的开始（`uncitedDeparture`、`notAboard`、开始判定失败）不产生 onset。

- [ ] **Step 1: 写测试**

```ts
it("an accepted start yields one onset row naming the actor and the characters it cites", () => {});
it("a refused start yields no onset", () => {});
it("with Decisions off, perceivers are everyone at the actor's place, clear on both senses", () => {});
it("the renderer writes an onset as something starting, never as its result", () => { /* prompt 中带 'intent' 标记，且不含 outcome 字样 */ });
it("an onset that names the player stops the follow-through", () => {});
```

- [ ] **Step 2: 实现**。

### 阶段 3 验证

- [ ] 征得同意后运行 `pnpm test`；再向用户提出同一个付费用例。

---

## 阶段 4：台词是独立事件，听完再答

### Task 11: 台词时长与纯台词动作

**Files:**
- Create: `src/engine/actions/speechTime.ts`
- Modify: `src/engine/actions/types.ts`（`EngineAction.speechDueAt?`、`speechDelivered?`）
- Modify: `src/engine/core/tickOrchestrator.ts`（`commitStarts` 记 `speechDueAt`；纯台词时长）
- Modify: `src/engine/resolution/decisionsFastPaths.ts`（开始判定加谓词 `speechOnly`）
- Modify: `src/engine/core/nextEvent.ts` 的 `actions` 来源（加上 `speechDueAt`）
- Test: `src/engine/actions/__tests__/speechTime.test.ts`、`src/engine/resolution/__tests__/decisionsFastPaths.test.ts`

**Interfaces:**
- Produces: `speechSeconds(utterance: string): number`：CJK 字符（汉字、假名、谚文，不含全角标点）每秒 4 个，其余非空白字符每秒 15 个，两者相加后向上取整，最少 2 秒。
- `DECISIONS_STARTS=on` 时，开始请求里每条带台词的命令多一个 `speechOnly:<actionId>` 谓词（「除了说话还做别的事吗」）。概率 ≥ 0.5 认为是纯台词，`durationSeconds = speechSeconds`；否则照旧按时长档判。
- 关闭 Decisions 时：不判纯台词，时长照 LLM 给的分钟数。

- [ ] **Step 1: 写测试**

```ts
it("speechSeconds: 17 Han characters and 3 full-width marks take 5 seconds; never under 2", () => {
  expect(speechSeconds("哎哟，谁把杯子碰下去了？坐着别动，别用手")).toBe(5); // 17/4 + 3/15 = 4.45 → 5
  expect(speechSeconds("嗯")).toBe(2);
});
it("a pure-speech start lasts speechSeconds", () => {});
it("an action that also does something keeps its judged duration and gets speechDueAt", () => {});
```

- [ ] **Step 2: 实现**。

### Task 12: 台词按时送达，结算不再写台词

**Files:**
- Create: `src/engine/actions/speechOccurrences.ts`
- Modify: `src/engine/core/tickOrchestrator.ts`（到 `speechDueAt` 时生成台词行，标记 `speechDelivered`）
- Modify: `src/engine/resolution/worldDeltaSchema.ts`、`worldResolutionStageSchemas.ts`、`worldResolutionStageValidator.ts`、`worldResolutionStagePrompts.ts`、`contextBuilder.ts`（删掉 `endingWithUtterance`、occurrence 的 `speech` 标志；`MERGE_PHASES` 里 occurrences 的行键去掉 speech 标志）
- Modify: `src/engine/resolution/decisionsFastPaths.ts`（`speechRows` 等只服务于结算台词行的代码删除）
- Modify: `src/engine/rules/ruleTerms.ts`（`TALK_DURATION_RULE`）、`src/engine/rules/world/occurrences-and-dialogue.md`（Speech 一节）、`session-protocol.md`、`action-adjudication.md`
- Modify: `src/roleSim/npcActionController.ts`、`src/player/playerReactions.ts`（玩家对话的 `deliveredPlayerSpeech` 认新的台词行）
- Test: `src/engine/actions/__tests__/speechOccurrences.test.ts`、`src/engine/rules/__tests__/ruleTerms.test.ts`、`src/engine/resolution/__tests__/*`、`src/roleSim/__tests__/playerDecide.test.ts`

**Interfaces:**
- Produces: `buildSpeechOccurrence(action: EngineAction, perceivers: OccurrencePerceiver[], at: GameDateTime): Occurrence`
  - 事实：一条 `utterance`（原话照抄），可选一条 `speech`（取 `command.description` 作伴随姿态，标为意图）；`participants`：行动者 `actor`，`objectRefs` 中的角色 `target`；行动者本人在 `perceivers` 里，视觉和听觉都是 `clear`。
  - 察觉者用 Task 10 的 `decideSourcePerceivers(..., words: true)`。
- `TALK_DURATION_RULE` 新文字：`"Words take as long as they take to say and are heard when said; an action that also does something lasts the minutes of what it does, and its words are heard while it is under way."`
- 结算侧：`pure_speech` 结束不产生 occurrence；occurrences 阶段的 schema 和规则里不再出现台词行。

- [ ] **Step 1: 写测试**

```ts
it("words are delivered at speechDueAt while the action runs on", () => {});
it("words are delivered once, never again at the action's end", () => {});
it("a pure_speech ending sources no occurrence", () => {});
it("two characters speaking in the same second both reach each other once", () => {});
it("a saved speechDueAt still delivers after hydration", () => {});
it("the player's waiting dialogue line completes from the new speech row", () => {});
```

- [ ] **Step 2: 实现**。
- [ ] **Step 3: 征得同意后运行 `scripts/probe-strict-schema.ts`**（occurrences 阶段 schema 改了）。期望：strict 编译通过。

### Task 13: 听完再答

**Files:**
- Modify: `src/roleSim/wakeSchedule.ts`（`listen`、`release`）
- Modify: `src/roleSim/npcActionController.ts`（`processTickReport`：处理带台词的 onset、打断时释放、对他动手时立即唤醒）
- Modify: `src/player/playerReactions.ts`（`directedAtPlayer`：带台词的 onset 不算「回应已到」，台词送达才算）
- Test: `src/roleSim/__tests__/wakeSchedule.test.ts`、`src/roleSim/__tests__/occurrenceRouting.test.ts`、`src/simulation/__tests__/playerRunner.test.ts`

**Interfaces:**
- Consumes: Task 7 的 `WakeSchedule`；Task 10 的 onset；Task 11 的 `speechDueAt`。
- Produces（加到 `WakeSchedule`）:

```ts
/** 有人正对他说话：到 until（那句话的 speechDueAt）之前不唤醒；多句取最晚。 */
listen(characterId: string, speakerActionId: string, until: GameDateTime): void;
/** 那句话不会送达了（说话的动作被打断、取消）：解除对应的等待。 */
release(speakerActionId: string): string[]; // 返回被解除等待的人
isListening(characterId: string, now: GameDateTime): boolean;
```

- 规则（控制器每步按顺序执行）：
  1. 这一步每条带台词的 onset：它的 `target`，以及没有 `target` 时听觉为 `clear` 的察觉者（说话人除外），调用 `listen(id, actionId, speechDueAt)`。
  2. 这一步被打断、取消、失败且台词未送达的动作：`release(actionId)`，被解除的人这一步就决定。
  3. 正在听的人：本步送到他的事件存进 `PendingDelivery`，不唤醒；唯一例外是他作为 `target` / `directly_affected` 出现在一个非台词的结果里。
  4. 那句话送达的那一步：听的人连同存下的事件一起决定。
  5. 正在等回答（Task 7 的 `defer`）的人看到对他说话的 onset：转为 `listen`，等待延长到那句话送达。

- [ ] **Step 1: 写测试**

```ts
it("a listener does not decide before the words addressed to them land", () => {
  // A 对 B 说 6 秒的话；B 在 t..t+6 之间零次决定，在 t+6 决定，并收到原话
});
it("the speaker waiting for an answer keeps waiting while the answer is being said", () => {
  // A 说完（t+6），B 在 t+6 开口说 40 秒；A 的宽限期本该在 t+16 结束，实际 A 在 t+46 才决定
});
it("two speeches to the same listener: the listener decides when the later one lands", () => {});
it("an interrupted speaker releases the listener in that step; the unfinished words are never delivered", () => {});
it("a listener who is shoved decides at once", () => {});
it("the player's follow-through stops when the answer lands, not when it starts", () => {});
```

- [ ] **Step 2: 实现**。

### 阶段 4 验证

- [ ] 征得同意后运行 `pnpm build:tsc`、`pnpm test`。
- [ ] 向用户提出付费验证：`gh-space-hide` 全部三个用例。重点看：Anita 的招呼是否在 Vance 坐下后几秒内送到；是否还出现「店里还有人吗」「灯的事儿你还没答我呢」这种交叉；每个人在对方的话送达之前有没有做决定（记录里逐条对时刻）。

---

## 阶段 5：秒级时长与前提过时

### Task 14: 秒级时长档

**Files:**
- Modify: `src/engine/resolution/decisionsFastPaths.ts`（`DURATION_BINS` → `DURATION_BINS_SECONDS`；`leanedShorterMinutes` → `leanedShorterSeconds`）
- Modify: `src/engine/processes/unattendedProcesses.ts`（`dueAt` 计算用秒）
- Test: `src/engine/resolution/__tests__/decisionsFastPaths.test.ts`

**Interfaces:**
- Produces: `DURATION_BINS_SECONDS = [5, 10, 20, 30, ...原 43 档 × 60]`，共 47 档；Decisions 选项的 `description` 用人话（「5 秒」「1 分钟」「2 小时」）。

- [ ] **Step 1: 写测试**：`DURATION_BINS_SECONDS.length === 47`，前四档为 `[5,10,20,30]`；选「10 秒」的开始，`durationSeconds === 10`。
- [ ] **Step 2: 实现**。

### Task 15: 结算附上「开始以来涉及它的事件」

**Files:**
- Create: `src/engine/core/occurrenceHistory.ts`
- Modify: `src/engine/core/tickOrchestrator.ts`（每步把 occurrence 写入历史；清掉比最早的进行中动作还早的记录）
- Modify: `src/engine/core/tickEngine.ts`（`TickEnginePersistedState.history`，随引擎一起存取）
- Modify: `src/engine/resolution/contextBuilder.ts`（每个要结算的动作带 `sinceStarted`）
- Modify: `src/engine/rules/world/action-adjudication.md`（前提规则）
- Test: `src/engine/core/__tests__/occurrenceHistory.test.ts`、`src/engine/resolution/__tests__/contextBuilder*.test.ts`

**Interfaces:**
- Produces:

```ts
/** 这条 occurrence 是否涉及这个动作：参与者含其行动者或其命令点名的角色，或事实的 entityRefs
 *  含其命令点名的物品、地点；这个动作自己产生的不算。Task 16 用同一个判断。 */
export function touches(action: EngineAction, occurrence: Occurrence): boolean;
export class OccurrenceHistory {
  record(at: GameDateTime, occurrences: readonly Occurrence[]): void;
  /** 从 since 起（不含）满足 touches 的 occurrence，按时间先后，最多 limit 条（取最近的）。 */
  touching(action: EngineAction, since: GameDateTime, limit: number): Array<{ at: GameDateTime; occurrence: Occurrence }>;
  pruneBefore(at: GameDateTime): void;
  serialize(): unknown; static hydrate(raw: unknown): OccurrenceHistory;
}
```

  - 上下文中每个要结算的动作带 `sinceStarted: Array<{ at; facts: string[] }>`，取 `touching(action, action.startedAt, SINCE_STARTED_MAX_ROWS)`。
  - 规则文字（加在 `## Concurrent actions` 之后）：一条命令是照行动者上次所见写的；它的 `sinceStarted` 列出它开始以来世界发生的相关变化。结算时按世界现在的样子判。命令默认的前提已经不成立时，结果写这次尝试实际做成了什么，不把已经发生的部分再做一遍。

- [ ] **Step 1: 写测试**

```ts
it("touching lists what happened to the action's named people since it started, oldest first", () => {});
it("touching leaves out the action's own occurrences and anything before startedAt", () => {});
it("the settlement context carries sinceStarted for each settling action", () => {});
```

- [ ] **Step 2: 实现**。

### Task 16: 前提检查

**Files:**
- Create: `src/engine/resolution/premiseCheck.ts`
- Modify: `src/engine/resolution/decisionsInputs.ts`（谓词的最小输入）
- Modify: `src/engine/shared/fastPath.ts`（`DECISIONS_PREMISE`，`off | shadow | on`，默认 `on`）
- Modify: `vitest.setup.ts`（关闭 `DECISIONS_PREMISE`）
- Modify: `src/engine/core/tickOrchestrator.ts`（落盘之后执行，结果交给 `requestInterruption`）
- Modify: `.env.example`
- Test: `src/engine/resolution/__tests__/premiseCheck.test.ts`、集成测试

**Interfaces:**
- Consumes: Task 15 的 `touches`（候选的判断）和 `OccurrenceHistory.touching`（谓词里列出的事实）。
- Produces:

```ts
export const PREMISE_HOLDS_MIN = 0.5;
export interface PremiseCandidate { action: EngineAction; touching: Occurrence[] }
/** 这一步的 occurrence（不含 onset）涉及、且这一步没有结束的进行中动作。 */
export function premiseCandidates(active: readonly EngineAction[], stepOccurrences: readonly Occurrence[]): PremiseCandidate[];
/** 一次 Decisions 请求，每个候选一个谓词 `holds:<actionId>`。返回应当打断的动作及理由；请求失败返回 []。 */
export type DecidePremisesFn = (dgsm: DynamicGameStateManager, candidates: readonly PremiseCandidate[]) => Promise<Array<{ actionId: string; reason: string }>>;
export const decidePremises: DecidePremisesFn;
```

  - 谓词文字：`"<actor> is doing: <description> (since <startedAt>). Since then: <facts>. Can they still do it as described?"`。
  - `shadow`：只把「会打断哪些」追加到 `DECISIONS_SHADOW_LOG`，不打断。
  - `OrchestratorDeps.decidePremisesFn?: DecidePremisesFn` 作为测试注入点，并通过 `CreateTickEngineOptions` 传入。

- [ ] **Step 1: 写测试**

```ts
it("an action naming someone whose own action just ended is a candidate; an onset alone is not", () => {});
it("an action that ends this step is never a candidate", () => {});
it("a premise judged broken interrupts the action at this instant and wakes its actor", async () => {
  // 集成：A「把 B 从桌下拉出来」进行中；B 的「从桌下出来站直」在这一步结束；
  // 注入 decidePremisesFn 返回 A 的动作 → 下一步 A 的动作 interrupted，A 在这一刻决定
});
it("a failed Decisions request interrupts nothing", async () => {});
it("shadow mode logs and interrupts nothing", async () => {});
```

- [ ] **Step 2: 实现**。

### 阶段 5 验证

- [ ] 征得同意后运行 `pnpm test`；向用户提出付费验证 `gh-space-hide#1`，看 Dolores「把他从桌下拉出来」是否在 Vance 站直的那一刻被打断，之后的结果是否还和「他已经站着」矛盾；同时看 `DECISIONS_PREMISE` 带来的 Decisions 调用数。

---

## 阶段 6：文档

### Task 17: CLAUDE.md 与规则文档收尾

**Files:**
- Modify: `CLAUDE.md`（Runtime flow 图、「A command is judged the minute its actor decided it」、推迟唤醒、速度档、环境变量；删除所有「一个 tick = 一分钟」的说法）
- Modify: `src/engine/core/tickOrchestrator.ts` 文件头注释
- Modify: `src/engine/rules/session-protocol.md` 中写「minute」的段落

- [ ] **Step 1:** 改写 Runtime flow：一步 = 推进到下一个事件；列出事件来源；onset 与台词事件；`WakeSchedule`（等回答、听完再答、每分钟上限）；前提检查与 `DECISIONS_PREMISE`；节奏规则。
- [ ] **Step 2:** 征得同意后运行全量 `pnpm test` 和 `pnpm build:tsc`，作为整份计划的最终验证；结果报告给用户，等用户审阅后再合成一次提交。
