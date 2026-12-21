---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-21-cad-created-target

English | [中文](2026-12-21-cad-created-target.zh.md)

## Summary

Adds the cad/created-target event, written when the CAD tool creates a confirmed new part, to the event vocabulary this build reads.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The event is new and required: older readers refuse such a log, as they already did before this record, and current readers interpret it. No existing record changes. The declaration moves to @deepseek-ai/dsh-castudio-context/events so the writer and the CAD workbench share one declaration.

<a id="verification"></a>
## Verification

pnpm run verify-persistence-catalog passed; pnpm exec vitest run packages/client/ui-castudio packages/context/castudio-context packages/context/tool-castudio packages/session/session-persistence: 1019 tests passed.

<a id="dev-note"></a>
## Dev Note

None.
