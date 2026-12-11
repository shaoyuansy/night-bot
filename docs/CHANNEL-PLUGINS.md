# Channel plugins (API version 1)

The default Host starts with no channels and never probes DWS. Channel code is
trusted executable Host code, installed by the operator, with service-account
permissions; it is not a model sandbox or an untrusted marketplace installation.

## Discovery and activation

Configure `channelPluginDirs` with installation-relative (or explicit absolute)
directories. Each immediate package subdirectory may contain `night-channel.json`:

```json
{"apiVersion":1,"type":"example-chat","entry":"index.mjs"}
```

Entry paths must resolve inside that package. Discovery reads manifests only;
it does not execute their modules. Duplicate types, including overrides of built-in
types, fail startup. A directory listing alone never enables a plugin. Enable
instances explicitly:

```json
{
  "channelPluginDirs": ["plugins/channels"],
  "channelPlugins": [
    {"type":"example-chat","channelId":"personal-account","enabled":true,"config":{}},
    {"type":"dingtalk-dws","channelId":"dingtalk-room","enabled":false}
  ]
}
```

Enabled instance IDs must be unique. Disabled instances do not import or invoke
code, create account directories, register transports or probe executables.
`dingtalk-dws` remains a built-in optional type for compatibility; the Host has no
vendor-specific composition logic. Multiple enabled instances may use the same
type when the plugin supports it. DWS namespaces cache/state/workspace directories
by channel ID; account directories are namespaced only in private-account mode.
System-account instances share the external CLI credential context. Instances are available by their explicit channel ID in `channels.plugins`;
do not select a target by assuming a first-instance service alias.

## 飞书可选插件

`packages/feishu-channel` 提供类型 `feishu`，使用固定版本 `@larksuiteoapi/node-sdk` 的长连接接收事件。它不在默认核心中注册飞书字段，也不会仅因包存在而启用。显式配置示例：

```json
{
  "channelPluginDirs": ["packages"],
  "channelPlugins": [{
    "type": "feishu",
    "channelId": "feishu-room",
    "enabled": true,
    "config": {
      "feishu_app_id": "YOUR_APP_ID",
      "feishu_app_secret_env": "FEISHU_APP_SECRET",
      "feishu_bot_open_id": "YOUR_BOT_OPEN_ID",
      "feishu_domain": "feishu",
      "feishu_listen": false,
      "feishu_writes_authorized": false
    }
  }]
}
```

App Secret 只从 `feishu_app_secret_env` 指定的环境变量读取，缺省变量名为 `FEISHU_APP_SECRET`；不接受配置文件中的 Secret 正文。`feishu_domain` 可为 `feishu` 或 `lark`。监听和发送授权缺省均为 `false`；启用实例仍需提供 App ID 和 Secret 环境变量。打开 `feishu_listen` 后才会读取 Bot open ID（若未配置）并启动 WebSocket，平台侧需订阅 `im.message.receive_v1`，并按实际动作开通发送/回复和单条消息读取权限。渠道 `status()` 的 `state` 只跟随 SDK 长连接生命周期：调用 `start()` 后为 `connecting`，首次握手成功才记 `ready`，断线重连期间为 `reconnecting`，失败为 `error` 并带 `lastError`。插件同时用 `registerPlugin` 发布 `health`，Host 的已应用判定、CLI `channel-list --live` 与 Web 卡片都只认这份登记：`ready` 且握手成功为 `healthy:true`，`connecting`/`reconnecting` 报 `starting`/`recovering`，失败报 `error`，未开监听时报 `ready` 但 `listening:false`、`healthy:false`。重连责任分两层且不会同时进行：会话内断线由 SDK 自动重连，插件不监听断线自行重连；只有初始化失败（如读取 Bot 信息）或 SDK 明确终止（`onError`，此时它的重连循环已结束）后，才由插件按 5 秒起、上限 60 秒的退避重建会话。握手卡住和心跳丢失也交给 SDK 的重连循环：插件为 SDK 启用 15 秒握手超时和 30 秒心跳看门狗，握手一直不返回时按可重试失败重试，连上后每次 ping 起 30 秒内收不到任何入站帧即断开并进入 `reconnecting`，重连成功回到 `ready`，耗尽重试后才是 `onError`。SDK 的 HTTP 请求统一设 15 秒超时，黑洞连接不会让渠道无限停在 `connecting`。这些失败只记录在渠道自身，不会阻断 Router、Web 和其他渠道启动。

