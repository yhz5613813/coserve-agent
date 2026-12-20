---
description: "面向 Web 客户端的用户 skill 文件夹管理：skillManager Remote 列出、从文件夹或 ZIP 上传安装、以及移除 <coserveHome>/skills 下的 skill。"
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-manager

[English](README.md) | 中文

## 概述

Web 客户端通过 `skillManager` Remote 管理用户 skill 根目录 `<coserveHome>/skills`：`listSkills` 报告每个条目的 frontmatter 名称、描述、大小和文件数；`installSkill` 校验上传的文件夹或 ZIP 压缩包，并以原子方式移入目标位置；`removeSkill` 删除一个条目且不跟随符号链接。本包只负责写文件；[dsh-skill-filesystem](../skill-filesystem/README.zh.md) 发现结果，[dsh-tool-skill](../tool-skill/README.zh.md) 把它交给模型。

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

在 Web 组合的 Host 平面挂载这一行；[技能页面](../../client/ui-skill-manager/README.zh.md) 是唯一随产品发布的客户端。Remote 方法名带 `Skill` 后缀，因为客户端的命名空间服务已经占用了 `install` 和 `remove` 成员。

### 上传规则

`installSkill({ source, replace? })` 接受两种来源：`{ kind: 'archive', fileName, data }` 携带 base64 编码的 ZIP 字节；`{ kind: 'files', files: [{ path, data }] }` 携带文件夹内每个文件的相对路径和 base64 字节。两种来源走同一套检查：

- `SKILL.md` 必须位于顶层，或位于唯一的顶层文件夹内；否则返回 `NO_SKILL_MD`，并列出最多 20 个找到的名称。
- frontmatter 必须通过 [dsh-skill](../skill/README.zh.md) 共享的 `parseSkillDocument` 解析器；其中的 `name` 就是安装后的文件夹名（`INVALID_NAME`、`INVALID_FRONTMATTER`）。
- 每个路径都必须是使用 `/` 的相对路径，不能含空段、`.` 或 `..` 段、反斜杠、冒号、控制字符、结尾的点或空格、Windows 文件名不能含的字符（`<>"|?*`）、Windows 设备名，也不能与其他路径在大小写和 Unicode 规范化后重复，或同时当作文件和文件夹使用（`UNSAFE_PATH`）。`__MACOSX/`、`.DS_Store` 和 `Thumbs.db` 会被丢弃。压缩包条目名可以用反斜杠分隔文件夹（Windows PowerShell 5.1 的 `Compress-Archive` 就这样写），Host 在这些检查之前把每个反斜杠当作 `/`。
- 文件数、总字节数、单文件字节数和压缩包字节数分别受 Config 字段 `maxFiles`（500）、`maxTotalBytes`（16 MiB）、`maxFileBytes`（8 MiB）和 `maxArchiveBytes`（16 MiB）限制。ZIP 声明的大小在解压前检查，解压后的大小和 CRC-32 必须与中央目录一致（`TOO_MANY_FILES`、`TOO_LARGE`、`INVALID_ARCHIVE`）。
- 非规范的 base64 返回 `INVALID_ENCODING`；过滤后没有文件时返回 `EMPTY`。
- 名称已安装时返回带该 `name` 的 `EXISTS`，除非 `replace` 为 true。

每种拒绝都是值 `{ ok: false, code, message }`，其英文 message 指出出问题的路径或字段；只有传输错误才会让 Remote 调用本身失败。

### 结果与事件

安装成功返回 `{ ok: true, name, description, files, bytes, replaced }`；移除返回 `{ ok: true, entry }` 或 `NOT_FOUND`。`removeSkill(entry)` 只接受列表中的文件夹名或平铺的 `<name>.md` 文件，其他字符串一律返回 `UNSAFE_PATH`。每次变更落地后，Host 发出 `skill-manager/changed`，载荷为 `{ entry, change }`；[dsh-api-remotes](../../api/remotes/README.zh.md) 会转发它，客户端据此重新读取列表并丢弃缓存的 skill 目录。

`listSkills()` 返回 `{ root, skills }`，跳过以 `.` 开头的条目。`SKILL.md` 缺失或无效的条目仍会列出，标记 `valid: false` 并附上解析器的错误，方便用户移除。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

### 暂存与替换

上传内容先在内存中解码和检查，然后写入 `mkdtemp(<coserveHome>/.skill-staging/install-)`，这是与被扫描根目录同一卷上的相邻目录。新名称用一次 `rename` 移入目标位置。替换时先把已安装的文件夹改名为 `<coserveHome>/.skill-staging/trash-<uuid>`，再把暂存文件夹改名到目标位置；第二步失败时把旧文件夹改回原名，成功后删除 trash 文件夹，删除失败则记入日志，并把该副本留在发现机制看不到的位置。移除同样先改名到 trash 再删除，`rm` 删除的是符号链接本身而不是其目标。一个 promise 队列让安装和移除依次执行。

### 源码地图

| 文件 | 作用 |
|---|---|
| [`src/index.ts`](src/index.ts) | `SkillManager`：Config、Remote 方法、暂存、替换、移除与列表 |
| [`src/upload.ts`](src/upload.ts) | 上传解码、路径与大小准入、ZIP 读取和 `SKILL.md` 定位 |
| [`src/types.ts`](src/types.ts) | 请求、结果、错误码与事件类型 |

Typert 生成 `./typert` 和 `./remote` 导出的 Host 与 Client Remote 产物。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Skills 子系统](../../../docs/subsystems/skills.zh.md) — 提供方、注册表与 `skill` 工具如何协作。
- [dsh-skill-filesystem](../skill-filesystem/README.zh.md) — 发现 `<coserveHome>/skills` 并监视其变更的提供方。
- [技能页面](../../client/ui-skill-manager/README.zh.md) — 调用此 Remote 的浏览器页面。

-----

<a id="model-experience"></a>
## 模型体验

通过 dsh-skill-filesystem 和 dsh-tool-skill 间接产生影响；它们发现已安装的文件夹，并把它们渲染进会话 skill 目录。

#### KV Cache 影响

安装或移除会改变之后目录更新携带的 skill 目录；本包自身既不组装也不发送模型请求。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **只管用户根目录** — Remote 只管理 `<coserveHome>/skills`；项目 skill 目录和随包 skill 不在范围内，也没有启用、停用或编辑操作。
- **一次上传一个请求** — 整个上传以 base64 JSON 放在一次 Remote 调用里，默认 16 MiB 的限制在传输中约为 21.4 MiB，仍低于 [dsh-client-connection](../../client/connection/README.zh.md) 300 MiB 的 HTTP 请求体上限。
- **遗留的暂存文件夹** — 崩溃或删除失败会在 `<coserveHome>/.skill-staging` 下留下 `install-*` 或 `trash-*` 文件夹，skill 发现机制不扫描它们；没有任何机制会自动清理。
- **同步解压** — `unzipSync` 会先把每个条目解压到流结束，再做大小和 CRC-32 检查，所以谎报条目大小的 ZIP 要先阻塞 Host 约每 MiB 压缩输入 2.4 秒才会被拒绝，在默认 16 MiB 的压缩包上限下可达数十秒；内存仍受声明大小限制。
- **Live Share** — 所有方法都仅限所有者调用，该命名空间也不进入共享目录。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
