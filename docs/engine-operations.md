# Engine 操作总览

engine 处理的「操作」分四层，彼此不共享枚举：**演员发出的命令**（只有一种）、**触发一次 Engine 会话的原因**、**Engine 提交的 world operation**（18 个 kind）、**Applier 真正落地的 StateChange**（25 个 kind，其中 7 个只有代码能发）。

全局原则：**没有动作类型枚举**。所有开放式行为共用一个命令形状、一份规则文档（`src/engine/rules/world-action-resolution.md`）和一套 WorldDelta schema。

> 本文档只是操作性参考，不会被注入任何 prompt——`src/` 下没有任何代码 `import`/读取本文件。真正喂给模型的规则文档全部在 `src/engine/rules/**`，且全部是英文；两边如果读起来不一致，以那边的英文规则为准。

---

## 1. 输入侧：唯一的命令 `act`

演员（`RoleSimAgent`）只有 `act` 会产生进入 engine 的命令。`continue` 只是让在飞的动作继续跑，`writeMemory` 完全不进 engine。

**`ActToolArgs`**（`src/roleSim/tools/schemas.ts:28`，`src/engine/actions/types.ts:52`）

| 字段 | 必填 | 说明 |
|---|---|---|
| `description` | ✓ | 一两句第一人称的意图描述——只写「我尝试做什么、怎么做」，不写结果 |
| `objectRefs[]` | ✓ | `{id, role?}`。`role` ∈ `target` / `tool` / `destination` / `recipient`。**不带 `kind`**：id 本身说明它是人、物还是地方，边界自己推导 |
| `proposedDurationSeconds` | ✓ | 演员自己估计的秒数（5 秒到 7 天），仅供参考；权威时长由 Engine 定。玩家没填、`say` 命令都不带 |
| `skillId` | | 枚举自 `SKILL_CATALOG`（17 个能力域）。不填是一个真实选择：不填 = 不吃训练加成 |
| `language` | | 仅当 `skillId === "Languages"` 时有意义 |
| `utterance` | | 逐字说出的话；沉默时省略 |

**信任边界**（`commandValidator.ts` → `commandBuilder.ts`）只做形状与存在性检查，拒绝码共 6 个：

`invalid_description` · `invalid_object_refs` · `unknown_ref` · `invalid_duration` · `invalid_skill` · `invalid_utterance`

边界只问「这个 id 是不是指向真实存在的东西」。**可达性、可行性、技能是否合适、有没有人抵抗，全部是 Engine 在完整上下文里的判断**，不在边界上做。陌生人以每 tick 别名（`stranger_a`）出现，边界在交给 Engine 前换回真实 id。

通过后包装成 `ActionCommand`（`types.ts:84`），加上模型永远无权书写的可信封套 `TrustedActionEnvelope`：`commandId` / `actorId` / `issuedAt` / `issuedSceneId` / `replacesActionId`。

---

## 2. 触发侧：什么时候开一次 Engine 会话

`tickOrchestrator.tick()` 收集触发器（`ResolutionTriggerReason`，`resolution/types.ts:145`）：

| reason | 何时产生 |
|---|---|
| `new_action` | 本 tick 收到了新命令 |
| `duration_reached` | 动作跑满了 `resolvedDurationSeconds`，或移动腿已到达 |
| `replacement` | 新命令带 `replacesActionId`，且旧动作仍 active/queued。worklist 把旧动作列进 `ending` 和 `replaced`：它在本分钟被截断，Engine 只结算已做到的部分，代码按时长未满记为 interrupted |
| `interrupted` | 路线被堵、演员死亡等挂起的中断 |

**无触发 = 0 次模型调用**，这一 tick 只跑确定性部分。会话失败时，drain 掉的命令会退回 inbox、中断重新挂起——「这一 tick 什么也没发生」必须是真的，而不是「悄悄吃掉了两条命令」。

一次 tick 的顺序（`tickOrchestrator.ts:133`）：

1. drain 命令 inbox（时钟还停在角色决定的那一分钟；死亡演员的命令直接 failed）
2. 有新命令就开 **start 判定会话**（只有 starts 阶段），在这一分钟的世界上定时钟、门槛、路线；通过即提交为 active，`startedAt` 就是这一分钟；路线接不上或司机不在车里 → 当场 failed
3. 时钟推进 1 分钟
4. 移动 runtime 推进（刚开始的路在这里走第一步；堵住→中断，到达→到期）；在飞动作 `progressMinutes += 1`
5. 收集结算触发器：到期、被替换（到期的永远不算被替换）、中断
6. `rollDueChecks`，然后开 **结算会话**（endings → characterChanges → itemChanges → sceneChanges → occurrences）；无触发 = 不调用
7. anchor 子系统 + 脚本事件
8. 天气判断（同前）
9. 单次 Applier flush
10. 提交结算会话的生命周期转换，发 `TickReport`