当前阶段仅接纳文本：`p2p` 映射为 `chat`，`group` 映射为 `chat-room`，群文本不按 @ 过滤，其他消息类型和非用户发送者不进入 Router。入站消息附带平台认证的 `mentions` 与 `mentionedAgent`，是否关联任务或回复由 Router 判断。只授予 `im:message.group_at_msg:readonly` 时，飞书只推 @ 机器人的群消息；确需接收非 @ 群消息或读取该群历史时，须由应用管理员授权 `im:message.group_msg`。单聊收件需 `im:message.p2p_msg:readonly`；补拉还需要单聊历史读取权限。发送和引用回复使用由 `channelId + deliveryKey` 派生的固定 UUID；平台返回 message ID 后可回读原消息，缺少原回执时不换键重发。平台以业务错误码或 4xx 明确拒绝发送时，插件上报与本次发送参数绑定的未发送证据，通知记为 `failed`，不回读、不自动重发；超时、断线、5xx 等效果不明的情况保持 `unknown`；有平台消息 ID 才能回查，缺失时不可声称送达，也不换键重发。`feishu_writes_authorized:true` 只开放已授权传输能力，仍由 Router 决定回复对象和内容。SDK 对已处理的事件不打日志，渠道按事件留痕（info 级别，只含 `channelId`、会话与消息标识、处理结果，不含正文）：`FEISHU_CHANNEL_READY` / `FEISHU_CHANNEL_RECONNECTING` / `FEISHU_CHANNEL_RECONNECTED` 标出长连接状态，`FEISHU_EVENT_RECEIVED` 表示已交给 Host 并带上其结论（如 `duplicate`、`processing`、`reason`），`FEISHU_EVENT_SKIPPED` 表示按消息类型、会话类型或发送者类型被跳过，`FEISHU_EVENT_FAILED` 表示 Host 接收失败并带错误码。排查"发了没反应"时先看 service.log 有无 `FEISHU_EVENT_RECEIVED`：没有则事件未送达或被跳过，有则继续看任务账本和 Router 处理。

插件仍只接收文本。Web 卡片和 CLI 可在线暂停/恢复接收：暂停期间长连接保持，不投递新消息，已接纳的消息跑完。恢复、重新连接或重启就绪后，仅补拉同应用、同渠道已观察会话的缺口，不定时拉历史。首次启用不导入旧历史；完全未被该渠道看到的新会话和独立话题下的回复不在本轮补拉范围。实时与补拉沿用原消息 ID 交给 Host，重复记录不进 Router。实时入库失败时，按消息 ID 保留缺口；后续消息照常入库，补拉起点不越过未确认的消息。暂时查不到缺口消息时显示未恢复，不推进到缺口之后。暂停意图持久化在 `receivePaused`，重启后在首个事件前生效；未开监听（`feishu_listen:false`）时接入不可操作。会话显示名称在后台解析：群聊读 `im.chat.get`，单聊读通讯录 `contact.v3.user.get`，需要应用开通 `im:chat:readonly` 与通讯录只读权限；查不到或无权限时会话保持未命名，不影响接收，可在 Web 卡片操作菜单"编辑会话名称"手动命名。Docker 镜像包含该插件及其工作区依赖，可使用 `channelPluginDirs:["packages"]`，Secret 通过容器环境单独注入。包内测试使用假 SDK、脚本模型和隔离目录；默认发现、持久去重或本地回读通过均不等于真实飞书订阅、权限、@、送达和回读已现场验收。

## 钉钉专用 CLI 与离线配置

`node bin/night-bot-dingtalk.js CONFIG` 提供 `list`、`add --channel-id ID --json CONFIG_JSON [--enabled true|false]`、`set --channel-id ID --json PATCH_JSON`、`enable`、`disable` 及显式 `env` 导入。`add/set` 的 JSON 只含公开 `dingtalk_*` 配置；`channelId/enabled` 属于实例外层。名称与 Prompt 通过 `dingtalk_name/dingtalk_prompt` 设置，不接受旧的 `groups[].responsibility`、`config.responsibility`、`accountMode`、`listen`、`writesAuthorized` 或任意扩展字段。

