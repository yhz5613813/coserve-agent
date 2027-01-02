---
description: "可选的按轮次 CAStudio CAD 服务上下文，供启用或调优 agent（智能体）对已打开 CAD 项目感知的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-castudio-context

[English](README.md) | 中文

## 概述

`dsh-castudio-context` 让模型了解本地 CAStudio CAD 服务正在运行、以及它管理哪些 CAD 项目，而不受会话自身 workspace 的限制。它仅在项目集合、已连接工作台摘要或参数化运行时状态发生变化时，于每轮的第一个步骤追加一条持久、带来源的读数。服务不可达、响应非 OK 或负载格式错误时不添加任何内容，也不会使该轮失败。随附的 Web preset 会挂载此插件；headless 与 minimal 组合不挂载。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当 agent 应了解位于其 workspace 之外的 CAStudio CAD 工作时挂载此插件——例如桌面会话在默认 workspace 中聊天，而 CAStudio 标签页里开着一个 CAD 项目。每条读数都是持久历史中额外的一条 user 角色消息；项目集合未变化时不添加任何内容，因此长时会话累积很少。

### 模型能得到什么

`cad_part propose_constraints` 使用本次分析绑定的零件修订、原清单和图片顺序。新上传的图排在沿用的证据之前。修订改变后须重新分析。

工作台选区按零件、修订和 STEP 摘要定位，仅供对比。完整的单网格选区若为单面或明确沿边连通的壳体，使用包含装配放置的模型坐标范围。混选、截断或普通多面选择不合并范围。保留相邻实例，仅当歧义无法消除且影响结构、修改范围或关键尺寸时，问一个能区分方案的问题。

沿遮挡前后的端点辨别共用件与投影重叠的独立件。先独立观察候选，再按相同视向比较留空和同平面比例，遵守排除项。单一交付件优先分组保留可编辑的独立实体。独立交付、运动或复用时可按正常目标确认流程分建项目零件。照片本身不能确定精确尺寸。

CAD 上下文最多列出最近六次成功的原件检查，包含调用 ID、轮次、附件序号和文件名标签。每项都必须在本会话内唯一对应一次调用及其结果。失败调用、分支继承的历史和回看操作都不会新增条目。已知更早的有效 ID 仍可回看。

在 CAD 项目中，插件会在记录用户消息前将其中的 STEP、STP 和 CATPart 附件标为 `tool-only`。模型看到文件名、大小和使用工作区工具的提示。`cad_part` 只对本轮最新用户消息中的 CAD 附件从 1 开始编号，跳过其他文件。已配置的项目在 Studio 离线时仍保护附件，但无法检查。参考件不会成为写入目标，新建其他零件仍需用户确认。

工作区信息列出最多 20 个已登记零件的名称、目录标识、稳定 ID、当前修订和可用操作。用 `cad_part parts` 刷新清单，将 `nextOffset` 传给 `offset` 可翻页。只读引用保留各自的修订。名称和视口选区均不授予写入权限。

在已绑定的 CAD 工作区，本轮用户消息可以提及多个只读零件。每条引用保留零件标识、稳定 ID 和发布修订。引用格式错误、会话或项目不匹配时，本轮禁用写入目标。未发布的引用没有可检查的几何模型。引用中带下划线的显示名须与稳定 ID 在项目零件清单中唯一匹配，仍读取记录的修订。恢复对话时，目标标记残缺或重复会禁用写入。若压缩移除了工作区信息，下一轮会重新提供。

用户原话、读图记录和量测结果分开记录，三者都可能有误。智能体先判断哪一处错了再修改。明确的操作和数值照做，含糊或用错的说法按目的理解，并告知用户按什么做。视向、侧别和用途以用户的描述优先，不以智能体的读图结果覆盖。提问卡中填写的回答和选中的选项也算用户原话。

普通模式下，用户要求按工程图标注建模时，直接采用清晰无歧义的尺寸和公差。不得从风格参考或透视照片推算尺度。

约束模式将数值与空间关系列为独立候选。用户要求采用的工程图标注也须经确认，仅保留并确认的行可作为检查目标。剖面只测量实际进出深度，不传 `depths`，也不能代替数值验收。发布检查按对应 STEP 和确认行原文匹配。

使用工程图、照片或渲染图时，智能体区分复刻对象和风格借鉴。用户明示的数量、贯通、不变项和位置要求仍须核验。图中可见数量只作参考，遮挡处记为未知。