### 2.1 天气 engine：第二个会话，另一个触发源

天气子系统只跑状态机和数值。区域的天气类型或强度一变（子系统每 120 分钟一次的转换、初始化、脚本 `weather.set`），它在 buffer 里放一条内部 `weather.transition` 信号；orchestrator 在脚本事件之后消费它，再调用 `engine/weather/weatherEngine.ts`。输入是该区域所有户外地点的 prose、候选通道（两端都在户外，id 形如 `weather:<a>|<b>`）和新天气，输出「关哪些通道、哪些地点挂什么条件」。代码做记账：模型给完整集合，和 `WeatherRegionState.judgedBlockIds` 做差，多出的设、少掉的撤；条件按 `featureId: "weather"` 整体替换，技能减值由代码按类型和强度挂上。晴天同样调模型：晴天不封路，但它仍然改变户外地点的样子（光线、影子、干燥的地面、传得远的声音），上一次的天气条件是被替换而不是被删掉。失败（模型报错或一轮修补后仍不合法）只打警告，封锁和条件保持上次的；唯一例外是晴天——晴天判定失败时仍然套用空判定，否则暴风雪的封路和条件会活得比暴风雪还久。

---

## 3. Engine 会话内可用的工具

**确定性代码工具只剩一个**（`registerDefaults.ts:createDefaultCodeToolRegistry`）：

| 工具 | 文件 | 为什么留 |
|---|---|---|
| `damageRoll` | `engine/tools/diceTools.ts` | 掷骰绝不能归模型 |

原先还有三个，已删除——**一次工具调用要花掉一整轮、即一次约 60k 上下文的往返**，所以工具只有在回答「请求里说不出来的东西」时才值这个价：

- `pathfinding` / `movementCost`：World Graph 段本来就渲染了每个顶层地点的出边和每条路的步行分钟，两者都是在替模型搜索它已经拿着的数据；而且都改变不了结果——演员陈述的路线是唯一路线，某一跳存不存在由代码（`placesAdjacent`）裁决。实测一次 10-tick 跑里它们占了 14 次工具调用中的 11 次、约全程 prompt 预算的三分之一，只为逐跳核对一条路线。
- `inventoryValidation`：改成把答案直接放进请求——命令点名了谁、或点名了谁手里的东西，`contextBuilder` 就把那个人的口袋一并注入 Items 段。几百 token，而且在问题被提出之前就答完了。
- `opposedRoll`：定义了但从未注册，也没有任何代码调用。对抗掷骰的真实路径是 Engine 在 `starting` 里声明 `opposedBy`，`skillRollService` 到期时掷两边。已连同上面三个一起删除。

**两个功能、六个提交工具，一个阶段一个请求**：start 判定一个阶段、结算五个阶段，各自一次会话、各自一份完整世界上下文、各自 12 次调用预算、各自回退。`sessionKindOf` 只看触发器判断该开哪个会话：worklist 里有 `new_action` 就是 start 判定（阶段列表 `["starts"]`），否则是结算（阶段列表 `["endings", "characterChanges", "itemChanges", "sceneChanges", "occurrences"]`）——两者由 `SESSION_PHASES`（`worldResolutionStageSchemas.ts`）分别给出，从不在同一个上下文里混着问。每个阶段仍然是独立的一次请求，只带该阶段自己的一个 strict 提交工具：`submit_starts`、`submit_endings`、`submit_character_changes`、`submit_item_changes`、`submit_scene_changes`、`submit_occurrences`。`damageRoll` 只出现在 endings 阶段的请求里，其余阶段看不到它。

一个阶段的数组一落地就校验（`worldResolutionStageValidator.ts`）；通过后作为**只读**事实注入同一会话里后面每个阶段的 prompt——模型看得到这个会话里更早阶段已经定下的事实，但不能改写它们（start 判定只有一个阶段，没有"更早阶段"）。被拒的阶段用同一个工具再提交，单个阶段最多尝试 `MAX_PHASE_ATTEMPTS = 3` 次；没有 patch 工具，也不能借这次提交去修正已经通过的更早阶段。纠正的内容分两种：`starts` 和 `occurrences` 的行有天然主键（前者按 actionId，后者按引用的 action 加 speech 标志），代码会保留上一次提交里单独看合法的行，在拒绝消息里列出"已保留"与"仍欠"的清单，只要模型补齐欠的部分，合并后对整个数组重新校验（`MERGE_PHASES`、`retainedRows`、`mergeRows`）；结算会话里其余四个阶段（`endings`、`characterChanges`、`itemChanges`、`sceneChanges`，按下标寻址）仍然要求重发**完整**数组。这么改的原因是实测里模型把"重发完整数组"执行成了越纠越少——六条 start 缩成两条、四条 occurrence 缩成两条占位文本。

