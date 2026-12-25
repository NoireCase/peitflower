# AGENTS · 花田手记维护约定

本文件面向后续维护者与自动化代理。项目为 **花田手记 · 星布谷地**（`peitflower`），独立于谷地工坊。先读 `DESIGN.md` 与 `README.md`，再用最小改动完成任务。

## 维护原则

- **类型与事实单源**：领域基础类型放在 `src/model.ts`，`Task` 由 `src/tasks.ts` 导出、`Report` 由 `src/inspection.ts` 导出；花名、阶段、模式、`quality`、默认规则和内置配方的静态事实只放在 `src/data.ts`。页面中不另造一套类型或配方常量。
- **纯函数优先**：`engine.ts` 和 `store.ts` 的转换函数不得修改入参，成功返回新对象，失败抛出中文 `Error`。只有 `load`/`save` 触碰 IndexedDB，其余逻辑可独立测试。
- **契约优先**：`model.ts`、`tasks.ts`、`placement.ts`、`inspection.ts` 的导出名、`Page`/`Props`、各页面命名导出和 `Bloom` 的签名属于模块契约，改名前先确认所有调用方与测试。页面只通过 `Props` 获取状态和回调，不自行重写持久化、规划或库存逻辑。
- **导入约定**：本地模块省略扩展名；`engine.ts` 只依赖 `./model`、`./data`、`./placement` 与内部函数。不要引入第二套状态管理、日期库、UI 框架或服务端请求。
- **中文产品**：界面文案、错误和日志用简短中文；技术标识符（类型名、字段名、事件 ID 前缀）保持英文。图标只用 `lucide-react` 线图标，不用 emoji；花色以 `Flower.hex` 为准。
- **TS 严格**：保持 `strict` 通过。避免 `any`、非空断言和无理由的类型转换；外部数据（JSON、文本、IndexedDB、Worker 消息）先验证再当类型使用。
- **依赖不重写**：不复制或改写已有依赖、全局 CSS 与 `Bloom`。组件私有样式必须带前缀并单独 `import`，避免覆盖全局基础样式。

## 改动范围与模块边界

| 位置 | 职责 | 不该做什么 |
| --- | --- | --- |
| `src/model.ts` | 领域基础类型，含 `Phase`/`Template`/`Policy`/`Formation`/`BoundaryMode`/`ExcludedFlower`/`PlanSummary`，扩展 `Field.policy`/`Field.boundary`/`Garden.targets`/`Garden.formation`/`Plan.phase`/`Plan.formation`/`Plan.excluded`/`Plan.isolatedCoords`/`Plan.summary`/`Mode`，旧 v1 兼容 | 不写运行逻辑、不导入其他模块 |
| `src/data.ts` | 花与配方目录、`stages`/`modes`/`FORMATIONS`、`quality`/`isTerminalFlower`/`speciesCategory`、`fresh`/`today`/`empty` | 不出现随机默认值；`fresh()` 深拷贝、空花田空库存、默认 `formation: 'optimal'`；旧 `yield`/`balance` 兼容隐藏 |
| `src/formations.ts` | 单花系二维多阵型纯函数求解（`optimal`/`rows`/`channels`/`checker`/`dense`、`evaluateSubGridLayout`、`placeIsolatedInSubGrid`） | 不访问 DOM/存储/网络；不改入参 |
| `src/tasks.ts` | `Task`、`buildTasks(g, groups = [])`、`policyFor`、`fieldCode`、`speciesOf`、`affinity`、`slot`、`neighbors`、`recipeKey` | 不访问 DOM/存储/网络；`slot` 只判田内与模板；`affinity` 硬禁配返回 `-Infinity` |
| `src/placement.ts` | `planGarden(g, phase)` 三案与 `p.phase`，`groups` 来自实际任务排布 | 不写存档；不改入参；结果须可经 `applyPlan` 执行 |
| `src/inspection.ts` | `Report`、`inspectGarden(g, plan?)`、`currentGroups(g)` | 不重复背包；按真实布局、任务目标与限制保守互斥；`field` 用 `Field.id` |
| `src/engine.ts` | `optimize(g, phase)`（转 `placement`）、`analyze`/`missing`/`available`/`applyPlan` | 不访问 DOM、存储、网络；不改布局与库存入参；不传 `phase` 仅为旧工具兼容 |
| `src/store.ts` | IndexedDB 读写、严格解析、增量事件、快照、确认、恢复、换园 | 不在解析失败时返回半成品；不改输入 `Save`；快照用 `currentGroups` |
| `src/ui.tsx` | `Page`/`Props`、自绘 `Bloom` SVG | 不导入页面模块、不承担规划或保存 |
| `src/main.tsx` | `Home`、独立引导、导航、Toast、保存队列、全局初始化规划（备份现状、恢复前备份命名、免预算）、每日增量优化（预算）、布局诊断与 Worker 调度 | 不在页面内另起 Worker 或绕过 `update`/`generate` |
| `src/Planner.tsx` | 花田规划页（地图优先、现状/推荐/差异三视图、可读调整清单、默认均衡繁育与目标组数、兼容隐藏旧模式、三角色五模板及自动、任务优先级、高级设置与布局检查） | 不自己执行方案；确认只走 `confirmPlan` + `update` |
| `src/More.tsx` | 「更多」页，收纳配方库、历史记录、规则配置、数据管理入口 | 不承担配方、历史或存档逻辑 |
| `src/Records.tsx` | `Stock`、`Daily` | 不手改库存对象；记录只走 `record`/`checkpoint` |
| `src/Library.tsx` | `Album`、`Recipes`、`History`、`Settings` | 不伪造历史；历史只读，恢复走 `restore` |
| `src/worker.ts` | 接收 `{garden, phase}` 并返回 `optimize(garden, phase)` 结果 | 不读写存档、不发网络请求 |

