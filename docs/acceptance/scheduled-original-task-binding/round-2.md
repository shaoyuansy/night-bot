# 业务排期续办原任务：提交前复验

2026-12-02，Windows / Node.js `v24.19.0` / pnpm `11.25.0`。对齐 `origin/main` 的 `fbfa6356f1525af3283527266557301bdb464166`，保留同时合入的已核实链接和知识库原件变更。实跑对象是该基线叠加本 PR 的工作树；五个实现文件及两个新增用例所在文件的差异指纹为 `14e7e3d05bc59ba59311d275b597720d8cf7be92`（`git diff --cached --binary` 指定这些文件后送入 `git hash-object --stdin`）。本轮之后只增加验收记录，未改测试过的实现。

```text
pnpm check
node --test --test-concurrency=1 test/pi-router-global-schedules.test.js test/pi-router-ledger.test.js test/pi-router-model-input.test.js test/pi-official-schedule.test.js test/pi-schedule-wire.test.js test/platform-schedule-router-tools.test.js test/platform-schedule-notification-fence.test.js test/pi-router-readonly-lookup.test.js test/router-readonly-lookup-ledger.test.js test/pi-daily-knowledge.test.js test/pi-shared-resources.test.js
node --test --test-name-pattern='hourly self-check continuation uses only the receipt|scheduled self-check wakes the original idle execution' test/pi-global-router.test.js
```

- 串行回归 **175 通过、0 失败、0 跳过**。两条假渠道排期分别通过新绑定与存量补绑，在原任务和执行会话达到终态；计时和历史不变，非授权任务不读不续，重启不重复生效。CLI 重启及文件效果去重、普通全局排期、链接回执和知识库原件操作也通过。
- 小时自检定向 **2/2**：只用 Router 选择的回执，唤醒原空闲执行会话且不改目标。`pnpm check` 与差异空白检查通过。
- 未部署或修改 UAT 排期。线上需在部署后显式补绑，再用下一期的原任务、原执行会话和业务结果验收。