在 CAD 工作区，插件将用户图片标为 `inline-only`，模型请求不含本地缓存路径。`cad_part action="reference_image"` 可按百分比裁取一处。`current` 按最新用户消息中的图片顺序从 1 编号，跳过 CAD 文件。普通追问明确引用旧图时，若当前会话和零件仍保留上一组图片，可用 `previous`。新上传、切换目标或进入约束分析后失效。 多图任务保留原编号，按主体位置、分件和连接端点选择依据。`reference_image` 可加 `compareIndex`，先看同一来源的另一张全图，再看 `imageIndex` 指向的细节。仅采用与目标构型一致的关系。

约束复核期间，仅 `reference_image` 可按列出的原编号读取 `confirmed` 图片，限同一会话、项目、零件和修订，且不能有未保存的改动。撤销继承图片的最后一条引用后保留空号。清空清单后不能再按确认记录取图。提案将新图排在前面，按附件标识追加此前明确引用的旧图，来源编号和图框随原图调整。上下文列出原号与提案号的对应关系。

确认绑定或普通编辑时的工作区快照须能确定零件和起始修订。同轮有匹配的 `publish` 回执或成功的 `publish_parametric` 任务并记录发布修订时，图片才随发布延续。复核未完成不代表验收通过，复核修订冲突时不能沿用原图。复看图片不授予写入权限。

智能体用本次构建的 `run` 和 `stepPath` 调用 `cad_part action="candidate_views"`，核对位置、曲线轮廓、过渡和独立小件。查看无未保存改动的当前发布版时省略 `run`，核对修订和 STEP 摘要。用 `opposite` 查看背面、左侧和底面，用 `detail` 查看局部。图片不决定是否允许发布。`surface_sample` 测量首个可见交点，采样不能证明整条接缝连续。

`build` 或 `inspect` 已完成时，响应会直接给出结果。智能体按编号查询运行中的任务，需要更多目录明细时按页读取原检查报告。

`inspect` 的 `{kind:"side",a:datumFace,b:featureFace,direction:[x,y,z]}` 测量两面投影范围中点之差（B−A）。方向取原图有依据的向右向量，用模型坐标表示，负左正右。换向上向量则负下正上。省略目标、公差和标注。测量不能证明设计意图或可见性。未知或待处理均未核实，单靠测量不能提供通过验收的 `inspectionRun`。

选中目标包含关系版本号。智能体可用 `cad_part relations` 读取当前会话的 STEP 和装配偏移约束，修改模型前核对不同图纸的依据。

修改选中零件的 Python 入口时，智能体先用 `cad_part source` 读取，再用 `build` 提交同一文件名、返回的 `expectedSourceHash` 和修改后的完整 `candidate`。重建已保存的入口只需文件名。源码冲突时只重新核对一次，按需检查 STEP。智能体用用户的语言说明结果，不要求用户修改源码或手动构建。静默导出 CATPart 时，`catpart_export` 使用选中零件已发布的 STEP。用户明确要求交互建模时，`catia_tools` 在独立可见的 CATIA 窗口创建零件和装配，绝不接管用户已有窗口。用 `status` 和 `windowId` 区分窗口。支持草图、实体及尺寸调整、圆角和倒角、公式驱动参数、阵列、镜像、样条曲面编辑和原生装配约束。修改约束后，核对求解得到的实际位姿。仅在用户明确要求保存时在项目下新存 CATPart 或 CATProduct。请保留装配引用的零件文件。释放时仅脱离，不保存或关闭。

在绑定的 CAD 工作区，智能体会追问缺失的设计条件，并核对不同视图的对应关系。智能体用用户的语言按用途命名输入、特征和工作平面，必要时注明基准或方向。遇到重名时，智能体会核对特征 ID 和参数绑定。标签、特征注释和约束随源码保存。单独导入 STEP 无法提供 CATIA 原生历史。

用户询问当前导出的 CATPart 且回执未知时，智能体只在首次设计查询中使用 `currentExport: true`。有多份导出时，先用 `cad_part files` 列出文件名和可用时间，待用户选定后使用准确回执。参数是否共享、能否独立调整都需要证据。导出记录无法证明实时变化。

列全实体或参考几何匹配项前，智能体保持发布版本、回执和选择器不变，先沿 `native.nextFormulaOffset` 读完当前行且只计一次，再沿 `native.nextReceiptOffset` 读完各页。不能凭单页断言参数独立。曲面查询使用 `controlOffset`。

