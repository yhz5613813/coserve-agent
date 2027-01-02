---
description: "面向模型的 cad_workbench 工具，用于 CAStudio 中实时 CAD 工作台：查看视口状态、选择零件、调整相机与显示、切换工作区并保存视口快照，供选择、配置或调试该工具的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-castudio

[English](README.md) | 中文

## 概述

用 `cad_part` 读取、构建和发布选中零件，用 `cad_workbench` 操作实时视口和保存快照。`catpart_export` 静默导出已发布的 STEP，`catia_tools` 在全新可见的 CATIA 实例中直接建模。四个工具都通过本机回环地址访问 CAStudio 服务。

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

当 agent 需要查看并驱动用户正在查看的 CAD 工作台时使用本包——查看加载了哪个模型、按名称选择零件、调整视角、修改显示选项或截取视口——无需桌面截图，也无需手写请求服务 API。它与 [`@deepseek-ai/dsh-castudio-context`](../castudio-context/README.zh.md) 天然配套，后者会告知模型哪些工作台已打开。

### 何时选择

工作台页面已打开且正在上报视口状态时，用 `cad_workbench` 操作视图。修改 CAD 项目的 Python 源码或笔记本单元时，用 `cad_part`。

### 最小配置

所有字段均可选；插件按 `url`、`COSERVE_CASTUDIO_URL`、然后 `http://127.0.0.1:4317` 的顺序解析服务来源。

```yaml
- name: '@deepseek-ai/dsh-tool-castudio'
  config:
    url: http://127.0.0.1:4317
    stateTimeoutMs: 3000
    commandTimeoutMs: 12000
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `url` | 环境变量 `COSERVE_CASTUDIO_URL`，然后 `http://127.0.0.1:4317` | CAStudio 服务来源；仅接受 http(s) 来源 |
| `stateTimeoutMs` | `3000` | 工作台列表与逐项目状态读取的超时 |
| `commandTimeoutMs` | `12000` | 单次命令的超时。省略时，查询运行中的构建或检查任务每次允许 36000 毫秒。启动优化和创建交付包允许 330000 毫秒，用于几何检查和压缩归档。 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-castudio)是已接受字段的完整来源。

### 每次调用做什么

`keep` 只带原清单从 1 起的 `index`。裁剪区域放在对应的 `reference` 行中。`build` 不接收笔记本的 `template` 或 STEP 的 `sourceHash`。重复提交这些错误组合，或在只读分析阶段再次尝试构建，都会暂停建模，等待澄清。检查项为空或只有量测而没有判定时，验收仍未验证。

修改 CADFlow 已有参数时，即使没有附图也可能触发候选对比。留意实体签名未变、体积大幅减少、分件后邻件脱离和接口变化。发现原有面接触丢失时，若自动匹配覆盖整套装配，或量测来自指定实体对，交互式发布会询问是否保留改动。自动匹配仅覆盖局部或无法提问时，接触变化只作提示。选区保护仍然生效。

- 约束分析时，`propose_constraints` 提交完整的 `constraints` 数组供用户确认。新项填写对象和属性。`numeric` 需要有限数值和单位，`requirement` 记录用户明示的非数值要求并在 `quote` 中附上原话，理解与原话不同时该行同时显示两者，`reference` 可附从 1 起的图号和左上角起算的百分比矩形。`keep` 按上次清单序号保留原项及证据。任一项无效则整次退回，空数组表示无新增。 提交成功即结束分析轮，等待用户确认。针对同一候选、同一已确认行的同类校验拒绝，修正一次仍失败时，暂停本轮建模并说明需要的基准。

