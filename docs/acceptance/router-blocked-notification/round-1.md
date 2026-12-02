# 阻塞通知：第 1 轮验证

本地 Windows 11、Node.js 24.19.0。分支 `worktree-router-blocked-notification`，基线 `08d48de729481675d87251a3e3d9adaa11e5000a`，验收对象为未提交工作树；`git diff --binary -- packages src test | git hash-object --stdin` 为 `56727c2d93a2fdfcf9be8a82eb7321591545e653`。

- 修复前以官方 Pi、真实 Host、脚本模型和假渠道运行两种目标的阻塞流程。Work 已提交卡点，Router 目录查询已唯一命中，但人和群发送均返回 `unsupported-recipient-delivery`，未产生投递。原因是目录发送入口引入时直接拒绝带结果校验的调用，而当前 Work 结果正常附有该校验。普通授权发送和已接入群都不受这个条件阻断。
- 修复后，`node --test --test-concurrency=1 --test-name-pattern 'blocked Work reports internally|unsent reply across restart: directory' test/pi-router-cross-channel.test.js`：3 通过。对照正式任务结果、实际测试渠道目标和出箱 `delivered`/消息回执；同目标改变正文拒绝重复发送，已接入群与目录入口复用回执；团队变化废止未发送版本，新决定只投原目标；重启后仍只有一次发送。
- 同文件相关旧用例：6 通过。覆盖已接入群的正常/离线出箱、未接入私聊与群和双入口去重。`pnpm check`、`git diff --check` 通过。

目标 UAT 实例（在役 digest `sha256:e029e718940d67749c5227f2d0df9d47a075ea9544985b7e043c9799130c5d62`）两份安装工作原则已更新并独立回读。Router 只保留简短分工和结果要求；执行会话只上报、不外发。用在役渠道的同一已绑定账号只读确认一个现有群唯一命中，搜索 ID 与绑定一致。精简保存后检查严格提交的 Router 日志和发送账本：在本次读回窗口内没有新跨会话查找、发送或送达记录；在役源码仍含旧拒绝条件。本地修复未发布，未向真实目标发测试消息，也没有真实跨会话送达结论。现场复测需包含已核准的接收目标和平台回执。
