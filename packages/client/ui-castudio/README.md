---
description: "CAD project workspaces, geometry references and embedded engineering tools alongside the native DSH conversation."
kind: "package-reference"
---

# CAD workspace in the native DSH conversation

English | [中文](README.zh.md)

## Summary

Open CAD projects beside a native DSH conversation, attach geometry references, and start thermal optimization that continues after closing the view. DSH owns model access and tool permissions; CAStudio validates designs and runs simulations. The desktop bridge and a running CAStudio service are required.

## Table of Contents

- [Workspace behavior](#workspace-behavior)
- [Simulation-driven CAD optimization](#simulation-driven-cad-optimization)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Workspace behavior

“Apply and send” waits up to 11 minutes for the workbench to confirm the changes. “Back to editing” or Esc cancels the pending send. A rebuild already in progress continues. If you cancel or sending fails, you can confirm the edited constraint list again. An invalid revision receipt stops the send and keeps the draft available.

In supported internal Windows desktop builds, open Settings → Plugins and click **+ Install from ZIP**. Select a trusted ZIP in the desktop chooser and review the plugin identity and local code warning before confirming. Cancel is the default. The renderer sends only `available` and `install` to the desktop service. It never supplies a file path or archive bytes. Browsers and older hosts hide this action. Command-line installation remains available.

To update a plugin, use the same **+** button and select a newer ZIP. Check the current and new versions, then choose **Trust and update**. The desktop backs up the previous version and its settings. Selecting the same or an older version leaves the installation unchanged. If the plugin is busy, retry after the export finishes. After installation or update, the panel refreshes the list without running plugin code and reports whether it recognized the saved files. The plugin starts disabled. Open its settings to detect local installations, select an environment or browse to the executable, then verify and enable the connection. Restart after manual installation or removal.

Selecting a write target enables Modeling. Send opens a checklist before resolving references or sending attachments. Edit the rows, then confirm to submit the reviewed text and composer attachments. Separate requirements with newlines or semicolons. Turn Modeling off for ordinary messages. A successful build with one STEP can be previewed before publication. For a traced CadFlow export, replay follows the exported body’s construction operations (up to 24 snapshots). Reduced motion or missing history shows the complete model immediately.

The desktop opens DSH's original conversation and contributes a CAD tab to its right sidebar. There is no separate CAStudio chat or top-level sidebar entry. A CAD project's Session opens that tab automatically only while its right sidebar shows no tab; a tab the user selected, or a sidebar collapsed with its tabs, stays as it is. DSH owns model credentials, requests, tool execution, approvals, cancellation and history through its existing harness. This package uses public UI and Host extension services and does not modify the agent loop.

Choosing a CAD project prepares its existing filesystem directory, registers it as a native DSH Workspace and opens a native Session. The service preserves project instructions and installs the bundled CAD, parametric and simulation skills under `.coserve/skills`. Project files remain in the same directory used by the CAD service.

The embedded workspace uses `embedded=1&harness=dsh`, plus `client` (the Session id), `theme` (`light` or `dark`) and `locale` (the active DSH locale id) taken when the frame loads; later theme changes arrive as `castudio:theme` messages without reloading the frame. The frame also receives `castudio:busy` with whether the Session's agent turn is running, on every change and after it reports `castudio:ready`. Its CAD, file, editor, build and simulation surfaces remain available; its legacy Pi conversation and model settings are not used. Files refresh without remounting the editor. Previous Pi transcripts remain on disk but are not converted into native DSH history. The workbench identifies its page and session at startup. After a reload the host accepts geometry references, draft text, constraint changes and drawing checks only from the current page and session.

Viewport selections become native file-style reference chips, with the component name and optional face identifier. Repeated picks of the same target do not duplicate the chip. Native editing, deletion, undo and draft persistence apply; submission serializes each retained reference with its geometry context. Sent messages also display compact references. Explicit analysis feedback remains ordinary draft text. Messages are accepted only from the exact iframe window, its origin and its current project. The workbench consumes DSH's resolved theme tokens, font and control radii; theme updates preserve the live editor. The desktop bridge is required; this package does not run another server.

Opening a `.step`, `.stp`, `.stl`, `.glb`, `.gltf`, `.obj`, `.CATPart` or `.CATProduct` file from the file tree or a conversation link shows it in the CAD workspace. The package registers a separate `cad-viewer` tab type for these patterns; its `canOpen` accepts only files of a Session rooted in a CAD project, so every other Session keeps the ordinary preview. The tab holds no content: it records a numbered open request, switches to the CAD tab in its own place and closes itself, and a tab restored by a reload only closes. The CAD frame then receives `{ type: 'castudio:open', projectId, path, part? }`: `path` is relative to the part workspace, and `part` is the slug of a leading `parts/<slug>/` folder (absent for the default part). The frame receives pending requests on `castudio:ready`. A matching successful `castudio:opened` retires the file or part request so rebuilding the frame cannot replay it.

The composer separates editing an existing part, creating a named part and attaching read-only references. When several parts are available, the recommendation is listed first and selecting a target requires an explicit choice. Opening a newly created workbench part stages it for editing in the idle chat unless a draft target or a read-only preview is active. Choosing a target is optional: closing the picker keeps “None”, and the agent then creates a new part after the user confirms. Open “Edit target” before a later turn to replace the leading target chip. Sending checks the selected identity, revision and session binding version. The card labels an unsent edit target separately from a read-only reference. Unsaved source and parameter edits block competing publications. A validated parameter rebuild can commit its own slider edits while other windows remain protected. The target remains active until switched. Each session retains separate constraints for each part. Use “Add reference” repeatedly or @ to attach read-only parts at their send-time revisions; pressing an added reference again in its row removes it. Read-only references never bind an edit target. With no target, constrained modeling requests a new part for approval. Background target updates leave historical previews open. Closing the preview restores the latest edit target, if any. Explicitly selecting a different target switches immediately. Reselect any draft target that lacks a binding version before sending.

A finished Turn shows what it produced as picture cards below the reply (`conversation.chat.turnTail`), read from its successful `cad_part` calls: the last published model, the last geometry check with checks and the last finished structural run. A Turn that published a model omits its geometry check card, because the model card already lists the constraint verdicts. A publication that follows another one shows both versions side by side, marks the faces whose surface changed and labels a changed parameter only on a face that measures its new value; the others are listed below. `CadDrawingRoom` renders the pictures in one hidden CAStudio frame (`view=drawings`), one at a time when a card scrolls into view, and removes the frame after a minute without work. “Open the comparison” sends `castudio:open` with `revision` and `compare`. Version labels show only the publication number. Checks and analyses are historical snapshots. Opening one verifies the part identity, run and model hash before displaying that exact record. The blank page offers four openings of a CAD request (`conversation.hero.suggestions`); each one fills the composer and sends nothing.

The Host face registers the `cadPart` Session projection when `sessionProjections` is present. Its value is `{ projectId, slug, name }` from the latest `cad/created-target` event or valid `<cad-part>` marker in a human message. It starts at `null` and ignores `<cad-reference>` markers. The value is part of Session summaries. Session rows in the sidebar show the part name as a compact trailing badge (`sidebar.session.row.trailing`). The package also registers the `castudio.part` Session subgroup provider, so each workspace groups its Sessions by part with Sessions that name no part last. The recommendation reads the same summary values.

## Simulation-driven CAD optimization

The thermal results page starts a durable CAStudio optimization task. Its Host worker polls the loopback task queue independently of the open view, creates a dedicated Session rooted in the optimization workspace, and runs each design proposal through DSH background jobs and the configured model's `spawn` subagent. Only `structured_output` is admitted for these children; CAStudio constructs, validates, rebinds, solves and scores the proposed CAD independently. Model completion ends one proposal, not the optimization task. The task service owns revisions, claim tokens, attempt limits, fixed physics, ranking, cancellation and recovery.

Host configuration exposes `optimizationEnabled`, `url`, `pollIntervalMs`, `requestTimeoutMs`, `proposalTimeoutMs`, `agentPreset` and `proposalReasoningEffort`. Each proposal defaults to six minutes and `low` reasoning effort while inheriting the parent provider/model; an empty effort inherits the parent setting. This bounds excessive reasoning within the overall optimization budget. A stopped or expired task aborts its running child. Lost proposal responses retry the same attempt and token; the service rejects stale claims. Closing the CAD panel leaves the worker running. Stopping the desktop ends its model jobs; CAStudio detects the lost worker and requires explicit recovery. The existing result-to-conversation action still only appends a draft.

## Model Experience

### User prompts

#### What the model sees

After a `cad_part propose_constraints` call, only its matching successful result can populate the review sheet. Later chat cannot overwrite it. Follow-up reviews show additions, removals and edits against the same part’s last confirmed list. Expand unchanged items to edit them. Focusing a marked row reveals its drawing pin. Confirmation submits the full retained list in proposal order, including collapsed items. Modeling requires explicit approval.

In constrained modeling, analysis distinguishes structural references from images supplied for style alone. For drawings, photos, renders, perspective views and close-ups, it lists position relative to a visible datum separately from shape and identifies the source view or region. Critical details such as curved transitions, relief and small parts’ placement and attachment are exempt from the two-suggestion limit. Visible counts describe only what the image shows. User-specified counts, through holes and unchanged dimensions stay measurable with or without a marked region. Analysis omits uncertain visual observations. Open questions and unresolved values block confirmation, as does a list with only uncertain observations. Neither image scale nor feature IDs establish measurements or tolerances. Confirmation sends only retained rows and their marked regions.

DSH reads the project AGENTS.md and discovers its engineering skills through normal workspace discovery. CAD references serialize as `<cad-selection>` blocks containing the selected project, part slug, file, component and geometry information in the ordinary logged user message. The part slug stays fixed after the viewer switches parts. A matched selection includes a short excerpt from the published feature, candidate parameters and estimated surface properties. An unmatched selection carries geometry only. Quoting a region grants no write permission. Each explicit target selection adds a `<cad-part>` marker to the message with the session, project, part identity, revision, name and folder. The folder is `./` for the root part and `parts/<slug>/` otherwise. Read-only parts use separate `<cad-reference>` markers. Removed chips contribute no context. No prompt is sent to CAStudio's legacy `/prompt` endpoint.

#### Token effect

Retained geometry references and a part chip add text to the current user message; removing a reference omits that context. Optimization proposals also include frozen constraints and the current task's calculation history.

#### KV Cache effect

References and optimization history are submitted as ordinary message content without rewriting earlier messages. Cache reuse depends on the model provider; changed per-round content is not a reusable prefix.

## Known Limitations and Deferred Work

- Historical Pi chats remain separate files. Existing standalone CAStudio operation is preserved. Non-Chinese locales use the English CAD dictionary.
- Result cards need CAStudio to draw; when it is unreachable the card says so and offers a retry. Older turns are drawn again after a page reload.
- The Session list has no filter by part; its search matches only titles, workspaces and Session ids.

### Dev Note

<details>
<summary>Working context for maintainers</summary>

The Host worker lives in `src/optimization-driver.ts`; CAStudio owns the task state in `castudio/server/optimization.ts` at the repository root. Recorded proposal tests use allowlisted model output and do not make provider calls.

</details>
