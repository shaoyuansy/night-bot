# Kubernetes 单实例部署

适用于新安装；已有实例先核对数据和停机方案，不覆盖其配置或 PVC。镜像构建、环境变量和数据桶继续以 [Docker 规程](docker-deployment.md) 为准；本页处理 Kubernetes 的差异。通用模板为 [kubernetes-deployment.json](kubernetes-deployment.json)，实际目标和 Secret 引用放受忽略的 `docs/tmp/`，不得提交 kubeconfig、凭据值或私有安装配置。

## 支持边界

- 本轮目标为 Kubernetes 1.29、Linux amd64；镜像必须来自已合并源码，固定 registry digest，不在集群重建。
- `RuntimeDefault` 与 Docker 固定 seccomp **不是同一策略**。当前模板只覆盖操作者选择的 `full`，不保证 `ask/auto` 的 bwrap 可用；禁止失败后改为 Unconfined、privileged 或加 SYS_ADMIN。本配置不能当作受限模式的替代验收。
- `full` 是容器当前 UID 1000 的应用无隔离访问，不是 root、宿主机完全访问或应用 workspace 隔离。父容器仍只读根、drop ALL、no-new-privileges，不挂宿主目录、Docker socket 或 Kubernetes API token。
- 单副本 + `Recreate` + 独占 RWO PVC；禁止手动同时挂给另一运行实例。备份/恢复按 [数据布局](../DATA-LAYOUT.md) 和 [任务档案](../TASK-ARCHIVE.md) 离线一致要求，不把 PVC 快照或镜像直接当作一致备份。
- 退出宽限为 300 秒；超过后 Kubernetes 可能 SIGKILL。它不等于 Docker `stop -t -1`，更新前须停止新业务并确认实际 drain，保留退出异常、WAL、unknown 和锁证据。
- Web 仅 `ClusterIP` 和本地 port-forward，无公网 Ingress/NodePort。当前准确 loopback publicOrigin、登录 token、Host/Origin、CSRF 检查保持不变。

## 挂载与环境

PVC 默认申请 20Gi。仅首次初始化 Job 使用 fsGroup 提供的组写权限，由 initContainer 在 PVC 下创建属于 UID 1000 的 `runtime-data/` 和 `runtime-data/temp/`，均为 0700；只对本次新目录设权限，不修复未知已有目录。主容器通过 subPath 将前者挂到 `/opt/night-bot/data`。文件系统须通过模板检查；不把未经验证的 NFS/共享网络文件系统用作 SQLite 盘。

**业务 Deployment 不设置 fsGroup 或 fsGroupChangePolicy。** 首次空卷初始化才使用它们。目标 CSI 实测在再次挂载时将 0700 改为 2770，`OnRootMismatch` 未阻止递归修改；入口正确拒绝了异常目录。后续 Pod 依靠已经创建的 UID/GID 1000 目录，不触发卷级权限重写。预检失败后不能原样重挂带 fsGroup 的已初始化卷；先核实状态，已初始化的预检副本同样去掉这两个字段，绝不修复未知已有业务目录。

- PVC：配置 `config/config.json`、私有 Skills `config/skills`、记忆 `memory`、状态/普通会话 `state`、任务档案 `workspaces/tasks`、附件 `attachments`、业务日报 `work-logs` 均在同一 data 根下。
- `secrets` 在 PVC 内保存应用自行产生的私有材料。Kubernetes Secret 通过明确的 secretKeyRef 注入环境，不写进 ConfigMap；两者不是同一种存储。普通备份默认排除 secrets/logs/cache/runtime/temp。
- `/tmp` 是 64Mi 内存 emptyDir，`/dev/shm` 是 256Mi 内存 emptyDir；Pod 删除后消失，并计入容器/Pod 内存预算。长期产物不能写到这里。
- ConfigMap 保存 `NIGHT_BOT_ACTOR_ID`、显式权限模式和 `NIGHT_BOT_WEB_*`。这些导入项在每次启动写回已保存配置；删除 ENV 不会自动撤销旧的持久配置，Web/CLI 修改也可能被 ENV 覆盖。
- 模板将模型 Secret 放到 `NIGHT_BOT_MODEL_API_KEY`，**尚未绑定模型 provider**。必须由操作者确认 provider、model、API 协议和准确 base URL，再设置 `NIGHT_BOT_MODEL_PROVIDER`、`NIGHT_BOT_MODEL`、`NIGHT_BOT_MODEL_API`、`NIGHT_BOT_MODEL_BASE_URL` 和 `NIGHT_BOT_MODEL_KEY_ENV`，其中 KEY_ENV 为 `NIGHT_BOT_MODEL_API_KEY`。信息不全时不要猜 endpoint 或把 key 指向内置默认服务。
- 若需要 GitHub CLI，可额外以 secretKeyRef 注入 `GITHUB_TOKEN`；这不会自动授权任何仓库写入，也不替代调用批准。

