---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-21-cad-created-target

[English](2026-12-21-cad-created-target.md) | 中文

## 概述

把 CAD 工具创建已确认新零件时写入的 cad/created-target 事件加入本版本可读的事件词汇。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-21-cad-created-target
baseline: false
changes:
  - root: "event:cad/created-target"
    previous: null
    after: "c31e3ff36df6ff6d8e43e627dcbab150d0ab645fbf90a8ab3ec68281073f5d64"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

该事件是新增的必需事件：旧读取方仍会拒绝含此事件的日志，与记录前相同；当前读取方能够解释它。已有记录不变。声明移到 @deepseek-ai/dsh-castudio-context/events，写入方与 CAD 工作台共用同一处声明。

<a id="verification"></a>
## 验证

pnpm run verify-persistence-catalog 通过；pnpm exec vitest run packages/client/ui-castudio packages/context/castudio-context packages/context/tool-castudio packages/session/session-persistence：1019 个测试通过。

<a id="dev-note"></a>
## 开发备注

无。
