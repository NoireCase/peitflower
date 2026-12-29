# AGENTS · 花田手记维护约定

本文件面向后续维护者与自动化代理。项目为 **花田手记 · 星布谷地**（`peitflower`），独立于谷地工坊。先读 `DESIGN.md` 与 `README.md`，再用最小改动完成任务。

## 产品定位

Petitflower 是帮助玩家减少操作成本和思考成本的花田管理辅助工具。

1. 优先推进金花繁育及未解锁图鉴收集。
2. 最大化有效繁育机会。
3. 在不破坏繁育体系与必要生花位、隔离规则的前提下，尽可能利用所有剩余土地。
4. 最大化普通花每日采集产量，并在相同总量下动态均衡各品种、各花色的日产量（Water-filling，不设固定日产目标或上限）。
5. 尽量减少玩家每日铲花、移动和重新种植的操作成本。

## 已确认的游戏机制与用户决策

- 每株成熟花每天固定可以采集 1 朵，采集后植株保留。
- 采集本身不影响正常繁育；普通花（仅 `quality(id) === 'base'`）可持续采集且无采摘退化。
- 高级花（`quality(id)` 为 `blue`/`purple`/`gold`）存在累计采摘退化风险，金花也可用于特殊染色；花朵品质必须严格依据 `src/data.ts` 的 `quality(id)` 判断，禁止仅按花名文字推断。
- 普通染色需要 30 朵同品种同颜色的花；采集物无需要考虑的背包容量限制。
- 不设置固定日产量或生产上限，不引入需要用户维护的生产目标、档位或开关；不记录、不计算、不要求维护每株花的采摘次数或剩余寿命。
- 图鉴毕业不代表失去生产价值；剩余安全空间按「有效繁育 → 金花育苗 → 普通成熟花动态均衡生产 → 高级成熟花与花苞」顺序动态利用。
- 同一株花同时具备繁育与生产价值时只统计一次日产量；花苞不计入当前日产量，且需在模拟成熟后仍不引入非预期杂交。
- 日常从现有布局出发。先保证方案合法、可执行、库存守恒，依次推进金花直接与前置路线、未解锁图鉴和配方覆盖、有效繁育与亲本利用、金花育苗、普通花产量与动态均衡。收益相当时选扰动小的方案，不为微小均衡差或单纯换位大搬家。
- 取消玩家每日操作数量上限。旧 `budget` 仅保留存档兼容，新增、移动、回收分别统计，允许有真实收益的整批调整。保留搜索收敛保护、田块用途、锁定、配方数和生花位等约束。
- 金花花苞即使没有下游配方也优先育苗。先用育苗田与安全空位，再让冗余普通生产株回库。保护有效组、关键亲本、等待组、必要生花位、金花路线、未解锁图鉴、用户保护和完整两列隔离。无合规位置时留库并显示原因。
- 保留正常入口「全园重排」。预览无需弹窗。最终执行须二次确认，说明新增、移动、回收数、布局变化及自动完整备份。取消不写入，确认时同一事务先保存原存档再写新存档，任何失败不得覆盖。保留历史快照，可在设置中导出上次重排前完整 JSON。日常无需额外确认。
- 启动、设置及向导导入均清除无指纹或过期方案，保留合法花园、日志和历史。执行再核对指纹。确认组顺序参与缓存判断，回放仍受现行硬约束。当前与等待组的生花位合并校验整田隔离。
- 当前库存不具备直接合成金花的成熟亲本时，0 条金花直接目标属于正常情况。
- **分区混种规则**：系统默认判定为单品种的普通繁育田（`field.policy === undefined` 且未锁定、非储备/育苗田、可用宽度足够）允许不同品种分区混种。不同品种须按左右列连续分区，相邻不同品种区域之间必须保留至少**两列贯穿整田高度的完整空地**（两列隔离带禁止种花、补种花苞或分配为繁育组必要生花位）；同品种不同花色沿用原有配方隔离规则。用户主动设置的禁止混种（`field.policy.mix === false`）、锁定格/锁定田、专用田（`allowed`/`purposeLocked`）及储备/育苗田继续严格保护；仅在分区混种产生真实综合净收益时采用。

