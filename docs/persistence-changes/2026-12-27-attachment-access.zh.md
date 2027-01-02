---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-27-attachment-access

[English](2026-12-27-attachment-access.md) | 中文

## 概述

附件可以按出现位置分别指定 access。仅供工作区工具读取的文件向模型展示文件名、字节数和工具提示。仅供内联显示的图片省略缓存路径。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-27-attachment-access
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-10-castudio-context-source"
    after: "60a8379cf0d4cc9602c36a51b0bff0b5f68465ad0690560018dc785c6a42c309"
    decision: same-version
  - root: "event:assistant/attempt"
    previous: "2026-09-16-session-format-v4"
    after: "106ec004ad47a792c15959f93926d639ce06093216a22888ad1b5d0881612233"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "b025d0f0f5579521fe5ba5478ed1b3ef38c60b16c8bc89a14f2ce6b22d1e4b86"
    decision: same-version
  - root: "event:compaction/summary"
    previous: "2026-09-16-session-format-v4"
    after: "54a996dc12723e16a7870f056b68fa5b4056c42cdd3d34316beff922262f5e24"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-10-castudio-context-source"
    after: "eb53780fcd913a8ddfda505bd33fa9e74700e9101bc958e562df2bdc8fda8eca"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-10-castudio-context-source"
    after: "297c64d79474cc4f199a995f6ce34e8e2b3db432903af568a6203d073414df2e"
    decision: same-version
  - root: "event:system/message"
    previous: "2026-09-16-session-format-v4"
    after: "5fa1f7330f2f938a074692e10fe584d47565f809de58eafeea75fed4cdd3c888"
    decision: same-version
  - root: "event:team/message/queued"
    previous: "2026-09-16-session-format-v4"
    after: "f4596bd9949bc4e3a420e256f612b0da8c6cd6cf96f5115a81a7d7dbb5b87160"
    decision: same-version
  - root: "event:tool/ptc-dispatch"
    previous: "2026-10-05-ptc-operation-metadata"
    after: "2ab23941788d75d238dc7f08636081bf6997dcbe175df444c9282af42f3e5cf7"
    decision: same-version
  - root: "event:tool/result"
    previous: "2026-09-16-session-format-v4"
    after: "2333a9f96fc418c2f45fc2b48b883b07bd0ec4d0d1edbb39fd6dae6c0fe52304"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-10-castudio-context-source"
    after: "7b47fbcd8db6fa9cbf5ee5f62bea73fffc5b866d03f75be7bdbd80a1a35f3172"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

新读取器在字段缺失时沿用原有路径处理方式。旧日志和附件内容无需重写。旧读取器能打开新日志，但仍可能把保存路径放进模型请求。需要隐去路径时请使用新版读取器。

<a id="verification"></a>
## 验证

content.spec.ts 的文件和图片投影案例及 service.spec.ts 的路径测试通过，覆盖同一文件同时用普通和受限方式引用。

<a id="dev-note"></a>
## 开发备注

无。
