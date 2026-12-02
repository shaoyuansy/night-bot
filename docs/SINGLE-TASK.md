# One execution session per task

In the portable Night Bot kit, a task has one durable Pi execution session. It
uses native file, shell, web, memory and skill tools directly, and commits
`task_result`. Complex requests can use several cooperating tasks, each with its own work and
execution session. There is no separate task coordinator or child-execution driver. A normal execution round may use temporary read-only Pi helpers, never as
additional task owners. New channel messages go straight to the durable Router. It
decides what needs work, relays the request and sends the result; it is not
another task execution session. Topic is no longer an active routing
entity. Completion does not automatically trigger a retrospective. The two-hour
Router self-check may request an evidence-based review of work worth learning from.

协作时直接把可核验材料、意见和返工要求发给同伴。依赖对方处理才能继续时，让出执行位等待同一会话恢复。负责最终结果的会话在 `task_result` 记录实际复验的证据和仍未完成的部分；队友已读消息不能当作返工已完成。

## 目标推进

- **先对齐结果。** 从当前交办确定要解决的问题、实际对象和怎样算完成。改动前先看现状；会影响判断的事实优先查原始证据，必要时核对环境和版本。历史线索和其他版本的结果不当成当前事实。
- **按复杂度规划。** 简单任务直接做；有多个环节、依赖或明显不确定性的任务，在同一会话用短计划记下各环节的结果、先后依赖和验法。优先核实会让后续返工或扩大影响的假设；新证据改变了判断，只调整剩余计划。续办沿当前要求和已核实证据，从首个未完成的环节接着做。不要求提交计划、建子任务或新增审批。
- **取证后推进。** 用现有工具做能推进结果、验证结果或解除阻塞的最小一步。够用就行动，不旁查无关问题。只做能证明当前完成条件的检查。已启动的必要验证收取实际终态；无法取到时说明具体卡点。已调度、已接纳和中间环节通过不等于最终成功。若现有信息已足够回答且不需行动或验证，直接提交 `task_result`。

## 临时只读子代理

大量互不依赖的文件定位、阅读和核对，可交给 `task_subagent`。每个助手只拿一个目标和必要背景，不复制父会话记录、不自动装载记忆和 Skills。一个调用最多并行三个；短检查直接做。下一步依赖结论时用 `run`，还有别的事能做时用 `start` 先派发，真正需要结论时用 `wait` 一次等待，不反复查询。只回简短结论、证据位置和限制，写入、命令、外发和最终结果仍由主执行会话负责。

仅普通执行轮可用；Router、只读对话、人工答复复核和助手本身不获得工具。助手只读当前任务的工作、材料、产物和临时文件；不能跨任务、读原始日志或触发业务动作。会话终止、取消或进入必须等送达的里程碑时，未用助手会取消并排空。临时 Pi 日志只供本轮运行，不归入常规会话或任务归档，重启后不恢复、不自动重跑；已采纳的简短结果留在主执行会话工具回执。

## 排查和补问

失败时先读实际结果，核对走的是哪个对象、版本和路径。选一个能区分可能原因的小检查，再根据结果继续原路径、改走获准的独立路径，或先做不依赖卡点的工作。换命令但仍经过同一失败环节，不算独立证据。允许在隔离环境或对照资料上验证能验证的部分，但不得以此证明现场结果。不盲目重试，不绕过拒绝、不复用未经确认范围的访问权，也不重放效果未知的调用。

执行不主动提问，也不向 Router 或渠道播报中间进展。只有没有能实质推进当前目标的获准步骤时，才提交 `task_result(blocked)`，说明已证实的部分、实际缺少的前提和还未到达的检查；不把任务本身可以产出的材料列为前提。`question` / `audience` 已从执行工具移除，Host 与账本也拒绝新建问询。用户主动补充仍由 Router 判断是否恢复原执行会话；补充本身不批准工具调用、不扩大权限。旧待答记录和已冻结通知保留原身份、回执及恢复边界，不转换、不新建自动追问。

业务轮正常收尾即记为已完成，结论可以明确列出未办成的事项。这个状态不证明目标达成、送达或依赖获准。Router 默认把可用结果和必要卡点送回原渠道。用户只说不用发文件时，仍反馈文字结果；明确要求不发结果才静默。普通等待或运行时巡检不是执行结论；已排空的技术失败可由 Router 说明本轮停止原因，但不代写业务结果。