## 产品设计原则

- 算法可以复杂，用户操作必须简单。
- 默认只展示推荐结果和需要执行的操作。
- 不要求用户理解算法才能使用。
- 详细统计、规划依据、产量分析默认折叠。
- 能够自动推导的信息不要求用户填写。
- 能够自动决策的问题不额外要求用户选择。
- 新增功能不能增加日常维护负担。
- 低频设置放入高级设置，仅在需要用户采取行动时主动提示。
- 新增功能前评估是否减少操作或思考成本，增加日常负担时优先重新设计。

## 维护原则

- **类型与事实单源**：领域基础类型放在 `src/model.ts`，`Task` 由 `src/tasks.ts` 导出、`Report` 由 `src/inspection.ts` 导出；花名、阶段、模式、`quality`、默认规则和内置配方的静态事实只放在 `src/data.ts`。页面中不另造一套类型或配方常量。
- **纯函数优先**：`engine.ts` 和 `store.ts` 的转换函数不得修改入参，成功返回新对象，失败抛出中文 `Error`。只有 `load`/`save` 触碰 IndexedDB，其余逻辑可独立测试。
- **契约优先**：`model.ts`、`tasks.ts`、`placement.ts`、`inspection.ts` 的导出名、`Page`/`Props`、各页面命名导出和 `Bloom` 的签名属于模块契约，改名前先确认所有调用方与测试。页面只通过 `Props` 获取状态和回调，不自行重写持久化、规划或库存逻辑。
- **导入约定**：本地模块省略扩展名；`engine.ts` 只依赖 `./model`、`./data`、`./placement`、`./tasks`、`./zones`、`./group-rules` 与内部函数；`production.ts` 只依赖 `./model`、`./data`、`./tasks`、`./zones`、`./inspection`、`./group-rules`、`./breeding`（不依赖 `./engine`）；`placement.ts` 可依赖 `./production`。不要引入第二套状态管理、日期库、UI 框架或服务端请求。
- **中文产品**：界面文案、错误和日志用简短中文；技术标识符（类型名、字段名、事件 ID 前缀）保持英文。图标只用 `lucide-react` 线图标，不用 emoji；花色以 `Flower.hex` 为准。
- **中文提交与发布**：所有 Git 提交信息（commit message，可保留 `feat:`/`fix:`/`docs:`/`chore:`/`release:` 前缀但描述主体必须用中文）、标签注释（tag）与 GitHub Release 标题及发行说明一律使用中文。
- **TS 严格**：保持 `strict` 通过。避免 `any`、非空断言和无理由的类型转换；外部数据（JSON、文本、IndexedDB、Worker 消息）先验证再当类型使用。
- **依赖不重写**：不复制或改写已有依赖、全局 CSS 与 `Bloom`。组件私有样式必须带前缀并单独 `import`，避免覆盖全局基础样式。

## 改动范围与模块边界

