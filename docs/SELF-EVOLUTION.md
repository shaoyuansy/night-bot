# Bot-shared autonomous learning

Night Bot is a personal-assistant Agent initialization kit. It learns reusable
reference material through conversation memory and Router-selected periodic checks;
learning is not permission to change the user's objective or execute new actions.
No developer identity, credential or private business policy is built into it.

## Actual automatic wiring

The default Host mounts memory and reflection. At a completed ordinary conversation
turn, memory can extract bounded literal durable-fact candidates using the current
model without tools. Candidates remain separate until explicitly accepted; an
inference cannot silently become a personal preference. Router and Work use Pi `read` for matching links or the paginated `memory/index.md`; only a few related links are shown automatically. Either may save verified reusable experience through Pi `write` and update the same entry through `edit`. Work writes are attributed to its current task and do not create or rewrite personal preferences. This is on-demand retrieval, not semantic
recall or proof that the model will always choose the right note.

Router 是 Bot 的语义决策核心，依据当前认证消息判断记忆或学习 Skill 的增改删并直接执行短维护。Host 不用话术正则再次判断授权，也不增加授权模型、空任务或先写 experience 的门槛。普通对话候选、任务复盘和会话主动沉淀互相独立。Router 和 Work 自己决定是否沉淀，任务完成不强制再跑一轮模型。记忆从上下文提炼，正文要求 Summary、Why、How to apply，必要时末尾追加 Clues 作为回查线索，三项必填且不写推测；原因必须有来源支持，原话留在证据元数据中。个人偏好按原提出者判断适用性，项目背景按当前场景判断，不把来源作者等同于适用对象。来源、权限与失败合同见 [MEMORY](MEMORY.md#渠道长期偏好)。

任务跟进与复盘是两条独立链路。新证据可按原任务继续。Host 每分钟只从任务账本取有下一步、责任人和明确时间且已到期的待推进任务，对同一版计划只向现有 Router 送一次提醒；没有到期事项则不唤醒。Host 不核查外部进展、不改业务任务状态，实际跟进由 Router 判断。

启用复盘且使用常驻 Router 时，正常 Work 已提交明确达成结论和至少一条有效证据、该轮资源已收尾，才可能进入限量的后台补查。Host 按原完成回执读取证据，实际是否有值得补存的增量仍由模型判断；内部审核、进展复查和子任务不进入这条即时路径。它不新开业务任务、不挡交付、不在启动时扫描旧任务。每日工作日志同一时间和时区另有完成证据复核，不以日报摘要代替原始证据；两条路径都不改变任务状态或授予新权限。

每次复盘仅接收有稳定 ID 的完成、执行和操作证据，不传整段聊天或原始命令正文。模型最多提出三条有复用价值的经验，每条必须包含 summary、why、howToApply 和本任务有效 evidenceIds；没有合适经验时返回空列表。三段正文直接写结论、有依据的原因与具体用法，不保存假设或推测，不写任务流水。原因未说明时如实标明，不将用户陈述当作独立验证。证据 ID 留在既有 review 和来源元数据中，不重复铺入经验正文；合法 ID 不证明模型解释在语义上成立，当前事实和明确要求仍须重新核对。

复盘新增记忆和 Skill 时，机器标识 key 只用小写英文字母、数字及分隔用连字符，限 1–60 字符；更新使用读到的原 key 和版本。正文仍可用中文。无效名称与缺失或越界的证据引用分别记录，均在生成或写入之前拒绝。无工具推理使用 Pi 模型路由的传输限制和流空闲超时，不额外按总耗时 30 秒中断；Host 关闭仍取消并等待流排空。复盘收到原生 `TimeoutError` 时记录 `REFLECTION_MODEL_TIMEOUT`，不写 Node 的数字异常码。

复盘按模型输入和输出空间逐页查索引。模型用同一套短编号选择记忆、学习 Skill 和安装 Skill；长条目拆开的片段保留同一编号。Host 拒绝重复、非本页或不合法的编号，仍按原标识与版本读取正文；选错一页不算覆盖检查完成。

## 内置 creator 生成阶段

自动复盘仍是无工具调用，只提出证据和技能候选。首次发布及正文更新另经 Pi 原生 Agent 的短生成阶段：模型必须实际调用唯一的 `skill` 工具加载本发行内置 `skill-creator`，据候选、原始证据引用和旧版正文生成新的 description 与 Markdown。生成阶段不是业务执行会话，无文件写入、shell、任务或渠道工具；不启动子代理。安装的同名技能不覆盖此内置来源，内置文件只读。

Host 在共享锁外生成，发布前重核来源、权限、CAS 版本及遗忘代次。技能版本保存生成正文、creator 名称/来源/字节 SHA-256、实际工具调用 ID、模型身份、输入/输出摘要和生成时间；自动复盘报告与 Router 受管回执链接相同生成证据。返回草稿不等于发布，只有受管状态提交及派生文件读回才返回 persisted。加载缺失、模型失败、未调用 creator 或无效输出均显式失败，不回退旧步骤拼装。原业务完成不回滚，失败可在复盘报告或 generationFailures 查证。

旧技能保持原样，不补造 creator 收据、不批量再生成。冷启动/重复操作只恢复已提交当前正文，删除不调用 creator。生成过程未执行独立试用或 benchmark，不能声称质量基准已通过。

## Managed skills and evidence

A useful procedural lesson may propose adaptable Markdown guidance, a reason, an evidence-backed
assessment and bounded applicability. The model decides whether that experience
justifies creating/updating a skill; a single well-evidenced reusable lesson can
qualify. There is no fixed repetition threshold. Program checks require valid
same-task evidence references, authenticated ownership, bounded Markdown, deduplication
and traceable revisions. They do not prove the model's assessment. Repeated events
cannot inflate evidence or rewrite formal templates. Changed guidance retains its
review provenance. The task-review producer admits at most 20 active learned skills; this is its
catalog admission limit, not a repetition threshold or a Router maintenance gate. No
executable scripts are generated.

复盘用已核对的触发场景和区分这项经验的具体动作生成记忆索引及 Skill description，不再让正文生成阶段把复盘已选中的可查线索替换成空泛提示。目录只显示短提示；同类任务按直接链接读取记忆、按 description 加载 Skill，再核对适用边界和当前事实。creator 仍生成可独立使用的正文；发布时保留复盘已选定的触发条件、动作和必要边界，避免生成正文时遗漏。Router 直接维护时由 Router 提供具体触发词和动作。任务来源、Skill 版本和支持关系仍保留在 Host 元数据中。既有历史条目不自动重写；没有增加检索模型或额外审批。

Learned Markdown lives under `data/memory/v2/bot/evolution/skills/<name>/SKILL.md`.
The common `learned` provider rechecks the live bound actor but selects the same Bot
memory/skill namespace for every channel. Source conversation/task metadata remains
traceable; it grants neither external writes nor access to original private transcripts.
Bot-owned installed skills remain in configured installation roots and are shared by
the default presets; learning does not overwrite these user-maintained resources.
See MEMORY.md for copy-only v1 migration, conflict candidates, telemetry and limitations.

Only these managed learned skills are created/updated automatically. Generic
loading/isolation contracts and no-body configuration may be versioned with the
code; private source skill bodies and user-maintained `data/config/skills` are not
written into the repository or overwritten by learning. This avoids turning every
task into a new formal skill or silently rewriting a user's instructions. Learned
skill files, reports, business artifacts and private skill packages are runtime data
and are ignored; their `scripts`, `references` and `assets` stay beside the skill in
the private installation directory.

## 查看和更新已有条目

在 Web 控制台左侧打开「自进化」，选择「记忆」或「Skills」，点击条目查看获准读取的内容；有上次版本时可打开「最近差异」。这个页面只读，不提供编辑按钮。

要修改内容，可在与 Router 的对话中指明条目和要改的部分。例如「把『接口发布检查』这条记忆改名为『API 上线前检查』，正文不变」，或「把『排查服务日志』这个学习技能的适用说明改成仅适用于发布后报错」。Router 直接维护 Bot 管理的记忆和学习技能；明确交办更新安装 Skill 时，由 Work 按现有文件权限编辑原件。只有确认保存并读回后，才算更新成功。

## Router 直接维护 Skill

`resident_skill_query` 读取 learned Skill 和版本。`resident_skill_mutate` 用稳定 `operationId` 和已读的 `expectedRevision` 直接维护，无需本批人工原话、先写 experience 或等待复盘。Host 绑定当前 Router 事件、检查秘密并保留原来源。

复用 evolution 共享锁、state.json、previous 快照、learned provider 和冷启重建。状态与幂等回执先原子提交，再发布并回读派生 SKILL.md；派生失败返回 `REFLECTION_WRITE_UNCONFIRMED, committed:true`，重试仍失败时不能声称保存。重试只重建当前版本的派生文件，不重放旧创建或删除操作。删除保留单调版本，重建同名 Skill 不重置为版本 1；查询已删除 key 可获得当前墓碑版本。operationId 重用不同输入或 expectedRevision 过期均明确拒绝。

更新前按适用场景和目标比对已有 Skill，语义一致时按已有 key 和版本更新，不换名称重复创建。写入在等待共享锁后重新核对来源和权限。更新或删除推进共享记忆代次，后续模型请求撤销旧加载的学习正文，Pi 审计历史不改写。Skill 方法是模型指导和来源陈述，不是已验证业务事实、执行权限或放松沙箱的依据。

## 指引式 Skill

Skill 说明何时适用、要达到什么目标、主要环节、遇到不同情况怎么分支，以及如何验证结果。说明需要的资料及可靠来源，并提供正向与反向场景示例，使下次不用翻原任务也能开始。正文用自由 Markdown，不要求固定标题、顺序、过细执行步骤、专用补丁脚本、严格夹具、固定命令序列或逐字断言。Agent 根据实际信息、权限和现场情况选择做法。遇错优先阐明情况、完善适用场景与正反例，不不断追加特判。

同一事实有稳定权威入口时，保留可用的查询指针；旧聊天、过程文件和工具输出只是证据，并非权威入口。不要把一次性执行流程、业务快照或临时流水写成 Skill；业务快照若有追溯价值或用户明确要求，应单独保存为有时间和范围的历史记录。猜测的方法、未经验证的绕过、秘密和一次授权不沉淀。新任务候选使用 guidance，正文仍必须经实际 creator 生成；Router 现有 steps 参数代表主要环节候选，不是机械执行清单。既有持久化重试和历史 Skill 不被批量改写，无证据判断或适用性缺失的新 Skill 在生成前省略。

已有受管 Skill 的 `newKey`、`description` 和 `body` 可以独立修改；精确编辑直接提交，只在新稿使用内置 `skill-creator`。修改安装 Skill 时，先用 `resident_skill_query(inventory=true, key=技能名称)` 查询。对 `editable=true` 的目标，把同一条结果的 `id` 和 `revision` 原样传为 `installedId` 和 `expectedSha256`，不传来源字段；Host 绑定当前来源。正文只传 Markdown，不含 YAML 头。删除只撤下加载入口。保留脚本、素材和原审计；仓库内置、其它实例及外部配置目录不纳入。后台自动整理仍只改受管 learned 项。

## 事件与周期维护

这里有两个分开的动作：**周期整理**维护已有条目和冷热状态；**有据复盘**只看确有绕路、踩坑、出错或多次纠正的执行。顺利做完不升温、不新增。若冷条目能直接解决同类问题，可恢复 hot；否则优先补原条目，确无合适条目且有可靠的可复用做法才新增。记忆正文内容变化会重新计 15 天；只改目录、改空白、读取和使用不延长热期；用户也可直接让 Router 改 hot/cold，不重写正文。详见[冷热规则](MEMORY.md#自动带入上下文的冷热规则)。

正式 Bot 在每日工作日志的配置时间（默认本地时间次日 00:00，结算前一自然日）启动全局后台复盘与整理，不按渠道复制，也不占 Router。当天没有日报正文仍会整理；关闭工作日志定时后也暂停自动复盘与整理。重新开启会接着处理暂停前的待办，不补扫暂停期间的新任务。隔天补跑仍只取被补日期的记录。任务后来重开时，根据原完成事件和原完成收据复盘，不拿新一轮的结果替代。日报与复盘分别保存进度：复盘失败不会卡住后续日报。每日先持久登记原完成身份，再由独立的后台队列逐项复盘；Router 的当日整理不用等待任务积压处理完。Router 整理和任务登记分别保存日期进度；整理失败只重试原窗口，不阻止后续日期登记或后台任务复盘。未收尾或暂时失败的任务保留原完成版本并在后台补办；重启不重复写已提交的经验和整理计划。非全局 Router 的独立 Host 仍使用既有维护开关与周期配置。

跟进事件只将新证据或已到期的未结清任务交给 Router，不设固定任务数量上限。Router 先看摘要，按关联性和证据量分组，并行派发必要的异步只读核查，不等待结果。Router 核对等待条件是否变化，只有查到具体可做的下一步且执行条件满足才续跑；尚未满足的等待条件原样保留，不因闲置标记完成或取消。未交付且有可行下一步的任务可以沿原目标续跑；确实漏发的结果沿原渠道补发一次。

「已完成」只表示本轮执行结束；只有 Router 核对当前目标与证据、显式标记后才是「已交付」。已交付和已关闭的任务不参与例行跟进；未交付工作只在有变化或到点时复核，不自动解除暂停。结论通知的回执本身不代表任务已交付。整体工作改进与长期经验均留给每日复盘，不重放旧消息，不自动改工作原则。

先看记忆条目的读取/搜索及受管 Skill 的加载次数和最后使用时间；各自从开始记录的时间算起，没有早期数据不等于零次。少用只提示复核，罕见但关键且仍有效的条目保留；确认重复就合并，确认过时且无独有价值再清理，适用范围说不清的用已有证据补清「何时用、何时不用」。整理记忆时保留证据、原条件与适用范围，不改写安装者维护的 Skill。维护不对渠道发送消息。

维护先向无工具模型提供索引、版本、结构是否合格、适用主体、Skill 来源类型及使用信息；模型随后只收到选中的相关组正文与仍有效的经验。全部已保存记忆由 Host 检查三段格式；缺失、重复或错排段落便清理，已保存的偏好不例外。已淘汰条目不交给模型投票，候选稿不参与三段清理。对于已经确认是同一用途的 Router 学习 Skill，允许跨原消息合并并保留各自来源；不同适用条件不能仅靠低频或标题相似合并。已知凭据格式和显式过期条目本地处理，不把其正文或 usage provenance 发给模型。模型可提出 delete、merge、split、update 或 deferred；无充分证据可不改，不以长期未用为删除理由。这里只管理共享记忆、候选和受管 learned Skill，不改用户安装模板。

慢推理和实际 creator 生成不占 evolution 共享发布锁。提交时复核完整 evolution 指纹与记忆 revision；并发 Router、复盘或遗忘变化使旧计划整批拒绝。记忆、技能状态/派生文件、review 与维护水位/收据复用严格 redo journal 原子提交；中断后先恢复，不重新执行已提交计划。无业务变化的水位更新不增加记忆 revision。维护产生的记忆正文必须采用三段并保留主体及证据；候选不晋升，不跨主体合并，不丢失已保存的原条件。

撤销推进 Skill 墓碑版本；保留原来源、previous 与生成收据，旧幂等操作不能复活被替换版本。合并经验时，被吸收条目的 Skill 支持关系和已结单复盘指向保留的条目，不改 Skill 正文或版本。每日整理不自动拆分仍被 Skill 引用的经验，因为无法唯一决定引用应指向哪条新经验。维护撤销经验时，如果派生 Skill 因此失去最后的有效支持，同一份维护回执分别记录撤销的经验和 Skill，并用经验条目 ID 串联；仍有有效支持的 Skill 保留。经验撤销使用实际 reflection memoryKey 并推进遗忘代次，档案回调失败进入现有 archivePending。旧技能文件不物理删除，以免影响运行中工作；有效状态和历史加载授权以当前 state 为准。秘密来源的原始审计、Pi 历史、已有离线备份不承诺安全擦除。

`memory_status.review` 显示 enabled、running、nextDueAt、lastRunId、status、code、deferredCount。持久水位位于 evolution/maintenance.json，每次收据位于 evolution/maintenance/<runId>.json，保留动作、来源版本和前后 hash，不重复保存正文。维护推理沿用 Pi 路由的传输限制和流空闲超时。索引和计划的 `deferred` 均为简短原因字符串数组。模型返回无效 JSON、类型不符或明确达到输出上限时，按具体原因用同一份输入重新生成一次，不传原回复。不额外重试上游错误、取消、意外工具调用或来源/范围校验失败。持续失败不应用模型计划；收据的 `failure` 记录失败阶段、分组序号（如适用）及可取得的解析类别、Pi 停止原因、请求标识和 token 计数，不保存模型原文。若每日整理已识别出可由 Host 判定的清理项，模型计划失败时仍按版本核对后提交，收据为 `applied-cleanup-only` 并保留失败详情。失败、取消和提交不确定分别报告；Host 关闭取消并排空维护。开启定时器或读取索引不等于完成一次现有数据的完整实质复盘；格式清理由每日整理触发，不增加渠道手动维护 API。

## Durability, failures and forgetting

The Bot evolution lease serialize review updates. Memory uses its own atomic
journal and source deduplication. Review state keyed by the durable event ID,
evidence reports and skill revisions are atomically written. Repeating a scan or
cold restart skips completed reviews; a crash before state publication retries
idempotent memory writes. Invalid/unknown evidence, oversized/incomplete model
output, known secrets or model failures produce a maintenance failure record.
Retries wait at least 30 seconds and stop after three recorded attempts per event;
the status is visible through `memory_status`. The wait is a retry interval, not an
inference deadline. Tool-free reviews follow Pi's model-route transport and
stream-idle timeouts. Creator drafting follows provider limits and caller/Host
cancellation. Host shutdown cancels and drains in-flight calls; learning failures
never reverse a completed task. This does not promise exactly one vendor request
across an unrecorded hard crash.

共享记忆或学习 Skill 在复盘期间被其他操作更新时，只有确认旧计划无任何已发生或不明的效果、且遗忘代次未变，才在下一次扫描用当前索引重新判断。已提交、结果未知或部分写入的计划继续用原标识和原回执。没有代次的历史计划不扩大补偿范围；已耗尽的复盘不因升级或重启重跑。Router 首次新增经验通常只改变目录版本；若重建同名经验时发现未清完的旧派生记录，仍将其撤销。更正经验正文或显式删除仍阻止跨遗忘重试。

`REFLECTION_MODEL_INCOMPLETE` 表示 Pi 未返回可用的完整输出；`REFLECTION_WRITE_PENDING` 表示写入前已保存计划检查点，不能仅凭该码判定效果，需核对其中的逐条状态和原回执。历史 `REFLECTION_INCOMPLETE` 可能来自任一阶段，保留原样。

Correcting or forgetting an `experience` entry removes corresponding derived skill
state and review lesson bodies. If derived cleanup fails after memory committed,
the caller receives `MEMORY_DERIVED_CLEANUP_UNCERTAIN`; repeat the forget to finish
cleanup. Task-derived learned-skill lookup requires current retained supporting experience;
Router-derived skills instead require their Host-bound authenticated source receipt.
Previously loaded memory/learned-skill bodies are revoked in subsequent model
requests when scope or memory revision changes. Raw task receipts and Pi history
are retained, as are separately created offline backups; forgetting is not secure
erasure of those sources or vendor records.

Back up `data/memory` together with stopped `data/state`, workspaces, attachment
originals and configuration through the layout-aware snapshot tool. Secrets are
excluded by default. No vector database, graph store, plugin historical-data import,
real business deployment or automatic external notification is involved.

Each task also retains its own review report and Bot destination identifiers
in task `reviews/`. Archive restore preserves those records without importing
shared memory/skill collections or automatically re-running the old review.
See [TASK-ARCHIVE](TASK-ARCHIVE.md).

## Evidence completeness in task retrospectives

Completed single-session tasks often have no historical `execution.list` records.
Retrospectives therefore preserve the committed completion summary, evidence and
limitations instead of treating a missing execution list as missing task evidence.
Request/objective context is included only when the completion's requirement, context,
control and run versions match; a later reopened objective cannot be borrowed for an
older review. Input records retain their ledger IDs and are described as recorded
results, not independent verification. Field/item budgets and omissions are explicit.

Summary, Why and How to apply remain required. Add Clues only when a specific pointer helps verification. Include supported
objects, outcomes, reasons, conditions, steps, commands and verification limits as
needed for standalone reuse. Missing reasons remain unspecified. Each section keeps
its 2048-character bound; validated structured lesson bodies can exceed 2048 characters
in aggregate under the existing 64 KiB ceiling. Generic literal-memory limits remain
unchanged. Historical records are migrated losslessly, never embellished by guesswork.