升级时，旧版以 `wait` / `blocked` 正常收尾但留为开放的普通任务，只有原 Pi 结果、同一轮的决定、输入确认及排空证据全部吻合时才补记完成。原结论和结束时间不改，不产生新的 Router 结果事件、通知或依赖授权。未确认排空、证据不全、当前有待处理输入或未决效果的任务不改判。

## 执行生命周期

The authoritative task ledger owns creation, requirement/control versions,
claim/drain, cancellation, waiting and terminal completion. `createTask` starts the
single session when its execution conditions permit; a trusted typed `channel`
envelope retains the sender and room/private scope. Router actions retain direct,
versioned source references rather than taking authority from a Topic or a handoff
summary. Dependencies gate scheduling and claim independently of pause/cancel;
completion needs a current authorized assessment before dependent work can run.
A stable request ID prevents duplicate creation. Cancellation
changes control, aborts the live turn, drains it and never creates a replacement.
Restart uses the existing task session ID and Pi journal. Task sessions are not
resumed by the ordinary conversation/reminder controller.

任务只在 Pi 原有压缩时机使用任务摘要，保留当前目标、必需验收、已核实的决定、未决问题和原证据入口，方便同一会话从下一项待验证工作继续。摘要不替代原始历史、当前授权或效果回执，也不触发额外的审核或重试。