| 位置 | 职责 | 不该做什么 |
| --- | --- | --- |
| `src/model.ts` | 领域基础类型，含 `Phase`/`Template`/`Policy`/`Formation`/`BoundaryMode`/`ExcludedFlower`/`PlanSummary`，扩展 `Field.policy`/`Field.boundary`/`Garden.targets`/`Garden.formation`/`Plan.phase`/`Plan.formation`/`Plan.excluded`/`Plan.isolatedCoords`/`Plan.summary`/`Mode`，旧 v1 兼容 | 不写运行逻辑、不导入其他模块 |
| `src/data.ts` | 花与配方目录、`stages`/`modes`/`FORMATIONS`、`quality`/`isTerminalFlower`/`speciesCategory`、`fresh`/`today`/`empty` | 不出现随机默认值；`fresh()` 深拷贝、空花田空库存、默认 `formation: 'optimal'`；旧 `yield`/`balance` 兼容隐藏 |
| `src/formations.ts` | 单花系二维多阵型纯函数求解（`optimal`/`rows`/`channels`/`checker`/`dense`、`evaluateSubGridLayout`、`placeIsolatedInSubGrid`） | 不访问 DOM/存储/网络；不改入参 |
| `src/tasks.ts` | `Task`、`buildTasks(g, groups = [])`、`policyFor`、`fieldCode`、`speciesOf`、`affinity`、`slot`、`neighbors`、`recipeKey` | 不访问 DOM/存储/网络；`slot` 只判田内与模板；`affinity` 硬禁配返回 `-Infinity` |
| `src/group-rules.ts` | 跨田组三格归属解析与共享组硬约束（`resolveGroupContexts`、`checkGroupHard`、`groupRequiresStrictRows`、`groupIsIsolated`、`isBreedingField`），供 `inspection.ts`/`engine.ts`/`placement.ts` 共用 | 不访问 DOM/存储/网络；不修改入参；只负责组几何/阶段/模板/生花位/spawn/隔离等共享硬约束，配方、`maxTasks`、混种等状态性检查由调用方完成 |
| `src/production.ts` | 生产填充与动态剩余土地利用纯函数模块（`isOrdinaryFlower`、`isAdvancedFlower`、`waterFillPlan`、`summarizeProduction`、`fillProductionLayout`） | 不访问 DOM/存储/网络/`engine`；不改入参；不破坏或虚增繁育组、不抢占必要生花位、不引入非预期杂交（含花苞成熟后检查） |
| `src/zones.ts` | 田块几何、阵型模板、策略与分区混种共享纯函数（`allowsPartitionedMix`、`validateFieldPartitionedMix`、`parentCellAllows`、`plantCellAllowsWithOverflow`、`spaceCellAllows`） | 不访问 DOM/存储/网络；不改入参；严格区分系统默认 `field.policy === undefined` 与用户显式 `mix: false` |
| `src/placement.ts` | `planGarden(g, phase)` 三案与 `p.phase`、`clearPlanCache`，`groups` 来自实际任务排布，含全状态指纹 LRU 缓存 | 不写存档；不改入参；结果须可经 `applyPlan` 执行；缓存命中返回深拷贝 |
| `src/inspection.ts` | `Report`、`inspectGarden(g, plan?)`、`currentGroups(g)` | 不重复背包；按真实布局、任务目标与限制保守互斥；`field` 用 `Field.id` |
| `src/engine.ts` | `optimize(g, phase)`（转 `placement`）、`analyze`/`missing`/`available`/`applyPlan` | 不访问 DOM、存储、网络；不改布局与库存入参；不传 `phase` 仅为旧工具兼容 |
| `src/store.ts` | IndexedDB 读写、严格解析、增量事件、快照、确认、恢复、换园 | 不在解析失败时返回半成品；不改输入 `Save`；快照用 `currentGroups` |
| `src/ui.tsx` | `Page`/`Props`、自绘 `Bloom` SVG | 不导入页面模块、不承担规划或保存 |
| `src/main.tsx` | `Home`、独立引导、导航、Toast、保存队列、全园重排（执行前备份）、每日增量优化、布局诊断与 Worker 调度 | 不在页面内另起 Worker 或绕过 `update`/`generate` |
| `src/Planner.tsx` | 花田规划页（地图优先、现状/推荐/差异三视图、可读调整清单、默认均衡繁育与目标组数、兼容隐藏旧模式、三角色五模板及自动、任务优先级、高级设置与布局检查） | 不自己执行方案；确认走 `executeRecommendation` + `commit` |
| `src/More.tsx` | 「更多」页，收纳配方库、历史记录、规则配置、数据管理入口 | 不承担配方、历史或存档逻辑 |
| `src/Records.tsx` | `Stock`、`Daily` | 不手改库存对象；记录只走 `record`/`checkpoint` |
| `src/stockView.ts` | 背包视图开关（仅看持有、种子/花苗）的 localStorage 解析/读取/保存，跨主导航保留；`tests/stockView.test.ts` 覆盖 | 不写入 Save、不访问 IndexedDB、不把损坏设置当真 |
| `src/Library.tsx` | `Album`、`Recipes`、`History`、`Settings` | 不伪造历史；历史只读，恢复走 `restore` |
| `src/worker.ts` | 接收 `{garden, phase}` 并返回 `optimize(garden, phase)` 结果 | 不读写存档、不发网络请求 |
| `src/flowerScan.ts` | 模式一纯函数：快捷键规范化、识别页校验、手动页序/重叠/去重/冲突、预览与库存差异；`tests/flowerScan.test.ts` 覆盖 | 不访问 Tauri/DOM/存储/网络，不改入参；不猜未读清数量，不自动补零 |
| `src/FlowerScanPanel.tsx` | 桌面端「识图读取」面板：调用 Tauri 命令/事件、展示会话与预览、背包确认后经 `record` + `update` 写入，向导只合并草稿，重新开园最终确认时备份完整原存档及原花园快照；`flowerScan.css` 使用 `.pfscan-*` 前缀；同时嵌入新手向导第 1 步（桌面端默认页签） | 不直接操作 IndexedDB 或游戏窗口；不在网页版触发抓屏/输入；卸载时停止识别进程 |
| `src-tauri/` | Tauri 2 桌面壳、单实例识别进程生命周期（`flower_scan.rs`）、内嵌本地识别组件 `recognizer/`（Windows 全局热键 + Windows Graphics Capture 按 HWND 抓取前台游戏客户区 + 花朵识别） | 只抓标题为《星布谷地》/Petit Planet 的前台窗口；不联网、不落盘原始截图、不修改游戏；模式一不模拟翻页/鼠标/键盘输入 |