Secret 改值后，现有 Pod 的环境不会更新，需要安全重建 Pod；修改 ConfigMap 后同样需要重建。PVC 中已经保存的 provider 也须同步核对，不能仅看 Deployment ENV。

## 新安装预检

以下为 PowerShell 7。先填写操作者自己的 kubeconfig、namespace、已发布镜像、获批 StorageClass 和现有拉取/模型 Secret；只改私有副本中的占位符，不改全局 kubectl context，不复制 Secret 值。

```powershell
$kube = '<YOUR_KUBECONFIG>'
$ns = '<YOUR_NAMESPACE>'
$file = 'docs/tmp/kubernetes-installation.json'
New-Item -ItemType Directory -Force 'docs/tmp' | Out-Null
if (Test-Path $file) { throw '先检查已有安装文件，不覆盖' }
Copy-Item 'docs/ops/kubernetes-deployment.json' $file
# 编辑私有副本，替换全部 REPLACE_WITH_*；保留镜像 @sha256、权限和挂载设置。
$m = Get-Content $file -Raw | ConvertFrom-Json -AsHashtable
if (($m | ConvertTo-Json -Depth 40) -match 'REPLACE_WITH_') { throw '仍有未填写参数' }
kubectl --kubeconfig $kube -n $ns create --dry-run=server -f $file -o name
if ($LASTEXITCODE -ne 0) { throw '服务端零副作用预检失败' }
```

检查资源名不存在，不覆盖已有安装。创建工作负载之前，先从同一 Pod 模板派生预检 Job：

```powershell
$pod = $m.items[3].spec.template.spec | ConvertTo-Json -Depth 40 | ConvertFrom-Json -AsHashtable
$pod.restartPolicy = 'Never'
# 仅第一次空卷初始化；已有卷的复检不得保留以下两个字段。
$pod.securityContext.fsGroup = 1000
$pod.securityContext.fsGroupChangePolicy = 'OnRootMismatch'
$c = $pod.containers[0]
foreach ($key in @('envFrom', 'ports', 'startupProbe', 'readinessProbe')) { $c.Remove($key) }
$c.args = @('--check')
$job = @{ apiVersion = 'batch/v1'; kind = 'Job'; metadata = @{ name = 'night-bot-preflight'; namespace = $ns }; spec = @{ backoffLimit = 0; template = @{ metadata = @{ labels = @{ 'app.kubernetes.io/name' = 'night-bot-preflight' } }; spec = $pod } } }
$preflight = @{ apiVersion = 'v1'; kind = 'List'; items = @($m.items[0], $job) }
$preflightFile = 'docs/tmp/kubernetes-preflight.json'
if (Test-Path $preflightFile) { throw '先检查已有预检文件，不覆盖' }
$preflight | ConvertTo-Json -Depth 50 | Set-Content $preflightFile
kubectl --kubeconfig $kube -n $ns create --dry-run=server -f $preflightFile -o name
if ($LASTEXITCODE -ne 0) { throw 'PVC/Job 预检失败' }
kubectl --kubeconfig $kube -n $ns create -f $preflightFile
if ($LASTEXITCODE -ne 0) { throw 'PVC/Job 创建失败，保留现场' }
kubectl --kubeconfig $kube -n $ns wait --for=condition=Complete job/night-bot-preflight --timeout=600s
if ($LASTEXITCODE -ne 0) { throw '预检未完成，不启动应用；检查 Job/Pod/events' }
kubectl --kubeconfig $kube -n $ns logs job/night-bot-preflight -c prepare-data
kubectl --kubeconfig $kube -n $ns logs job/night-bot-preflight -c night-bot
```