一个会话的所有阶段都通过之后，这个会话拼好的结果仍然要过一次全局校验——`validateRawResolution` 再 `finalizeResolution`——这一步只跑一次，跑之前没有任何阶段直接改动过 `DynamicGameState`，只有全局校验通过的完整结果才会送进 Applier。全局校验失败会回退到这个会话里最早该为这个错误负责的那个阶段（错误种类到阶段的映射见设计文档的 Error Ownership 表），丢弃它和它之后所有已通过的阶段，把全局错误折进被回退阶段的 prompt 里从那里重新往前跑；每个会话最多回退一次（`MAX_GLOBAL_REWINDS = 1`），回退后仍不合法就是这个会话不应用任何结果。start 判定和结算各自独立地拥有一个硬上限 `MAX_PROVIDER_CALLS = 12` 次模型调用——每个阶段的重试、strict-schema 兜底重试、回退后的重新执行全部算在各自会话的预算里；预算耗尽同样是那个会话不应用任何结果，而不牵连另一个会话。start 判定被拒时命令退回 inbox、下一分钟重新开始判定；结算被拒时到期/被替换/被中断的动作留在原状，下一分钟作为触发器重新被问一次。

两个会话从不共享请求或上下文，因此也不再需要跨会话的一致性检查：旧的单会话设计里要靠 `vehicleBoardingGaps`、`passVersusUnblockConflicts` 这类检查防止"车上没人却在开车"之类的矛盾；现在上车是独立的一个动作，落地为把角色 `position` 改成车厢内部场景的一条 world change，"开车"是随后另一条命令，`movement.vehicleId` 只在司机此刻已经站在 `interiorSceneId` 里才成立——`initMovementRuntime` 在 start 判定时直接检查这一点，司机不在车厢里就让这次 start 当场 failed（`notAboard`），不必再靠跨会话对账来发现矛盾。

拆成六个小 schema 延续的是同一个约束：旧的两工具方案里 `submit_actions` 是 `strict: true`（6 个 optional、零 `anyOf`），`submit_effects` 不是——三个 operation union 合计 19 个 `anyOf` 分支，语法编译器直接拒绝，模型会把 `starting` 写成一段把数组重新包了一层的 JSON 字符串。六个阶段各自的 schema 都足够小，全部能保持 `strict: true`。唯一的例外窄口：只有当供应商明确是因为语法/schema 编译拒绝了请求时（不是网络错误、不是限流、不是模型输出畸形、也不是校验失败），才对**那一个阶段**用一份内容相同、只是 `strict: false` 的工具重试恰好一次，并打一条警告；这次降级按 `(provider, model, schema fingerprint)` 记在进程内存里，同一进程里同样的组合不会再重复付这个代价。`scripts/probe-strict-schema.ts` 仍然是用几个被拒请求的代价重新测出这些上限的工具；改动任何一个阶段的 schema 之前先跑它。

---

## 4. 提交内容的四块（一次会话的各阶段拼成一份 resolution 之后）

### 4.1 `starting[]` —— 本 tick 开始的动作（`RawActionStart`）

| 字段 | 说明 |
|---|---|
| `resolvedDurationSeconds` | 权威时长（秒，5 秒到 7 天；say 写 null）；演员的估计只是建议 |
| `timingReason` | 为什么是这个时长 |
| `check` | `{requiredLevel: regular\|hard\|extreme, basis}` —— **在任何骰子存在之前**定下的难度，写一次即不可改 |
| `opposedBy[]` | `{characterId, skillId}`，主动抵抗；两边由代码掷骰比等级，平手防守方赢 |
| `movement` | `{route: string[], vehicleId?, passBlockedConnectionId?}` —— **演员自己说出的**路线，逐段拓扑相邻。Engine 从不替他补一段没说过的腿。`passBlockedConnectionId` 是“这个人能通过、但障碍还在”的一次性放行：值必须是 `exitsFromHere` 中那条被封通道的精确 id，只在匹配边消费，后续边照常检查；它不能与尚未掷骰的 `check` 同时出现。障碍被清除则用 `connectionBlock {blocked:false}`。 |