- **页面切换**只在 `main.tsx` 按 `Page` 进行；所有页面命名导出接收 `Props`。`generate(next)` 负责保存完整 `Save`、启动 Worker 并转到 `planner`，调用方不需要再 `update` 一次。
- **已核实的契约语义**以 `DESIGN.md` 为准：`ready` 仅表示完成首次引导，与勾选无关，生成方案、确认、`changed`、恢复都不改它；页面勾选只控制确认按钮，`confirmPlan` 调 `applyPlan` 执行时才校验步骤与布局，`parseSave` 只做结构校验；快照 `moves` 只统计当天已确认方案的 `move` 步骤；恢复前备份日期为 `YYYY-MM-DD 恢复前备份`（可加编号），恢复保留原日志且不新增恢复日志。改语义时同步文档、测试与界面，不要凭猜测补写规则。
- **新增契约以本文件与任务约定为准**：`Field.policy?: Policy`（`gap=0|1` 控制末列隔离）、`Garden.targets?: string[]`、`Plan.phase?: Phase`；`Mode` 默认 `balanced`（均衡繁育），可选 `gold`、`purple`、`target`、`rare`、`least`、`multi`；旧 `album` 解析后自动迁移为 `balanced`，与 `yield`/`balance` 一起兼容隐藏。`Garden.goalGroups?: number`（1–30，缺省 `DEFAULT_GOAL_GROUPS = 5`）控制每种未完成花争取的目标组数，`Task.goal` 为含现有组的目标总组数。`Save.planKey` 存 `gardenKey(garden)` 指纹，与当前花园不符的旧方案自动清理且 `confirmPlan` 拒绝确认。`buildTasks` 已过滤不可用配方并按 `priority` 降序，含未来与缺亲本项，仅 `target`/`multi` 局限选中后代；`balanced` 迭代反推未完成目标与前置亲本需求（前置上限 `2×goalGroups`），已有组计入供给，无下游缺口的已完成任务保持现有组；`invest` 为推荐亲本总株数，`spaces` 为含已有的推荐组数，`current` 为已有效组数；不同品种不混组。`policyFor` 合并用户默认偏好与字段设置，`fieldCode` 返回 `L1..L8`、`R1..R3` 或 `f.name`，`slot` 用绝对坐标只判田内与模板，`neighbors` 按 `distance`/`diagonal`，`recipeKey` 亲本无序稳定。偏好是软约束，不允许突破容量；`metrics.moves` 为 `move`+`remove` 次数，快照 `moves` 仍只统计当天已确认 `move` 步骤。
- **新增流程契约**：`engine.optimize(g, phase)` 显式转交 `placement.planGarden(g, phase)`；原不传 `phase` 接口仅为旧工具兼容。Worker 消息为 `{garden, phase}`；`planGarden` 固定推荐第一、繁育机会优先第二、最少调整第三，返回带 `p.phase` 且可 `applyPlan` 执行的方案，`groups` 来自实际任务排布。全局初始化规划先备份现状（历史沿用“恢复前备份”命名）并免预算，每日增量优化受预算约束。`inspection.currentGroups` 按现状真实布局、可用配方、任务目标与限制保守互斥计算当前组，用于快照和实际，不重复背包；`inspectGarden` 的 `issues.field` 用 `Field.id`、`pos` 用全局 `"x,y"` 或空串，`cells` 值为中文种类，典型田按坐标尺寸识别而非硬编码（左列 8 条 17×4，右列 23×11/23×19/23×5，主道 3 格不属于田）。
- **导入契约**：PF1 只接受背包各阶段绝对数量和可选空园尺寸，旧“已种”无坐标写法拒绝并给中文提示；旧典型 11 块 `x=1` 与 20 块新导入修正为 `x=1`/`x=21`。PF2 只创建区域与汇总背包，不产生方案、不自动种。导入保留原存档与原历史，禁止覆盖非空田；兼容 v1，不破坏旧日志。
- **主导航与页面分工**：主导航只保留今日、花田、背包、图鉴、更多；配方库、历史记录、规则配置、数据管理收纳到更多。界面使用「正在杂交」「等待开花」「缺少亲本」「重新规划花田」「今日种植建议」等玩家文案，技术术语留在高级设置。首次向导或花田规划建田；库存页批量粘贴正整数库存；每日页记录出售、赠送；配方页管理配方；设置页负责规则和整份存档 JSON 的全量导出、导入（一期功能，不推到二期）；规划页负责全局初始化规划、每日增量优化、布局诊断、勾选确认与任务诊断展示。不要在文档或界面中把这些入口写反。
- **数据规则**：内置配方全部是 `community`、`enabled` 可切换、`probability: null`；`unknown` 永不可用。`quality(id)` 返回 `gold`/`purple`/`blue`/`base`/`unknown` 仅作展示与软偏好；亲本实际只计 `plant` 且 `g.rules.eligible` 含 `plant`。不要新增“已官方验证”“实测保证出花”或精确概率文案；社区规则不声称实测或保证，需浇水、八邻域、概率和共享亲本/生花位机制未知，保留 BWIKI 来源与 CC BY-SA 4.0 许可。