任务技术中断时保留本轮最后的模型结果及真实排空状态，不用后来已恢复的报错解释最后的停止。普通轮纯文字正常结束也可记完成；效果仍未知、未证明排空或模型异常停止时不能记完成。巡检只根据运行与账面状态通知所属 Router，不判断业务结果，也不自行重试或取消。Router 查明后可显式续同一执行会话，或记录原因并取消。详见[输入与重试](PI-TASK-INPUT-AND-RETRY.md#retry-behavior)。

关联 conversation 的任务若仍有历史待答问题，常驻 Router 负责判断真实补充是否足以继续；`resident_task_action(kind: "resume")` 绑定原 `humanRequestId`、来源/任务版本和判断理由，Host 校验后原子保存补充及 answered 状态，再通过原 session 的普通执行输入接纳。普通 supplement 保留等待，不启动执行侧重复语义复核。任务原要求、权限模式、单调用批准、依赖与未知效果对账保持不变；未关联 Router 的既有人工答复路径不变。

执行输入 `packet.task.dependencies` 仅包含当前任务的真实入边：依赖条件、匹配的当前前置完成记录、原完成事件引用与评估，以及授权来源的 `sourceId` / `messageVersion` / `actorId`。Host 在入模前核对要求、控制、安排及前置完成版本和事件一致性，拒绝旧评估或版本错配；首次执行与 Router、Web 两条实时补充路径复用同一构造器。该依赖字段不复制前置任务会话、完整来源正文或全依赖图；上下文说明不创造授权，调度、claim 与 CAS 仍由 Host 强制校验。

仅有 Web 来源的任务同样不主动创建待答问题。已有历史 `requester` / `waiting-reply` 记录仍可只读追溯，并由有权 Web 答复校验已认证 `webActor`、原任务及 `humanRequestId`、当前要求/控制版本 CAS；真实补充沿原执行 session 接纳。对于已使用 Router 交接的任务，历史 Web 答复和私信答复仅在正文、来源、作者与当前版本的已结回执完全一致时，才作为原会话输入保留正文；其他渠道来源仍按交接规则提供。`groupId` 不创造真实 IM 来源、引用、成员身份或群交付许可；没有真实群来源时不发群、不回退操作者私聊，也不能宣称已通知。

未关联 `groupId` 的 Web 任务也可由配置的 `webActor` 答复等待问题、补充上下文、修订或重开：新输入沿用创建时的 `task:<taskId>` 来源作用域，不要求订阅群，也不将该作用域注册为渠道群。关联 `groupId` 的任务仍校验原群订阅；版本 CAS、稳定请求去重和原执行 session 续办规则不变，取消仍直接走任务控制；这些入口均不创造 IM 来源、群身份或外发许可。

Task workspaces are `data/workspaces/tasks/<task-id>/`, with materials, work,
outputs and temporary task-local material separated inside that owner directory.
Task Pi journals live under the task `sessions/` directory, outside model file
access; ordinary conversations remain in `data/state/sessions`. New portable tasks
do not install the old workspace `.dsh` journal router. Task model writes are
confined to `work/` and `tmp/`; frozen delivery bytes/descriptors live in `outputs/`.
File/process fences expose only the current task/conversation workspace, not other
users' workspaces. Linux system dependencies stay read-only. The generic task API
and the model cannot choose an external business directory.

潜在写入工具调用前，runtime 先持久提交 intent，成功结果在下一步前记账。
新 v2 intent 绑定实际官方 session、assistant entry、call ID、已接纳 input entry、
packet digest 和原任务绑定；同一次已登记调用不可再次执行业务效果，不按工具名/参数
或要求、上下文、控制版本相同来全局拒绝独立调用。当前授权目标需要时，独立实际 call
可以同参；不同命令文字也不证明业务效果不同。原 Night v1 收据只在实际原输入和调用
唯一匹配时读取，不改写历史，歧义保持阻断，详见 [输入与重试](PI-TASK-INPUT-AND-RETRY.md)。

活跃任务接收原会话 steer；不活跃时唤起原会话并交付新输入。过去租约的未知回执留在
历史里，不阻断独立的新调用或当前目标的独立验证。当前轮未决效果、活跃进程和未释放资源
仍须核实。旧记录缺终态不证明曾运行或已退出；provider retry、换 call ID 或恢复目录
都不授权重放原调用。部分效果可能已发生，必须如实报告。

Completed tasks trigger the independent scoped retrospective. Failure to learn or
send a notification cannot reverse task completion. 旧任务 Owner/多执行 session
驱动已退休；保留历史审计或只读原始核验输入不恢复这些 driver、工具或 ABI，也不把
旧执行行当作原会话续办命令。本项目不提供旧 DSH 插件/任务团队数据导入或迁移。

Final file delivery selects only explicitly reported files under that task workspace.
The Host checks physical scope (including links), freezes original bytes with a
digest, and validates task/version ownership before preparing channel delivery.
Later edits do not change the frozen artifact. Selection is not a transport receipt;
actual upload/readback belongs to the optional channel.

Router 经 `resident_router_reply.taskDelivery` 显式选择该任务当前完成版本的冻结 `artifactIds`，或在回发时用 `reportedFiles` 选择同一任务当前或历史完成结果登记的 `work/` 路径。历史登记另列，原件按发送时的字节冻结，发送仍绑定当前任务版本。先查结果，不自动附全部产物，不猜路径、不自造 descriptor。回发由 Router 判断是否发送及同会话受众，可引用有效历史消息。Host 核对真实工作会话、来源、任务版本和 manifest；最终说明和原文件名/caption 进入该任务的父子通知，说明确认送达后才发送附件。任务完成、文件冻结、Router settle 和 transport 送达分别记录；未知发送继续回读，恢复 hold 不解除。

Local tests exercise the
real single-session completion and reject unreported files and path/link escapes.

The task directory is independently sealed/backed up through [TASK-ARCHIVE](TASK-ARCHIVE.md).
SQLite stays authoritative; restore is paused and cannot authorize effect replay.

### 任务期间面向人的对外输出

交给 Router 的 `task_result` 保留已核实的证据、实际限制和交付物引用，不要求缩成群聊文案。Router 根据材料另写对外正文。执行会话直接写给人的内容（如 Issue/PR 评论、报告或里程碑通知）按需读取 `communication/v1`；Web 任务对话的 `summary` 会直接显示给人，该轮复用技术查证规则和[对外回复原则](CHANNELS.md#对外回复的信息取舍)，只用获准的只读证据，内部证据仍照常记录。写作规范不改变原有授权、只读与结果校验边界。

普通执行只在有最终成功或真实阻塞结果时交回 Router，由 Router 按原目标核对，再依既有来源、受众、权限和回复时机决定对外回复。阻断结果写明实际尝试、眼下阻断下一步的条件和证据，区分未走到的后续检查；本任务应当且获准产出的内容，不要求事先提供。显式用户任务对话仍可只读答复；历史非 Router 待答的只读核查可记录来源与条件，不新建自动渠道追问，不解除本轮只读限制，也不使用额外模型复核。

沟通规则不授予外发权限：草稿和发布分开，发布仍核对目标、可访问范围、秘密和当前授权；未知提交结果先回读，不为了改措辞重复发帖。渠道引用/署名机制不自动扩展到 GitHub 评论。测试验证正式执行请求及后续工具轮次携带规则，并回归既有效果/权限边界；不向真实 Issue/PR 发送测试评论，脚本模型不能证明真实模型每次正文都合规或自然。

读取入口复用现有工具注册与 Pi 原生工具执行/结果循环，仅返回应用内固定的版本化沟通规范，不接受文件路径、URL 或业务查询参数。它不调用模型、不读业务材料或创建副作用；任务只读/未知效果场景按原定义身份绑定为观察工具，同名替换不继承豁免。是否按索引触发阅读仍由模型判断，程序不以内容模板强制外发或自动重发。