预检须核对实际 fs/UID/0700 和入口成功；需要证明“零写”时另做 `--check` 前后的完整 data 文件摘要/目录元数据对比，不能只凭 PREFLIGHT_OK。Job 的拉取失败、调度失败和 init 失败分别处理，不自动换权限档或跳过。

## 启动与访问

PVC 已创建，后续只创建其余三个对象，避免覆盖存储：

```powershell
$workloadFile = 'docs/tmp/kubernetes-workload.json'
if (Test-Path $workloadFile) { throw '先检查已有部署文件，不覆盖' }
@{ apiVersion = 'v1'; kind = 'List'; items = @($m.items[1], $m.items[2], $m.items[3]) } | ConvertTo-Json -Depth 50 | Set-Content $workloadFile
kubectl --kubeconfig $kube -n $ns create --dry-run=server -f $workloadFile -o name
if ($LASTEXITCODE -ne 0) { throw '工作负载预检失败' }
kubectl --kubeconfig $kube -n $ns create -f $workloadFile
if ($LASTEXITCODE -ne 0) { throw '创建失败，核对部分成功对象，不盲目重跑' }
kubectl --kubeconfig $kube -n $ns rollout status deployment/night-bot --timeout=600s
kubectl --kubeconfig $kube -n $ns get pods -l app.kubernetes.io/name=night-bot
kubectl --kubeconfig $kube -n $ns port-forward --address 127.0.0.1 service/night-bot 3080:3080
```

浏览器访问 `http://127.0.0.1:3080`。改变本地端口时同步更改 publicOrigin 和探针 Host，再安全重建。登录 token 位于 PVC 的 `secrets/web-console-<channelId SHA256前16位>/access-token`，只通过有权操作者的私密终端取用；不要粘贴进聊天、验收报告或日志。不要输出完整 Pod ENV、Secret YAML 或 kubeconfig。

Readiness 只证明 Web 在响应，不能证明模型鉴权、回复、任务、钉钉或任意工具成功。安装验收至少核对真实 imageID/digest、认证读取和 401/403 反例、实际浏览器运行，以及正常排空后的同卷重建/身份及 token 保留。模型未确认时单列阻断，不伪造真实模型或厂商验收；允许仅 loopback 的本地脚本模型验证，但须恢复原设置、清理夹具并分别报告。

## 模型与可选渠道验收

技术查证和短答提示随已合并镜像更新，无新增配置。用获准的认证 Web 对话和合成方案、代码、测试核对：计划中的后续批次不误判为阻断，必要测试取得终态后才结单，答复给出实际结果和可执行动作。独立读回工具结果和唯一结单；不以构建、就绪状态或脚本模型代替本项业务结果，不发真实业务群测试消息。

验已有文件的回发与入库时，在获准的测试会话使用合成文件。分别核对原任务未重开、附件在原会话可下载且哈希相同、知识库条目及其他已接入渠道读出的同一版本。钉钉字面量的厂商回读与客户端实显分别核对，不重发线上旧消息。

复用既有安装时，只迁移获准的模型路由和必要 provider 目录元数据；不要整份复制 config、账号或凭据。将 provider 的 apiKeyEnv 指向云端 Secret 注入的变量，并核对 ENV 与已保存配置一致。复杂 provider 目录使用应用既有配置事务先 checkOnly 再保存，保留身份及其他配置；不能仅凭型号字符串认定协议、上下文或推理配置相同。真实验证须等到已提交、用户可见的 assistant 回复；实际模型验证与脚本模型验证分别记录。

可选 DWS 必须在容器内独立登录；不要复制本地登录态。以下命令会新建设备授权流程，需要操作者在官方页面完成人类身份确认：

