# 第三方组件与许可证声明

本项目（花田手记 · 星布谷地 / `peitflower`）整体采用 **GNU Affero General Public License v3.0 (AGPL-3.0-only)** 发布，完整条款见根目录 [LICENSE](LICENSE)。第三方组件、资料及素材保留各自的版权与许可证。

## 1. MaaPetit（桌面端本地识图组件来源）

- 上游项目：[architect9331/MaaPetit](https://github.com/architect9331/MaaPetit)（参考版本 `v0.3.0-beta.5`）
- 许可证：**AGPL-3.0-only**
- 使用内容：
  - `src-tauri/recognizer/flower_vision.py`：由 MaaPetit 的 `flower_vision.py` 裁剪适配，仅保留花朵库存卡片识别与数字读取逻辑，不含游戏地图、自动翻页或自动摆阵逻辑。
  - `src-tauri/recognizer/data/flower_inventory.npz`：93 色 × 花苞/花株共 186 张花朵卡片识别图谱（上游依据星布谷地 BWIKI 公开图标缩略生成）。
  - `src-tauri/recognizer/data/flower_ui.npz`：界面数字识别模板。
- 修改说明：Peitflower 针对单页无滚动条判定、残缺数字拒绝（如 `31` 不误读为 `1`）及独立工作进程协议进行了适配；完整对应源码已随本仓库 `src-tauri/recognizer/` 公开提供。
- 算法参考说明：除本地识图组件适配外，`src/formations.ts` 中的出苗空位期望评分模型、稀缺亲本星形包围与共享亲本无冲突多色混排思路亦参考了 MaaPetit 花朵工作台设计与社区讨论（由本项目以 TypeScript 独立实现，同样按 AGPL-3.0-only 开源）。

## 2. 星布谷地 BWIKI（杂交配方事实）

- 来源：[星布谷地 BWIKI「星布谷地杂交」词条](https://wiki.biligame.com/xbgd/星布谷地杂交)（署名 yuka 等词条贡献者）
- 许可证：**CC BY-SA 4.0**（<https://creativecommons.org/licenses/by-sa/4.0/>）
- 使用内容：`src/data.ts` 与 `docs/rules.md` 中整理的花色目录、社区配方事实与品质参考；传播或再加工时请保留来源、署名、许可链接及相同方式共享要求。

## 3. Windows 桌面发行包内嵌运行环境

GitHub Release 中的 Windows 安装包与免安装绿色包内嵌 `recognizer/runtime/python/` 运行时（不提交至 Git 仓库），包含以下第三方组件：

| 组件 | 版本 | 许可证 |
| --- | --- | --- |
| CPython | `3.12.10` | PSF-2.0 |
| NumPy | `1.26.4` | BSD-3-Clause |
| OpenCV-Python | `4.10.0.84` | Apache-2.0 |
| windows-capture | `2.0.1` | MIT |
| StrEnum | `0.4.15` | MIT |
| MaaFw（随本地运行时附带） | `v5.14.2` | LGPL-3.0 |
| MaaAgentBinary（随本地运行时附带） | `1.0.1` | 见库目录许可文件 |

各组件原始许可证文件保留在发行包 `recognizer/runtime/python/` 对应 `.dist-info` 或库目录中。

## 4. 前端与 Rust 依赖

- 前端 JavaScript / TypeScript 依赖精确版本见 `package-lock.json`（含 React、Vite、Vitest、Lucide、@tauri-apps/api 等）。
- 桌面壳 Rust 依赖精确版本见 `src-tauri/Cargo.lock`（含 Tauri 2 等）。
- 各依赖遵循各自开源许可证。

## 5. 游戏资产权利

《星布谷地》（Petit Planet）的名称、花朵设定、游戏图标及界面相关美术素材的权利均归原权利人所有。本项目为非官方玩家辅助工具，不联网、不上传截图、不修改游戏数据。
