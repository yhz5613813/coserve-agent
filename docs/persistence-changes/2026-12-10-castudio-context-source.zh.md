---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-10-castudio-context-source

[English](2026-12-10-castudio-context-source.md) | 中文

## 概述

新增仅用于归属的消息来源类型 `castudio-context`，由 CAStudio 上下文插件写在携带 CAD 项目与服务状态的模型可见消息上。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-10-castudio-context-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-10-27-retry-control-input"
    after: "fbd9da7654944ce2acf6c4d7c044178b31f824635ebecc9e35f9aa0b6b2f835a"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-10-27-retry-control-input"
    after: "1ffc92c04c09284e7f84c52abb79fb68037c2e7517542e92bb0057c636cbd686"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-10-27-retry-control-input"
    after: "ad96bc2f6e61fe17426f6804339d36bab7e17e9841ab8e3f9bfaec52a8f291e5"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-10-27-retry-control-input"
    after: "54174f272b421e73215ee77d80a37c746c443e4e5527b1545bc2711550bbfbd3"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有记录仍然有效，没有任何已有字段变化。新类型只标明上下文消息的来源：没有 CAStudio 插件的读取方仍会保留并回放消息内容，插件用该类型避免重复注入同一次读数。未启用该插件的配置不会写入它。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/context/castudio-context：30 个测试通过，包含跳过重复读数的投影。

<a id="dev-note"></a>
## 开发备注

无。