```powershell
kubectl --kubeconfig $kube -n $ns exec deployment/night-bot -c night-bot -- dws auth login --device --recommend --format json
kubectl --kubeconfig $kube -n $ns exec deployment/night-bot -c night-bot -- dws auth status --format json
kubectl --kubeconfig $kube -n $ns exec deployment/night-bot -c night-bot -- dws profile list --format json
```

设备流失败或进程已结束时保留脱敏错误码/原因，不把旧码当作仍在等待，不循环重试。只有真实登录成功、当前 profile 明确，且群目标与该 profile 同组织，才继续可选插件的正式配置入口；遵守运行Host锁和新渠道起始水位，不直接伪造绑定/入站文件。只验证获准测试群，以云端来源、真实收据与厂商回读区分同群中的其他实例；监听在线或发送任务ID不等于完整收发成功。登录态持久化与群业务也须分别实测，未完成就单列阻断。

### 模型重试间隔

部署包含此功能的镜像后，可在安装配置 `providers.<任务路由>.retry` 中合并 `"delaysMs": [5000, 10000, 15000, 30000, 60000]`，保留该路由其余字段，正常重启后生效。先用新版镜像验证配置，不要先将新字段保存到旧镜像使用的配置。若回退到不识别该字段的镜像，先从对应路由移除 `delaysMs`。

每项是一次失败到下一次请求前等待的毫秒数；列表须非空，元素须为正整数。上述配置最多重试五次（含首次共六次），五次等待合计 120 秒，不包含请求本身耗时。模型成功返回后重置次数。列表仅在该路由的普通模型轮次中替代指数退避及其次数上限；不改请求超时、HTTP 层或摘要重试，不会自动重启整项任务。未设置的路由继续用原有指数退避。

## 更新与回滚

只操作本次实例。先保存已用镜像摘要和 ConfigMap 版本，停止接纳新任务，核对 SQLite/会话/任务及实际 drain；必要时缩容至 0 后离线一致备份。新镜像和持久配置均完成预检后再更新 Deployment，独立回读实际镜像与业务终态。不要仅凭 rollout 成功报告任务完成。

排查重启后无响应时，先区分「任务等待依赖」与「整个服务不响应」。未就绪依赖的任务应保留原待办而不立即重试；如果 Web 与任务接口同时超时，保留 Pod 状态和只读账本证据，不把这一状态记为排空，不清锁或重放原消息。

分别核对入站来源是否已入队、Router 是否接纳，以及任务是否在原 Pi 会话领取新租约并产生后续请求和持久结果。入队或领取新租约不等于续跑成功。旧技能或引用发生变化时，模型收到版本提示再按权限重读，不能据此重做已完成动作；真正的权限变化仍会重新校验。如果出现中断待巡检，查原会话和恢复告警；Router 可按新的自检证据续办已排空的原任务，无需新增配置、迁移或补发原消息。对照同一任务的续办回执、租约和后续结果，不手改账本。

若普通 Router 批次只写入 `enqueued`，按同会话对照前一轮执行 trace 的 `resources-before-run`、`resources-turn-end` 和 `skills`，并用 `/state/recovery-issues` 核对当前失败。开轮或轮末资源刷新失败会中止该轮；下一待接纳批次按原失败阶段重新校验并加载资源。技能授权仍在变化时，普通批次同样沿用持久退避。以原事件 `consumed` 及必要的实际送达回执验收，不能把重复入队、局部空闲或模型调用当成完成。无需手工补发、修改账本或跳过权限校验。