- `reference` 按本轮引用的零件 ID 和固定修订只读查询。只有一份 STEP 时，结果提示精确测量的调用方式。引用不改变写入目标。
- `source` 返回已保存源码和摘要。尚无文件的新入口可返回本轮最近的小型未发布候选，标明 `unpublished`。用 `build` 提交入口名与完整修改稿，草稿没有已保存源码的摘要。
- `inspect` 可取首屏目录。后续页用 `inspection` 和检查编号。新检查用构建编号和同一 STEP 路径。本轮可复用已核实的面目录摘要，工作台仍会校验。
- `catalog: "faces"` 可加 `cylinder: {diameterMm: 8, axis: "z"}`，也可只给其中一项。直径匹配误差限为 0.0000001 mm，单位轴向接受正反两向，各分量误差限为 0.000000001。每页最多 32 个候选，保留原面号。翻页沿用筛选条件和 `nextOffset`。匹配不能证明对象身份或验收通过。
- 成功且标记为当前有效的检查在 `requirementRefs` 中列出最多 128 条可测行。`rowNumber` 对应确认清单从 1 开始的行号。提交 `inspect` 检查时传 `target`，再选传不透明引用 `requirementRef` 或原文 `requirement`。宿主还原原文后照常校验。混用或引用失效会阻止提交。换轮、换目标、修订或清单变化后请重新读取。
- 候选和已发布版本的 `candidate_views` 均可用 `includeBodies` 隔离实体或用 `excludeBodies` 隐藏实体，二选一，传 1–64 个从 1 开始且不重复的 STEP 实体号。用 `labelBodies` 标注 1–12 个显示中的不同实体。渲染回执须逐项原样返回选择。传 `imageSource`、`imageIndex` 和可选的 `region` 可对照原图。
- 有本轮、已确认或可沿用的历史附图时，自动复核每轮最多尝试两次出图，每个成功 STEP 摘要限一次，仍受图片限制。发布前，`candidateReview` 提示变化样本、可能对应的组件、受影响接口和覆盖缺口。只有自动量测使用当前选区的 `focusBounds`，按最小 XYZ、最大 XYZ 排列。`contactPatch` 中正面积的面接触可支持贴合判断，仅凭零距离无法确认。复核提示不构成批准。
- `change_evidence` 接受 `run` 和 `stepPath`。指定 `pairs` 只测所列接触，每次最多八对，编号从 1 起。未指定时，适用的装配通过 `coverage` 报告三轴包围盒重叠均超过 0.000001 mm 的候选。最多精测 96 对，超过六秒不再开始下一对。`checkedPairs` 包含 `unknown`，仅 `complete` 表示全部候选都有明确结果。最多四个示例优先列出穿插。按编号查找实体，不能按列表顺序推断。全局空隙证明沿该轴分离，没有空隙不能证明接触。选区外同类几何联动时需要确认。 `connections` 另列最多八个间隙、旧连接脱开或新增相交样本，沿用自动测量时限。跨版本匹配是推断，设计间隙也会入样。变更后的实体不超过 24 个时可核对是否全为平面、体积与面积组合是否保持。
- 构建和状态结果以 `candidateReview.check` 开头。工作台统计整个候选中超过 1 mm³ 的穿插，以及互不接触（0.25 mm）的实体组。没有查完时结果会注明，未测量的候选不会报告为没有穿插。纯文字任务的首稿同样统计。发布前没有用状态查询量过的候选，在发布时补测。
- `readings` 记录每张照片看到的事实（`count`、`flush`、`beyond`）和对用户原话的理解（`wording` 附原文 `quote`），最多 12 条。写代码前用 `task` 登记，有参考图时它的结果会提示登记，`build` 和 `status` 也可提交。建好后才首次登记的会注明，因为可能照着模型填写。不同照片的件数分开保存，数得不一样时由 `task` 在 `conflicts` 中返回。工作台先认准零件，再比较件数。零件有名字时只按名字核对，也接受只多几个修饰字的最接近的名字，并在结果中注明。没有名字时按 `size` 核对，走向只能排除明显不对的件数。认不准的标为 `unchecked`，不算不符，结果同时列出模型里的零件名。左右不对称的件，`count` 用 `facing`（镜头正对的零件）和 `at`（画面上的位置）代替模型坐标轴。件数正好落在左右相反的位置时，结果提示模型可能左右做反。`status` 带 `readings` 可更正记录，无需重建。对不上的记录没有重看照片就改掉时，以 `recount` 报告，也不算作按照片做到。引用了用户没说过的话等不可用的条目会注明原因并略去，不退回构建。约束提案中有这种条目时退回一次，之后改为参考条目。
- `build` 或 `status` 的 `editTarget` 在已发布模型上按零件名、画面位置（`at`）和相邻件（`near`）查找用户所指的零件。`facing` 填用户所看那一面上的零件名，例如风扇，工作台按它的实际位置算出视向，优先于 `view`。`all: true` 表示符合的全部都改。没有、不止一处符合，或唯一的一件不在那个位置时，本轮首次构建会被退回，由模型向用户问清。对已发布的零件读取 `source` 时，结果以 `beforeEdit` 提示填写。`part` 写“整体”表示通查，不能同时写位置。查找失败或超时标为 `unchecked`，不退回构建。
- 存在未回应的不符、穿插、分离实体组或未核对的修改目标时，每个构建最多退回发布一次，每轮最多两次。`responses` 逐项写明原因和理由。再次提交即可发布，`userNotes` 列出对原话的理解、对上的记录、理由、未处理的差异和没有量到的内容，供最终答复使用。已说明的穿插或分离组变多、变大后会再次询问。`unchecked` 不要求回应。
- 使用 `projection` 取代 `pairs` 时，传入包含候选 `sha256`、两组不相交的实体序号 `first` 和 `second` 及非零 `direction` 的 JSON 字符串。`projection_mm` 返回两个有向跨度以及第二组最小值减第一组最大值。负值不能证明实体干涉。
- 多 STEP 时，可在 `status` 指定准确的 `primaryModel` 获取候选反馈。`publish` 复核指定产物，已测时返回 `geometryCheck`。对照基线须匹配旧发布摘要，不按文件顺序推断主件。

`side` 测量可附加 `evidence` 说明视图和基准，内容不能全为空白，最多 512 个字符。该说明不提供数值目标。纯测量任务发布时省略该次 `inspectionRun`。判定项需要同一 STEP 覆盖全部确认尺寸的记录。实测在范围内但对象未唯一定位时，`pendingReview` 可提供构建和检查编号，仅用于保存待复核版，不能据此接受遗漏或失败项。

调用 `cad_part` 的 `action: reference_image` 时，用 `imageSource: current` 查看当前用户消息的图片，用 `confirmed` 查看所选零件当前有效的确认附图。`imageIndex` 从 1 起，只数该来源的图片。普通追问明确指向上一组照片时，只有同一会话、项目和所选零件仍提供该组照片，且当前无新图、待确认清单或有效约束，才可用 `imageSource: previous`。来源之间不自动切换。保留的确认图片沿用原编号，空位不可读。省略 `region` 返回归一化整图，传 `[x,y,width,height]` 则按左上角起算的百分比裁取一个区域，不放大。工具返回像素信息和一张内嵌图片，不提供路径。裁剪无法恢复归一化时丢失的细节。

调用 `action: candidate_views` 时，传入 STEP 的准确相对路径 `stepPath`。查看候选构建时传成功构建的 `run`。省略时只查看所选零件当前发布版本，可通过 `features` 查找已发布的笔记本 STEP。工具核对版本和 STEP 摘要，不触发发布或移动视口。缺图或模型不支持视觉时，外观仍未核实。