用户提供 CATIA 树上的名称时，智能体在指定导出回执里精确查询，依据记录区分重名项，用发布时的标签和单位解释共享输入。解释孔位时，智能体区分独立孔和配对孔，只说明有记录的局部轴，另行核对孔径和深度。记录缺失不能证明参数独立或实时联动。智能体按回执记录的尺寸归属区分构造点坐标和草图尺寸。

[CAD 工具](../tool-castudio/README.zh.md)仍有待办时，即使模型已回复文字，系统也会记录并发送提醒，说明未完成的阶段和下一步。每次停止最多提醒一次。对同一待交付的构建结果，可选提醒只发一次，到限时正常结束。对必做事项，同一任务的同一阶段连续提醒两次或用完总次数后，模型若再次提前停止，本轮会以用户可见的错误结束，说明如何恢复。查询确认任务仍在执行时，可以汇报进度后结束本轮。达到约定阶段后停止提醒。取消、只读审查、等待用户决定、达到输出上限或静默等待子任务时不催促。新用户指令会替换当前任务。

可写的 CAD 任务达到输出上限后，系统会在同一轮内自动续写，最多五次，并受 `continuationBudget` 限制。续写时要求先检查已完成的操作，避免重复写入。取消、只读审查、待确认、存在未提交的手动修改或次数用尽时阻止 CAD 和通用续写，保留截断状态。

在 CAStudio 状态发生变化的每一轮，模型会收到一条带来源标记的上下文消息，列出服务来源、每个受管项目的名称、id、workspace 路径与绝对 castudio skill 指南路径（上限为 `maxProjects`）；会话工作区不是 CAD 项目时，附一条只读指令，要求模型在建模、构建、发布或仿真前请用户选择或新建项目；一行参数化 CAD 环境是否已安装的状态，以及用户当前打开的每个 CAD 工作台的稳定摘要。读数只发生在每轮的第一个步骤；轮次中途新增、重命名或删除的项目会在下一轮反映。

### 配置

最小挂载无需任何配置：服务来源依次取 `url`、`COSERVE_CASTUDIO_URL` 环境变量（桌面壳读取的同一变量）、`http://127.0.0.1:4317`。

```yaml
- name: '@deepseek-ai/dsh-castudio-context'
  config:
    url: http://127.0.0.1:4317
    timeoutMs: 2000
    refreshIntervalMs: 60000
    maxProjects: 20
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `url` | `COSERVE_CASTUDIO_URL`，然后是 `http://127.0.0.1:4317` | CAStudio 服务来源；仅接受 http(s) 来源 |
| `timeoutMs` | `2000` | 每次请求的超时毫秒数 |
| `refreshIntervalMs` | `0`（每个变化的轮次） | 一个会话内两次持久注入之间的最小毫秒数 |
| `maxProjects` | `20` | 每条读数列出的最大项目数；超出部分折叠为计数 |
| `continuationBudget` | `8` | 每条用户指令最多触发的续跑提醒次数。设为 `0` 可关闭。 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-castudio-context)是每个可接受字段及其 JSDoc 的穷尽来源。

### 何时认定服务可用

探测是每个合格轮次一次 `GET /api/dsh/projects`、`GET /api/dsh/viewports` 与 `GET /api/parametric/runtime`。连接失败是"服务未运行"的预期情形，保持静默；成功但格式错误的响应会记录警告。项目列表探测失败会抑制整条读数；工作台与参数化运行时探测是附加的，失败时仅省略各自小节。无论哪种情况，该轮都在没有读数或部分读数的情况下继续，不会失败。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部——点击展开</summary>

