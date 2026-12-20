---
description: "dsh Web 客户端的侧栏“技能”页面：通过 skillManager Remote 添加 skill 文件夹或 .zip 压缩包，并列出、搜索、打开和移除用户 skill。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-skill-manager

[English](README.md) | 中文

## 概述

侧栏的 **技能** 入口打开一个页面，通过 [`skillManager` Remote](../../skill/skill-manager/README.zh.md) 管理 `<coserveHome>/skills` 下的用户 skill。用户可以选择文件夹或 `.zip` 压缩包来添加 skill，替换已安装的同名 skill 前需要确认；还可以搜索列表、在右侧栏打开 skill 的 `SKILL.md`，并在确认后移除 skill。Host 拒绝时，页面就地显示本地化的原因和 Host 给出的详情。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

把这一行与 Host 的 `skill-manager` 行一起挂载；只有当前 Peer 可以调用 `skillManager/listSkills` 时，入口和页面才会出现。随产品发布的 web-app 组合把该入口放在侧栏面板列表的第一位，即原来“插件”入口的位置。

### 页面

- **添加技能** 打开菜单，包含 **选择文件夹…**（目录选择器）和 **选择 .zip 压缩包…**。浏览器只检查 `SKILL.md` 是否位于顶层或唯一的顶层文件夹内，随后把所选内容编码为 base64 并发送；Host 会重做全部检查并作出决定。
- 上传进行中时显示文件数和大小；成功、替换和失败都会显示可关闭的提示，失败提示使用 `role="alert"`。
- 收到 `EXISTS` 时打开确认对话框；**替换** 会以允许替换的方式重新发送同一份上传。
- 每一行显示 skill 名称、两行描述、文件数和大小；无效条目显示 **无法加载** 标签和解析器错误。
- **打开 SKILL.md** 会回到所选会话的视图，并在右侧栏打开该文件；没有选中会话时，该按钮禁用并显示提示。
- **移除** 需要确认；Host 拒绝时对话框保持打开并显示原因。

每次变更后、Host 发出 `skill-manager/changed` 时以及连接重置后，列表都会重新读取。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

`SkillManagerController` 持有一个快照 store，其中包含目录状态和单一的上传状态机（`idle`、`reading`、`installing`、`confirm`、`installed`、`failed`）。刷新失败时它保留上一次成功的列表；较晚的读取会取代仍在进行的较早读取；一次上传进行时会忽略新的选择；访问范围结束后到达的应答也会被忽略。页面组件通过 inject 的 `hooks` 分区拿到这个 store 和回调，只根据 props 渲染。

| 文件 | 作用 |
|---|---|
| [`src/client/index.ts`](src/client/index.ts) | 按访问范围注册侧栏入口、页面和刷新订阅 |
| [`src/client/controller.ts`](src/client/controller.ts) | 基于 `skillManager` Remote 的目录与上传状态 |
| [`src/client/upload.ts`](src/client/upload.ts) | base64 编码和浏览器端的 `SKILL.md` 位置检查 |
| [`src/client/SkillManagerPage.tsx`](src/client/SkillManagerPage.tsx) | 页面、列表行、提示和对话框 |
| [`src/client/locales.ts`](src/client/locales.ts) | 各发布语言的 `skillManager` 词典 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [dsh-skill-manager](../../skill/skill-manager/README.zh.md) — Host Remote、上传规则和错误码。
- [Skills 子系统](../../../docs/subsystems/skills.zh.md) — 已安装的 skill 如何到达模型。
- [ui-skill](../ui-skill/README.zh.md) — `/` skill 引用，其缓存的目录也会在 `skill-manager/changed` 时清空。

-----

<a id="model-experience"></a>
## 模型体验

无。该页面只调用写入用户 skill 文件夹的 Host Remote，不注册任何面向模型的内容。

#### KV Cache 影响

无；本包既不组装也不发送模型请求。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **不是固定入口** — `ui-sidebar` 只把 `plugins` id 当作固定入口，因此启用 `ui-entry-customization` 时，“技能”入口和其他入口一样可以在“更多”菜单中取消固定；默认的 `dsh-web-app` 组合包停用了它，也不渲染“更多”菜单。
- **浏览器预检只覆盖一部分** — `SKILL.md` 位置不对的选择不会发送到 Host；其余规则（名称、路径和大小限制）都由 Host 在上传后报告。
- **只支持添加和移除** — 页面没有启用、停用、编辑、项目 skill 或远程仓库等操作。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
