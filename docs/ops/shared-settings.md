# 同一配置服务：Web 与无 Web CLI

Web 表单不执行 shell 命令。Web API 与 CLI 调用同一套配置服务，复用验证、版本检查、配置锁、凭据存储及 Host 渠道生命周期。无 Web 时，Bot 的 resident 服务仍可运行；它不依赖 Web 渠道插件。

## 两种运行方式

- Bot 停止时：`night-bot-config` 管理全局/角色模型、权限默认值和 Web 监听配置；`night-bot-settings` 管理外观、凭据和新自定义渠道。`night-bot-settings` 的离线写入需要独占 Host 锁，不会启动模型、业务会话或插件。`night-bot-config` 保留只修改保存配置的行为，共用配置锁；正在运行时不会把它当作热生效。
- Bot 运行时：`night-bot-settings CONFIG ACTION --live` 使用已有 resident 的本机认证入口。无需 Web，也不创建第二个 Host。渠道编辑、启停、删除及钉钉新增/编辑必须使用此方式，保留任务依赖、绑定身份、未知效果、排空和回滚检查。
- 默认不使用 `--live`，避免连接失败后自动改磁盘。连接中断可能已经提交，CLI 报告不确定结果，不自动重试。先用只读命令核对。

`CONFIG` 指向该安装的 `data/config/config.json`。参数中的 JSON 文件只放非秘密配置。模型 Key、GitHub token 不接受命令行值，`secret ... replace --confirm` 从隐藏终端提示或一行标准输入读取；不回显密钥。OAuth 和任意命名凭据引用继续使用已有 `night-bot-auth`，共享 NativeCredentials/Pi authentication 服务。

```sh
# 停机配置，--check 不写文件、锁、目录或凭据。
node bin/night-bot-config.js CONFIG role-model --role router --provider PROVIDER --model MODEL --reasoning-effort high --check
node bin/night-bot-settings.js CONFIG appearance --name 'My Bot' --icon moon
node bin/night-bot-settings.js CONFIG secret --kind model --action replace --confirm
node bin/night-bot-auth.js CONFIG set-ref MY_CHANNEL_TOKEN

# 没有 Web 界面，也可管理正在运行的 Bot。
node bin/night-bot-settings.js CONFIG show --live
node bin/night-bot-settings.js CONFIG plugins --live
node bin/night-bot-settings.js CONFIG appearance --name 'My Bot' --icon leaf --live
node bin/night-bot-settings.js CONFIG secret --kind github --action replace --confirm --live
node bin/night-bot-settings.js CONFIG channel-list --live
node bin/night-bot-settings.js CONFIG dingtalk-get --channel-id work-room --live
node bin/night-bot-settings.js CONFIG channel-save --json-file custom-channel.json --live
node bin/night-bot-settings.js CONFIG dingtalk-add --json-file dingtalk-new.json --live
node bin/night-bot-settings.js CONFIG dingtalk-edit --json-file dingtalk-edit.json --live
node bin/night-bot-settings.js CONFIG channel-enable --channel-id work-room --enabled false --expected-version VERSION --live
node bin/night-bot-settings.js CONFIG channel-remove --channel-id work-room --expected-version VERSION --confirm --live
```

`show` 返回外观、模型、角色模型和凭据状态，不返回密钥。`plugins` 返回插件声明的字段及可编辑配置。`channel-list` 只返回类型、标识、启用状态和渠道版本；删除、启停需要此版本。钉钉编辑需要 `dingtalk-get` 的版本及完整可编辑字段。外观、凭据、角色、自定义渠道、全局模型和 Web CLI 未指定版本时会先读取版本，然后按该版本保存；并发变化会拒绝，不覆盖新值。

自定义渠道 JSON 与 Web 表单一致：`type`、`channelId`、`enabled`、`config`、可选 `createOnly` 和 `expectedVersion`。`config` 只允许插件清单声明的非秘密字段；`credential-ref` 是引用名，不是密钥。停机只允许创建没有历史渠道记录的新实例；修改既有实例或复用历史标识需 `--live`。无生命周期支持的插件可能要求重启，或拒绝在线编辑，不能把磁盘写入声称为即时生效。

钉钉新增 JSON 与 Web 一致：`channelId`、`conversationType`（`chat`/`chat-room`）、`targetKind`（`id`/`name`）、`target`、可选 `name`、`writesAuthorized`。编辑另需 `expectedVersion`。切换目标时不允许同时授予写权限，仍需真实账户/目标绑定，保留旧渠道的补拉和任务边界。