查看单张局部图时，用 `viewSet: detail` 并传入 JSON 字符串 `camera`。相机 `position` 位于模型外，瞄准 `target`，两者都用模型坐标系的绝对 XYZ 毫米坐标。`up` 为非零且不平行于视线的向上向量。正交投影传正数画面高度 `height`（毫米），透视投影传垂直视场角 `viewAngle`（1–150 度），二选一。对照照片、渲染图或图纸，从整体和局部核对曲线、过渡、可见小件数量、起伏和连接。前景可能遮挡零件，视图不能标定照片，也不能据此推定尺寸或公差。

`build` 和 `inspect` 会短暂等待并返回最新状态。任务仍在运行时，用已受理的编号查询 `status` 或 `inspection`。查询失败时保留原编号，重试查询。工具保留判定结果和 STEP 摘要，较大的目录会分页。需要明细时，用 `inspection` 将原检查编号传入 `run`，将 `catalog` 设为 `faces`、`bodies` 或 `baselineBodies`，并传入从零开始的 `offset`。`catalogPages` 给出各目录的总行数，还有后续行时会给出下一页起点。

局部测量可在 `inspect` 中使用 `{kind:"surface_sample",origin:[x,y,z],direction:[x,y,z]}`，可选 `evidence` 不能全为空白，最多 512 个字符。在模型坐标系中从实体外发射射线。单位已知且首个命中点唯一、正则时，先核对 `available`，再比较凸缘、凹槽或过渡处的距离 `actual`（毫米）、面号 `face`、`point_mm`、`surface`、`normal` 和 `principal_curvatures_per_mm` 或 `curvature_reason`。法向朝外，凸面曲率为负，凹面为正。采样无法证明连续性或推断隐藏几何。状态始终为 `unknown`，说明文字不能替代已确认尺寸的检查。纯测量发布时省略 `inspectionRun`。

四视图按先行后列的顺序从左至右、从上至下排列。默认 `viewSet: primary` 从 (+X, −Y, +Z) 看轴测图，随后是俯视、前视、右视，屏幕向右和向上的轴依次为 +X/+Y、+X/+Z、+Y/+Z。`viewSet: opposite` 从 (−X, +Y, −Z) 看反向轴测图，随后是仰视、后视、左视，屏幕向右和向上的轴依次为 +X/−Y、−X/+Z、−Y/+Z。先根据视图标注、基准和对应特征确定来图方向。单张侧视图不能确定隐藏方向的正负或对称性。若歧义影响方向或造型，先向用户确认。

先读取该候选件的面目录，带对应的 `sourceHash`，在 `inspect` 的检查数组中提交 `{kind:"side",a:datumFace,b:featureFace,direction:[x,y,z]}`。方向向量应由证据确定，指向画面右方。`inspection` 返回的 `actual` 是沿该向量投影后两面范围中心的有符号差值 B 减 A。`side` 为 `negative` 表示左，`positive` 表示右，`unknown` 表示未确定。改用画面向上向量时，负值表示下方，正值表示上方。此项只测量，不传目标值、公差或标注，不能确认设计意图或可见性。未知和待定均不算通过。已有明确依据时，在同一 STEP 上用 `alignment` 核对已确认的轴向有符号偏移，用 `profile` 射线核对局部轮廓。无标注视图不能单独作为确认尺寸的依据。

确认要求或压缩上下文后，可调用 `action: reference_file`，只传 `referenceCallId` 回看已成功检查的结果。工具复用日志中的报告和内嵌四视图，无需重新打开原件或调用 CATIA。纯文本模型会收到报告和缺图提示。CATPart 报告超出预算时，工具保留几何数据并逐级缩减原生结构，优先展示有名称的实体、特征和尺寸。样本排列不代表建模顺序。

要检查聊天附件中的第一个 CAD 文件，请调用 `cad_part`，传入 `action: reference_file` 和 `attachmentIndex: 1`。本机 Studio 每次检查一个已校验的 STEP、STP 或 CATPart 文件，大小上限为 128 MiB，不改变当前目标。Studio 优先使用 CATIA 插件。插件不可用、忙碌或读取失败时，带内置读取器的内部版本会自动用原文件重试一次。内置读取器仅提取不超过 16 MiB 的受支持单实体几何。两种方式均未成功时，请提供 STEP 或在 CATIA 可用后重试。JSON 报告区分实测结果和推断，限制在 16 KiB 内并标明省略项。支持图像输入的模型会收到一张内嵌 PNG，上排依次为轴测图和俯视图，下排为前视图和右视图。渲染失败、图片未通过校验或模型不支持图像时，报告会说明原因。文件元数据不可信。读取、搜索和源码检查只拦截直接引用附件路径的操作，无法隔离任意代码执行。

执行任务前若要先查资料，用 `cad_part action=task intent=work` 登记。用户限定交付范围时，将 `endStage` 设为 `build`、`inspect`、`thermal`、`thermal_inspect` 或 `no_publish`，正常交付时省略。仅查询且需追问时用 `read_only`，需要外部决定时用 `blocked` 并在 `reason` 中说明如何恢复。登记不会授予写权限。用户已回答问题且智能体查阅了 CAD 技能或 API 指南，也表明任务仍待处理。提问参数有误可以改正。用户跳过或拒绝提问，或在审批时明确拒绝 `cad_part` 调用，都会暂停提醒。查询状态仍会更新进度，但不会恢复提醒。显式登记 `task intent=work` 可恢复提醒，不授予重试被拒调用的权限。仅要求检查时，只要同一构建的检查已完成且未过期，即使有不合格或无法判定的项目，也可以报告检查结果并结束。这不会授予发布权限。

未限定终点的 `work` 任务中，候选构建成功、检查完成且结果有效、笔记本运行成功后，每个阶段最多提醒一次交付。智能体可以继续执行已获授权的发布，也可以如实报告尚未发布及原因。检查失败、必需的判定尚无结论、证据过期或单元报错时，仍需处理。