- **页面切换**只在 `main.tsx` 按 `Page` 进行；所有页面命名导出接收 `Props`。`generate(next)` 负责管理预览与保存、启动 Worker 并转到 `planner`，调用方不需要再 `update` 一次。
- **已核实的契约语义**以 `DESIGN.md` 为准：`ready` 仅表示完成首次引导，与勾选无关，生成方案、确认、`changed`、恢复都不改它；页面打卡仅辅助执行，`confirmPlan` 调 `applyPlan` 执行时才校验步骤与布局，`parseSave` 只做结构校验；快照 `moves` 只统计当天已确认方案的 `move` 步骤；恢复前备份日期为 `YYYY-MM-DD 恢复前备份`（可加编号），恢复保留原日志且不新增恢复日志。改语义时同步文档、测试与界面，不要凭猜测补写规则。
- **新增契约以本文件与任务约定为准**：`Field.policy?: Policy`（`gap=0|1` 控制末列隔离）、`Garden.targets?: string[]`、`Plan.phase?: Phase`；`Mode` 默认 `balanced`（均衡繁育），可选 `gold`、`purple`、`target`、`rare`、`least`、`multi`；旧 `album` 解析后自动迁移为 `balanced`，与 `yield`/`balance` 一起兼容隐藏。`Garden.goalGroups?: number`（1–30，缺省 `DEFAULT_GOAL_GROUPS = 5`）控制每种未完成花争取的目标组数，`Task.goal` 为含现有组的目标总组数。`Save.planKey` 存 `gardenKey(garden)` 指纹，与当前花园不符的旧方案自动清理且 `confirmPlan` 拒绝确认。`buildTasks` 已过滤不可用配方并按 `priority` 降序，含未来与缺亲本项，仅 `target`/`multi` 局限选中后代；`balanced` 迭代反推未完成目标与前置亲本需求（前置上限 `2×goalGroups`），已有组计入供给，无下游缺口的已完成任务保持现有组；`invest` 为推荐亲本总株数，`spaces` 为含已有的推荐组数，`current` 为已有效组数；不同品种不混组。`policyFor` 合并用户默认偏好与字段设置，`fieldCode` 返回 `L1..L8`、`R1..R3` 或 `f.name`，`slot` 用绝对坐标只判田内与模板，`neighbors` 按 `distance`/`diagonal`，`recipeKey` 亲本无序稳定。偏好是软约束，不允许突破容量；`metrics.moves` 为 `move`+`remove` 次数，快照 `moves` 仍只统计当天已确认 `move` 步骤。
- **新增流程契约**：`engine.optimize(g, phase)` 显式转交 `placement.planGarden(g, phase)`；原不传 `phase` 接口仅为旧工具兼容。Worker 消息为 `{garden, phase}`；`planGarden` 按推荐、繁育机会优先、最少调整排序并去重，返回带 `p.phase` 且可 `applyPlan` 执行的方案，`groups` 来自实际任务排布。全园重排确认时另存完整原档及“恢复前备份”快照，日常按实际收益调整。`inspection.currentGroups` 按现状真实布局、可用配方、任务目标与限制保守互斥计算当前组，用于快照和实际，不重复背包；`inspectGarden` 的 `issues.field` 用 `Field.id`、`pos` 用全局 `"x,y"` 或空串，`cells` 值为中文种类，典型田按坐标尺寸识别而非硬编码（左列 8 条 17×4，右列 23×11/23×19/23×5，主道 3 格不属于田）。
- **导入契约**：PF1 只接受背包各阶段绝对数量和可选空园尺寸，旧“已种”无坐标写法拒绝并给中文提示；旧典型 11 块 `x=1` 与 20 块新导入修正为 `x=1`/`x=21`。PF2 只创建区域与汇总背包，不产生方案、不自动种。导入保留原存档与原历史，禁止覆盖非空田；兼容 v1，不破坏旧日志。
- **主导航与页面分工**：主导航为 4 个 Tab：问田、背包、万象收藏、设置；旧路由 planner/daily/recipes/history/more 保持兼容。问田整合今日打卡/收获、花田地图、规划与诊断；背包负责批量粘贴正整数库存、盘点与出售/赠送；万象收藏合并图鉴与配方；设置负责规则、目标组数、JSON 全量导出/导入与历史回档。界面使用「正在杂交」「等待开花」「缺少亲本」「重新规划花田」「今日种植建议」等玩家文案，技术术语留在高级设置。不要在文档或界面中把这些入口写反。
- **数据规则**：内置配方全部是 `community`、`enabled` 可切换、`probability: null`；`unknown` 永不可用。`quality(id)` 返回 `gold`/`purple`/`blue`/`base`/`unknown` 仅作展示与软偏好；亲本实际只计 `plant` 且 `g.rules.eligible` 含 `plant`。不要新增“已官方验证”“实测保证出花”或精确概率文案；社区规则不声称实测或保证，需浇水、八邻域、概率和共享亲本/生花位机制未知，保留 BWIKI 来源与 CC BY-SA 4.0 许可。

