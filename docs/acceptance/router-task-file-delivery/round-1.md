# Router 原件回发：第 1 轮本地验收

Windows 11，Node.js 24.19.0，pnpm 11.25.0。验证对象为 `worktree-router-task-file-delivery` 未提交工作树，基线 `a5df122752ec02f99bb8379635a75acf7445eb39`。`git diff --binary -- packages src test` 的 SHA-256 为 `aca289b634e58b5a7f63a0979cc8b44733195f92675157e3d538007ba0ce1c17`。

- `node --test --test-concurrency=1 test/pi-router-attachment-capability.test.js`：7 通过、0 失败、1 跳过（Linux 沙箱下的原件清理）。真实 Host、官方 Pi、本地脚本模型和假渠道实跑。统一 Router 的任务没有旧 `groupId`；同会话非作者和已消费历史来源各能触发 Router 选定的交付。Router 选择不发时没有出箱；有效送达分别有父说明和文件回执，SHA-256 对应实际发送字节，原任务与执行会话未重开。重启重试和旧来源键对账均无重复发送。跨会话、错任务版本、错来源版本、越界路径、未知受众和已撤回来源没有新发送。原件可离线封存，篡改会话或父子受众后失败关闭。
- 相关路由、归档与通知回归共 108 项：104 通过，4 失败。用 `git archive HEAD` 的未改基线和锁定依赖单跑这 4 项，均复现同一断言或错误：`test/pi-task-archive.test.js:44` 缺复盘文件、`:66` 复盘调用为 0、`:123` 复盘状态 `not-recorded`；`test/task-notification-retry-native.test.js:15` 模型在 `provider-setup` 失败且 HTTP 尝试为 0，随后 `ROUTER_BATCH_UNSETTLED`。未修改这些用例，也不将宽回归记为全绿。
- `pnpm check` 通过：源码清单哈希、生产导入和原生运行时守卫通过；`git diff --check` 通过。

未发真实钉钉消息、未部署 UAT、未补发原件。真实送达仍须独立查附件回执。