## 测试与验证

- README 中的 `npm test`、`npm run typecheck`、`npm run build` 是交付门槛；未实际运行的命令不得写成“已通过”。
- 新逻辑优先补纯函数测试：`analyze` 的排他空位与阶段资格，`missing` 的 `a === b` 双份需求，`applyPlan` 的顺序/预算/锁定/结果一致，`optimize(g, phase)` 三案顺序、`p.phase` 与可执行性（旧不传 `phase` 兼容），`planGarden` 的 `groups` 来自实际任务排布，`buildTasks` 过滤/排序/未来任务/缺亲本/target 与 multi 局限/不同 species 不混组，`policyFor`/`fieldCode`/`speciesOf`/`affinity`/`slot`/`neighbors`/`recipeKey`，`inspectGarden` 的指标、`issues`、`cells` 与典型田识别，`currentGroups` 按真实布局与限制保守互斥且不重复背包，`quality` 五档，`record` 的负库存与重复 ID，`confirmPlan` 的清空与快照，`restore` 的备份日期与日志不变，`parseText` 的批量正整数文本校验，`parseSave` 的结构校验（版本、坐标、非重叠田、布局与方案结构、旧 v1 可选新字段兼容），以及 `ready` 在生成、确认、`changed`、恢复后保持不变、快照 `moves` 仅统计当天已确认方案 `move` 步骤。测试必须同步覆盖设置页 JSON 全量导出导入的往返，以及 PF1/PF2 导入回归（旧“已种”无坐标拒绝提示、旧典型 11 块 `x=1`/20 块修正为 `x=1` 与 `x=21`、PF2 只建区域和汇总背包不产生方案不自动种、非空田拒绝覆盖且保留原存档与历史）。
- 任何失败修复都要留下能复现原问题的断言；测试不访问网络、不使用真实用户存档、不依赖当前日期（必要时注入或固定日期）。
- 至少保留一个从空白到示例闭环的测试：2×2 花田 + 红、黄向日葵花株 → 可确认计划 → 扣库存、留有潜在炽橙向日葵、生成今日快照。
- 手工测试（如何测试）：在典型田或自建田核对布局诊断的指标/问题/格子与主道 3 格不计入；运行全局初始化规划确认先备份现状（恢复前备份命名）且免预算，运行每日增量优化确认受预算限制，三案可勾选确认；切换七模式、目标、三角色、五模板及自动与 `gap=0/1`，确认任务优先级、缺亲本项与偏好不突破容量；回归分享码导入与旧历史恢复。只写实际执行结果，未运行的测试不得写“已通过”。

## 安全与边界

- 所有存档、文本输入和导入内容都视为不可信输入：严格验证、限制范围、错误信息用中文且不回显无关数据；不允许“先覆盖当前存档再报错”。导入保留原存档与原历史，禁止覆盖非空田；旧“已种”无坐标拒绝提示；PF2 不产生方案、不自动种；兼容 v1 且不破坏历史。
- 不联网、不加遥测、不引入付费 API、不自动操作游戏客户端；数据只来自本地用户输入。
- 恢复历史与全局初始化规划等破坏性操作必须先保留带“恢复前备份”日期的独立历史条目，并保留原日志、不新增恢复日志；初始化规划免预算，每日增量优化受预算约束，不要宣称有自动回退。清空或覆盖当前存档前给明确确认或撤销路径。
- 不编造与谷地工坊的兼容格式，不声称官方确认；社区规则不可声称实测或保证，需浇水、八邻域、概率和共享亲本/生花位机制未知；涉及配方来源时保留 BWIKI 署名、来源与 CC BY-SA 4.0 许可链接。未经核实不要把社区配方升级为 `verified`。