新 CLI 也提供 `model`（`--provider --model --api --base-url --key-env`）、`role`（`--role --provider --model --reasoning-effort`）、`web`（`--enabled --host --port --public-origin --channel-id --sender-id --operator-name`）。

## 同一路由的 API、密钥和多个模型

Web 在同一「模型与 API」卡片中按 provider 选择路由，配置 API 地址、协议、该路由密钥及模型列表。`model-list` 返回脱敏 API 配置与凭据状态，不返回密钥、头部或凭据引用名。环境提供的密钥只读；共享同一凭据引用的路由会列出 `secret.sharedWith`，更换或清除会影响这些路由。

```sh
node bin/night-bot-settings.js CONFIG provider --provider PROVIDER --api openai-responses --base-url https://api.example.invalid/v1 --live --check
node bin/night-bot-settings.js CONFIG provider --provider PROVIDER --api openai-responses --base-url https://api.example.invalid/v1 --live
node bin/night-bot-settings.js CONFIG secret --kind model --provider PROVIDER --action replace --confirm --live
node bin/night-bot-settings.js CONFIG provider --action create --provider new-route --api openai-completions --base-url https://api.example.invalid/v1 --model MODEL_ID --live
```

`provider` 只修改指定路由的协议/地址，不改变默认模型或角色，也不把官方隐式目录变为白名单。新建路由必须提供唯一标识、协议、地址和首个模型；凭据使用现有 Pi provider 记录。省略 API/地址字段保留原值；空串撤销显式覆盖，仅在官方默认仍能解析完整目录时允许。官方内置协议可能不在可选自定义协议中，保持默认即可保留。每个模型的元数据保持原样，运行时仍按原 Pi 路由解析规则决定有效协议和地址。

`secret --kind model --provider PROVIDER` 使用选中路由的凭据槽；省略 `--provider` 仍沿用全局默认路由，保留旧 CLI/API 行为。旧 `model` 命令仍设置全局默认；与只修改路由的 `provider` 操作不同。保存 API、目录后需正常重启，不热切换已有会话。


Web「模型与 API」和 `night-bot-settings model-list/model-entry` 共用同一配置服务，不另建 provider、密钥或模型注册表。`model-list` 返回安全目录、引用和配置版本；`model-entry` 修改已有 provider 下一个模型，不改变全局默认选择。真实模型 ID 由操作者提供，命令不会自动访问服务商发现目录或验证调用。

```sh
node bin/night-bot-settings.js CONFIG model-list --live
node bin/night-bot-settings.js CONFIG model-entry --action add --provider PROVIDER --model MODEL_ID --name '显示名称' --input text,image --live --check
node bin/night-bot-settings.js CONFIG model-entry --action add --provider PROVIDER --model MODEL_ID --name '显示名称' --input text,image --live
node bin/night-bot-settings.js CONFIG model-entry --action edit --provider PROVIDER --id MODEL_ID --model NEW_MODEL_ID --name '新显示名称' --live
node bin/night-bot-settings.js CONFIG model-entry --action remove --provider PROVIDER --id MODEL_ID --confirm --live
```

`--name ''` 清除显式别名。`--input text`、`--input text,image` 或 `--input image` 声明该模型的输入能力；`--input model-default` 移除显式 input，重新继承 Pi 内置模型或 provider.defaultInput，自定义模型两者都未声明时仅支持文本。JSON 请求使用 `input: ["text", "image"]`，`input: null` 恢复默认，省略保留原值；空数组、重复值与其它模态拒绝保存。`model-list` 同时返回解析后的 `input` 与显式 `configuredInput`（跟随默认为 null），仅包含非秘密元数据，不代表已对厂商视觉能力实测。ID/显示名称/输入能力以外的上下文、推理、兼容字段保留。官方 provider 没有显式模型列表时，首次编辑保留完整有效内置目录及已有 overrides，再持久化为显式列表，不因添加一项丢掉其余模型。已有显式列表按当前白名单维护，不自动扩为完整官方目录。删除须确认且至少保留一个模型。

默认、显式角色、legacy 任务配置和环境角色引用均受保护；有效持久任务默认选择也由现有 Host 核验。保存目录不会改变当前运行的会话，需按原流程正常重启。角色仍使用既有 `role` 命令及 `NIGHT_BOT_{TRIAGE,ROUTER,TASK}_{PROVIDER,MODEL,REASONING_EFFORT}`，不增加平行的环境配置源。`--check` 不写文件，API/CLI 均沿用 CAS、配置锁及结果未知不重试规则。

