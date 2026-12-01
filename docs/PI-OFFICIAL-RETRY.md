# Pi 官方原生重试配置

新的官方会话路径采用锁定 Pi 1.5 的 AgentSession 重试，应用不再维护另一套请求重试循环。

在 provider 中使用 `retry`：

```json
{
  "providers": {
    "example": {
      "retry": {
        "enabled": true,
        "maxRetries": 3,
        "baseDelayMs": 2000,
        "maxAgentDelayMs": 60000,
        "provider": {
          "maxRetries": 0,
          "maxRetryDelayMs": 60000
        }
      }
    }
  }
}
```

未指定值通过官方 `SettingsManager` 取得默认值。`maxRetries` 是初次请求之外的有限重试次数；设置 `enabled:false` 可关闭 AgentSession 重试。底层 SDK 的重试由 `provider.maxRetries` 单独控制；两层都开启时，一次会话尝试可能包含多次 HTTP 请求。可显式设为零，让预算只由 AgentSession 控制。

应用支持有限非负整数次数、正整数 Agent 退避时间和有界非负整数 provider 时间。时间不得超过 Node 定时器上限 2147483647ms。`provider.timeoutMs` 是底层 SDK 请求超时，不替代应用独立的 stream idle 预算。

## 与旧策略的明确差异

旧 `retryPolicy`（包括 `normal`、`always`、`retryableCodes`、`backoff`、jitter 和无限重试）不转换为 Pi 配置，出现时返回 `PI_RETRY_SETTINGS_MIGRATION_REQUIRED`。需要使用者明确选择新的 Pi 设置。

Pi 按官方错误分类判断是否重试，不使用 Night 旧 failure-code 白名单。限额/账单错误通常不重试；上下文溢出由官方 compaction 路径处理。退避采用官方有上限的指数退避，无旧 jitter，也不承诺旧 provider Retry-After 处理方式或旧重试事件序列。

`prepareRequest` 与 `finishTurn` 是官方生命周期挂钩，不是自建重试器入口。未知副作用仍由应用收据与授权闸保护：收据不明时阻止后续 provider/tool admission，保留原 unknown 状态供对账，不把重新请求模型当作重放外部操作的授权。回归测试覆盖成功效果后模型失败重试只执行一次，以及 unknown 在官方重试和后续输入中继续封锁。

模型 reasoning 未显式指定时，将 `thinkingLevel:undefined` 交给官方 `createAgentSession` 初始化与 clamp。显式用户或 profile 值须属于官方 `getSupportedThinkingLevels(model)` 返回的集合，不在应用中另写默认等级。

## 排查模型请求超时或超限

Pi 1.5 的本地补丁回移了上游 [#12378](https://github.com/earendil-works/pi/pull/12378) 的方案：超限恢复仅移除最近有效用量之后的失败回复时，压缩前估算仍保留那笔用量作为基准。若编辑影响已计量的历史、目标无法定位，或之后发生了压缩，仍按当前内容重新估算。此改动不改变上游接口的超限校验。

Bot 进程标准错误（UAT 部署重定向到 `data/logs/service.log`）中的 `NIGHT_MODEL_REQUEST_FAILED` 是一条失败的模型请求记录，不代表任务已中断。用会话 ID 和时间对照任务的中断记录；同一会话在重试后成功时不会写入任务中断。每次逻辑请求生成一个 `requestId`，发出时随 `X-Night-Request-Id` 请求头传递。网关保留此头时可直接查；如果响应返回了可用的 `X-Request-Id` 或 `Request-Id`，也会记为 `upstreamRequestId`。支持 HTTP 观测的三个协议还会记录底层 HTTP 发起次数、可见响应状态和可识别的传输错误码。日志不复制请求、响应正文、URL 或鉴权信息。

Anthropic 协议返回 `prompt is too long` 时，失败日志额外记录接口报出的输入 token 数和上限。若 HTTP 请求体可见，还会记录实际出站请求的总字节数、消息条数，以及消息、系统提示和工具定义各自的序列化字节数。可观测到 HTTP 请求体与成功响应的 Anthropic 请求也会记录 `NIGHT_MODEL_REQUEST_SUCCEEDED`，包含同口径出站统计及接口返回的未缓存输入、缓存读取和缓存写入 token 数（`inputUsage`）。按会话 ID 对照成功与超限请求。字节数不能当作供应商分词结果。

`elapsedMs` 是 Bot 侧这次逻辑请求的用时，不是网关排队或上游推理耗时。没有观测到 HTTP 响应时，不据此判断是哪一层超时；若只有旧版的 `Request timed out.`，又没有同一时段的网关记录，则根因仍未知。Bot 自己的流空闲超时也走 Pi 配置的有限重试；用户取消和关停不当作超时重试。

发送前按最终 Pi 输入估算系统提示、工具定义和会话消息，给本次输出留出空间。估算超限时会明确报错，并且不会把这份输入发到网关。估算不是供应商的精确分词；网关仍可能返回 HTTP 400 超限，由 Pi 决定是否压缩后继续，不原样进行超时重试。