所有修改先加 `--check`：只校验拟改配置和 ingress 检查点，不创建锁、不落盘、不调用 DWS 或验证登录。去掉 `--check` 后，CLI 必须取得离线 Host 锁，再保存每渠道暂停/补拉检查点和配置；Host 运行时拒绝写入，不提供在线热更新。返回 `changed`、`checkOnly`、`restartRequired`、`liveApplied:false`；配置未变化但检查点变化也会要求重启。`list` 只显示实例标识、启用、名称、会话类型和是否配 Prompt，不输出绑定、账号登录资料或 Prompt 正文。

`env` 只消费本次显式传入环境的 `DINGTALK_*`：单实例用 `DINGTALK_CHANNEL_ID`、`DINGTALK_ENABLED` 和对应公开字段的大写名称；布尔值只接受 `true/false`。多实例用 `DINGTALK_CHANNELS_JSON` 的完整实例数组，不能同时提供其它非空 `DINGTALK_*`。普通 `add/set` 参数不与环境字段混用；环境中没有相关字段时 `env` 不改配置。首次准备保持实例禁用、监听/发送为 false，不依赖默认值阻止连接。

启用实例后才按已配置的账号和目标核真实登录并绑定。缺登录为 `waiting-auth`，登录元数据更新可触发重新解析接入；其它错误保留失败，不放宽身份或循环尝试未知目标。普通配置修改和离线 `enable/disable` 按 `restartRequired` 正常重启；停用期间的原下界和未完成补拉保留，恢复继续既有 bridge 与去重，不删除 ingress 文件或倒退业务 `ingressEpoch`。binding 在安装内 `data/config/channels/`，水位在 `data/state/channels/`，工作文件、缓存和私有账号另按安装目录分区；均不入 Git。 已认证的暂缓消息只在同一渠道游标中保存 ID/时间、不存正文；未找回已知消息的 `complete` 补拉不能清除恢复界，旧 bridge 快照也不能覆盖新消费/暂缓记录，具体完成判据见 [渠道恢复合同](CHANNELS.md)。