共享知识库读取报 `SHARED_SOURCE_STALE`，或 Router 用任务原件更新时报 `SHARED_FORBIDDEN`，先核对已提交的工具回执、账本里的实际会话绑定、任务与消息版本，再判断是来源还是文件问题。不回填任务群字段，不为排错重新上传原件；以知识库版本和原件读回确认更新。见[共享知识库](../SHARED-RESOURCES.md#发起浏览与更新)。

升级后核对旧 `wait` / `blocked` 的任务状态：只有成功提交了原 Pi 结果、原轮输入已确认且真实排空的普通轮次才补记「已完成」。原结论、会话、投递及回执保留，不补发、不解锁依赖。缺证据的任务不要通过 SQL 补写完成；回退镜像不撤销已验证并提交的历史结清。见[任务生命周期](../SINGLE-TASK.md#排查和补问)。

若原前置完成事件已消费、当前依赖仍在 `wait`，在运行中的目标 Pod 内使用[原依赖结果复查命令](windows-local-runtime.md#原依赖结果的精确复查)。先只读核对原来源版本、目标任务和待复查数量；提交后确认原 Router 的评估、原任务终态和所需的渠道回执。不另起 Host、不对外暴露操作者端点、不复制凭据或补发原交办。

失败时保留 PVC 和错误证据；正常停机后回退已验证且数据兼容的镜像，不删除安装锁强行启动、不重放 JSON 快照、不用两个 Pod 同时写库。清理一次性预检 Job 前核对其 UID/标签与最终证据；不执行 PVC 删除。

## 数据库占用故障

`DYNAMIC_STORE_ALREADY_OPEN` 表示同一账本已被占用，不能删除 owner 或 `.owner.sqlite` 强行启动。新版 task store 在规范数据库路径旁的 `.owner.sqlite` 上持有 `BEGIN EXCLUSIVE`，随连接/进程退出自动释放；业务 WAL 读者不被该锁阻塞，事务内 owner fencing、unknown 效果和 no-replay 保持。仅适用于当前单副本、经验证的本地 SQLite 文件系统，不增加共享网络文件系统、混合版本并行或恶意替换锁文件的支持。

旧版 PID-only owner 无法证明进程身份，若 PID 被新容器复用仍会失败关闭。维护时先核对 workload/PVC/镜像身份、正常停机至所有原 Pod 消失，并确认无其他运行或待启动的 PVC 消费者；保留错误和只读完整性、严格 committed Pi journal 证据。使用相同已发布镜像的隔离维护进程，只有旧 PID 在该进程命名空间中确实不存在且无任何业务写者时，才可运行原 `openDynamicTaskStore()` 恢复流程并立即正常 `close()` 释放其 owner。检查脚本必须先 `--check` 零副作用核对；写后逐项核验原生恢复字段投影、身份/凭据/技能/历史保持，再恢复原 workload。不要启动模型、工具或渠道来清 owner，也不要重放不确定副作用。若旧 PID 仍存在或完整性检查失败，停止并定位冲突，不能跳过检查。普通维修不默认创建备份，亦不删除既有备份。

参考：[Kubernetes v1.29.2 Pod API 类型](https://github.com/kubernetes/kubernetes/blob/v1.29.2/staging/src/k8s.io/api/core/v1/types.go)、[Deployment 类型](https://github.com/kubernetes/kubernetes/blob/v1.29.2/staging/src/k8s.io/api/apps/v1/types.go)。字段须由目标版本 API 的服务端 dry-run 和实际 Pod 核验；引用不替代环境验收。

## 冷丢失作业与效果恢复

冷崩溃后 shell 的 `job` 和 `effect` 账本分别结清。原生产者排空证明缺失时，使用[效果对账规程](../EFFECT-RECONCILIATION.md#冷丢失-shell-缺少原执行者排空证明)：正常停机确认原 Pod 消失及 PVC 没有其他业务写者，持安装租约离线 `jobs close --check` / `close`；正常重启原任务只读核验并真实排空，再由操作者走原 `effects inspect` / `close`。核验轮正常完成后仍可对账，结清不改完成结果或自动续办。已有合法 job 收据直接复用，禁止重放原命令或伪造 owner-drained。

正常重启后，核对中断轮的执行时长在列表和详情标为「约」。回填只读取原轮已提交会话，按最后一条记录估算，不使用 Pod 退出时间、不改原任务状态。没有可信同轮记录时仍显示「—」。

实现升级必须使用已合并源码的正式镜像，保留 Recreate、卷身份和正常排空边界；新 typed 回执不能交给旧镜像读取，不删除审计回退。`committed`、Pod Ready 和只读工具成功均不代表剩余任务已恢复；至少核对原会话后续独立工具的真实结果、任务终态及通知 no-replay。实际厂商/业务验收单列。
