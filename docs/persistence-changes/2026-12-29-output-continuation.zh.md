---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-29-output-continuation

[English](2026-12-29-output-continuation.md) | 中文

## 概述

模型单次输出到顶后，自动续写提示使用 llm-retry 来源标记。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-29-output-continuation
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-27-attachment-access"
    after: "e4e8223aad4ce9a1422e35bbf19f98e2d4756cf36a487d573c54685eb3359cb0"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-27-attachment-access"
    after: "7434f6c77617517e21c2a8cf6ed4f6288c2824d91057a8da3b905c2d65cbd348"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-27-attachment-access"
    after: "3391fbfac98222750b099386eb3a0ede96df5fe7fd1470fd9fb2bfd7c8e9a54e"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-27-attachment-access"
    after: "dee100435bac8f8d983364b88196d96c69006436512e7df7a066c5f63e332f98"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧消息仍然有效。读取方保留陌生来源提示的正文。只有运行中的步骤接纳提示才会接续，回放日志不会执行工具或增加权限。

<a id="verification"></a>
## 验证

llm-retry 的加载器测试覆盖换模型、续写次数上限、丢弃残缺工具调用、专项策略阻止接续和关闭通用续写。

<a id="dev-note"></a>
## 开发备注

无。