操作命令见 [Windows 接入流程](ops/windows-local-runtime.md#指定钉钉群接入)，容器配置见 [Docker 运维](ops/docker-deployment.md)。以上为实现与操作合同，离线保存、监听 ready 或健康状态均不替代当前版本的隔离测试和真实账号/订阅/送达验收；当前结果统一见 [验收入口](acceptance/resident-conversation-routing/goal.md)。

## Lifecycle and capabilities

### 在线暂停接收与恢复补拉

“暂停接收”与停用渠道、监听配置、发送授权是独立控制。Web 渠道卡片的更多菜单与统一 CLI 使用同一个 operator 配置入口：

```sh
node bin/night-bot-settings.js CONFIG channel-list --live
node bin/night-bot-settings.js CONFIG channel-ingress --channel-id ID --paused true --expected-version VERSION --confirm --live
node bin/night-bot-settings.js CONFIG channel-ingress --channel-id ID --paused false --expected-version NEW_VERSION --confirm --live
```

`VERSION` 取最新 `channel-list --live` 对应行的 `version`；恢复使用暂停后重新读取的版本。此命令必须连接正在运行的本地 Host，不支持离线写入或 `--check`。返回 `liveApplied:false` 不能当作已暂停/已恢复；先读取实际 `ingress` 状态，核对已保存意图，再用最新版本显式重试。网络结果未知时禁止自动重发。`recovering` 只表示已启动补拉，只有 `receiving` 才表示该轮补拉完成并继续接收。失败保留恢复下界并显示错误，不能删除水位来“修复”。

实例外层可选 `receivePaused:boolean` 是 Host 保留字段，缺省为 false，不属于插件的 `config` 表单。Host 在配置锁和行版本 CAS 内先保存意图，再由适配器关闭新业务入站并等待在途持久处理；暂停成功响应后才保证暂停完成。重启、名称/Prompt 编辑和停用后再启用必须保留该意图。仅支持该合同的已启用实例可操作。暂停不撤销既有发送授权、不取消任务，也不暂停独立 operator 审批控制通道。

自定义插件需同时导出 `channelIngressControl=1` 并在 `registerPlugin` 对象上提供：

```js
ingressControl: {
  version: 1,
  backfill: 'history', // 或 'none'，只恢复新消息，UI 明示不能补拉
  get available() { return readyForControl },
  getStatus() { return {state: 'paused', errorCode: null} },
  async setPaused(paused) { /* 关闭/恢复入站，等待暂停 drain */ },
}
```

状态为 `paused | receiving | recovering | error | unavailable`。插件必须在首次订阅之前尊重 Host 传入的 `config.receivePaused`，串行处理暂停/恢复、编辑和关闭；暂停要停止全部业务入口并 drain，恢复不能等待被自身阻塞的历史入站。`history` 是插件承诺维护耐久恢复水位、完整历史范围、身份校验和持久去重的能力，不由 `readMessage`、普通生命周期或“已连接”推断。未知/缺失能力禁用入口，`none` 明示暂停期间消息不能补拉。持久配置要求暂停但模块没有声明时拒绝启动，避免悄悄恢复接收。

内置钉钉群聊与绑定私聊声明 `history`，复用同一 ingress 存储、bridge 恢复下界、历史完整性检查与消息去重。未登录可保存暂停；恢复若仍未登录保留可见认证错误。关闭监听、实例禁用或停止后不可操作。供应商历史保留期/接口完整性仍是补拉上限，不能宣称任意时长暂停绝对可补；部分结果、已知消息缺失或持久化失败均不能标记完成。本轮不实际对外发送，真实账号长时间暂停/恢复需另行现场验收。

An ESM plugin exports `inject=['channels','runtimePaths']` and `apply(ctx,config)`
(the standard Cordis plugin contract). `config.enabled` and `config.channelId` are
Host-selected. In `apply`, register its transport and optional observers; attach
listeners to `night/ready`, after the application and durable services exist.
Register an idempotent stop via both `night/stopping` and `ctx.effect(()=>stop)`.
Stop ingress, terminate/await subscriptions, then invoke every unregister callback.
Host shutdown drains admitted channel work. Exceptions during loading fail Host
startup and dispose loaded plugins; no partial-success startup is claimed.

`channels.registerTransport(channelId,transport)` requires `send` and `readback`.
Optional methods are `sendFile`, `readbackFile`, `readMessage`, `readResource`,
`readMentioned` and `canSend`. Optional `capabilities.conversationTypes`, `files`
and `quotedReplies` list the supported `chat`/`chat-room` kinds. File and
conversation admission use these declarations; a plugin must reject unsupported
operations itself too. Quote support describes actual delivery, not an inference
from a successful plain-text send. `registerPlugin` can publish health/controls
without adding a global vendor-specific Host service.

Ingress is `channels.receive({type,channelId,conversationId,senderId,messageId,text,
sentAt?,resourceRefs?,quotedMessage?,mentionedAgent?,mentions?,platformFlags?})`.
The adapter must authenticate conversation and sender IDs. `quotedMessage` has
`messageId`, optional `senderId` and `text`. `mentions` contains platform-authenticated
sender IDs, not display names. `platformFlags` is scalar metadata; the reserved
neutral boolean `automated` marks platform-proven automated output. Missing flags
are unknown; adapters must not infer them from display names or prose.

Room participants share a room scope; a `chat` includes its sender in the scope.
Channel ID separates accounts and plugins. Principal IDs are namespaced by channel.
Message deduplication includes metadata; conflicting reuse of an ID fails.

Outbound methods receive a neutral envelope with type/channel/conversation,
`deliveryKey`, text, `replyToMessageId`, `senderId`, `recipientIds` and optional
`replyToParticipantId`, followed by the durable notification. Active notification
fields `recipientActorIds` / `replyToActorId` are trusted Host-internal actors;
Channels validates them in the authenticated conversation before mapping them to
transport participant IDs. `chat` also validates the actors but sends native
`recipientIds: []`. The DWS plugin alone maps the envelope to
`atOpenDingTalkIds` / `replyToSenderOpenDingTalkId`. Preserve the notification's
idempotency identity. If a send may have happened, use readback; missing evidence
never authorizes a fresh send.

Transport `readMessage` returns a matching `messageId`, original channel
`conversationId`, authenticated `senderId`, text and optional quote with
`senderId`/text. The Host checks the message/conversation and converts
`channels.readResource('readMessage', ...)` to internal `conversationId`, optional
`actorId` and neutral `quotedMessage` (`conversationId`, optional `actorId`,
`text`). This public read view omits top-level `groupId` / `senderOpenDingTalkId`;
it is distinct from the preserved historical resident ingress/outbox projections.
Historical notification payloads, digests and source identities are not migrated
or rehashed; the read projection accepts the old fields. Old sourceKind values
remain readable; new unified ingress uses `sourceKind: 'channel'` and persists
channel type/ID, quote author, mentions and platform flags through restart.

## DWS interfaces verified and remaining limits

Checked the official CLI tag **v1.0.63**, commit
`4cd5d05393a8748e89d9265eb9f7ec85745a0331` (source inspection, not a locally
installed binary or a live account):

- `event +listen-im --kind group --chat-id ... --events message --format ndjson`
  is declared in `internal/app/event_listen_im.go`. The broader `all-direct`
  intent exists but is never used by this adapter.
- `internal/event/personal/output.go` publishes `quoted_message` with
  `sender_open_dingtalk_id`, message/conversation IDs, content and create time.
  The event schema does not promise @ or automation metadata. When present in
  compatible output/history, those fields are preserved; absence stays unknown.
- `chat +messages-send --as user --open-dingtalk-id ... --text ...
  --idempotency-key ... --yes --format json` is supported by
  `internal/shortcut/chat/unified_send.go`. Open IDs are not passed as `--user`,
  which performs a different identity resolution. Group quoted sends retain the
  existing native reply path and native mention flags.

钉钉公开配置以 `dingtalk_*` 为唯一入口，完整目标字段见 [渠道职责配置](CHANNELS.md#渠道职责配置)。每个实例必须有独立 `channelId`，并用 `dingtalk_conversation_type` 选择一个群聊或一个私聊目标。群名/姓名仅用于显式查找；实际登录资料、组织、userId/open ID 与 conversation 须完整解析并耐久绑定，未找到、多候选或身份变化拒绝。`dingtalk_binding` 可提供版本 1 的固定身份约束，但不得手工猜造身份；正常运行由插件保存安装内绑定，重新启动也须核对。

私聊用 `dingtalk_conversation_type:"chat"` 和 `dingtalk_user_id` 或 `dingtalk_user_name` 显式选择对端。内部 `directPeers`、`assistantActorId` 由绑定派生，`directChats` 不是公开开关。业务私聊使用 `event +listen-im --kind sender --events message,recall --open-dingtalk-id PEER --format ndjson`，不增加 `all-direct` 订阅；插件按原生会话和两侧绑定身份接纳消息。供应商若未推送登录账号侧的消息，由现有范围历史补拉接纳；只有投影 `senderId` 时，先按原消息 ID 回读同会话、同时间的 open ID，不将未验证的作者登记为来源。

额外 operator 回复只在 `dingtalk_operator_notifications:true` 且提供非空 `dingtalk_operator_peers` 时启用；可选 `dingtalk_human_user_id`、`dingtalk_current_user_name` 供已有 operator 适配路径使用，不替代业务对端绑定或授权。operator 和业务私聊是两条路径，不希望双路处理时不要配置同一对端。只列 peers 不开启功能不会订阅；订阅、事件和恢复均限制在明确对端/会话，不能收集任意私聊。原始字段名及 vendor 命令继续留在插件，Host 使用中性身份。

Private quoted replies use `chat +messages-reply --open-dingtalk-id ...
--conversation-id ... --message-id ... --ref-sender ... --content ...
--idempotency-key ... --yes`, verified in `chat/lark_alignment.go` and
`chat/reply_extensions.go`. The CLI verifies both source identity and the peer's
conversation before sending. Plain text sends without a source use `+messages-send`.
Both paths retain idempotency and exact SUCCESS status readback
bound to the original conversation. They do **not** claim private-chat
mentions or file delivery. Missing send acknowledgment stays unresolved without
resending. Group/history/media/file and operator capabilities retain their prior
adapter paths. 新版业务私聊已复用 bridge 的暂停/恢复与范围历史补读：只读绑定对端的 `chat +chat-messages --open-dingtalk-id ... --start ... --end ... --order asc --page-all`，必须取得完整结果并逐条校验身份及时间；不完整或错会话/对端拒绝。群聊和私聊均保留每渠道持久水位及去重，不按重启重新定起点。此为当前实现合同，未证明真实私聊订阅、补拉、引用或发送已验收；operator 恢复仍独立核对。

本节最初的 v1.0.63 官方接口/源码检查阶段未配置 CLI 二进制或真实账号，也未发送钉钉消息；当时的“不连接、不部署、不发送”只描述该阶段，不代表当前分支从未做过现场验收。后续 SG9 已在明确授权的指定测试群完成独立事项的文本/附件交付、平台回读、持久复盘及必要冷恢复，实际受验版本和未验边界见[第七轮报告](acceptance/resident-conversation-routing/round-7.md)。该结果不外推为任意账号、私聊、重连或全平台能力均已验收。

SG10 的[第八轮报告](acceptance/resident-conversation-routing/round-8.md)已记录默认 CLI、渠道中立映射/附件、operator/requester 分流、私有 Skill 读取、Host 显式续办与原安装普通交接恢复的实际终态；各组结论只绑定各自源码/测试指纹，不相加为最新版本全量通过。本轮使用 loopback 脚本模型及 fake 渠道，没有新增真实模型或厂商请求、监听、发送，也没有部署 Linux；fake 映射回归不追认为第七轮在新版代码上的现场验证。长期目标和交付状态以[唯一验收入口](acceptance/resident-conversation-routing/goal.md)为准。

## Existing system login and optional private-account storage

The official v1.0.63 `pkg/config/constants.go` selects `DWS_CONFIG_DIR` over
`~/.dws`. Configuration location is separate from credentials:

- Linux `internal/keychain/keychain_linux.go` stores encrypted token files and DEK
  below `DWS_KEYCHAIN_DIR/dws-cli` (otherwise `~/.local/share/dws-cli`).
- macOS `keychain_darwin.go` uses ciphertext below `DWS_KEYCHAIN_DIR/dws-cli`
  (otherwise `~/Library/Application Support/dws-cli`) and a system Keychain DEK.
  The system Keychain dependency remains; no claim of an independent OS security
  principal or validated macOS runtime is made.
- Windows `keychain_windows.go` stores DPAPI-protected values in
  `HKCU\Software\DwsCli\keychain\dws-cli`. `DWS_KEYCHAIN_DIR` only affects portable
  auth-bundle placement there, **not** the credential backend. HOME, USERPROFILE,
  XDG, APPDATA and DWS_CONFIG_DIR cannot partition these registry credentials.
  `DWS_KEYCHAIN_TEST_NAMESPACE` changes the registry namespace, but its declaration
  in `keychain.go` explicitly says production must not set it.

Existing operating-system credentials are a legitimate external CLI dependency.
Night Bot does not need to own or relocate them to use the current user's DWS
login. Central storage rules apply to Night Bot-managed secrets; they do not turn
third-party system credential storage into a prerequisite for independent login.

`config.dingtalk_account_mode` selects the actual behavior:

| Mode | Default | Behavior |
| --- | --- | --- |
| `system` | Windows | Use the current OS user's existing CLI configuration and protected credentials. Preserve HOME, USERPROFILE, APPDATA/LOCALAPPDATA and explicit inherited DWS_CONFIG_DIR/DWS_KEYCHAIN_DIR selections. No credential copy/export, login, registry edit or encryption changes. |
| `private` | Linux/macOS | Set the official config/keychain paths below the plugin's private account directory. Independent token/config files; macOS still uses a system Keychain DEK. No guarantee of separation from other trusted programs running as the same OS user. |

`system` is also available explicitly on Linux/macOS. Windows `system` works
without an extra opt-in or isolation acknowledgment beyond enabling the channel.
Only an explicit Windows request for `private` fails with
`DWS_PRIVATE_ACCOUNT_UNSUPPORTED_ON_WINDOWS`, because that requested capability
cannot be supplied by the examined CLI. This is a mode-specific error, not a ban
on the Windows channel. Disabled plugins still do nothing.

准备复用当前用户已认证账号的禁用配置如下；启用仍须另获连接授权：

```json
{"channelPlugins":[{"type":"dingtalk-dws","channelId":"dingtalk-room","enabled":false,"config":{
  "dingtalk_account_mode":"system","dingtalk_profile":"YOUR_PROFILE",
  "dingtalk_conversation_type":"chat-room","dingtalk_group_id":"YOUR_ROOM_ID",
  "dingtalk_name":"指定群助手","dingtalk_prompt":"仅处理本会话明确授权的请求。",
  "dingtalk_listen":false,"dingtalk_writes_authorized":false
}}]}
```

The plugin publishes `accountPolicy` in `channels.plugins.get(channelId)` and
`transport.capabilities.account`: system mode reports `credentialScope:'os-user'`,
`sharedAcrossInstances:true`, `independentLogin:false` and external CLI ownership
of configuration. `accountDirectory` is undefined in system mode; no empty private
vault is created that could imply the system credentials were moved there.
Per-channel state/workspace isolation still holds, but channel IDs and profile
names do not prove separate external accounts.

Multiple system-mode instances can share DWS credential slots, account indexes,
refreshes and current-login/config selection. DWS may use identity-scoped token
entries internally, but profiles or separate HOME/config folders do not provide
an independent Windows keychain. Logging in, switching account, resetting auth or
changing CLI config elsewhere under the same OS user can affect running instances.
Use an explicit profile, keep account-changing CLI operations out of the bot's
runtime workflow, and revalidate the account after a deliberate login switch.
运行时绑定中的 `actorId` 用于核对精确发送身份与回读；它不是公开的
`assistantActorId` 配置入口，也不能以同账号发送人替代消息级回声收据。 If genuinely
independent Windows account lifecycles are needed, use separate OS users or wait
for an upstream production-supported credential namespace. This is an optional
multi-account deployment choice, not a single-account startup requirement.

Neither mode injects plaintext `DWS_*` authentication overrides, a test registry
namespace or DWS_DISABLE_KEYCHAIN into children. Both preserve OS protections and
scope the subprocess temp directory. In system mode, DWS-owned config/keychain
state and any CLI diagnostic/cache files may remain outside Night Bot's `data/`;
Night Bot backup does not include those credentials. A restore needs a separately
available CLI login. 本节最初的账号策略检查仅覆盖 Windows 环境/策略单元测试及无账号连接的注册 fixture，没有在该阶段使用真实 Windows 账号；这不是当前全分支的运行结论。后续指定群的 Windows 现场事实见[第七轮报告](acceptance/resident-conversation-routing/round-7.md)，SG10 当前分组结果见[第八轮报告](acceptance/resident-conversation-routing/round-8.md)，不据历史策略测试或本轮 fake 映射回归推断新增现场结果。

## 旧 DSH 对照与只读边界

旧 DSH 的 README 和实现只作为能力对照，不是 Night Bot 已完成的实测证明，也不是迁移入口。Night Bot 不恢复旧的 `Topic → Owner → 多 execution session` 编排：当前每个认证 conversation 只有一个常驻 Router，每个事项只有一个执行 session；任务安排、依赖释放、效果收据、排空和恢复仍由 Host/SQLite 强制执行。

- `src/channels/loader.js` 中内置 `dingtalk-dws` 的 entry URL/type 只是可选插件类型注册；`src/config.js` 校验通用 Host 配置，钉钉公开字段由插件纯校验器处理。默认 `channelPlugins` 为空，或实例为 `enabled:false` 时，不导入渠道插件实例、不注册 transport、不探测 DWS 可执行文件、不订阅、不创建账号目录。该合同不要求默认依赖图中历史消息/收据 helper 全部零加载；保留 `group-message` 兼容 helper 不代表运行 DWS。第八轮两个默认 CLI 受验分组实际观察 launcher/服务两进程：DWS 插件、runner、bridge、adapter 加载为 0，DWS 进程调用为 0，历史 `group-message` 格式 helper 加载为 1；均完成本地任务和正常 IPC 退出。结果按该报告所列分组版本成立，不能由静态 URL 外推，也不能宣称所有历史 helper 已从依赖图移除。
- `src/tasks/single-session.js` 使用 `src/channels/message-safety.js` 的中性会话规则进入单一执行会话；它不创建旧式 Owner 或子执行会话。Router 的 `resident_router_reply.recipientActorIds` 是 Host namespace 内部 actor 标识，空数组表示不提及；Channels 先在已认证 conversation 校验，再映射为 transport 的 `recipientIds` / `replyToParticipantId`，DWS 插件最后映射原生 mention/quote 字段。显示名、正文中的姓名、旧报告或通用 DWS 标记都不能替代 recipient authorization；引用、提及和署名由 Host 依据冻结 payload 处理，模型不得自行拼接内部身份或重复署名。
- 旧 DSH 的连续执行、skill 读取/`skillNames` 传递、`job_list`/`job_output` 和后台进程排空可作为行为对照。Night Bot 复用受控 skill、文件/进程工具和 job 观测能力，但 skill 只提供读取/提示，不产生动作授权；后台 job 必须在当前事项的 Host scope 内，终态和 drain 证据不能由模型自报替代。第八轮核证原安装一个已授权的通用只读计划审查 Skill 及配套引用的实际读取，原 task/session/completion 和 `completed/drained/run1` 保持；并非旧技能全集兼容、后台命令或业务效果全覆盖。技能正文/引用只留原安装忽略目录，独立包版本与公开分发许可未核，不随代码提交。旧 DSH 的委派协议、共享工作区和多 execution 生命周期不自动兼容，也不应通过适配器恢复。
- 第八轮曾验证 `operator` / `requester` 分流（未实测操作者私聊）。当前普通业务和技术问题均走[原会话提问](CHANNELS.md)，有获准的真实 IM 来源才外发，否则留在 Web。保留已冻结历史私信的原回执和答复处理；不为没有出箱的旧问题补建私信，也不改发业务会话。
- 旧 DSH 的 alias、secret binding 和署名配置不迁移个人身份或秘密。Night Bot 只接受部署者私有配置中的明确 actor、profile、`replySignature` 和群职责；Host 最多附加一次署名，配置文字不创造授权、跨群访问或外发许可。账号登录、profile、群成员、真实回声、附件上传下载、readback/receipt 和无工具复盘必须分别做 live acceptance。
- Windows 的安装模式只在当前实现支持的隐私边界内宣称能力：`find` 在已授权普通文件表内进程内 glob，不启动 `rg`；`grep`、shell 和后台作业仍需要模型子进程 privacy，缺失时失败关闭并保留 `MEMORY_PROCESS_PRIVACY_UNAVAILABLE`。这不由小文件演示或旧 DSH 的 Linux sandbox 记录覆盖。Linux 运行前置和验证入口见 [Linux 隔离运行](ops/linux-contained-runtime.md)；未满足 bubblewrap/内核前置时不得关闭 sandbox 或改成无隔离执行。

旧仓源码、历史 README、fake/SDK 注入、`acceptHistoryMessage`、listener ready、health=ok、send accepted 或本地脚本通过都不能证明 Night Bot 已等价替代真实 DWS 监听、模型执行、群内交付、附件回读、同账号回声过滤或持久复盘。旧仓保持只读，不导入历史数据、身份、业务设定、凭据或绝对路径；替代结论以当前 Night Bot 源码、定向测试和实际部署环境的独立证据为准。

## Optional Web configuration declaration

API version 1 manifests may expose an operator-only form without executing the
plugin during discovery. `displayName` is presentation text. `webConfig.fields`
is an array of at most 16 declarations, for example:

```json
{"apiVersion":1,"type":"example-chat","entry":"index.mjs","displayName":"Example Chat","webConfig":{"fields":[{"name":"roomId","label":"目标会话","type":"string","required":true},{"name":"credentialRef","label":"凭据引用","type":"credential-ref","required":true},{"name":"listen","label":"监听","type":"boolean","required":true}]}}
```

Field names use letters/digits/underscores and cannot shadow prototype or
Host-selected `type`/`channelId`/`enabled`. Types are `string`, `boolean` and
`credential-ref`; secret-like names cannot be declared as plain strings. A
credential reference is a symbolic environment/store name, never a secret body.
Only declared fields are read back. Strings are bounded; credential-bearing URL
components are rejected. No custom HTML, scripts, paths to executables, schemas
with arbitrary code, or plugin uploads are accepted through this surface.

A missing/unsupported declaration leaves the plugin available to the existing
operator configuration flow, while Web explicitly reports that no form is
available. New Web instances default disabled. Enabling requires confirmation
and a normal restart; startup still applies the plugin's existing validator and
Host lifecycle. Discovery and save never import an inactive plugin. Runtime
identity, authorization and side-effect rules remain plugin-owned, and are not
inferred from DingTalk. The generic editor refuses changes to enabled or still
running instances, including a saved-disabled instance awaiting restart. Stop it
through its documented operator process and restart before editing; Web does not
claim a safe generic live target switch or provide deletion/hot loading.

The channel page's **添加渠道** picker combines the built-in DingTalk adapter
with this installed-plugin catalog. It does not advertise uninstalled vendors.
Custom creation and Settings use the same manifest form and settings endpoint.
A creation request sets `createOnly: true`; the config lock rejects an existing
channel identity with `CHANNEL_INSTANCE_EXISTS` instead of applying the editor's
upsert behavior. Existing disabled-instance edits keep the original protocol
(`createOnly: false` or omitted), version checks and running-instance guard.
