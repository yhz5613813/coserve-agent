---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-10-castudio-context-source

English | [中文](2026-12-10-castudio-context-source.zh.md)

## Summary

Adds the attribution-only message source kind `castudio-context`, which the CAStudio context plugin writes on the model-visible messages that carry CAD project and service state.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records remain valid because no existing field changes. The new kind only labels where a context message came from: readers without the CAStudio plugin keep and replay the message content, and the plugin uses the kind to avoid injecting the same reading twice. Profiles without the plugin never write it.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/context/castudio-context: 30 tests passed, including the projection that skips a repeated reading.

<a id="dev-note"></a>
## Dev Note

None.
