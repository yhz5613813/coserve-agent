---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-29-output-continuation

English | [中文](2026-12-29-output-continuation.zh.md)

## Summary

Add the llm-retry attribution to continuation notices for length-limited model replies.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing messages remain valid. Readers preserve the content of a notice with an unfamiliar source kind. Recovery decisions depend on live step admission. Replaying the log does not execute a tool or grant permission.

<a id="verification"></a>
## Verification

The llm-retry Loader tests exercise model switching, bounded continuation, discarded incomplete tool calls, policy veto and opt-out.

<a id="dev-note"></a>
## Dev Note

None.
