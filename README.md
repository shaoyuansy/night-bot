# Night Bot

[官网与文档](https://zzusp.github.io/night-bot/) · [快速开始](https://zzusp.github.io/night-bot/guide/getting-started.html) · [使用教程](https://zzusp.github.io/night-bot/guide/usage.html)

基于 [Pi](https://github.com/earendil-works/pi) 的个人助理 Agent 初始化套件。

把任务交给自己的 Bot，通过可选的 Web 控制台或消息渠道持续协作。Night Bot 将任务执行、长期记忆、技能学习和定时工作放在同一个运行环境中；渠道负责接入，核心可以独立、无界面运行。

Pi 负责模型与工具迭代、会话历史和模型上下文。Night Bot 在此基础上管理消息路由、任务生命周期、权限、恢复与交付。当前使用锁定的 Pi 1.5.0 SDK，不是 Pi CLI 的封装，也不要求先安装 Pi CLI。

## 让 Night Bot 按你的业务方式工作

**模型和渠道接通后，先配 Router 和执行会话两套工作原则。** 所有渠道进入同一个 Router，渠道不单独配置提示词。不用每次交办都重讲背景、跟进方式和验收标准。

| 先配哪一项 | 在哪配 | 写什么 |
|---|---|---|
| **Router 工作原则** | 「设置 → 工作原则 → Router 工作原则」 | 怎么接活、跟进和回报。例如：同一故障沿原任务跟进，有核实结果或明确卡点再回报。 |
| **执行会话工作原则** | 「设置 → 工作原则 → 执行会话工作原则」 | 任务怎么做、做到什么才算完成。例如：先确认环境和运行版本，再查故障时段日志。 |

每处先写一两条平时会反复交代的要求，再用真实场景的小任务验证。一次性的要求直接发给当前任务；提示词不授予权限，也不要写入凭据。见[配置示例与生效时间](website/guide/configuration.md#工作原则)。

## 能做什么

- **一个 Router 接活，各司其职。** 网页和接入渠道的新消息都交给同一个 Router，不先分诊，也不自动回「收到」。小任务交给一个执行会话；复杂任务按实际需要拆开，派单时写清各工作线交什么、怎样算通过。同组会话开工时会拿到当前可联系的成员，可以直接交换材料、验证结果和返工意见。Router 负责跟进、续办、另派和对外回报，Host 提供工具、校验与回执。像是接续已有工作时，Router 用当前信息和必要的任务查询核对原目标，再决定续办或另派；明确的新交办不必先查历史。结果审查会对照本轮交接和取证结果，没有可执行的新路径时汇报结论或卡点，不因还有未知项就反复续跑。问进度不会打断原任务。Router 可直接补取已关联的渠道附件，交给任务的是本地材料路径。见[渠道与协作](docs/CHANNELS.md#常驻-router-与事项直连)。
- **遇阻先找对人。** 执行会话只把卡点交给 Router；原任务已明确授权联系时，由 Router 用渠道工具找人或群并通知，以送达回执为准。这是内置规则，实例工作原则只补充本地约定。
- **任务和渠道分开。** 不同渠道问到同一个仍在进行的只读排查时，如果各方都有权提出、范围相同且不依赖某个渠道的私有材料，Router 可以复用已有任务，并按各处的问题决定如何回报。执行会话不绑定渠道。在控制台的「Router」看统一处理记录，在「渠道」看各处真实收发，在「任务详情」看过程、结果或补充材料。
- **定时工作可接续原任务。** 在对话里交代何时执行一次或每隔多久执行；跟进已有任务时，在原会话明确指定任务，由 Router 决定到期是否续办原执行会话。旧排期可由原发起人在原会话要求补绑，保留计时、不补跑旧期。定时触发不自动发消息，也不绑定默认通知渠道。见[定时任务](docs/CHANNELS.md#定时任务)。
- **共享资料和经验。** Router 与执行会话共用[三层原生记忆](docs/MEMORY.md)，按需打开总索引、分类索引和正文。可复用的项目资料、判断和相关原件引用放在记忆，已验证的做法用 [Skills](docs/SELF-EVOLUTION.md) 保存。旧知识库走[离线迁移](docs/SHARED-RESOURCES.md)。待推进任务到期才提醒 Router，由 Router 决定如何推进；经验复盘跟随[每日工作日志](docs/WORK-LOG.md)，任务积压不阻挡 Router 的当日整理。日报的模型归纳失败时仍保留事实计数、来源索引和具体失败阶段。整理计划格式错误或明确截断时重新生成一次，失败收据会记录具体阶段。只从有证据的踩坑、绕路或纠正中提炼做法。只有 hot 条目自动带入上下文，冷热可直接告诉 Router 调整。见[冷热规则](docs/MEMORY.md#自动带入上下文的冷热规则)。
- **按需复核历史完成任务。** 本机操作者可先只读确认范围，再请 Router 逐条核对过往完成的任务。按证据登记交付、沿原任务续办、等待或关闭，不补发旧消息。见[历史完成任务复核](docs/ops/windows-local-runtime.md#历史完成任务复核)。
- **自己的模型和工具。** Router 与执行会话可分别选模型。核心可以单独运行；Web、自定义渠道和额外工具按需接入。文件读写、Shell、后台作业、待办和 HTTP 获取随核心提供；搜索和业务系统需另接工具。

## 快速开始

需要 **Node.js 24+**、**pnpm 11.25.0**，以及可用的模型服务和凭据。核心安装不需要 DWS CLI，也不默认启用 Web 或钉钉外发。

**Night Bot 使用运行账号权限直接执行**：工具按启动 Bot 的操作系统账号权限执行，不提供工作区或进程隔离。先阅读下方[权限与运行边界](#权限与运行边界)，不要把未信任的任务或插件交给高权限账号运行。

```sh
git clone https://github.com/zzusp/night-bot.git
cd night-bot
pnpm install --frozen-lockfile
pnpm init:assistant --actor YOUR_OWN_ID --provider openai --model YOUR_MODEL --key-env OPENAI_API_KEY
```

- `YOUR_OWN_ID` 是你为本安装选择的稳定操作者标识；`YOUR_MODEL` 替换为服务商实际可用的模型 ID。
- 初始化生成独立实例标识与私有配置 `data/config/config.json`，再次运行会拒绝覆盖已有配置。
- 通过启动进程的 `OPENAI_API_KEY` 环境变量，或[凭据管理命令](docs/ops/shared-settings.md)，提供模型密钥。`--key-env` 只接收环境变量名称，不接收密钥正文。
- 自定义 API 可使用初始化参数 `--base-url` 和 `--api`；已有安装使用[统一配置命令](docs/ops/shared-settings.md)。初始化只创建配置与目录，不验证真实模型调用或渠道身份。

准备好凭据后启动核心服务：

```sh
pnpm start data/config/config.json
```

在另一终端检查健康状态：

```sh
curl http://127.0.0.1:18998/health
```

健康接口的 `recoveryIssueCount` 统计运行恢复异常，`taskAttentionCount` 单列等待输入、授权或外部条件的任务待处理项；普通等待不使核心健康降级，未知效果和真实执行故障仍保留告警。健康接口可达只表示服务可响应，不证明模型、任务或渠道已经验证通过。无界面集成可使用[本机 HTTP 接口](docs/HTTP-ROUTES.md)；需要聊天界面时，按下一节启用 Web。

### 启用 Web 控制台

Web 控制台面向本安装的单个操作者。它把「Router」「渠道」和「任务」分开：Router 显示本实例的统一处理记录和工作动态；渠道会话只看真实收发；任务详情显示执行记录、目标、上下文和 Tokens（有记录时），并支持粘贴截图、添加文件或直接补充要求。详见 [Web 使用说明](docs/manual/web-console.md)。

在首次启动前执行以下命令。已有运行实例先按[对应平台的运维流程](#部署与文档)正常停机，并沿用原 Web 渠道 ID 与操作者标识。

```sh
pnpm --dir packages/web-console install --frozen-lockfile
pnpm --dir packages/web-console build
node bin/night-bot-config.js data/config/config.json web --enabled true --host 127.0.0.1 --port 3080 --channel-id local-web --sender-id YOUR_OWN_ID --check
node bin/night-bot-config.js data/config/config.json web --enabled true --host 127.0.0.1 --port 3080 --channel-id local-web --sender-id YOUR_OWN_ID
pnpm start data/config/config.json
```

打开 `http://127.0.0.1:3080`，从启动日志指向的本机令牌文件读取访问令牌并登录。不要将令牌放入 URL、截图、聊天或源码。`--check` 只校验配置，不保存；实际保存后按返回的 `restartRequired` 正常重启。

Web 有独立依赖与构建，关闭浏览器不停止 Bot，禁用 Web 也不影响其他核心能力。原消息写明的业务标识即使与网页请求 ID 同值，文字回复也可原样带回。详见 [Web 安装与排障](docs/ops/web-console-local.md)和[使用说明](docs/manual/web-console.md)。

**第一次交业务任务前，先配置[两套工作原则](#让-night-bot-按你的业务方式工作)。**

### 接入钉钉

安装并登录 DWS CLI 后，可通过 Web「渠道」或[统一配置 CLI](docs/ops/shared-settings.md)添加群聊或私聊。每个渠道实例只绑定一个会话，多个实例以不同 `channelId` 共存；每个实例可配置名称、绑定目标和收发能力。

- 钉钉是可选插件，默认核心不会探测或启动 DWS。
- 新建渠道默认关闭外发，需要操作者明确授权；渠道开关不能替代任务本身的业务授权。
- 已发消息编辑经同账号精确回读后形成新来源版本；明确撤回生成墓碑并撤销旧来源授权，保留原接收进度与历史，不自动回滚已执行的操作。撤回后可直接正常停机；停机取消 Router 的在途记忆读取，已登记的撤回仍保留。
- 保存配置、实际连接、消息发送与独立回读是不同状态，不能用“保存成功”代替接入验收。启动、重连或恢复接收时，先按时间接纳并提交补拉范围，再放行实时消息；普通增量不阻塞实时。已暂停的钉钉群可由操作员按原暂停时刻[核查并补投已暂缓的消息](docs/ops/windows-local-runtime.md#暂停期间补投原暂缓消息)，不开放实时接收。历史补拉不完整或持久接纳出错时报告错误，不提前放行恢复期间的实时消息。
- 已绑定的私聊保留对端和登录账号侧的真人消息，仍进同一个会话。两边都发过消息后，Router 重启仍使用原对端的记忆绑定，继续处理已入库的消息。群聊和私聊均按原消息 ID 和发送回执识别 Bot 回声；回执未知时暂缓可能的回声，明确是其他发送者的消息继续接收，不自动重发。钉钉未实时推送的真人消息依赖历史补拉。
- 钉钉群聊的完成回执可提及相关负责人或发起人；回发已有任务文件时，由 Router 决定是否发送、选哪些文件和同会话受众。Host 核对来源、文件和实际目标；文件子消息不继承父说明的引用。
- PDF、Word 等附件可作为只读原件交给任务；Router 准备和执行器并发读取同一任务的同一材料时共用一次首次下载，后续读取仍校验文件与来源。原件可达不代表已安装对应解析器，单个材料上限为 8 MiB。

字段、身份绑定、附件和交付规则见 [渠道协议](docs/CHANNELS.md)；Windows 接入步骤见 [Windows 本机运行](docs/ops/windows-local-runtime.md)。

## 配置与扩展

Web 设置与 `night-bot-settings` 共用 Host 配置服务。模型目录支持同一路由下的多个模型，可为每个模型声明文本/图片输入能力或恢复目录默认，并保护仍被默认配置或角色引用的条目。API、模型目录等变更需正常重启，不会热切换已有执行会话。

```sh
# 查看运行中实例的设置和模型目录，不输出密钥。
node bin/night-bot-settings.js data/config/config.json show --live
node bin/night-bot-settings.js data/config/config.json model-list --live
```

- **模型与凭据**：配置 API 协议、地址、模型目录和角色模型，使用环境引用或凭据服务管理密钥。见 [统一配置命令](docs/ops/shared-settings.md)。需要指定每次模型重试的等待时间时，可按路由设置 [`retry.delaysMs`](docs/ops/kubernetes-deployment.md#模型重试间隔)。
- **技能**：默认发现随代码或镜像交付的[工作日志写作技能](skills/work-log-writing/SKILL.md)和 [skill-creator](skills/skill-creator/SKILL.md)。通过 `skillDirs` 可加入自己的技能；私有正文和素材留在本实例，不提交 Git。Bot 自建 Skill 使用本名，不加 `learned-`，也不把消息来源写进正文。见[技能维护](docs/SELF-EVOLUTION.md#router-直接维护-skill)。
  独立会话的私有技能变更不刷新其他会话的目录；共享技能仍重新核验授权。已读技能或引用在执行中或重启间变化时，下一次模型请求会收到版本提示，正文仍由模型按当前权限显式重读。
- **渠道插件**：通过 `channelPluginDirs` 与 `channelPlugins` 接入其他消息渠道。插件须遵循认证身份、生命周期和能力合同。见 [插件接口](docs/CHANNEL-PLUGINS.md)。
- **工具插件**：可信部署配置可挂载额外浏览器、搜索、数据库等能力。插件与 Host 同进程运行，不是沙箱；不会从普通群消息自动加载代码。

Router 和任务执行的活跃 Pi 会话沿用已提交的日志前缀，提交时只检查并落盘新增记录或分支切换；重新打开、恢复和离线核验仍严格检查磁盘日志。磁盘格式不变，无需迁移。

官方会话工厂发布前，会按耐久默认选择、显式运行时/记忆模型选择及当前角色模型选择预加载所需 Pi 协议模块，只做本地导入，不读模型凭据、不发探测或推理请求。首次模块加载成本移到启动阶段；无效模型配置仍保留现有延迟诊断。Router 性能使用现有 `/state/performance` 查询，按真实 `sessionId` / `groupId` 返回 `runtimeOwner: conversation-router`（旧分诊观测只作历史回查） 及 `phaseMs`（次数、总量、最大值、p50/p95、失败次数），无需创建任务。阶段覆盖会话准备、资源读取/SDK reload、输入接纳、请求准备、提交和收尾；只记录元数据。嵌套及并行阶段不可相加，SDK 模型尝试次数不代表 HTTP 请求数；旧记录缺少分项时返回空集合，不回填推测耗时。

性能观测写入独立的 `data/state/storage/night_performance.sqlite`；不再为新增观测重写整份历史 JSON。首启将旧业务域中独立保存的历史性能行备份后移出热文件；独立限额进程迁移旧诊断记录，业务不等待导入，停机升级和回退边界见[本机运行手册](docs/ops/windows-local-runtime.md#性能统计库升级)。

Router 的上下文目标为 472,000 tokens，实际取该目标和模型真实窗口的较小值；完整轮次在 60% 水位尝试可取消的后台摘要，80% 由 Pi 原生前台压缩兜底。大消息预检包含系统提示、工具和输出余量；无法容纳时返回 `PI_CONTEXT_INPUT_TOO_LARGE`，保留耐久待办而不截断正文。重复输入不触发摘要，Router 续办先检查全部新输入再领取检查点。详见[后台压缩合同](docs/BACKGROUND-COMPACTION.md)。

Router 使用统一的记忆索引，不单设「长期指令」类别。只有 hot 记忆和 Skills 自动进入上下文；需要时可沿来源查看原任务、证据和送达状态。长线业务排查交给执行会话，查 Bot 自己的任务进度交给异步只读查询。见[渠道上下文](docs/CHANNELS.md#当前上下文与按需查询)和[冷热规则](docs/MEMORY.md#自动带入上下文的冷热规则)。

已有记忆布局升级须先正常停机并执行[离线检查与迁移](docs/MEMORY-MIGRATION.md)，未升级时新版拒绝启动。本地操作者明确不备份时，v3→v4可显式使用 `--no-backup`；保留中断续写与冲突校验，但不提供旧格式回滚。

## 权限与运行边界

工具按启动 Bot 的操作系统账号权限运行，没有可切换的 Bot 权限档位或逐次审批。若需要隔离，使用专用账号或部署环境提供的边界。

渠道新来源直接入 Router，不再创建分诊轮次、分流阶段或自动收悉。每批至多 15 条，来源/版本及原队列恢复校验保持，见 [CHANNELS](docs/CHANNELS.md#渠道直入-router-与历史分诊)。Bot 面向人的回复默认按 [ELI5 原则](docs/CHANNELS.md#对外回复的信息取舍)写：先答对方问的事，用日常话把结果说具体，不为了省字造词或生硬缩写。没明确要明细就只说结论和下一步，复杂问题也一样；多问逐项简答。不把排查记录、免责声明或自辩写进回复。发前对照最新原话和关联任务，只留影响所问结论或下一步的事实；有实际卡点或待查问题就说具体缺什么、接下来查什么。只有结单结果的批次也会带上原问题及这次任务采用的后续原话。结单按最新交办组织；只说明当前仍要求的交付或用户明确问到的送达状态。代码、迁移和发布先核对方案与目标版本，只做能证明当前完成条件的检查，已启动的必要检查取得结果再结单。群聊短答只给结论和动作，详细证据有获准共享的链接才引用。Host 校验来源和受众后，在支持的渠道原生引用绑定原提问的文字结论；普通主动进展沿用原格式，旧冻结回复保持原样。

Router 把已有任务的状态、进度和结果追问交给异步只读查询：同会话可并行，全实例同时执行两条，超出的在后台等待，Router 继续处理其他消息。找不到问题指向的同会话任务时，请用户补任务名或链接，不用相似任务代答。已经核对到同会话任务时，摘要提前失败也会报告账本已确认的状态和完成记录；执行过程只引用已完整提交的记录；查询还保留原工具回执里的安全完整链接，由 Router 核实与原问题和接收者的关系后写进回复，不从编号猜地址。不会唤醒原任务。回发已完成任务的 `work/` 原件时，Router 可选同一任务当前或历史完成结果已登记的文件，不因后来只补文字或链接而重开任务。沉淀共享记忆与外发文件是独立动作；见[文件交付](docs/CHANNELS.md#router-最终文件交付)。查询能力见[临时任务只读查询](docs/CHANNELS.md#router-的临时任务只读查询)。

渠道 Router 遇到模型超时、Pi 重试仍失败时，会留下待续办记录。现有恢复流程会唤醒原 Router，由它判断是否需要补回复；不需要用户再发一条消息，不重跑任务。详见 [Router 恢复](docs/CHANNELS.md)。

Router 在开轮或轮末刷新资源失败时会停止当轮请求。下一条仍待接纳的输入先按原阶段重新校验并加载资源，通过后沿原会话处理；技能授权仍在变化时，原批次保留并按既有退避重试。不重放已接纳的输入或已执行的工具。

崩溃留下的真实空 `contexts.json.lock` 仅由 Host 在取得独占安装租约、确认没有恢复中标记且尚未启动渠道写者时回收；活跃、非空或链接锁不强抢。原 Router 已接纳批次若仅缺 `resident_router_settle` 结果，Host 校验原批次/当前代际后，以原幂等键完成或读取真实 SQLite 结清事务，再将实际结果写回同一 Pi 会话；不运行模型或重放其它工具。已提交结清但缺结果的空闲会话在下一事件打开时先对账，不扫描加载全部历史。

正常停机中止的 Router 生成沿原 Pi 历史安全续轮，较新取消/延期输入先耐久接纳再推理；原输入及已完成效果不重放。未知效果、来源/owner 变化或恢复批次超限仍保留告警；模型 error、正常 stop 或已完整提交成功只读任务查询结果的未结批次不会自动重试，操作者可通过 `node bin/night-bot-router.js CONFIG inspect CONVERSATION_ID` 取得原批次 proposal，再按 [runbook](docs/ops/windows-local-runtime.md#router-模型错误的显式续办) 检查并显式续办。续办控制消息提供准确事件ID及结清工具要求，纯文字回复不代表事件已消费。旧分诊收悉不代表后续任务已完成。部分结清批次中的已配对只读排期查询失败、仅涉及原批次且不提交巡检评审的结清失败，可在独立新消息到达后走隔离交接；旧调用不会重放。整批没有结清时，若原生检查点和冻结事件都能验证且有独立新来源，Host 留置原批次并投递后续消息；不会把留置记成已处理。恢复合同见 [CHANNELS](docs/CHANNELS.md#已接纳未结批次的安全续办)。

新增依赖时，若前置已完成，Router 会用保存的原结果评估当前依赖。已经漏评的旧依赖，或已评估为 `wait` 的依赖，可用[原依赖结果复查](docs/ops/windows-local-runtime.md#原依赖结果的精确复查)定向处理。不重发交办；全部依赖满足后，在原会话开工。

Router 对本实例的任务执行会话拥有完整调度权，创建、启动、停止、解除等待及取消/完成后的重新唤起不要求原消息作者或安装操作者补调度许可；来源保留真实追溯，旧交接记录的历史来源或任务 ID 不锁住后续调度，停止仍实际排空原 owner。已结清的旧未知效果只永久禁止原具体调用重放，不再要求后续独立调用或完成结果匹配专门的新目标授权。尚未结清时也能唤起原会话核验，但不能重放旧效果或宣称成功。工具本身继续遵循运行账号权限、秘密和业务效果边界。[原 new-action 入口](docs/EFFECT-ACTION-AUTHORIZATION.md)保留为可选人工运维方式，不是续办前置。Bot 的旧回复和任务摘要不产生新的执行限制；运行账号和外部系统的访问限制仍有效。

执行会话排空失败会持久保留故障，任务列表归入「未在执行」，详情显示会话失败并提示核实未决作业或副作用；`drained=false` 不再单独冒充仍在推进。此展示不改变排空证明、待处理输入或原调用禁止重放保护。已排空的技术等待区分模型超时、输入超限、供应方明确内容策略拒绝、正常返回但未提交结果。Router 可向发起人说明本次停止，也可在后续自检有明确下一步时续办原会话；未结清的异常记录不要求用户再发消息。诊断本身不会自动重试或补发旧记录，详见[任务输入与重试](docs/PI-TASK-INPUT-AND-RETRY.md#retry-behavior)。

Pi 文件工具的匹配错误及底层原子锁内的观察/版本拒绝，在受信执行已结束且可证明尚未开始发布时保留原错误，允许读取后独立纠正；写后结果丢失仍保持未知。旧未知调用不会被新代码追认为无效果；对账校验原执行者排空与后续核验执行者的最新切点；仅原生冷丢失 shell 可使用精确绑定的离线作业对账收据替代缺失的原证明，仍须真实核验排空和操作者读回。核验正常完成后可对账旧效果，原完成结果和控制状态不变。见[未知效果对账](docs/EFFECT-RECONCILIATION.md)。

Night Bot 按启动进程的操作系统账号权限直接执行，不提权，也不提供 Bot 工作区或进程隔离。不再提供配置档位、人工审批或自动审批。旧安装里的 `permissionMode` 保留在原文件中供回退，但当前版本不读取该值；旧审批不会恢复或自动重放。操作系统、容器、渠道认证、工具调用绑定和业务授权边界仍有效。

- Pi SDK 本身不提供 Night Bot 的权限系统；应用校验和操作系统隔离是不同边界。`full` 的任意 shell 可访问同账号可读的 Host 私有文件，不能把应用接口校验当作进程隔离。
- 核心管理 HTTP 只监听 loopback。Web 的容器监听也要求固定 Origin、令牌、会话及 CSRF 校验，宿主端口仅发布到 loopback，不应直接暴露公网。
- Linux 受限 shell/模型进程需要可用的 bubblewrap 等隔离能力；Windows 受限执行与撤权仍有未完成项。macOS 已验证安装、服务和部分无命令任务，命令执行及长轮次续办仍有未通过项。平台验收不能互相替代。
- 发送或执行结果未知时保留现场并核对原回执，不自动重发或重放。真实模型、厂商账号与渠道交付需在目标运行环境单独验收。

当前权限范围和平台限制见[运行验收入口](docs/acceptance/resident-conversation-routing/goal.md)及各平台运维文档。

## 数据与备份

应用自有数据保存在安装目录的 `data/`，业务工作区与产物默认在 `data/workspaces/`，备份在 `backups/`。这些目录均被 Git 忽略；升级代码必须保留数据，不复制他人的凭据或私有技能。

任务账本在 `data/state/tasks.sqlite.owner.sqlite` 独立连接上持有 SQLite OS 排他锁，进程退出即释放；不删除锁文件、不按超时抢占。新版残留 owner 不再因容器 PID 复用误拦启动，旧版 PID-only owner 仍保守拒绝存活 PID；旧记录的停机恢复边界见 [Kubernetes 运维](docs/ops/kubernetes-deployment.md#数据库占用故障)。事务 owner fencing 与副作用 unknown/no-replay 规则保持。

每个任务的材料、工作文件、冻结产物、Pi 会话和复盘集中在 `data/workspaces/tasks/<taskId>/`。共享 SQLite 仍是运行时权威，`task.json` 由后台队列投影，不能当作可重放命令。任务启动仍会在打开会话前校验档案路径和会话归属。

普通停机目录不等于已校验的可迁移备份。跨路径迁移须显式离线封存和核验，恢复默认暂停并保留交付防重门禁。详见 [数据布局](docs/DATA-LAYOUT.md)和[任务备份与恢复](docs/TASK-ARCHIVE.md)。本项目不提供原 DSH 插件历史数据导入。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [`src/`](src) | Host、Pi 接线、工具、权限、记忆、排期与配置服务 |
| [`bin/`](bin) | 初始化、运行、配置、凭据和维护命令 |
| [`packages/dingtalk-core/`](packages/dingtalk-core) | 消息路由、常驻 Router、任务与交付实现；目录名保留历史来源，不表示核心启动需要钉钉 |
| [`src/channels/plugins/`](src/channels/plugins) | 可选钉钉 DWS 渠道插件及其配置、认证和接收适配 |
| [`packages/web-console/`](packages/web-console) | 可选 Web 渠道、服务端与前端 |
| [`test/`](test) / [`docs/`](docs) | 测试、操作手册、架构与按版本记录的验收证据 |

生产依赖图不包含外部 `@deepseek-ai/dsh-*` 包；部分带来源许可的本地适配实现仍保留。完整代码、锁文件及 workspace 构建策略是部署输入，不能只复制 `src/`。

## 部署与文档

| 主题 | 文档 |
| --- | --- |
| 本机运行 | [Windows](docs/ops/windows-local-runtime.md) · [macOS](docs/ops/mac-local-runtime.md) · [Linux 隔离前置](docs/ops/linux-contained-runtime.md) |
| 容器部署 | [Docker](docs/ops/docker-deployment.md) · [Kubernetes](docs/ops/kubernetes-deployment.md) · [云端准备验收](docs/acceptance/docker-cloud-readiness/goal.md) |
| 使用与设置 | [Web 使用说明（含 Router 上下文）](docs/manual/web-console.md) · [Web 运维](docs/ops/web-console-local.md) · [统一配置 CLI](docs/ops/shared-settings.md) |
| 核心能力 | [运行时](docs/RUNTIME.md) · [任务](docs/SINGLE-TASK.md) · [任务接续与断点补漏](docs/TASK-CONTINUITY.md) · [记忆](docs/MEMORY.md) · [自进化](docs/SELF-EVOLUTION.md) |
| 集成接口 | [HTTP API](docs/HTTP-ROUTES.md) · [渠道协议](docs/CHANNELS.md) · [渠道插件](docs/CHANNEL-PLUGINS.md) |
| 验收与迁移 | [验证说明](docs/VALIDATION.md) · [当前验收范围](docs/acceptance/resident-conversation-routing/goal.md) · [功能映射](docs/MIGRATION.md) |

Docker 镜像包含固定版本的 DWS，以及 Git、GitHub CLI 和 Chromium headless shell，默认仍不启用钉钉。容器默认时区为 `Asia/Shanghai`（UTC+08:00），可通过运行时 `TZ` 覆盖。镜像构建、容器隔离、真实任务、生产部署和厂商接入分别验收，不能从镜像定义推断全部可用。

## 开发

先阅读 [AGENTS.md](AGENTS.md)。涉及运行边界时同时阅读 [MIGRATION](docs/MIGRATION.md) 与 [VALIDATION](docs/VALIDATION.md)；界面设计和交互以 [DESIGN.md](DESIGN.md) 为唯一指导文档。

```sh
pnpm install --frozen-lockfile
pnpm check              # 源码、HTTP 路由、生产导入与本地适配来源守卫
pnpm test               # 默认测试组，随后运行 pnpm check
pnpm test:domain
pnpm test:runtime
pnpm test:routing
pnpm test:containment
```

Web 独立安装依赖后，可运行：

```sh
pnpm --dir packages/web-console test
pnpm --dir packages/web-console build
pnpm --dir packages/web-console test:browser
```

测试通常使用隔离目录、本地脚本模型和 fake 渠道，不代表真实厂商集成通过。隔离测试需要对应宿主内核能力，不能通过关闭应用沙箱使测试通过；Web 浏览器测试的本机浏览器要求见 [Web 运维](docs/ops/web-console-local.md#开发与隔离验收)。

`pnpm audit:runtime` 将审计结果输出到 `docs/tmp/runtime-audit.json`，不覆盖历史检查点。提交时请区分通过、失败、跳过和未执行的验证，不将分组测试当作全量验收。

官网与文档站独立位于 [`website/`](website)，本地构建和 GitHub Pages 发布说明见 [网站维护说明](website/README.md)。网站依赖不会进入 Bot 的运行时依赖图。

## 报错反馈取证

Web 的统一 Router 历史按已验证的提交建立进程内索引：首屏取最近 200 条可展示记录，向上翻页才取更早记录，普通追加只处理新提交。启动时后台预建，遇到外部文件变化仍重新严格验证；保留活跃分支上压缩前的记录，继续复核独立正文的内容与权限。任务和按会话隔离的历史仍核对日志字节。详见 [Web 历史读取与性能](docs/ops/web-console-local.md#历史读取与性能)。索引不修改 journal、任务状态或未知效果防重放规则。Router 的来源版本判断复用既有会话/消息/版本索引，范围和最新版本校验不变。实时轻查询的 proof 绑定底层持久化身份，Cordis 服务门面变化不使同一权限范围的有效 proof 失效。

Web 报错反馈在操作者明确同意后启动只读 Pi 调查；标题与描述中的原文片段可用于定位消息、业务任务和原生定时事项，不要求先找到最近的创建消息。查询失败会说明固定错误原因与纠正方法，历史消息和候选目录可按返回游标续查；无匹配、日志空计数或读取失败都不表示没有记录或错误。关联会话可先筛选工具失败或 Skill 证据再分页，长任务后段也能查到；文件读结果、版本提醒和可信读回执分别显示；任务技能摘要比较同名调用的成功结果、新提醒和 Pi 上下文仍保留的旧提示，帮助区分重新触发、旧提示重复处理和加载失败；不输出私有提示原文。调度证据区分单次/循环并展示保存的时间参数，指令内的停止条件仍须另外核实。源码整份脱敏后分页，长行可按字符续读；源码搜索与公开日志字段使用单次调查内有界快照，私有日志正文不参与 query。文件按已打开句柄核验范围，轮转和不可读项明确记录缺口。模型失败时，若已取得证据，保留标明未完成的草稿；若未取得证据，页面显示可公开的失败原因和诊断编号。草稿以原因判断开头，只保留最关键的核对事实，原问题描述放在诊断后；没有可核对的引用、模型输出截断、预算摘要失败或未附引用都会明确标注，最终预览为问题描述预留完整空间。证据明细默认折叠，只在本次预览中查看，不随正文复制或提交。调查只生成可编辑草稿，发布 Issue 仍需预览后单独确认；详见 [报错反馈手册](docs/manual/error-feedback.md) 与 [Web 运维](docs/ops/web-console-local.md#报错反馈现场取证)。

AI 调查遇到暂时性模型故障或取证读取繁忙时，对当前请求最多尝试 3 次，不重新开始整轮调查。调查最终失败时，Host 日志只记录调查编号、阶段、固定错误码和耗时，不记录问题正文或原始异常。

## 来源与许可

Night Bot 使用 Pi SDK，早期移植来源为 `HiQ-AI/dingtalk-dsh-assistant@93e431a`，Web 设计参考 [BoardUI](https://github.com/BoardUI/boardui)。具体来源、版本、保留实现及许可见 [THIRD_PARTY.md](THIRD_PARTY.md) 和 [`licenses/`](licenses)。

仓库保留原 [MIT LICENSE](LICENSE)，但移植模块并未因此自动改授 MIT。当前根包标记为 `private: true`、`UNLICENSED`，不作为 npm 发布包；请按来源清单核对使用与再分发条件。

原生作业的已提交终态保留有界模型可见输出（默认沿用 16 KiB 终态保留预算，遵守作业自身更小的输出上限）；不保存 observer log。执行者释放或进程重启后，原会话可按 job ID 用 `job_output` 回读快照，`job_kill` 返回已结束，不重跑 producer；`job_list` 仍只列当前注册作业。截断会明确提示，完整输出仍需保存为工作区文件。旧收据没有快照时只能回读可信终态并明确输出不可恢复；升级不会补造旧输出。快照属于私有运行数据，不得入 Git；含新字段的 journal 不交旧版本打开。

丢失终态的旧 shell 作业不阻止原会话接收新输入、推理或只读核验，也不自动重跑。需要结清旧作业时，核对真实进程与效果，再用离线操作者 `night-bot-jobs` 的 `inspect` / `close --check` / `close`；它只记录可能存在的部分效果和原调用禁止重放，不伪造成功或旧资源已排空。见 [效果对账](docs/EFFECT-RECONCILIATION.md#丢失终态的原生-shell-作业)。