构建成功后，已有的 `status` 结果可能附带几何反馈。单份 STEP 查看 `geometryObservations`。多份 STEP 查看 `geometryByStep.items`，按 `stepPath` 和 `sha256` 区分文件。在前 32 份 STEP 中最多列出四份观测，条目合计上限为 12 KiB。`geometryByStep.total` 记录所有 STEP 的数量。不能把单件的实体数当作总成的实体数。

摘要从导出实体沿布尔运算的第一输入追溯。Model 会标出体积、面数和实体数均相同的步骤，或实体数发生变化的步骤。对于支持的 GraphSession 主链，`sameOperand` 表示运算直接返回了第一输入对象。用 `compared` 和 `total` 区分已比较和全部步骤，用 `stopped` 查看提前停止的原因。有 `finalSolids` 时可核对最终实体数。这些观测不能证明几何完全相同或已符合要求。缺少记录时不作判断。反馈不会增加工具调用、确认或重试。

[CAStudio 上下文](../castudio-context/README.zh.md)跟踪已提交的任务。任务执行期间允许读取，禁止重复提交。查询该任务状态返回 404 时解除限制。读取失败或 HTTP 409 不影响后续操作的跟踪。写入结果未知时暂停提醒。查询构建和检查状态时，在命令截止时间内最多再发四次可取消的 GET 请求。若对应任务仍在执行，工具会提供任务编号和恢复查询的方法，供智能体汇报进度。

先用 `cad_part relations` 读取关系，再提交返回的 `version`、具名 `anchors` 和有向 `offsets`（B 减 A，毫米），附依据和公差来源。每次替换对应的 STEP 或装配关系集，修改或省略已有偏移时需提供 `changeReason`。当前会话通过工具发布候选或保存装配时，系统复测已登记关系。STEP 按射线首次命中表面测量，装配使用给定的局部点坐标。

用 `cad_part files` 查找 Python 入口。重建时向 `build` 传入 `source`，修改独立参数时再传 `parameterEdit`。已发布的入口默认沿用原引擎，新入口默认使用 CadFlow。工具会锁定已保存的源码和参数版本，无需模型回传源码。完整替换时先用 `cad_part source` 读取，再提交返回的 `expectedSourceHash` 和完整的 `candidate`。若编码后的结果超过 32 KiB，`source` 会返回摘要并提示智能体分段读取文件。完整替换保留原文件的 BOM 和换行格式。非 UTF-8 源码只支持原样重建。旧参数 `expectedSource` 必须与原文逐字一致。新建入口只需根目录文件名和候选源码。候选源码提示要求在有设计含义的操作前一行写明用途，仅在确有联动关系时共享变量。两次源码摘要校验失败（HTTP 412）且期间没有构建被接受时，本轮停止对该目标的构建。其他冲突（HTTP 409）不计入。只有服务端接受构建后才扣除修复次数。

手动调参后重新读取 `cad_part source`。同一零件、同一已发布入口在读取期间修订稳定时，工具返回当前 `revision` 和 `expectedSourceHash`。保留手调值及其引用。改尺寸优先用 `parameterEdit`。仅当它无法表达用户明确指定的修改时，才可对已有入口调用 `build`，提交完整 `candidate`、`expectedSourceHash` 和 `parameterChanges` 数组，例如 `[{"name":"R","from":32,"to":30}]`。仅列用户指定的参数，每个源码变量名只列一次，原值取当前保存值，目标值取用户指定值，两者须为不同的有限数值。省略 `expectedSource` 和 `parameterEdit`。冲突本身不代表用户授权改尺寸。

工作台因旧尺寸或发布基线变化拒绝请求时，重读源码并重新构建，用新运行编号检查和发布。同一修订和源码摘要下，工具拦截与已拒绝请求相同的候选和变更声明。重读后可提交一次纠正过的候选。再次发生手调尺寸冲突时，本轮停止对该版本提交完整替换。

旧调用回传的 `expectedSource` 将 CRLF 转为 LF 或漏掉最后一个换行时，工具可复用此前 `source` 读取同一目标、同一入口时的原始摘要。Studio 仍按原始字节校验。显式指定源码或摘要的构建收到 412 后，须重读 `source` 再用返回的摘要重试。

用 `status` 查询构建状态，检查生成的 STEP 后再发布。多个 STEP 产物需通过 `primaryModel` 指定相对路径。工作区的 castudio 技能列出了参数化、仿真和装配操作。外部文件覆盖冲突需用户确认。

重复或镜像切除只需在定义该组的操作上写一次工程标题，源码保留真实的刀具复用或变换关系。用 `parameter` 或 `parameterLabel` 查询 `cad_part design`，不带回执。特征行的 `usage.local` 汇总该节点对所查参数的全部本地用途。直接使用（`direct`）和派生使用（`derived`）可查绑定公式，只有依赖记录（`dependency`）或未追踪（`untraced`）时回查源码。按特征 ID 查详情。

对仅受上游影响的节点，Studio 在分页前从完整发布图选一条输入链。切除优先选第一个受影响的刀具，其次选基体。其他操作选第一个受影响的输入。`usage.source` 标明本地用参节点，`via` 给出直接上游，`inputIndex` 是裁剪前从零开始的输入序号，`hops` 是路径边数。多步路径放得下时，`path` 依次列出从源到当前操作的 ID。否则沿用同一修订和选择器，将 `viaOffset` 作为 `featureOffset` 回查上游。另存 `nextFeatureOffset` 继续向后翻页。一条依赖链无法排除其他路径，也不能证明下游自身尺寸变化。缺少 `usage` 时，不要从局部页面推断完整路径。

