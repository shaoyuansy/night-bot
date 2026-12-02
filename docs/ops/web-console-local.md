# 可选 Web 控制台本机运行

本页只说明安装、运行与排障；UI/UE 的唯一指导文档为仓库根目录的 [DESIGN.md](../../DESIGN.md)。

## 边界

Web 包位于 `packages/web-console`，使用 Node.js 24+，独立 pnpm 清单和锁文件。不需要安装 React/Vite 即可运行默认核心；Web 前端及插件均需显式配置启用。通用配置 CLI 复用该包 `server/security.js` 的纯网络参数校验，不启动 Web 服务，也不依赖前端运行库。普通聊天沿既有渠道接入；任务详情可向当前执行会话补充要求，外部渠道与路由视图仍只读。认证安装操作者通过 Host 受控 API 操作，不由浏览器直接改任务账本或任意配置。

通过本机管理 HTTP 为已有任务做静默续办时，按 [任务补充接口](../HTTP-ROUTES.md#当前任务入口) 显式提交 `suppressChannelOutcome: true`；这个参数用于本机管理接口；Web 任务详情的直接对话另有网页内回报范围。勿把完成状态当作已回报；在任务记录回查结果与本次渠道处置。

启用后的插件是可信 Host 代码，和 Bot 同进程生命周期，不宣称独立进程故障隔离。前端静态文件缺失时 `/api` 仍可用，页面返回明确 503；关闭浏览器不停止 Bot。禁用插件会关闭 Web 入站和该渠道投递，其他 Bot 功能继续运行。

默认服务监听 `127.0.0.1`，端口 3080，校验本机来源和同源请求。容器中仅在可信配置显式提供 `host: "0.0.0.0"` 及固定 `publicOrigin: "http://127.0.0.1:宿主端口"` 时允许容器内监听；宿主端口仍须只发布到 loopback，Host/Origin、令牌及 CSRF 校验保留，详见 [Docker 规程](docker-deployment.md)。缺少或不合法的 `publicOrigin` 会拒绝启动，不支持直接把默认实例改成任意地址。该扩展尚未完成容器实跑验收，也不包含公网、多用户账户、反向代理/TLS或厂商渠道上线验收。

## 安装和构建

在安装根执行（PowerShell 7）：

```powershell
pnpm install --frozen-lockfile
pnpm --dir packages/web-console install --frozen-lockfile
pnpm --dir packages/web-console build
```

首次安装独立 Web 依赖是必要步骤；不要整体链接另一个 worktree 的 node_modules。构建产物在该包 `dist/`，不入 Git。Bot 不启动前端开发服务器。

## 显式启用

已有安装优先使用通用配置 CLI。先只读查看，再执行零副作用检查，核对无误后保存同一组参数：

```powershell
node bin/night-bot-config.js data/config/config.json show
node bin/night-bot-config.js data/config/config.json web --enabled true --host 127.0.0.1 --port 3080 --channel-id local-web --sender-id YOUR_LOCAL_ACTOR --operator-name "本机操作者" --check
node bin/night-bot-config.js data/config/config.json web --enabled true --host 127.0.0.1 --port 3080 --channel-id local-web --sender-id YOUR_LOCAL_ACTOR --operator-name "本机操作者"
```

`YOUR_LOCAL_ACTOR` 使用本安装的操作者标识；已存在的 Web 实例沿用原 `channel-id` 与 `sender-id`，不创建另一份实例替换历史身份。CLI 拒绝原实例变更发送者，换身份须使用新渠道 ID。直接安装保持 `--host 127.0.0.1`，不因配置命令绕过同源、令牌或 CSRF 校验。容器的受控发布边界见上方 Docker 规程。

容器配置 CLI 已支持 `--public-origin`。在对应容器的安装根执行以下检查，再以同一参数去掉 `--check` 保存；示例容器端口为 3080，宿主 loopback 端口为 13080，实际端口映射仍按 Docker 规程设置：

```powershell
node bin/night-bot-config.js data/config/config.json web --enabled true --channel-id local-web --sender-id YOUR_LOCAL_ACTOR --host 0.0.0.0 --port 3080 --public-origin http://127.0.0.1:13080 --check
```

固定 `publicOrigin` 必须与浏览器实际使用的宿主 loopback 地址一致，不能用任意外部域名、凭据或 URL 路径。CLI 与 Web 插件共用网络参数校验；仅保存这些值不会发布 Docker 端口、验证容器内核或绕过应用沙箱。

保存仅更新安装目录受控 `data/config/` 下的配置文件，不热改运行态；结果中的 `changed` 表示配置差异，`checkOnly:true` 表示本次没有写入，`restartRequired` 表示应用该差异需要正常重启。`--check` 不创建配置锁或临时文件。不要把令牌、模型密钥或带凭据的 URL 作为参数。

也可在现有私有配置中**追加**下列插件目录及实例，保留已有配置，不覆盖它们；与上方 CLI 使用同一实例标识：

```json
{
  "channelPluginDirs": ["packages"],
  "channelPlugins": [
    {
      "type": "web-console",
      "channelId": "local-web",
      "enabled": true,
      "config": {
        "senderId": "operator",
        "operatorName": "本机操作者",
        "port": 3080
      }
    }
  ]
}
```

目录相对 `installRoot`，其中每个子目录通过 `night-channel.json` 发现。`senderId` 是该实例的稳定身份，由服务端配置；更改它会改变来源身份，不用于临时切用户。Web 令牌持有者能查看本安装的任务和渠道信息，只给该安装的操作者使用。

按既有 [Windows 运行手册](windows-local-runtime.md) 启动 Bot；本插件会记录页面 URL 和访问令牌**文件路径**，不会记录令牌内容。地址必须使用日志中的 `http://127.0.0.1:3080`（或配置端口），不能换成 `localhost`，否则严格 Host 校验会拒绝。

令牌位于 `data/secrets/web-console-<channelId哈希>/access-token`，仅在本机读取后输入登录页。不要把令牌写入源码、环境变量、URL、截图、PR 或聊天。会话 cookie 为 HttpOnly/SameSite Strict，12 小时过期；所有写 API 校验 CSRF。重启会使浏览器会话失效，但令牌及业务回执保留。

消息的回复用时从 Host 接收起，算到该消息当前版本的最早可靠送达回执，包含任务结果，不依赖 `replyPurpose`。升级后历史回执直接按新口径只读计算，无需改账本、补标用途或重新发送；附件可通过精确来源版本绑定和回复前已提交的任务快照，读取共同任务回复及历史归档；不把当前任务新补入的来源套到旧回复。只有明确无需处理且无需回复时显示无需回复，缺回执按真实处置显示等待处理、等待回复或历史不足，已有发送则沿真实投递状态显示。后续正常部署时需同时更新服务端源码并重新构建 Web，按既有规程正常重启；仅刷新浏览器不会更新旧服务端计算。

任务列表状态为「未在执行」「执行中」「已完成」「已取消」，每页 10 条。服务器先筛选再计数、分页；详情保留待调度、暂停、中断和取消原因。Router 页的工作动态展示本实例正在执行的任务，不提供中断卡或中断计数。巡检照常通知 Router；核实中断时查看原租约收据，不在运维侧重放原调用。

独立接纳和回复账本在 `data/state/web-console-<channelId哈希>/delivery.sqlite`。它只记录 Web 渠道事务，不替代任务 SQLite 或 Pi 会话。常规网页聊天的 Router 回复、进度和任务结果沿原来源回到同一网页；发送位置由已注册的 Web 投递适配器标明，不从用户正文或渠道实例名称猜测。内容仍需经原回复工具和投递回执确认，模型内部写出结论或事件已结清都不代表用户已看到。升级后用新回复核对 Markdown 的标题、列表和代码能正常展示；不重写旧冻结正文或回执。升级保留整个 data，不补发既有未回报结果；备份和恢复遵守已有离线一致性及默认排除 secrets 的规则。

生成新的网页文字回复时，如果原消息正文里完整写出了与该消息请求 ID 同值的业务标识，回复可原样带回该标识。无需更新配置或迁移历史；更新服务端并正常重启后，用一条新消息核对原网页实际收到完整正文。原文没写出的消息编号、其它内部标识和凭据仍受原校验，旧回复不自动重发。

普通 Web 对话和任务详情都支持粘贴截图或选择文件，可只发附件。一次最多 8 个非空文件；普通 Web 对话合计 8 MiB，任务详情合计 200 MiB；经本实例的受控附件存储接纳，不把浏览器文件路径传给任务。任务详情消息只入当前任务执行会话；可用的已完成任务也可接续原会话。不创建 Router 入站消息，结果不会自动发往原渠道。接纳表示该要求已登记，不表示执行完成；结果在原任务执行记录查看。断线时从原输入区核对回执，不自动重发。

## 历史读取与性能

Router 页的「上下文窗口」只读当前进程中已加载的统一 Router（`/api/router/context-window`）。打开网页不会启动模型。重启恢复或压缩后暂无可核实用量时仍可读历史，不为恢复数字重放会话。任务详情另外读取本任务的上下文窗口；查看方式见[使用手册](../manual/web-console.md#查看-router-和工作动态)。

执行记录接口的 HTTP 200、`status:pending,reason:SESSION_COMMIT_PENDING` 表示当前文件正在变化或尚未完整提交，不等于 HTTP 5xx、模型认证失败或日志永久损坏。已有记录时保留上次获权快照及原获取时间，局部说明提交中，自动核对后续记录；不发布未提交尾、不添加全局失败提示。若页面已显示独立授权的记忆或 Skill 正文，服务端先复核原凭证、当前内容和权限，等待响应不签发新凭证；完整提交后仍用原凭证和游标续读。凭证缺失/失效或正文改变/撤权仍返回 409；完整日志的前缀不匹配也仍返回 409。首次等待仍单独展示；真实网络/身份/权限错误按原流程处理，不因提交等待清除。无需为此重启、修改日志或重放任务。已提交调用缺少配对结果时显示「结果未记录」，不能据此判定调用仍在运行、失败或可以重放；Router 按正式恢复流程核对。任务中断轮缺结束时间时，正常恢复从已提交的原轮会话回填估算收据，页面只读 SQLite，不扫描会话文件；不改任务终态、排空或交付状态。

任务详情和 Router 前台使用同一已认证 `/session?events=1` 长连接。连接返回 `text/event-stream`，发送脱敏临时快照、提交补读通知和心跳，不启动 Pi，也不推送受独立授权的正文。反向代理须允许 SSE、关闭响应缓冲，空闲超时应大于 10 秒；不支持长连接时页面回到原有 HTTP 补读。历史仍用 `stream=1` 分页，不是 SSE。日志提交或重连时按游标补读；已披露的记忆或 Skill 正文仍约每 2.5 秒主动复核，避免漏掉没有 Pi 事件的撤权、到期或磁盘改写。统一 Router 的轻查询核对索引对应的已验证提交，任务等原有轻查询仍核对整份日志字节；路径、身份及提交要求不因 SSE 改变。升级需同时更新核心和 Web 构建，并按正常排空流程切换，不能只刷新旧页面。

统一 Router 的 `/api/router/session?stream=1` 从进程内索引取最近 200 条已提交的可见记录；向上翻页按游标定位更早一段，查看长正文按消息 ID 定位。Web 启动后台预建，重启后首次打开仍可能等严格校验和建索引完成。该索引随历史增长占用内存，关闭进程即丢弃，不在磁盘上新增副本，不改变 Pi 的上下文窗口或日志格式。

首次建立索引、观察到外部修改或文件身份不匹配时，仍从当前字节严格校验完整提交。正常的 Pi 写入只在原提交成功后追加索引；范围读取只检查受控路径和文件是否仍对应已验证提交，不重复读全文件。路径、文件身份和变化标记不用于信任未知字节。分支切换、历史编辑、迟到的接纳证明或秘密变化会重新投影；活跃分支上压缩前的记录仍可翻页。并发提交时不发未核对的新快照，原游标可在提交后重试；完整前缀改变时才要求重载。索引不保存独立授权的正文，每次使用仍核对当前授权、正文版本和脱敏秘密。

任务、按会话隔离的历史以及离线证据仍走原来的字节校验，不借用统一 Router 索引。原 Pi 快照缓存的原始字节总预算为 32 MiB；Web 原投影缓存的序列化总预算为 32 MiB、最多 4 项、12 秒有效（普通会话每项最多 8 MiB）。这些缓存只在实际字节及读取身份相符时复用。轻查询仍绑定底层持久化身份、已认证浏览器、端点、会话、当前秘密和过期时间。

## Web 钉钉渠道新增与编辑

认证安装操作者可在「渠道」页新增群聊或私聊配置，并通过卡片编辑已保存配置。新增时填写唯一渠道标识、会话类型、按 ID/名称的单目标、外发授权及可选显示名称/职责；无需填写 profile。Host 只经可选插件解析 Bot 运行环境当前登录账号：全列表必须恰有一个 `isCurrent:true`，该账号所属组织恰有一个 `isOrgCurrent:true` 且为同一账号；其他组织各自的当前账号不构成歧义。未登录、无全局当前标记或上述标记歧义/不一致时拒绝保存，不回退到首项、最近项、浏览器、环境变量或默认账号。名称解析和账号绑定在正常重启后的既有可选插件流程完成，不在 Web 中登录厂商账号。账户模式固定为 `system`，不接受秘密、环境变量、任意 `binding` 或 `executable`。

接入依赖中的 `contact +search-user` 当前按 DWS v1.0.63（`4cd5d053`）的 composite 响应解析：外层须为 `ok:true`、`outcome:"success"`，`data` 内含 `count` 与 `users`，计数须与用户数组一致；失败、部分或不完整结果拒绝。此结构仅用于该查询；`profile list`、`contact user get-self` 等原子命令保持各自原始响应合同，不全局解包 `data`，不回退接受缺少外层成功状态的裸 `users` 响应。`chat conversation-info` 使用 MCP 原子响应，要求 `success:true`，从 `result.conversationInfo` 读取身份，继续严格校验会话 ID、群聊/私聊种类与绑定漂移；不把裸 `result` 或 contact 的 `data` 当作该身份结构，失败或不完整结果拒绝。响应适配不代表当前渠道已接入，仍须在正常重启后核实账号、目标绑定与监听终态。

`POST /api/channels/dingtalk` 只接收 `{channelId, conversationType, targetKind, target, name?, prompt?, writesAuthorized?}`，会话类型为 `chat-room` / `chat`，目标方式为 `id` / `name`。它沿现有同源 cookie、Host/Origin 和 CSRF 校验，由持有本安装锁的 Host 在配置锁内原子保存，只新增、不覆盖，不从 live Web 派生离线 CLI 或绕过锁。非受控安装或保存端口不可用时返回 503 `CHANNEL_CONFIGURATION_UNAVAILABLE`，不会静默改写其它配置。

编辑使用认证 `GET /api/channels/dingtalk/:encodedId`，只回 `{channelId,version,name,prompt,conversationType,targetKind,target,writesAuthorized}`；名称与职责缺省为空串。`PATCH` 同路径，完整正文仅 `{expectedVersion,name,prompt,conversationType,targetKind,target,writesAuthorized?}`，ID 只取路径；`expectedVersion` 为 GET 的 64 位小写 SHA256，Host 在原配置锁内对保存整 row 做 CAS，不能覆盖新版本。账号继承已保存 canonical，不选择 OS 当前账号；浏览器不读写 profile、binding、env 或秘密。target/name trim，空 name 清除显示名；prompt 保留原字符串和换行，不 trim；专用详情保持原 ID/名称目标表达，不因内部绑定解析自动改成另一种填写方式。

PATCH 成功回 `{ok:true,changed,restartRequired,liveApplied,channel,detail}`；detail 与 GET 同型，`channel.savedVersion === detail.version`。允许 `changed:false`，仍以实际保存、加载与激活状态报告，不机械要求发生变化或待重启。版本过期为 409 `DINGTALK_CHANNEL_VERSION_CONFLICT`，保留原草稿，只在明确点击重新加载后换入新版本；目标仍有未决依赖为 409 `DINGTALK_CHANNEL_SWITCH_BLOCKED`，保留草稿并先处理旧依赖。未找到为 404 `DINGTALK_CHANNEL_NOT_FOUND`，输入拒绝为 400 `DINGTALK_CHANNEL_REQUEST_INVALID` / `DINGTALK_CONFIG_INVALID`。沿原同源、认证、CSRF 与配置关闭排空，不新增编辑绕锁端口。

名称/职责及同一实际目标编辑保留 binding、ingress 游标、deferred 和外发配置；真实身份切换按插件私有存储隔离新旧身份，新目标外发关闭，旧任务、会话、Pi、SQLite 与冻结投递不迁移或重定向。保存时与旧 Host 排空后的冷启激活点都检查旧未决依赖，不以健康、暂停或 idle 代替，不清 unknown、不重放旧动作。职责可能参与后续任务推理，不承诺只影响新任务。

列表 `savedVersion` / `runningVersion` 分别报告保存与当前加载版本；不同则待重启，相同只证明已加载，钉钉 `liveApplied` 还要求真实绑定激活完成。`runningConnectionState`、`runningErrorCode`、可选 `runningConnected` 及加载后的 `runningName` / `runningConversationType` 独立报告当前插件状态，不用保存配置的待重启状态盖掉旧插件健康。冷启被未决依赖阻止时为 `connectionState:error` / `errorCode:DINGTALK_CHANNEL_SWITCH_BLOCKED` / `liveApplied:false`；不能将重复重启当作解除依赖，保存版本一致也不能声称新目标已接入。

新增固定 `enabled:true`、`listen:true`，`writesAuthorized` 缺省为 false；显式布尔值映射到 `dingtalk_writes_authorized`，拒绝字符串、数字或 null。编辑遗漏该字段保留原值，明确 true/false 则授权或撤销；目标表达或会话类型变更与开启授权不能同次提交，请先保存目标，再重新编辑授权。授权包括正常回复、通知和附件及已排队未发送通知，保存后正常重启才应用；关闭不撤回既有发送。成功回执含 `restartRequired:true`、`liveApplied:false`。GET 渠道安全行能读回已保存未加载的渠道，显示 `pending-restart` / `connected:false`，不返回 profile、目标、绑定或凭据。钉钉行的 `writesAuthorized` 仅报告已保存配置的外发授权，不能视为当前可发送；已有渠道可能已获外发授权，不因新渠道默认关闭而改写它们。按现有运行手册正常排空并重启才应用新增配置，不把保存、真实接入、发送验收混为一体。

重复 ID 返回 409 `DINGTALK_CHANNEL_EXISTS`，输入错误返回 400，均保留草稿且不覆盖已有配置。账号校验在配置写入前完成：未登录、无当前账号或当前账号歧义分别返回 409 `DINGTALK_AUTH_REQUIRED` / `DINGTALK_CURRENT_PROFILE_NOT_FOUND` / `DINGTALK_CURRENT_PROFILE_AMBIGUOUS`，不触发 Web 登录失效；命令不可用或查询失败返回相应 503，响应异常返回相应 502，均明确拒绝并保留草稿。500、断线或不完整成功响应按写结果未知处理，页面只读按原渠道标识核对；GET 同 ID 存在不能证明本次账号/目标已写入，缺席也不解锁重发。不要自动重发 POST、自动换 ID 或通过删除锁处理未知结果。认证换代清除表单并使旧异步回执失效；聊天草稿容器不因此重建。新增与编辑可保存外发授权配置，不实现热加载、删除/启停或真实厂商代发按钮。编辑 500、断网或不完整成功回执同样按未知锁定，只读 GET 比较准确字段与版本；仅新版本与提交字段逐项一致可确认当前保存配置一致，版本未变或字段不符继续只读，不判定原提交未发生，不重发 PATCH。

## 安装权限

Night Bot 按启动进程的操作系统账号权限直接执行，不提权，也不提供 Bot 工作区或进程隔离。不再提供配置档位、人工审批或自动审批。旧安装里的 `permissionMode` 保留在原文件中供回退，但当前版本不读取该值；旧审批不会恢复或自动重放。操作系统、容器、渠道认证、工具调用绑定和业务授权边界仍有效。

## 私有设置

通过 Web 右上角「设置」管理模型路由、角色模型和工作原则。模型路由配置保存在安装配置，私有凭据独立存储，运行模型配置需按正常流程重启后才切换。Router 和执行会话的工作原则通过两份固定文件独立维护，不需要重启；详见[共享设置](shared-settings.md#会话工作原则)。

## 升级、停用与诊断

- 正式升级基于已合并代码，并按既有运行手册停机/备份/升级；构建后带上同一版本的 `dist/`。
- 停用：先运行 `node bin/night-bot-config.js data/config/config.json web --enabled false --channel-id local-web --check`，再以相同参数去掉 `--check` 保存；沿用实际渠道 ID，按运行手册正常重启。也可手工将该实例 `enabled` 改为 false。不要删除 data；待核实回执不自动重放。仅停止浏览器不需要重启 Bot。
- 停机排障：等待 Host 关闭终态；Web/HTTP 已停或框架清理已返回均不证明 Job/进程已排空。前置关闭失败仍会尝试后续清理并聚合原始错误，保留根依赖与安装锁；任务关闭失败时保留 resident runtime/store。无 journal 的临时 Job 同样需要确认运行中的 producer 已排空；取消抛错、排空未知或结局日志出错时，不能通过删除记录清除阻断。不要手删安装锁、重放原动作或强制退出制造关闭成功。
- 端口占用：选空闲的 `config.port`，不要终止无关进程。已有 token 文件/存储目录被链接、权限不符或结构异常时会失败关闭；不要通过放宽权限绕过。
- 渠道状态：`connectionState` 只显示 Host 白名单阶段，缺省为 `unknown`；`connected` 只来自适配器真实健康布尔值，不由 `enabled` 推导。等待认证仅返回 `CHANNEL_AUTH_REQUIRED`，适配器错误仅返回 `CHANNEL_ADAPTER_ERROR`；不把原始 `lastError`、路径、登录数据或配置透传页面。状态展示不替代真实连接、发送和回读验收。
- Web 登录和 `/health` 正常不证明模型可用。消息已接纳但迟迟未回复时，先用 `node bin/night-bot-config.js data/config/config.json show` 核对所选 provider/model，再用 `node bin/night-bot-auth.js data/config/config.json describe-ref YOUR_PROVIDER_CREDENTIAL_REF` 核对该 provider 实际引用的凭据来源/存在状态（替换为配置中的引用名；OAuth 可用同一 CLI 的 `list` 查看凭据描述）；凭据存在也不保证未过期或网关接受。缺凭据、401 或 `session_expired` 应按既有认证流程处理，不把 key 贴进浏览器或日志，不重发已接纳请求。元数据读取不构成模型连通实跑。
- 503 `WEB_ASSETS_NOT_BUILT`：在相同代码版本的独立包安装并构建。不要把这个错误解释为 Bot 未启动。
- 401：登录失效或 token 不符。403：检查是否用了日志中的 127.0.0.1 地址与同源页面。未知接纳/发送：查同 requestId 的回执，不新建请求重放。

同浏览器多标签重新登录导致 `CSRF_INVALID` 时，页面只读查询当前会话并同步 CSRF，保留草稿让操作者决定重试，不自动重放写请求。退出和重新登录按顺序完成，避免旧退出响应清除新 cookie。聊天最新接纳状态按 SQLite 写入顺序判定，不依赖随机请求 ID 或系统时钟先后；没有新增核心字段或 Web 数据库迁移。

概览五个区块独立返回结果，局部错误在 `sectionErrors` 标出；单一渠道 health 或会话读取异常不会使其他区块不可见。任务结果、时间线及补充留言采用显式展示字段投影，保留已获权的业务路径并隐藏标注的凭据；Bot 原始记录保持不变。

## 正式执行历史与正文

渠道聊和 Web 对话显示原消息和回复，不在对话页内嵌 Router 或关联任务列表。侧栏「Router」的一份执行记录读取统一 Pi 会话，不按渠道拆分；任务执行记录在自己的详情页。换代、压缩或分支后，只显示实际可读取的历史。

`GET /api/chat/:id` 返回权威 `taskIds` 与 `taskHistoryStatus`；`ready` 配 `[]` 才表示没有关联任务，`null/unavailable` 或读取失败不转为空列表。当前 Router 页面使用 `/api/router/session`；既有会话专属入口与兼容查询 `/api/chat/:id/tasks/:taskId/session` 仍校验任务属于该 Chat 的认证 conversation，不表示当前对话页仍内嵌任务组；未关联统一返回 404 `CHAT_TASK_NOT_FOUND`，不接受任意 session ID。任务详情仍用 `/api/tasks/:id/session`。执行界面沿既有 `stream=1` 连续流默认载入最近 200 条，通过 `checkpoint` 校验已授权前缀并增量追加或向前补读；分支、压缩或内容改写时拒绝拼接并要求重新获取。原 offset API 仍每页最多 50 项并绑定 `revision`，不跨版本拼接。工具结果必须与同一 session 内准确的调用及工具名配对，再按服务端稳定身份合并；孤立、重复 ID 或名称冲突的结果保留事件与状态，不猜测正文。只有调用而没有已提交结果时显示「结果未记录」，不宣称正在执行。Host 对工具输入和结构化回执按工具、字段和类型投影；所有调用名称保留，未知工具及字段明确提示缺少展示契约，不透传其任意正文。系统指令、原始参数对象、权限/环境、凭据和私有元数据不公开；模型实际返回的可读 thinking 独立展示且默认折叠，签名和不可读推理不透传。

Web 受众是安装 token 认证后的单操作者，安装级任务/session API 提供任务检视权；Chat 专属入口另校验 conversation 关联，不向群成员发布。对同一任务严格已提交 journal，文件、命令、作业、工作目录、待办与网页工具经 exact call/name 配对后展示业务 text，包括错误正文，保留业务路径及网页地址；JSON 业务文件无需脱敏时不改写原空白。秘密继续脱敏，details、二进制和未知字段不透传。memory/skill 历史正文保持独立权限，不扩大 learning reader binding、scope、version 和 403/409 授权链。首段及续页使用同一投影，不通过续读恢复隐藏字段。

任务 session 响应新增 todos 展示投影：只选同一会话最新已提交 planning/todos 回执的事项文字、状态、时间和 opaque 来源，不新增核心状态或数据库表。未提交调用不影响清单，分页及压缩不丢失回执，任务终态不覆盖模型待办状态。前端共用 ExecutionHistory 卡片，撤权时一并隐藏。升级需同时更新服务端与 Web 构建，按正常运维规程应用；只刷新旧服务端页面不能获得新投影。

长正文使用同一授权入口下的 `/session/messages/:messageId`，按该条投影的 opaque ID、`revision` 和脱敏后 UTF-16 offset 分段读取，每段最多 16000；不接受任意路径、URL 或 session ID。页面显示记录来源及当前段范围，复制按钮只复制已展示段。网络恢复只重读服务端历史，不重放接纳或外部效果。

### 执行记录性能排查

任务详情和 Router 共用执行记录界面。若看到重复气泡，先比较完整分页的消息身份和页面气泡数量；更新含修复的 Web 构建后无需清理历史。排查偶发报错时保留发生时间、HTTP 状态、错误码和 `Server-Timing`；复测如用手工请求，有正文凭证时须和游标一起携带，漏传导致的 409 不能当作页面故障证据。

任务详情与 Router 的执行记录会在翻页和空轮询时复核页面持有的资源正文。普通 Skill 先核对安装目录；同一请求内，记忆索引、条目和 learned Skill 状态共用同一次 Bot 记忆锁，最后核对有效期及支撑。不同的记忆正文最多四路并行读取，重复引用只读一次。每条仍核验当前文件路径、哈希和版本；正文不跨请求缓存，变化或撤销仍使旧页失效。认证历史响应的 `Server-Timing` 只提供固定的计时项和毫秒数，不含资源标识、路径、正文或持锁者信息。排查时用实际会话加载到同一尾游标，并用该页面返回的正文凭证轮询。先确认 `items` 为空、会话与总行数未变，再比较这些项：

- `permissions`：本次独立资源复核总耗时。`resource_binding_wait` 是等待记忆绑定就绪；`resource_skill_scan` 是普通 Skill 的目录盘点；`resource_memory_batch` 是一把锁下读取记忆索引、条目和所需的 learned Skill 状态的总耗时。没有进入的分段不出现，局部解析与正文比对仍计入总耗时。
- `memory_wait`：累计获取共享记忆锁的耗时，其中 `memory_lock_queue` 是同进程排队，`memory_lock_retry` 是发现租约目录已存在后的检查与重试，`memory_lock_write` 是原子写入锁记录（含文件同步及 Linux 的目录同步）。三项之外仍有父目录检查、建锁目录和进程身份读取等成本。`memory_lock_release` 单独记录释放租约，不属于 `memory_wait`。
- 锁分段已经包含在相应资源分段及 `permissions` 中，不要重复加总。耗时是实际经过时间，某段变长不单独证明磁盘慢或某项工作持锁。通知交付前的来源版本复核复用任务账本的会话、消息和版本索引，不再加载整个会话的来源正文；不改通知授权、顺序、留置或未知发送回读。无需新配置或账本迁移。

## 自进化历史与缓存

自进化列表由可选 Web 服务每五分钟采集完整元数据、从自己的带索引元数据文件缓存提供分页，不再每次进入或切换分类就扫描全量日志。Skills 卡片总数取自同一快照的技能分页索引；已有缓存无需迁移或重新采集。文件位于 `data/cache/web-console-<channel hash>/evolution-<identity hash>.pages`，权限仅限安装账号；内容已脱敏，不含记忆／技能正文、私有匹配路径或凭据，且不写业务账本或 Bot 底座统计。缓存按安装／来源目录、Web 渠道、操作者和令牌指纹隔离。缓存可重建，备份可排除；仅清理停止后的对应 Web 缓存，不删除记忆库或其锁／pending 文件。

历史使用统计另存于同一目录的 `evolution-usage-<identity hash>.sqlite`。每个源日志及其精确会话身份对应一条 `session_usage` 记录，保存日志指纹、依赖指纹、规则版本、条目数、计数/时间/覆盖结果和计算/使用时间；不保存正文、凭据、私有路径或事件 ID。依赖包括来源库、portable 解码能力、认证 scope、资源匹配/内容版本和未决调用预算。未变文件仍走原生当前字节指纹校验，命中后复用统计；变化文件只在严格完整解码、身份核验及整份扫描成功后替换结果。覆盖中的 `sessionsRead` 包括已验证复用会话，`sessionsReused` 单列复用数；复用仍占用原条目预算。不可读、未提交尾、身份冲突和超限继续明确标记 partial，不用旧记录伪装本轮完整。

数据库使用短事务和 DELETE journal 模式，运行中可能短暂出现 `-journal`；主文件与标准辅助文件均检查路径、链接和权限。LRU 最多保留 128 条、32 MiB 结果 JSON，淘汰仅影响可重建缓存，删除页自动回收；这不是扩大历史统计覆盖范围，也不因本轮未扫描就认定源文件已删除。单行校验或格式损坏会严格重算；数据库整体损坏或不安全路径使刷新显式失败，旧页面快照保留。需重建时先正常停止对应 Web，再核对并仅移除上述身份对应的统计数据库及其辅助文件，按既有流程启动；不得删除业务 SQLite、原日志、记忆、锁或 pending。旧代码可忽略新增缓存，代码回退无需业务数据迁移；不创建备份、不导入历史业务数据。

无缓存首次采集与已有缓存的到期刷新都合并并发请求。一次采集失败后最多再试三次，间隔 1、2、4 秒；安全路径、权限及格式错误直接停止。失败保留最后成功文件及时间，下轮五分钟继续；页面明确标记旧数据，手动「刷新记录」可立即采集。普通 GET 返回缓存，`refresh=1` 是认证操作者的显式采集；正文继续走独立版本绑定的实时授权入口。Web 停止清理定时器、取消重试退避并排空采集，不启动模型、不恢复或重放业务。 原子发布前会短暂暂停新分页，等待在途分页完成后关闭旧读句柄，兼容 Windows 文件替换；替换失败时只重新打开身份、大小与修改时间均匹配的旧文件。旧文件已被替换或不再安全时拒绝读取，不返回伪造的新快照。

复盘读模型为 `/api/tasks/:id/learning`。列表只含真实复盘及变更元数据；`applied` 以实际记忆来源或当前有效技能证据确认，候选和未应用记录独立标明。不可读返回 `unavailable` 与空缺数据，不伪造空列表。私有正文不随列表下发，仅 `/api/tasks/:id/learning/changes/:changeId?version=...` 按浏览器认证身份的实际 scope 校验；无权 403、版本不同 409。这些历史接口不代表当前任务详情仍有复盘卡片。记忆和 Skills 在「自进化」查看，与任务会话正文分开。

## 渠道原始文件验收

在已授权的测试渠道发送小型 PDF/Word 附件，再让任务读取附件内未在指令中透露的校验码和数值。插件应下载原件，Host 在本任务 `materials/` 保留文件，正式模型材料视图包含 `file.name/mediaType/path/bytes/sha256`。核对原件长度和 SHA-256，并核对实际工具读取结果；不要把仅有 fileId、材料 unavailable、模型自行下载或任务 completed 当作端到端通过。

任务附件单件上限 200 MiB，后台补取最多 600 秒；内联解析仍限 8 MiB，较大的可下载件按原件保存。知识库不设单件文件大小上限；材料是只读输入。使用现有解析器时从受控路径读取，Python 应加 `-I`，不要在下载目录中启动解释器或执行附件。无需增加 DWS 账号或复制凭据。PNG/TXT/XLSX 保留原处理方式；PDF/Word 原件可达不保证环境安装了所有解析器。历史失败快照不自动重建；复验发送明确的新样本，不改旧账本。

群内交付另核对通知 delivered 和独立平台回读，结果正文避免暴露内部任务/会话/来源编号。unknown 通知只做原链路回读，不能重发或放宽外发门禁。

## 开发与隔离验收

```powershell
pnpm --dir packages/web-console test
pnpm --dir packages/web-console build
pnpm --dir packages/web-console test:browser
```

浏览器脚本使用本机 Edge、真实插件 HTTP 和显式隔离样例，自动关闭服务并清理临时数据；不需要真实 DWS 或模型凭据。若端口 3081 被占用，先确认是否本任务遗留，不杀其他服务。截图是样例验收证据，不是生产状态。

可手动运行 `node packages/web-console/test/preview.mjs --port=3082`；此脚本打印**仅测试**令牌，Ctrl+C 退出。演示脚本仅用于开发，不参与插件生产入口。

`pnpm --dir packages/web-console dev` 在 18999 提供 Vite 开发页，将 `/api` 代理到本机 3080 的可选插件。开发代理重写目标 Host/Origin，生产插件的同源规则保持不变。正式运行直接由插件托管构建产物。

### Router 学习维护后的回复与清单核对

Web 单聊最终回复即使显式 `recipientActorIds: []`，渠道封装也会在缺少显式 actor 时从 Host 冻结的 `sourceRef.actorId` 解析当前认证对端；来源必须属于同一 conversation 的 participants。该身份只用于单聊传输归属，不补引用、不提及，群聊路由不变，Web transport 的 sender/channel/conversation 校验不放松。

升级不会改写旧冻结 payload、digest 或 unknown 收据，也不自动重发。若旧回复在 Web 账本中不存在，映射修复后的只读回看仍不能证明已送达；保留 unknown 并按独立恢复流程核对，不能把“底层已持久化”或分诊承接答复当作最终成功确认。

学习 Skill 清单和核心 provider 共用支持判定：Router 来源有效的活动记录应为 applied；任务复盘记录仍依赖当前保留的 experience，坏来源仍 unsupported。手动刷新后核对状态、活动数与显式正文读取；删除后清单和派生目录都应消失。此检查不制造经验记录或增加使用次数，部署结果须另行验收。


## 报错反馈现场取证

反馈调查按单次同意创建独立的只读 Pi 会话，不开放 Shell、任意路径或业务写入。升级这一服务端能力需要按本机运行规程正常更新与重启 Host；不需要改现有定时记录，不因升级重发消息或提交 Issue。

- 标题和描述共同参与本机匹配；`discover` 同时返回匿名消息、业务任务和原生定时候选，也可通过 `target: messages/tasks/schedules` 定向查询。名称、消息和指令正文不进入证据输出。
- `continuations` 是后续 `discover` 参数，必须原样使用：其中的匿名 cursor 绑定本次调查的原查询、目标和位置，不能混入其他 query。任务/定时候选顺序在同次调查同查询内固定，不随周期到期重排或任务归档移动；选中后的详情仍实时检查是否保留。无 alias 的 messages offset 用于会话目录翻页；带匿名 conversation alias 时 offset 用于该会话消息续查；tasks/schedules offset 用于各自匹配目录。首批仍限制为 20 个会话各 100 条消息，单类最多返回 10 个候选，后续可续查，不再固定三次后终止检索。候选快照在单次调查内累计最多 10000 条、2 MiB 序列化元数据；超限返回固定失败并保留其他来源，不缓存半份候选。该限制约束保留快照，底层 catalog 仍是全目录读取；消息 offset 续查绑定查询词但不是跨页事务快照，持续进件时可能重叠。既有单次调查总调用/输出预算仍生效，达到预算必须保留未完成结论。
- `query-failed` 带固定的 `reason` 与 `correction`。原文片段无效时修正查询；别名无效时先定位、再用返回的对应类型别名。某一路检索失败会保留其他来源的候选；不得将失败记为无记录，也不公开原始异常消息。
- Pi 原生补试同一会话内的当前模型请求：最多 3 次（首次加 2 次补试），不再叠加底层传输补试。链路查询和文件读取只对明确暂时性 I/O 错误补试失败的那次读取，最多 3 次；仍失败时保留其他证据。诊断补试不适用于 GitHub 提交。
- AI 调查进入 `failed` 时，在 Host 服务日志搜索 `feedback collection failed`，用页面的诊断编号关联 `reportId`。日志只含 `reportId`、`stage`（`prepare-input` / `resolve-model` / `prepare-evidence` / `diagnose` / `format-preview`）、固定 `code` 和 `elapsedMs`。`FEEDBACK_MODEL_TIMEOUT` 是最终模型请求报超时，`FEEDBACK_DIAGNOSIS_DEADLINE` 是整轮 15 分钟时限用完；未识别的异常记为 `FEEDBACK_COLLECTION_FAILED`。不记录反馈正文、模型原始输出、错误堆栈或凭据；正常取消、草稿过期和 Host 停机不记失败。旧版本没有留下的错误不会回填。
- `journal` 先校验已提交会话、归属及调用和结果配对，再按 `view: errors`（工具标记失败）或 `view: skills`（技能调用、文档读取、可信读回执及版本提醒）筛选分页。读回执须匹配原调用和结果；文件读取与版本提醒不代表技能已加载。任务技能首屏提供最后已提交分支的匿名摘要，比对同名成功调用的正文与来源，并统计两次成功之间留痕的提醒和失败；其余分支仅供明细查看，关联消息窗口不做跨窗比较。相同返回不意味着引用文件未变。`refreshContext` 来自 Pi 两次调用前的官方历史投影：`retainedPrompt` 指同一已提交来源（原生提醒、系统提示或压缩检查点）仍点名该技能；`priorSuccessInContext` 指第二次调用前还保留未改写的上一成功结果。没有该字段表示未证实存在同一提示，不等于确定没有提示。该核对不会恢复任务、调用模型或记录私有提示，也不能证明实际发送给厂商的上下文或模型因果。未留痕、未授权或未匹配的异常不可据此排除；不披露技能名、路径、版本值及结果原文。
- task 证据可沿精确 conversation/source/version 反查消息；schedule 证据直接读取原生目录，报告单次/循环、保存的周期/时区/规则、当前状态和最近接纳投递时间，不把接纳视为执行完成。定时停止条件未结构化，指令正文不披露，草稿必须保留该项未核实；已删除定时不在目录中，无匹配不能证明从未创建。
- `code_search` 先整体脱敏再搜索，结果在同次调查同查询内固定；`code_read` 按行及 `characterOffset` 续读长行，同时返回 `nextOffset`、`nextCharacterOffset` 和原文件哈希。详情仍实时读取磁盘，哈希不同的页不能拼成一个版本。源码最多扫描 3000 个文件、8 MiB，单文件最多 256 KiB；本地快照累计最多 10000 项、约 200 万序列化字符，触顶明确不完整。并发同查询共享构建中的快照。
- `logs` 完整扫描目录后只保留最新六个文件各 64 KiB 尾部的公开投影，页内最多 10 项；query 只匹配公开投影，不泄露私有正文是否存在。JSON/普通文本中的受控时间、耗时和错误码可见，堆栈完整路径须属于实际产品源码。快照不随日志增长重排，轮转、不可读目录或文件通过 `skipped` 披露，不能将部分结果当完整历史。
- 源码和日志的文件读取共享已打开句柄的路径/身份检查，拒绝越界、符号/硬链接和父目录替换。Linux 依赖 `/proc/self/fd`，Windows 使用既有 koffi 与系统句柄路径，macOS 使用 F_GETPATH；其他平台失败关闭。短读累计至固定边界，提前 EOF 或源码读取期间变化显式失败。
- errors 只计最近三个日志尾部中允许公开的固定错误码，每文件最多 32768 bytes，同样披露 `skipped`；`counts: {}` 不表示系统无错误。
- Pi 原生在连续调查的下一次模型响应前检查压缩；应用不添加第二个压缩循环，也不把摘要预解析的凭据重新作为 API Key 传回 ModelRuntime。取消仍中止全部调查；模型未给出有效分析但已取证时，保留未完成草稿，不能据此认定根因。输出 `length` 终态也显式标为不完整。默认正文以原因判断开头，原问题描述位于诊断之后。详细证据仅在当前认证预览中展开，不随正文复制或提交。正文引用的证据在预览中完整展示或逐项列为“未附证据”；没有可核对的引用时，证据明细仅供人工核对。最终 48000 字符预览预留问题描述并明确提示裁剪。草稿经操作者审阅，再独立确认后才能提交。

定向回归（不使用真实厂商账号，不外发消息或 Issue）：

```powershell
node --experimental-test-module-mocks --test test/feedback-chain-evidence.test.js test/feedback-local-evidence.test.js test/feedback-diagnostic-contract.test.js test/pi-feedback.test.js test/pi-feedback-session.test.js
```