本节解释插件的设计；可观察行为见[使用本包](#use-this-package)。

### 设计概念

插件前置一个 `agent/pre-step` 监听器，仅在每轮第一个步骤运行。到期时，它通过纯 HTTP 获取项目列表——无子进程、无 shell——校验网络负载，按 id 排序项目以获得稳定渲染，并将渲染状态与最近一次持久注入比较。时间戳与服务的最近活动排序被有意排除在比较状态之外，因此常规的项目触碰永远不会触发重新注入。

### 源码映射

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：首步监听器、HTTP 探测、变化抑制、调度 |

### 主要流程

pre-step 监听器在等待投影注册完成之前安装。激活期间到达的步骤会等待读取器；注册失败或属主销毁会阻止请求继续，等待期间的取消不会执行任何获取或上下文注入。

在每轮第一个步骤，监听器检查注入是否到期，查询服务，并将渲染状态与此来源最近一次持久注入比较。变化抑制与间隔调度扫描原始持久会话事件，因此调度在压缩与进程恢复后依然成立，无需进程本地缓存状态；各会话独立调度。下游 pre-step 监听器的拒绝或失败会阻止读数被记录。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从同类上下文插件到穷尽配置逐步深入。

- [tmux 位置上下文](../tmux-context/README.zh.md)——本包所镜像的同级按轮环境读数。
- [时间上下文](../time-context/README.zh.md)——另一个可选的请求准备上下文。
- [上下文组地图](../README.zh.md)——同级请求上下文包。
- [生成的配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-castudio-context)——每个可接受的配置字段及其源码声明。

-----

<a id="model-experience"></a>
## 模型体验

### 请求准备时的 CAStudio 上下文

#### 模型看到什么

有本轮附图、已确认图片证据或保留的视觉参考条目时才加载详细读图说明。普通模式下，上一组图附带上传时的用户原话，供用户明确要求复用时使用。约束模式最多回引两段分析请求，随保留的参考行或用户要求行换图重编号。512 个 UTF-16 码元以内的原话完整保留。更长的请求保留全文和消息 ID，供按特征查找，上下文中标明节选。已采纳的提案行、用户原话和几何实测分别标示。引文不授予修改权限。

模型区分用户原话、观察和假设。新视角可促使模型提出替换清单，明确要求和锁定条件仍受保护。只读比对只报告差异。工作区技能通过 `references/visual-modeling.md` 提供比图说明。是否检查 STEP 取决于用户要求、几何核实和验收需要。

修订变化时，系统会刷新写入目标、零件清单、只读引用和当前检查要求。如果模型仍能看到 CAStudio 快照中适用于当前模式的相同操作说明，更新消息会沿用这份说明。如果压缩移除了说明或当前状态，插件会在继续本轮工具任务或溢出重试前补回说明和当前目标，保留已有任务，不重复提交工具调用。

在 CAStudio 状态发生变化的每一轮，一条带来源标记的上下文消息，包含下方标题与正文。`<project-list>` 是每个项目一行 `- "<name>" — id <id>, workspace <path>; CAD skill guide: <path>/.coserve/skills/castudio/SKILL.md`，按 id 排序并以 `maxProjects` 为上限。`<path>` 含反斜杠且不含正斜杠时，指南路径使用反斜杠，否则使用正斜杠。`<workbench-list>` 仅在至少一个工作台视口已连接时出现；每个条目包含一行 `Project / Part: "<project>" / "<part name>" (<slug>) — part files are in <location>; model paths are relative to it`，其中 `<location>` 对 `default` 零件（页面未报告零件时同样按此处理）为 workspace 根目录，否则为 `parts/<slug>/ under the workspace root`；以及一行 `Meshes: <n> total`，统计视口中的网格数量。切换零件会改变稳定状态，并重新注入读数。

##### 变化轮次的读数

```markdown
CAStudio CAD service (turn <turn>):
A local CAStudio CAD service is running at <origin>. It manages these CAD projects:
<project-list>
This conversation is not in a CAD project, so CAD work here is read only: you may read published project files, but do not build, publish, edit parameters, run simulations, or write project files, and do not call the service API. When the user asks to design, model, modify, or simulate a part, ask them in one short sentence to pick a project in the project menu above the message box, or create one with 新建项目 in the CAD workbench, and then send the request again. The parametric CAD environment is installed.

The user currently has these CAD workbenches open:
<workbench-list>
```

#### Token 影响

每条读数累积到被压缩遮蔽为止。项目集合、工作台摘要与参数化运行时状态均未变化——加上间隔抑制——时不添加任何内容；服务可达但零项目时仍会报告一次该事实。

#### KV Cache 影响

仅追加；新可见内容跟随可复用的请求前缀，不会使既有 KV Cache 条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

以下限制界定 CAStudio 上下文何时不合适。它们是当前包约束。

- **仅首步**——轮次中途创建或重命名的项目在下一轮反映，而非步骤之间。
- **项目集合，而非窗口状态**——服务没有"当前打开项目"端点，因此读数列出所有受管项目，而非 CAStudio 标签页选中的那一个。
- **不依赖 CAStudio**——本包与配置来源处应答的任意 HTTP 服务通信；除负载形状外不验证应答者确为 CAStudio。
- **静态指引**——API 用法段落是固定文本；逐项目的 skill 内容仍是各已准备 workspace 内的权威细节。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