按参数查询时，只有返回 `nextFeatureOffset` 才有下一页。前面已读过的页面不会使末页标记为 `truncated`。若末页仍标记为截断，说明省略了哪些输入、绑定或工作平面，停止向后翻页。

对于 `stock-prism`，转述 `native.editScope`。导入基体的树名只能用于定位，基体不可直接改参。公式只归属记录中的实际驱动步骤。若回执给导入基体登记了驱动，拒绝使用该回执。报告 `native.samplingTolerance` 中的边界和面内采样容差，单位为毫米。没有该字段时明确说“回执未报告采样容差”，不得用默认值或交线容差补填。若有 `boundaryVerification`，需分开说明原始 STEP 复核失败和原生交线复核结果。

选定零件后，`cad_part features` 读取已发布的 Python 标注。一行源码可驱动多个实例。`cad_part design` 仅在操作直接声明标题且已核实时返回 `directHeading: true`。该字段缺失时，先核对源码再确定用途。查概览时省略选择器。不带回执定向查询时，`feature`、`parameter`（精确内部名）和 `parameterLabel`（源码中唯一且完全匹配的原始标签）三选一。只有不带回执的 `feature` 可配合 `bindingOffset`。标签查询只读，不会改按内部名匹配。结果可用时，`requestedParameterLabel` 回显原标签，后续用 `selectedParameter` 返回的内部名追踪。界面自动翻译或自动加空格后的显示名不能当作源码标签。标签不明或重复时，先核对所选发布版本中的源码参数名，再确认对应关系。不要猜测或修改。参数查询结果包含 `parameterEvidence`，还可能包含 `parameterUsage`。按 `parameter` 或 `parameterLabel` 查询且不带回执时，保持查询和修订不变，将每页的 `nextFeatureOffset` 原样传给 `featureOffset`，直到不再返回。偏移量须为非负安全整数，不能与 `bindingOffset` 同用。可用页面须回显请求的偏移量。若 `truncated` 为真，说明遗漏。`localUseCount` 对映射、仅依赖或未追踪的节点去重计数，不能据此推算孔数或证明实时联动。`controlAnalysis` 缺失或为 `unknown` 时，不能排除其他用途。`inspect` 读取工作区 STEP 或 `run` 指定的构建产物。用 `inspection` 和检查编号查询结果。复测时传回 SHA-256，面号只对应这份文件。有确认清单时，引用不带 ± 的行的检查须在 0.0001 内等于标称值；不带目标值的检查只测量，不阻止发布。有确认清单时发布构建，`inspectionRun` 须检查清单中每条长度和角度行；数量、范围和文字行除外。

查询当前导出的 CATPart 且回执未知时，给 `cad_part design` 传 `currentExport: true` 和一个选择器，省略路径和偏移。主机须在当前发布修订中找到唯一登记的导出，并确认 `native.projectCopyState` 为 `as_exported`。转述导出警告。续页时去掉 `currentExport`，将返回的 `native.receiptPath` 原样传给 `receiptPath`。查询源码或指定回执时省略 `currentExport`。旧主机仅返回源码时查询失败。

遇到 `ambiguous_current_export`，列出 `candidates` 中已核实的回执相对路径 `receiptPath` 及登记的写入方式或操作。若 `truncated` 为真，说明共 `candidateCount` 个，当前展示了几个。工作台先核对该修订的全部登记回执和成品，再在 16 KiB 内最多列出 12 个。请用户选择后，保持原选择器和修订，用选中的 `receiptPath` 替换 `currentExport`。目录数字和文件修改时间都不能证明导出时间，不得按名称、顺序或选择器命中情况代选。

选定 CATPart 回执后，`cad_part design` 会核对项目文件、导出记录和当前发布修订。按特征查询时，`drivenBy` 列出具体公式所在的步骤和驱动参数，`drivenStepCount` 表示该输入直接驱动的步骤数。内置写入的刀具可能只对应实际使用它的切除特征。回执描述导出时的关系，后续在 CATIA 中的修改需要重新核对。

带 `receiptPath` 时，必须从 `feature`、`parameter`、`parameterLabel`、`controlPoint`（精确点名）和 `treeName`（导出时的特征或草图全名）中选一项。`treeName` 仅在唯一命中时支持 `formulaOffset` 分页。结果回显名称，给出 `treeState`、匹配总数 `treeMatchCount` 和最多 12 条 `treeMatches`。仅唯一命中时可报告驱动，按 `driverScope` 区分操作、刀具和孔径，不能据此推断草图尺寸或定位。`publishedInputs` 给出发布时的源参数值。按 `positionInputs[].name` 匹配发布时的源参数名，取对应标签。每项列出当前草图的局部轴，按整个导出件统计该参数控制的孔位。`pairCount` 每对计一次，可以为零。该参数只要控制独立孔，就会列出正数 `standaloneCount`。反查时分别用 `native.parameter` 核对各定位输入名、`diameterDriver.parameter` 和 `depthDriver.parameter`。

实体和参考几何查询的完整回复在 16 KiB 以内时，未指定偏移量 就沿用原格式。用 `design` 配合 `feature`、`parameter` 或 `parameterLabel` 查询时，保持零件、修订、选择器和 `receiptPath` 不变，将 `native.nextReceiptOffset` 原样传给 `receiptOffset`，直至不再返回。偏移量须为非负安全整数。曲面查询使用 `controlOffset`。

单行跨页时，先将 `native.nextFormulaOffset` 传给 `formulaOffset`。保持发布版本、回执、选择器和 `native.receiptOffset` 不变（默认零，`treeName` 不传行偏移）。按序续接公式及对应目标，`native.formulaCount` 是该行所有驱动的公式总数，放置实例只计一次。读完后去掉 `formulaOffset`，再按返回的 `native.nextReceiptOffset` 继续。