### 4.2 `ending[]` —— 本 tick 结束的动作（`RawActionEnd`）

| 字段 | 说明 |
|---|---|
| `outcome` | `success` / `partial` / `failure` / `blocked`。**只有在动作没有 check 时必填**；有 check 时成败已由掷骰决定，此字段会被拒绝 |
| `reason` | 客观发生了什么 |
| `occurrence` | 必带，就地内联（不跨数组引用），source 即本动作 |
| `resolvedDurationSeconds` / `timingReason` | 事后修订的时长估计 |

> 既不在 `starting` 也不在 `ending` 里的动作＝仍在继续。沉默已经表示「继续跑」。

### 4.3 三类 world change

每条是 `{sourceActionId, causalBasis, operation}` + 域 id。`causalBasis` 会被审计：validator 拒绝无法因果追溯到输入的 delta。

### 4.4 `occurrences[]`

`{locationId?, facts[{type, content, entityRefs}], participants[{characterId, role: actor|target|directly_affected}], perceivers[{characterId, clarity: full|limited|trace}], signals[{factIndexes?, channel, originLocationId?, intensity?}]}`

`channel` ∈ `visual` / `sound` / `smell` / `touch` / `direct`。Engine 只列出「谁在感官上够得着」，**每个人实际感知到什么是 Renderer 的事**。fact 的 `entityRefs` 用 engine 词汇，可以引用 connection（演员不能引用它，渲染时不打标签）。

---

## 5. WorldDelta operation 全表（19 个 kind）

来源：`worldDeltaSchema.ts` 的 `CHARACTER_OPS` / `SCENE_OPS` / `ITEM_OPS`。**同一张表既渲染给模型看（`renderOps`），又生成 validator 的接受集合（`opKinds`），还生成提供方强制的 `anyOf` 语法（`opSchema`），所以三者不可能对不上。** 两个引擎工具都是 `strict: true`，schema 保持在 Anthropic strict 子集内（每个对象 `additionalProperties: false`，不用 `minimum`/`maximum`/`maxItems`）；数值上下界写在描述里并由 validator 执行。

### character（7）

| kind | 字段 |
|---|---|
| `hp` `fatigue` | `delta: number, reason: string` —— 没有 `san`：SAN 只经 occurrence 的 `sanityChecks` 由代码掷骰写入 |
| `position` | `position: {type: "scene", sceneId}` —— 只用于"不是走过去"的位移：上下载具（进出其内部场景），或动作后果造成的无路线位移（翻窗跳到院子、昏迷被抬走、被拖走、摔穿地板）。凡是走、跑、潜行、骑车到另一个地方，一律用动作上的 `movement.route`，由代码按拓扑和路程推进；实测一晚上三次角色被这条操作"送"过没进过的房间、绕过没看见的人。路是走出来的，直接放到路上会缺沿路分数，曾让下一次规划算出 NaN 炸掉整个 tick |
| `spot` | `spot: string` —— 在这个地方的哪儿，一句短语；`""` 清空（换地点时代码自动清） |
| `addCondition` | `condition: {id, description}` |
| `removeCondition` | `conditionId: string` |

### scene（8）

| kind | 字段 |
|---|---|
| `addCondition` | `condition: {description, featureId?}`（`mechanicalEffect` 是技能减值映射，strict 语法表达不了，也从不由引擎写，只有 sun/stamina 子系统在代码里设） |
| `removeCondition` | `predicate: {id?, featureId?}` —— 至少给一个；`featureId` 删掉该 feature 拥有的全部条件 |
| `setDescription` | `description: string` —— **整段替换**；保留所有仍然为真的 `[reference-id]` 引用，删掉已不在场之物的引用 |
| `connectionBlock` | `connectionId, blocked: boolean, reason` |
| `connectionDiscovered` | `connectionId, characterIds: string[]` —— 这些人发现了暗道；列出所有能看到的人。只对 hidden 的连接有效 |
| `connectionHidden` | `connectionId, hidden: boolean`（`false` 是揭示） |
| `environmentContribute` | `quantity: temperature\|illumination\|oxygen\|noise, value: number` |
| `environmentHazard` | `add?: string[], remove?: string[]` |

### item（4）

| kind | 字段 |
|---|---|
| `create` | `name, location(<"scene:<placeId>"\|characterId>), description?, id?`（非拉丁名必须自带 id） |
| `move` | `from, to`（同一套持有者语法）。**若原地点的 prose 引用了这件物品，同一次提交必须一并改写该 scene 的 `setDescription`** |
| `destroy` | 无字段。同上的 prose 改写要求 |
| `set` | `description`（整段替换）· `appendDescription`（追加一句，损伤就是这么记的）· `hidden`（`false` 是揭示）· `isLightSource` · `lightLevel` |

