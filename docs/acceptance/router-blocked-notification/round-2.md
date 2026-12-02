# 阻塞通知：第 2 轮验证

本地 Windows 11、Node.js 24.19.0，基于 `0882143d1ec5cab51dfb70a61ca36d73d5ce46ee` 的未提交工作树；上游 `origin/main` 为 `08d48de729481675d87251a3e3d9adaa11e5000a`。`git diff --binary -- packages src test | git hash-object --stdin` 为 `ac5685cc0bd9b0e1a924a8bafc3827d48c6f8c6d`。

- `node --test --test-concurrency=1 --test-name-pattern 'blocked Work reports internally|unsent reply across restart: directory' test/pi-router-cross-channel.test.js`：3 通过，0 跳过。没有安装工作原则时，官方 Pi 的实际 Router 请求仍含通用规则；Work 只提交内部卡点，没有渠道查找、发送工具。脚本模型经真实 Host 选中唯一私聊或群，核对两类目标的测试渠道实际回执，团队变化和重启案例只向原目标送达一次。此项验证提示词接线和工具路径，不评估真实模型的选路质量。
- `pnpm check`、`git diff --check` 通过。第 1 轮的其他 6 项相关回归本轮未重跑；本轮没有改出箱实现。
- UAT `xxp-bot` Router 工作原则版本化保存后独立回读，正文 SHA-256 为 `9b915cc6d6baee1b403a37dbfcc1bd769fadbe7eaf02ea21ae0609df90c90302`。本次移除重复的通用段落，保留实例原有兜底联系人及其余正文；未修改执行会话工作原则。运行实例 Ready，digest 仍为 `sha256:e029e718940d67749c5227f2d0df9d47a075ea9544985b7e043c9799130c5d62`；通用提示词和目录发送修复未随镜像发布，未发送真实测试消息，未取得现场跨会话送达回执。