分页时回显 `native.receiptOffset`，依次读取 `occurrences`、`holes` 和 `referenceFrames`，各组按导出顺序排列。对应总数为 `occurrenceCount`、`holeCount` 和 `referenceFrameCount`。状态反映全部匹配结果。顶层 `truncated: true` 表示本页仅含部分结果，末页也可能如此。不能凭单页断言参数独立。

查询特征、树名称或参数时，非空的 `targets[i]` 用 `owner` 和 `dimension` 标明 `formulas[i]` 在导出时驱动的对象和尺寸。缺失时尺寸未知。同一步骤可涉及操作、草图、支撑和构造几何。仅凭这条记录无法确认尺寸属于所选草图或可独立编辑。

`native.surfaceControls` 每项对应一个导出目标，包含 `patch`、`sourceId`、`kind`、可选的 `label`、`point`、`axes`（X、Y 或 Z）、可选的 `weightScale`、`name` 和 `root`。`surfaceTargetCount` 统计目标数，`surfacePointCount` 按点名去重。保持查询和修订不变，将 `native.nextControlOffset` 原样传给 `controlOffset`，直到不再返回。偏移量须为非负安全整数，不能与其他偏移量同用。结果可用时，`native.controlPoint` 和 `native.controlOffset` 须回显请求中指定的值。旧回执或缺少映射时，`surfaceMapping: not_recorded` 表示关联未知。

按 `controlPoint` 查询时，`native.pointState` 表示导出时的点状态。`free` 表示已知点未记录直接驱动坐标的公式，`driven` 表示至少一轴直接受驱，`dependent` 表示间接关联，`reference` 仅作变换参考，`unknown` 表示点名不在目录中。缺少该字段表示旧回执无可用目录。`native.freeAxes` 和 `native.drivenAxes` 列出已核实的坐标轴，权重槽独立。按 `native.surfaceUpdate` 和各目标的 `role` 判断更新方式。`native-control` 表示导出时原生控制，`motion-reference` 仅供定位，变换需修改已核实的 Net 尺寸，`rebuild-control` 需插件重建。旧记录缺少角色时，仅对明确关联的 `control-net` 或 `rebuild-net` 说明需重建。回执不能证明 CATIA 中的实时联动。

用 `cad_part parts` 查询已登记的零件，不改变当前目标。未选中目标时，`choose` 接收清单中的 `partId`，请用户确认将该已有零件选为当前对话的修改目标。服务端核对修订并要求对话仍未绑定目标。受保护的零件须在输入框选择。`create` 在请求确认前检查重名，遇到同名零件会返回已有零件的标识，保持目标不变。

未选中目标时，用 `create` 和 `name` 请求用户确认新建独立零件。只读引用仍可读取。已有选中件时若尝试新建，本轮禁止转而修改该选中件。

`cad_part` 用 `action: reference` 读取各个提及的零件，`reference` 填其 `partId`。传入已发布的 `stepPath` 可测量固定修订的 STEP。用 `assembly` 读取当前目标，再将返回的 `etag` 和完整文档交给 `save_assembly`。新增实例需要引用中的零件标识、稳定 ID、修订和已发布路径。用 `assembly_history` 列出目标快照，再用 `restore_assembly` 传入 `restoreRevision` 和当前 `etag`，可单独恢复装配。

普通文件编辑被拦截后，若模型尚未处理已有源码就停止，本轮可收到一次提醒，改用 `cad_part` 读取入口。提醒不会提交代码或授予写权限。

静默导出时，`catpart_export status` 只查询独立安装的 CATIA Use 插件是否已安装、启用及其版本，不连接 CATIA 实例。用 `cad_part features` 中选中零件已发布的 `stepPath` 调用 `actions`，再用相同路径和返回的 `method` 调用 `create`。工具按默认参数保存新的项目 CATPart，不读取活动文档或从活动控制网重建。未收到保存结果时先用 `cad_part files` 核对，避免重复导出。

用户明确要求交互建模时，用 `catia_tools status` 列出当前项目和会话管理的窗口。用 `create` 新建零件，`create_product` 新建装配。确需另开窗口时传 `newWindow=true`。其余操作使用指定的 `windowId`，不接管用户已有窗口。

- `pad` 和 `pocket` 的 `plane` 可选 XY（默认）、YZ 或 ZX，局部坐标轴按字母顺序排列。拉伸方向分别为 +Z、+X、+Y，切除方向相反。`depth` 为正数，单位毫米。草图全局原点 `x`、`y`、`z` 默认为 (0, 0, 0)。矩形和圆以原点为中心，矩形传正数 `width` 和 `height`，圆传正数 `radius`，自定义轮廓将 `shape` 设为 `profile`。
- `profile` 是 3 至 128 行的数字数组。`[u,v]` 从该点向下一顶点连直线，`[u,v,midU,midV]` 从该点经中点向下一顶点连圆弧。末行自动连接首行，省略重复起点。例如 `[[0,0],[10,0],[10,5,5,7],[0,5]]` 的顶边为圆弧。
- `shaft` 和 `groove` 用同一格式的轮廓绕经过原点的全局 Z 轴旋转。顶点与弧中点都按轴向 Z、非负半径排列。`angle` 大于 0 度且不超过 360 度，省略原点、形状和平面。
- `hole` 从指定的 `x`、`y`、`z` 中心沿 −Z 创建原生孔，三个坐标均必填。传入正数 `diameter`，盲孔另传正数 `depth`，单位毫米。省略深度即贯穿。
- 调用 `adjust` 前先用 `inspect` 核对 `featureId`。每次传一组原值和新值，例如 `expectedDepth` 和 `depth`。还可调整孔径、旋转角、矩形宽高、圆或圆角半径、等距倒角距离、阵列数量、直线间距和圆周步角。
- 用 `mirror` 关于基准面镜像当前主体。阵列传入种子 `featureId`，数量包含种子。`rect_pattern` 指定 X 或 Y 方向、数量和间距，二维阵列另传第二方向的数量和间距。`circular_pattern` 指定绕全局 Z 轴的步角。
- 用 `create_parameter` 定义正数长度（毫米）或角度（度）。调用 `bind_parameter` 时，`expectedValue` 是当前特征的深度、孔径或角度。绑定会立即应用参数值。调用 `set_parameter` 时，`expectedValue` 是当前参数值。每次修改后核对受驱动的特征。
- `view` 可选 `front`、`back`、`left`、`right`、`top`、`bottom` 或 `isometric`。用 `fit` 适配视图。
- 仅在用户明确要求保存时调用 `save`，在项目下新存 CATPart 或 CATProduct 并返回路径。`name` 限 1 至 60 个 Unicode 字母、数字、空格、下划线或连字符，省略首尾空格、扩展名和路径。保存响应丢失时先核对项目文件，避免重复保存。`release` 仅脱离，不保存或关闭。

