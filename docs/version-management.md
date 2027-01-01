# 版本管理与发布规范

目标：版本号不混乱、旧版可回滚、升级不丢数据、发布步骤固定且可复现。开发时按本文执行，主人只需下发布指令。

## 1. 版本号

- 版本号只来自 `package.json` 的 `version`，格式 `0.0.N`（当前阶段）；每次正式发布 N 加 1。
- 不跳号、不复用已发布过的版本号、不删除已经发布过的版本目录或 tag。
- 一次发布只对应一个版本号：`package.json`、exe 文件版本、安装包名、portable 名、`BUILD-INFO.json`、git tag 必须一致。
- 发布失败（测试/打包/冒烟失败）不算发布：修复后可用同一版本号重打；已发布成功的版本号不再重打。
- 版本号由 `scripts/release.ps1` 自动递增或显式 `-Version` 指定，禁止手改多处版本号。

## 2. 分支与提交

- 开发只在独立 worktree/分支（`D:\DesktopPetProject\.worktrees\dsh-p0`，分支 `codex/dsh-p0`），不碰 Live2D，不直接改主线。
- 提交信息用「类型: 中文摘要」：`feat`、`fix`、`perf`、`refactor`、`chore`、`docs`。
- 每个可验证的改动单独提交；版本号提交单独一条 `chore: release X.Y.Z`。
- 合并主线、打 tag、推送 release 需主人确认。

## 3. 标准发布流程（只用脚本）

1. 代码改动完成，`npm run check` 与相关测试通过；更新 `NOTES.md` 的方法论记录。
2. 主人下达发布指令（例如「进化到 N」/「发布下一版」）。
3. 运行发布脚本：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 [-Version N]`。
   脚本自动完成：版本号 → 全量测试 → 构建打包（安装包 + portable 7z + DSH 运行时单文件 + 卸载工具）→ 冒烟（含 DSH 运行时解压/链接重建后 `bin.js --version`）→ 写 `BUILD-INFO.json` 和 `.tmp/release-result.json`。
4. 失败看 `.tmp/release-test.out.log` / `.tmp/release-pack.err.log` 修复后重跑；成功输出 `ok version=... installer=... seconds=...`。
5. 重启验证：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/restart-whale.ps1 -Verify`，看到 `SELFTEST_OK` 才算成功；核对进程路径、版本、快捷方式指向新版本。
6. 提交版本改动：`git add -A && git commit -m "chore: release X.Y.Z"`，打 tag `vX.Y.Z`，推送到远端；把安装包、portable 7z、`卸载旧版小鲸.exe`、说明和 Release notes 上传到 GitHub Release（或由 CI 按 tag 构建并签名发布）。
7. 在 Release 说明里写清：新功能、修复、升级方式、兼容性变化；旧版本升级/重装方法见下。

## 4. 版本目录与产物

- 发布目录固定为 `D:\DesktopPetProject\release\whale-companion-vX.Y.Z\`，每版一个目录，不覆盖正在运行的版本。
- 每版至少包含：`小鲸 Setup X.Y.Z.exe`、`whale-companion-vX.Y.Z-portable.7z`、`卸载旧版小鲸.exe`、`卸载旧版小鲸说明.txt`、`BUILD-INFO.json`。
- 旧版本目录保留最近 3 个用于回滚；更早的经主人确认后清理，清理前确认快捷方式已指向最新版本。
- 运行中的 `win-unpacked`、`app.asar`、exe 绝不在运行时覆盖或删除；换版先退出。

## 5. 数据与兼容

- 用户数据与版本目录解耦：安装版/便携版统一 `%APPDATA%\小鲸\data`（开发机 release 版用项目 `data`）。
- 升级只增不删：数据结构变化必须向后兼容或写迁移代码，不重置数据目录。
- 安装器升级时保留 `data`；新版首次启动会迁移旧安装目录 `data` 中的个人文档。
- 首次启动解压 `resources\dsh.7z` 到 `data\dsh-runtime\<版本>-<包大小>`，旧版运行时目录只作为缓存，可提示清理。
- 升级前如要动数据格式，先备份 `data`；回滚保留旧版目录和备份即可恢复。

## 6. 卸载与重装

- 正常升级：退出小鲸 → 运行新版安装包覆盖安装，或解压新版 portable 到原目录；不需要卸载。
- 彻底重装/安装失败：运行 `卸载旧版小鲸.exe`（保留记忆、人格、会话、附件、头像、设置，删除程序、缓存、快捷方式、注册表），再安装新版。
- 便携版在卸载工具里选择旧版程序目录，或 `卸载旧版小鲸.exe --install-dir "旧版目录"`。
- 卸载工具支持 `--dry-run` 只打印计划，`--report <文件>` 输出日志。

## 7. 禁则（不要乱搞）

- 不手拼打包命令，不先打临时目录再移动，不删除/重建 `resources/dsh` 链接指向开发机。
- 不跳过测试、冒烟、自检；不覆盖正在运行的版本。
- 不复用版本号、不删已发布 tag、不把开发机个人数据/路径带进发布包。
- 不在 `release` 目录手工改文件；所有变更回到源码和脚本，重新发布。

## 8. 主人怎么配合

- 平时：只说要做什么功能/修什么；开发完成后由我汇总成果。
- 发布时：说「发布下一版」或「进化到 N」，我按第 3 节流程执行并回报证据（测试/冒烟/自检/版本一致性）。
- 需要你决定的只有：是否发布、是否合并主线、旧版本目录何时清理。
- 若发现版本号、目录、数据位置或发布步骤偏离本规范，我会先停下来指出并给出修正方案，不擅自继续。
