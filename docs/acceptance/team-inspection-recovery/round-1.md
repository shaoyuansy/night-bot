# 团队验收与巡检结清 · 第 1 轮

2026-11-29。在 `worktree-team-inspection-recovery` 的未提交工作树验收，基线和当时 `origin/main` 均为 `5ae6b38ed356b46c787bfc1dd8e8d29c862f34f3`。最终被测文件 Git blob 短指纹：`router-ledger.js` `cb7dd493`、`resident-router-business.js` `4458b49a`、`single-session.js` `f6ac9582`、`dynamic-task-store.js` `6fef1fd19`、`task-session-service.js` `c78bfa8e`、`verify-model.mjs` `c14f4310`。

## 真模型验收

使用 `cortex-cowork`，运行真实 Host、Pi 与 SQLite，渠道为隔离模拟 transport。模型中继只在指定成员的 Pi 请求注入 HTTP 400；Router、其他成员和恢复后的原会话都由真模型完成。材料和会话身份均合成，无真实消息或现网变更。复跑入口：`node docs/acceptance/team-inspection-recovery/scripts/verify-model.mjs <已授权模型配置> --check`，再以同一配置执行 `--run survey` 或 `--run delivery`。

| 场景 | 终态证据 |
| --- | --- |
| 三人档案调查（`bb02wbp4s`，87.6 秒） | 成本员首次中断后由 Router 恢复，同一 task、Pi session 和要求版本完成；原会话接纳汇总人的双录核对要求，汇总人接纳两路独立反馈。最终引用原交办，报告 117、周三和提前两天。失败巡检由对应恢复回执结清；模拟渠道送 1 次，冷启增加 0 次。 |
| 展览交付（`bw1ja8cme`，225.9 秒） | 首次安排 3 人，主场地成员失败后取消；两条独立补位回执各新增 1 人，5 个 Pi 会话保持同组同源。报名、备用场地、冷链三路反馈均被汇总人接纳；最终正文引用原交办，包含星灯厅容量 38、报名 32、`COLD-48` 和 09:40。冻结通知持久保留 `teamReview=verified`；失败巡检由原取消动作结清；模拟渠道送 1 次，冷启增加 0 次。 |

本轮试跑暴露了三个问题：中继原先没匹配 SDK 的 beta 请求路径；三人试跑出现先回报后清理尚未完成的核对；五人一次试跑的补位调用被 Host 拒绝，另一次跑到发送后因验收脚本把错误工具回执当 JSON 而中止。修正试验路径和回执解析，明确必需的同行核验与补位事件参数后，以上两条完整终态均实跑通过。成员后续清理不覆盖首次结清动作的持久凭证，账本回归已验证。

## 本地回归与主线对照

- 修复前，账本反例可在没有异常审阅时冻结最终通知（基线报 `Missing expected rejection`）。修复后，真实 Host/Pi 集成中先拒绝且零外发，补当前独立证据后只送一次。账本另外拒绝旧快照和无关引用，并验证有限回报、已挂起巡检的精确结清及冷启保留（`bkp022prt`）。
- 账本和全局 Router 合跑 84 通过、2 失败。两条同行接纳时序用例在定向复跑仍失败（`b7zgw2giy`），未改动的主线也在对应的 `pi-global-router.test.js:175`、`:231` 断言失败（`b60h3fydg`）。不调整断言。
- `pnpm test:routing`：264 通过、1 失败、0 跳过（`bm42orses`）。唯一失败是历史启动确认回执用例，主线同样报 `ROUTER_BATCH_UNSETTLED`（`bliyuv1d7`）。
- `pnpm test:runtime`：123 通过、31 失败、12 跳过（`bid4fmhhi`）；与干净主线完整套件（`b5you1sxs`）逐项比较，失败名单相同。未将历史运行态问题纳入本次修改。
- `pnpm check`、`git diff --check` 通过。改动保留在本地工作树，未提交、推送或部署。