- 长圆槽将 `shape` 设为 `slot`，传入总长 `length`、宽度 `width` 和可选的方向角 `orientation`（度）。调用 `fillet` 或 `chamfer` 前用 `edges` 核对几何，传入所选边编号和最新边集。
- 用 `surface_extrude` 或 `surface_loft` 创建开放样条曲面。先检查曲面，再用 `surface_move` 传入原 XYZ 坐标和新位置。
- 用 `surface_revolve` 绕全局轴旋转开放样条。`surface_fill` 按多边形顶点闭合填充，省略重复端点。`surface_offset` 传带符号的距离，`surface_split` 指定基准面、偏移量及保留侧，`surface_join` 接合相邻面。请核对实测重心（毫米）和面积（平方毫米）。
- 用 `insert_component` 插入本会话保存的 CATPart。保留装配引用的零件文件。用 `inspect` 查实例编号及位姿后再调用 `move_component`。平移用毫米，旋转用外禀 XYZ 角度制。
- 用 `constrain` 固定单个实例，或约束两个实例各自的原点基准面，使它们重合、偏移、平行、垂直或成指定角度。核对求解后的实际位姿。用 `edit_constraint` 传入偏移或角度的新旧值。仅在明确要求时用 `remove_constraint` 删除约束，指定原编号、类型及适用的当前尺寸。

`cad_workbench` 支持以下操作：

- `state` 读取工作台的实时视口状态：工作区标签、模型文件或演示几何体及加载状态、最多 200 个零件（含 id/名称/可见性）、选择、显示选项和相机。面向模型的文本逐行列出每个零件（`"名称" (id …)`，隐藏的标 `[hidden]`，超过 200 个时多一行 `…and N more`），使模型能为 `select`、`select_face`、`visible` 指定零件；其他动作只回报零件数量。
- `snapshot` 让服务把视口渲染为 PNG，写入项目 `artifacts/viewport/` 目录（服务仅保留最新 10 张），返回路径、尺寸与字节数；渲染结果会提示模型用 `Read` 工具打开绝对路径。
- `fit` 从 `iso`、`top`、`front` 或 `right` 框选模型。
- `select` 按 id 或精确名称选择零件；`select_face` 选择零件上的一个 CAD 面；`visible` 显示或隐藏零件。
- `options` 合并任意子集的 `edges`、`grid`、`ortho`、`section`（0–100）、`explode`（0–180）与 `mode`（`component`/`face`）。
- `workspace` 切换 `model`、`parametric`、`structural` 或 `thermal` 标签。
- `open` 在视口中打开模型文件 `path`（相对目标零件的 workspace）；带 `partSlug` 时先把视口切换到该零件。
- `panel` 展开或折叠 `viewer`、`editor`、`files` 或 `properties` 面板。

多个工作台连接时必须通过 `project` 指定；恰好一个连接时默认为它；一个都没有时调用失败，并提示模型请用户打开 CAD 工作台标签页。`part` 参数是网格（视口对象）的 id 或精确名称，依据最新上报的网格列表解析：精确 id 优先，然后精确名称；歧义或未知名称会带候选列表报错。

一个 CAD 项目包含多个零件：零件 `default` 是 workspace 根目录，其余零件位于 `parts/<slug>/`。每个 action 都接受可选的 `partSlug`，并作为命令的 `part` 发送：`open` 时它是要切换到的零件，其他命令时它是调用方预期视口显示的零件，视口显示其他零件时服务以 HTTP 409 拒绝命令。`state` 读取当前显示的任何零件。每个结果都会指明视口显示的零件，取自返回状态（页面未上报时为 `default`）。

### 模型看到的错误

项目离线时，先恢复 CAStudio 连接再查找视口。如果会话只提供 `run_code`，需要切换到标准原生工具预设才能直接调用 `cad_part`。CAD 工作区即使遇到查询请求也会拦截 `run_code`。

在 CAD 工作区，直接编辑文件、应用补丁和运行 Shell 命令都会在执行前被拦截。结果会指明被拦截的工具，并说明如何使用选中零件的 Python 入口，或如何处理未选目标、只读任务和未完成的作业。可以查询当前工作目录，但不能切换目录。仍可查询目标和后台作业、提交计划供用户审阅。

服务不可达、列表非 200、负载畸形、工作台无响应、命令被拒（透传服务自身的错误文本）、网格名歧义以及缺失的跨字段参数，都会以 `cad_workbench:` 前缀的消息使调用失败，模型可据此修正下一次尝试。命名了 `partSlug` 的命令遇到 409 时，还会提示模型用该 `partSlug` 调用 `open`，或用 `state` 读取当前显示的零件。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释工具背后的设计决策并指出实现它们的代码；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