## 测试与验证

- README 中的 `npm test`、`npm run typecheck`、`npm run build` 是交付门槛；未实际运行的命令不得写成“已通过”。
- 新逻辑优先补纯函数测试：`analyze` 的排他空位与阶段资格，`missing` 的 `a === b` 双份需求，`applyPlan` 的顺序/库存/锁定/结果一致，`optimize(g, phase)` 三案顺序、`p.phase` 与可执行性（旧不传 `phase` 兼容），`planGarden` 的 `groups` 来自实际任务排布，`buildTasks` 过滤/排序/未来任务/缺亲本/target 与 multi 局限/不同 species 不混组，`policyFor`/`fieldCode`/`speciesOf`/`affinity`/`slot`/`neighbors`/`recipeKey`，`inspectGarden` 的指标、`issues`、`cells` 与典型田识别，`currentGroups` 按真实布局与限制保守互斥且不重复背包，`quality` 五档，`record` 的负库存与重复 ID，`confirmPlan` 的清空与快照，`restore` 的备份日期与日志不变，`parseText` 的批量正整数文本校验，`parseSave` 的结构校验（版本、坐标、非重叠田、布局与方案结构、旧 v1 可选新字段兼容），以及 `ready` 在生成、确认、`changed`、恢复后保持不变、快照 `moves` 仅统计当天已确认方案 `move` 步骤。测试必须同步覆盖设置页 JSON 全量导出导入的往返，以及 PF1/PF2 导入回归（旧“已种”无坐标拒绝提示、旧典型 11 块 `x=1`/20 块修正为 `x=1` 与 `x=21`、PF2 只建区域和汇总背包不产生方案不自动种、非空田拒绝覆盖且保留原存档与历史）。
- 任何失败修复都要留下能复现原问题的断言；测试不访问网络、不使用真实用户存档、不依赖当前日期（必要时注入或固定日期）。
- 至少保留一个从空白到示例闭环的测试：2×2 花田 + 红、黄向日葵花株 → 可确认计划 → 扣库存、留有潜在炽橙向日葵、生成今日快照。
- 桌面端模式一：`tests/flowerScan.test.ts` 覆盖快捷键规范化、页面严格校验、最左页/右向连续/重叠/重复/冲突/未读清/单页无滚动条/最右页完成、只写入花苞花株的差异；`tests/stockView.test.ts` 覆盖「仅看持有/种子花苗」开关跨导航保留与损坏设置回退；`src-tauri/recognizer/test_recognizer.py` 用合成帧回归全部 186 张图标、数字 `31`、无滚动条单页、16:10、WGC 标题栏裁剪与页面输出、Win10/11 WGC 选项降级与旧系统提示；`tests/onboarding-and-bloom.test.ts` 覆盖 `big24` 大田模板（24 块、1184 格、可保存）与 48×50 手绘布局编译。识别器不访问真实用户存档、不依赖真实游戏画面。
- 手工测试（如何测试）：在典型田或自建田核对布局诊断的指标/问题/格子与主道 3 格不计入；验证全园预览、取消、失败不覆盖和成功备份，日常高收益方案允许大批移动，候选去重后均可确认；切换七模式、目标、三角色、五模板及自动与 `gap=0/1`，确认任务优先级、缺亲本项与偏好不突破容量；回归分享码导入与旧历史恢复。只写实际执行结果，未运行的测试不得写“已通过”。

