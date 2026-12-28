# Peitflower 本地识图组件（模式一）

这个目录是 Peitflower 桌面客户端的本地识别工作进程，不联网、不上传截图。

- `worker.py`：读取 Rust 传来的 JSON 行命令，用 Windows `RegisterHotKey` 注册全局快捷键；按快捷键时通过 Windows Graphics Capture（`windows-capture` 2.0.1，MIT，随本地 runtime 安装）按窗口句柄抓取位于前台的《星布谷地》窗口并裁出客户区（自适应 Windows 11 与 Windows 10 1903+：按平台能力在 `draw_border`/`cursor_capture` 不受支持时自动降级并缓存可用组合；原始抓屏异常写入 `stderr` 便于排查；旧系统不支持 WGC 时明确提示需要 Windows 10 1903 及以上版本，不抓桌面），识别当前花卉页面；页面结构通过 stdout 的 JSON 事件返回。同一按键核对两帧，拒绝高亮和不稳定页面。无滚动条时结合可靠数量、卡片位置及尾部空白判断单页。
- `flower_vision.py`：从 MaaPetit v0.3.0-beta.5 的花卉识别代码裁剪适配，仅保留库存花卡识别所需的逻辑，并沿用其 `flower_inventory.npz`（93 色 × 花苞/花株 = 186 张图谱）和 `flower_ui.npz`（数字模板）。
- `data/`：随包图谱与数字模板。
- `runtime/`：本地内嵌 Python 运行时，不入 Git 仓库；打包脚本将其随发行包一并分发。
- `test_recognizer.py`：离线回归测试（全 186 张图标、数字 31、最左/最右端点、快捷键解析、Win10/11 WGC 选项降级缓存与旧系统不支持提示）。

来源与许可：本组件与 Peitflower 主项目统一按 **GNU AGPL-3.0-only** 发布（见仓库根目录 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`）。`flower_vision.py` 与 `data/*.npz` 适配自 [MaaPetit](https://github.com/architect9331/MaaPetit)（`v0.3.0-beta.5`，AGPL-3.0-only）。界面截图不落盘、不上传，只把识别出的颜色、阶段、数量、滚动条位置等结构化结果返回给客户端。
