# 业务排期续办原任务：本地验证

2026-12-02，Windows / Node.js `v24.19.0` / pnpm `11.25.0`。基线 `c2fc5c3030e6d6e99ab23d49ad60916f6eb698a8`，测试的是含未提交修改的 `worktree-schedule-original-work`，不是裸 HEAD。改动的五个实现文件和两个测试文件的 `git diff --binary` 经 `git hash-object --stdin` 得到 `f439f69116f313e7e593dcd09a9556b864590a8c`。

- 真实 Host、Pi、本地脚本模型和两个假渠道：一条新排期直接绑定，一条老排期先复现 `ROUTER_TASK_FORBIDDEN` 再补绑；各自的原 Work 都用原执行会话到达终态，没有新派巡检或发送消息。补绑前后计时行、下次时间和历史不变；无匹配创建回执、异作者、跨会话及撤权后的续办被拒。丢失原生确认后冷启，同一期仍只生效一次。见 `test/pi-router-global-schedules.test.js`。
- 真实 SQLite：活动任务复用原任务、来源、执行会话和修订；同一期重试与冷启只认一次唤醒。既有小时自检的两项续办定向测试也通过。见 `test/pi-router-ledger.test.js`。
- 七个受影响测试文件串行复验：127 通过、0 失败、0 跳过。初次并行回归 126/127，唯一失败是 `test/pi-schedule-wire.test.js` 的 CLI 第二次启动健康探测超时，子进程没有输出。该用例单跑和串行整组均通过，未改实现、超时或断言；并行超时原因未确认。
- `pnpm check` 与 `git diff --check` 通过。没有提交、部署、修改 UAT 排期或补跑旧期次。UAT 需部署后由原发起人在各自原会话补绑，再核对下一期的原 taskId、执行会话和业务结果。