## 安全与边界

- 所有存档、文本输入和导入内容都视为不可信输入：严格验证、限制范围、错误信息用中文且不回显无关数据；不允许“先覆盖当前存档再报错”。导入保留原存档与原历史，禁止覆盖非空田；旧“已种”无坐标拒绝提示；PF2 不产生方案、不自动种；兼容 v1 且不破坏历史。
- 不联网、不加遥测、不引入付费 API。网页版保持纯本地输入；Windows 桌面客户端可在用户主动开启「识图读取」并按全局快捷键时抓取前台《星布谷地》窗口用于本地识别，截图不落盘、不上传。模式一不自动操作游戏；自动翻页、输入模拟/摆阵等后续模式必须单独设计、明确开关与急停边界，未实现前不得宣称可用。
- 恢复历史与全局初始化规划等破坏性操作必须先保留带“恢复前备份”日期的独立历史条目，并保留原日志、不新增恢复日志；日常调整不限次数，不要宣称有自动回退。清空或覆盖当前存档前给明确确认或撤销路径。
- 不编造与谷地工坊的兼容格式，不声称官方确认；社区规则不可声称实测或保证，需浇水、八邻域、概率和共享亲本/生花位机制未知；涉及配方来源时保留 BWIKI 署名、来源与 CC BY-SA 4.0 许可链接。未经核实不要把社区配方升级为 `verified`。