**为什么 item 是 create/move/destroy + set 这么分**：东西「在哪」和「还在不在」是结构性的——perception 列的是 `scene.items` 和背包里的 id，引用边界正好只认这些 id；只写在散文里的「已被摧毁」会继续可见、可引用、可操作。而东西「什么样」是散文加两个照明数字，`set` 全包了。它取代了旧的 `modify` 和 `damage`：damage 从来只是往描述后面追加一句，而且没法把它刚砸碎的那盏灯灭掉——`sun.ts` 会继续按亮着算。

---

## 6. Applier 落地的 StateChange 全表

`src/engine/core/types.ts:127`。是上表的超集：子系统和移动 runtime 也发这些。

**由 WorldDelta 映射而来**：`character.hp` `character.san` `character.fatigue` `character.addCondition` `character.removeCondition` `character.position` `character.spot` · `scene.addCondition` `scene.removeCondition` `scene.setDescription` `connection.setBlock` `connection.setHidden` `environment.contribute` `environment.hazard` · `item.create` `item.move` `item.destroy` `item.set`

`connection.setBlock` 是一条边一个标志：天气 engine、脚本事件、WAE 三个来源各写各的，最后写的人说了算，任何一个都可以清掉别人设的。没有投票表、没有引用计数。

**只有代码能发（LLM 无对应 operation）**：

| kind | 谁发 / 做什么 |
|---|---|
| `feature.setState` / `feature.removeState` | 子系统持久化自己的状态 |
| `event.emit` | 子系统发 `FeatureEvent` |
| `environment.cap` | 只支持 `illumination`：给照明设上限 |
| `vehicle.position` | 移动整辆载具；乘客位置是载具的内部场景，骑乘期间不变 |
| `memory.event` / `memory.witness` | Applier 里是 no-op，由 `NpcActionController.routeStateChangeMemories` 消费 |

---

## 7. 完全确定性、不经 LLM 的部分

**注册的子系统**（`registerDefaults.ts:createDefaultSubsystemRegistry`，anchor 按 priority 升序跑）：

`weather`（只管状态机与数值贡献；封锁和条件由天气 engine 写） · `sun` · `stamina` · `itemDamage` · `characterConditionExpiry` · `sceneConditionExpiry`

> `subsystem/movement.ts` **不是**注册的子系统，它是纯路线库（`planMovementRoute` / `interpolateMovementPosition`），被 `actions/movementRuntime.ts` 调用。

**其余确定性逻辑**：

- 移动推进 `actions/movementRuntime.ts`（每 tick 沿路线插值，堵住→中断，到达→到期）
- 技能掷骰 `actions/skillRollService.ts` + `actions/adjudication/`：`SKILL_SUCCESS_LEVELS` = critical / extreme / hard / regular / failure / fumble，永不重掷（重试和快照还原都复用同一条 `checkOutcome`）
- 动作生命周期 `EngineActionStatus`：`queued` → `active` → `completed` / `failed` / `interrupted` / `cancelled`。状态转换由代码从时钟推导：有结果块＝结束（时长跑满是 completed，被截断是 interrupted），沉默＝保持 active
- 脚本事件 `core/scriptedEventRunner.ts`
- 时钟 `state/gameClock.ts`（单一 ISO 8601 `gameDateTime` 字段）

---

## 8. 明确「不存在」的操作

这些是被删掉、且不应重新引入的：

| 不存在的东西 | 原因 |
|---|---|
| character `relationship` operation | Engine 只报告发生了什么，别人怎么看是各自用 `writeMemory` 写的。它曾经存在：被要求记录「Nancy 对 Philip 起了戒心」时，applier 把**同一个分数和同一句话**也写到了 Philip 那一行，凭空捏造了他对她的看法 |
| item `modify` / `damage` | 并入 `set`（见 §5） |
| connection 作为可引用实体 | 通道只是拓扑记账。散文引用通道**通向的地方**（`[SCN_*]`）；真正作为物件存在的门（可锁、可破）应当作为 item 编写 |
| 动作类型枚举 / 每类动作的 prompt | 一份规则文档管所有事 |
| 中央调度器 / 每日计划生成 | 管线就是 `perception → NPC agent → trust boundary → command inbox → engine` |
| recall 工具 | 记忆整块注入 prompt；不在 prompt 里的记忆对该角色就不存在 |
| 渲染失败时的上帝视角兜底 | renderer 失败就返回 null |