配置含 resident 时，删除或更改模型 ID 前须先保存明确的任务执行角色选择（或已有有效 task 环境覆盖）。这是为了避免旧任务默认配置入口在两个独立存储之间继续选回已移除模型；仅实时读取旧默认值不足以消除竞态。新增模型、修改显示名不需要这一步。网页会说明该限制；CLI 可先执行 `role --role task --provider PROVIDER --model KEPT_MODEL --reasoning-effort model-default --live`。

`--check` 支持外观、全局/角色模型、凭据、Web、及自定义渠道。它校验保存候选值，不承诺运行时一定可激活。钉钉绑定/切换、启停和删除不支持 `--check`，会直接拒绝而不执行。

## 入口审计

| 配置 | Web | CLI | 共同实现和实际边界 |
| --- | --- | --- | --- |
| 外观 | `/api/settings/appearance` | `night-bot-settings appearance` | `operator.saveAppearance`，相同 CAS/校验 |
| 全局模型（兼容接口，当前 Web 表单不使用） | `/api/settings/model` | `night-bot-config model` / `night-bot-settings model` | `saveModelConfiguration`；旧 Web 接口固定 `web-model` provider；CLI 仍可显式选择全局默认 |
| 路由 API | `/api/settings/provider` PUT | `night-bot-settings provider` | `saveProviderConfiguration`；显式选择已有 provider，或 action:create 新建，保留全局默认、角色与所有模型字段 |
| 路由内模型列表 | `/api/settings/model-catalog` GET/PUT | `night-bot-settings model-list/model-entry` | 共用安全目录投影和 `saveModelCatalogEntry`，ID/显示名增改删、引用保护、CAS，保存后正常重启 |
| Router/执行模型 | `/api/settings/role-model` | `night-bot-config role-model` / `night-bot-settings role` | `saveRoleModelConfiguration` 和相同 Pi 能力校验 |
| 模型/GitHub Key | `/api/settings/secrets/*` | `night-bot-settings secret` | `operator.saveSecret`，确认、路由版本锁、环境只读、NativeCredentials |
| OAuth/任意引用 | 无对应 Web 表单 | `night-bot-auth` | Pi authentication/NativeCredentials；不是独立秘密存储 |
| 自定义渠道 | `/api/settings/channels` | `night-bot-settings channel-save` | `operator.saveChannel`；在线共用 Host lifecycle；停机只创建新实例 |
| 钉钉新增/编辑 | `/api/channels/dingtalk` | `night-bot-settings dingtalk-add/dingtalk-edit --live` | 同一个 Host `channelConfiguration`，真实绑定和依赖检查 |
| 渠道启停/删除 | 渠道服务/Web 删除 | `night-bot-settings channel-enable/channel-remove --live` | 同一个 Host `channelConfiguration`，版本锁、排空、依赖和回滚 |
| Web 监听/操作者标识 | 无对应设置表单 | `night-bot-config web` / `night-bot-settings web` | `saveWebConfiguration`；不更换既有 actor，需重启监听 |
| 钉钉高级离线 provision | 无对应 Web 表单 | 既有 `night-bot-dingtalk add/set/env/enable/disable` | 保留高级账户/adapter 配置用途；共用 DingTalk validators、`updateConfig`、Host 离线锁和 ingress checkpoint；不是在线 Web 编辑的别名 |

## 安全及未验边界

运行时配置入口为 resident loopback 的 `POST /operator/settings`。只接受受限 JSON 命令、有效本机 Host、无浏览器 Origin、独立 settings operator capability；不接受 effect operator token。秘密文件位于既有私有 `data/secrets`，POSIX 所有者/权限、硬链接/符号链接校验和常数时间比较与 effect capability 共用实现。凭据本身不进入 URL、CLI 参数或输出。

这不是对同操作系统账号任意进程的隔离边界。`full` 模式的 shell 按该 OS 账号权限运行，能读取账号可读的配置/秘密；operator token 不能隔绝这样的任意脚本。Host 直接服务调用仍禁止模型 actor 修改配置。Windows 具体 ACL/内核隔离能力需另行实测，不把 POSIX 权限测试当作 Windows 认证。

更改配置不执行部署、不改变机器安全设置，也不声称所有配置热生效。真实第三方厂商账户、DWS 远端调用和 Windows 环境不由本地 fake/loopback 测试证明。