- **一次聚合读取，随后一条命令。** 项目发现始终走 `GET /api/dsh/viewports`——该请求已过滤为已连接工作台——工具不会逐项目探测。需要网格的操作先取一次逐项目状态用于零件名解析，然后只派发一条白名单命令。
- **效果归服务所有。** 选择、相机、显隐、选项、工作区以及快照 PNG 全部由打开的页面通过 CAStudio 视口桥执行；工具只把参数映射为约定的命令结构，本身从不写项目文件。
- **线路助手共享而非复制。** 来源解析（`resolveCAStudioOrigin`）、带超时与中止的请求（`caStudioFetch`）以及视口负载解析器都位于 [`@deepseek-ai/dsh-castudio-context`](../castudio-context/README.zh.md)，上下文注入与本工具对服务契约的理解永不分歧。
- **失败显式呈现，绝不静默降级。** 任何传输或结构失败都抛出 `cad_workbench:` 前缀的错误；只有调用方取消会原样传播。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`Config` schema、工具注册、工作台/零件解析、命令映射、规范输出与展示器 |

### 导出形状

该插件是函数/命名空间插件：导出 `name` / `inject` / `Config` / `apply`，无默认导出。多余的 `export default` 会让 Loader 的 `unwrapExports` 折叠模块并丢弃 `inject`（见[复盘 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.zh.md)）。

### 调用机制

`execute` 手工校验每个 action 的字段集合（参数根是开放对象，仅靠 schema 无法拒绝属于其他 action 的字段），列出已连接工作台，解析目标项目，在需要时针对最新状态读取解析 `part` 为网格 id，POST 映射后的 `ViewportCommand`（`partSlug` 作为其 `part`），并返回有界的规范值：项目标识、视口显示的零件、回显的 action、投影后的视口状态（零件最多 200 行加总数）以及存在时的快照块。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级契约不够用时阅读以下页面。它们从同组上下文包出发，连接到生成的目录与服务端桥接。

- [`@deepseek-ai/dsh-castudio-context`](../castudio-context/README.zh.md)——逐步骤上下文，说明哪些工作台已打开，并导出共享的线路助手。
- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-castudio)——模型收到的 `cad_workbench` schema。
- [生成的配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-castudio)——每个已接受配置字段及其来源声明。
- CAStudio 服务 README——本工具调用的视口桥端点、命令白名单、新鲜度规则与快照保留策略。

-----

<a id="model-experience"></a>
## 模型体验

### 工具 schema

#### 模型看到什么

模型看到生成的 [`cad_workbench` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-castudio)：必填的 `action` 枚举（`state`、`snapshot`、`fit`、`select`、`select_face`、`visible`、`options`、`workspace`、`open`、`panel`），以及可选的 `project`、`partSlug`、`view`、`path`、`panel`、`state`、`part`（网格名称或 id）、`face`、`visible`、`options`、`workspace` 字段，各自带按 action 的说明。描述会说明工作台查看用途、零件布局（`default` 是 workspace 根目录，其余位于 `parts/<slug>/`）、`partSlug` 规则与 `project` 的选择规则。

#### Token 影响

工具可见的每个请求都有固定的 schema 开销；描述与 schema 在给定来源下保持稳定。

#### KV Cache 影响

定义与可见性不变时前缀稳定。插件生命周期或作用域限制可能使该 schema 的复用失效。

### 工具调用历史与结果

#### 模型看到什么

每次调用渲染一条以 `CAD workbench "<名称>" (id <id>), part "<零件名称>" (<slug>)` 开头的文本结果。`state` 返回标签、模型主题与加载状态、网格总数（网格列表上限 200 行）、选择、显示选项和相机；命令类 action 在服务上报状态时返回 `… applied.` 加同一状态块；`snapshot` 返回 PNG 绝对路径、尺寸、字节数，并提示用 `Read` 工具打开。失败渲染为 `Error: cad_workbench: …`，并附修正指引（打开工作台标签页、传 `project`、改用零件 id）。

#### Token 影响

结果有界：每次调用最多 200 行零件加固定字段，快照结果仅几行。参数与其他工具调用一样在压缩前保留在历史中。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不使既有 KV-cache 条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制界定了该工具不适用的场景。它们是当前包约束，不是任务积压。

- **需要实时工作台页面**——状态只存在于浏览器视口中；没有任何已连接页面时所有 action 都会失败并提示请用户打开 CAD 工作台标签页。状态在服务内存中，服务重启后需页面重新上报。
- **视口命令** — `cad_workbench` 控制视图。修改几何或执行构建时使用 `cad_part`。
- **零件解析仅支持精确匹配**——只接受 id 或精确名称；刻意不做子串或模糊匹配，让歧义的 CAD 名称显式失败而不是选错。
- **每次调用单命令串行**——每次调用按顺序发起其请求，且工具未声明并发安全，因此执行器不会并行化重叠的 `cad_workbench` 调用。
- **视口截图**——`cad_workbench` 返回截图路径，供 `read_image` 打开。查看内嵌参考图和 STEP 视图用 `cad_part`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文：未定的开放问题与方向。它明确不具权威性——已交付的行为、限制与已接受的理由以上述各节、包代码及所链接的 Agent Note 为准。

#### 未来：更丰富的工作台操作

命令白名单与 CAStudio 视口桥完全对应。桥新增 action（测量、评审定位、剖切预设）只需扩展 `Action`、`ACTION_FIELDS` 与 `buildCommand`，无需改动输出契约。

</details>