## 本轮验证

2026-11-10，本地 Node 测试：`node --test test/pi-settings-cli.test.js test/pi-effect-operator-http.test.js test/pi-channel-edit.test.js test/pi-channel-live.test.js` 共 36 项通过，0 失败、0 跳过。包括实际无 Web resident 接线、无模型请求、凭据脱敏、CAS、全目录零写检查、独立 capability、离线 Host 锁、历史标识/恢复标记拒绝，以及未知交付经 headless HTTP 删除/换目标时仍被原生命周期服务阻止。`check-coverage`、`check-production-imports`、`check-native-runtime` 和 `git diff --check` 通过。此处不代表全量运行时、真实厂商账户、视觉浏览器或 Windows 验证。

### 自定义模型的推理能力

在「模型与 API → 编辑模型 → 模型推理能力」设置可选深度。默认「自动识别」保留 Pi 官方模型能力；自定义网关别名无法自动推断后端能力，需要选择「自定义」并勾选服务商确实支持的级别。不会因为配置成功就证明 API 支持这些级别。

模型能力保存在原有 `providers.<provider>.models[].reasoningEfforts`，Router 与任务执行共用 Pi 解析后的目录。未修改能力的旧配置保持不变；已被角色选中的深度不能被移除。保存后正常重启生效。

渠道回复只使用当前写作角色的模型，不另调用模型复核。此变更无需配置或数据库迁移，按正常更新流程生效。历史冻结回复及未知发送继续按回执恢复，不手动改正文或重发。

CLI 使用同一入口（也支持 `--json-file`）：

```sh
node bin/night-bot-settings.js CONFIG model-entry --action edit --provider PROVIDER --id MODEL_ID --model MODEL_ID --reasoning-efforts '{"off":null,"low":"low","medium":"medium","high":"high"}' --live
```

`null` 恢复自动识别，`false` 表示不支持推理。对象键为 Pi 级别（`off/minimal/low/medium/high/xhigh/max`），字符串值为服务商实际参数值；`off:null` 允许关闭推理而不发送 effort 参数。未列出的深度不提供选择。可用自定义映射适配网关；Web 编辑保留已有映射值。

### 任务内置执行指令

任务内置执行指令随 Host 代码更新，与实例私有工作原则不同。按运行手册正常更新并重启 Host；不为此重放原任务或真实消息。核验实际任务决定和送达回执，不把进程重启当作任务完成。

### 会话工作原则

安装操作者可在 Web「设置 → 工作原则」分别编辑 Router 和执行会话的 Markdown 文件：

- Router：`data/config/router/AGENTS.md`，由整个 Bot 的常驻 Router 加载，包括每小时自检触发和自检核查结果回到 Router 的轮次。从下一轮开始使用，当前已在处理的一轮继续使用开始时的版本，无需重启。
- 执行会话：`data/config/execution/AGENTS.md`，仅任务执行会话在 Pi 上下文刷新时读取，沿用原有行为，无需重启。

两个文件互不覆盖，独立的自检只读核查和复盘推理不加载 Router 工作原则。已有通用与项目指令文件不变。未创建或正文为空白时，不为对应角色附加指令。文件属于安装持久数据，不应进入代码库。

通用阻塞处理随 Bot 内置提示词发布：执行会话只上报卡点，Router 在原任务明确授权时用渠道工具找人并通知，以送达回执为准。Router 工作原则只补充本实例约定，例如责任人无法确认时的兜底联系人；不重复通用规则，不写工具参数，也不以此授予外发权限。已有重复段落可在运行版本包含内置规则后移除，无需迁移账本。现场验收用获准的测试目标，核对任务阻塞、Router 查找和渠道送达回执。

保存只接受 UTF-8 Markdown（最大 64 KiB），每份文件独立校验版本，避免其他页面的旧草稿覆盖当前正文。版本冲突或保存结果未知时，页面保留草稿，须显式重新读取并核对。网页只操作两个固定文件，不接受路径，不提供任意文件管理。正文可能进入相应角色的模型请求及会话记录，请勿填入凭据；原则不会授予额外访问权限。无 Web 时可信安装操作者可维护同一文件；避免与 Web 保存同时直接编辑。

旧 `roleModels.triage` 仅保留配置原值，不再作为运行模型或 Web 可编辑角色；旧分诊环境覆盖不再生效。新渠道消息直入 Router，历史分诊 journal 和统计只读保留。
