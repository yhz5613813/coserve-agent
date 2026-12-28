---
description: "Opt-in per-turn CAStudio CAD service context for users and maintainers enabling or tuning the agent's awareness of open CAD projects."
kind: "package-reference"
---

# @deepseek-ai/dsh-castudio-context

English | [中文](README.zh.md)

## Summary

`dsh-castudio-context` lets the model learn that a local CAStudio CAD service is running and which CAD projects it manages, regardless of the session's own workspace. It adds a durable, source-attributed reading on the first step of a turn only when the project set, the connected-workbench summary, or the parametric-runtime status changed. An unreachable service, a non-OK response, or a malformed payload adds nothing and does not fail the turn. The shipped Web presets mount this plugin; headless and minimal compositions do not.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin when agents should know about CAStudio CAD work that lives outside their workspace — for example a desktop session chatting in the default workspace while a CAD project is open in the CAStudio tab. Each reading is one additional user-role message in durable history; an unchanged project set adds nothing, so long-running sessions accumulate little.

### What the model gets

The CAD context lists up to six recent successful original inspections by call ID, turn, attachment index and file label. Only unique call and result pairs from this session are eligible. Failed calls, inherited history and replays add no entries. Older eligible IDs remain usable if known.

In a CAD project the plugin marks STEP, STP and CATPart files in admitted user messages as `tool-only` before logging them. The model gets the file name, size and a workspace tool hint. Only the latest user message in the current turn supplies `cad_part` attachment indices, starting at 1 and skipping other files. An offline prepared project keeps the protection but cannot inspect attachments. A reference never selects a write target. Creating a different part still requires confirmation.

In a bound CAD workspace, the current user message can mention multiple read-only parts. Each reference retains its slug, stable ID and publication revision. A malformed reference or a session or project mismatch disables the target for that turn. Unpublished references have no geometry to inspect.

In ordinary mode, when the user asks to build to an engineering drawing, use unambiguous dimensions and tolerances from its callouts directly. Never scale a style reference or perspective photo.

Constraint mode asks for separate scalar and spatial requirements. Requested drawing dimensions remain proposals until confirmed. Only retained confirmed rows authorize targets. A section measures actual depths without a `depths` input and cannot establish numeric acceptance. Publication checks are matched against the recorded STEP and the exact confirmed row.

For drawings, photos and renders, the agent distinguishes reproduction from styling inspiration. User-stated counts, through features, unchanged properties and positions remain checkable. A visible count is only a reference. Occluded details stay unknown.

In CAD workspaces the plugin marks user photos `inline-only` so model requests omit local cache paths. `cad_part action="reference_image"` can crop one region by percentage. `current` numbers images from 1 in the latest user message, skipping CAD files. An explicit ordinary follow-up can use `previous` while the same live session and part retain that photo set. A new upload, target change or review ends that access.

For `confirmed`, a new review puts uploads first and appends previously cited images by attachment ID. Source labels and regions follow the same image. With no uploads the previous numbering stays in place. Withdrawing an inherited image’s last citation leaves a gap. Clearing the rows removes confirmed access.

The agent compares placement, curved profiles, transitions and individual components using `cad_part action="candidate_views"` with the current build’s `run` and `stepPath`. For the clean current publication, omit `run` and match the revision and STEP hash. Use `opposite` for the back, left and underside or `detail` for a closer view. Images do not gate publication. A `surface_sample` measures a first visible hit. Samples cannot prove continuity across a seam.

For `inspect`, `{kind:"side",a:datumFace,b:featureFace,direction:[x,y,z]}` measures the difference between projected extent centres (B minus A). Use the drawing’s evidenced right vector in model coordinates. Negative means left and positive means right. With the up vector they mean below and above. Omit target, tolerance and annotation. This cannot establish intent or visibility. An unknown or pending result is unresolved. A measurement alone cannot supply a passing `inspectionRun`.

The selected target includes its relation version. The agent can read the current session’s STEP and assembly offsets with `cad_part relations` and reconcile drawing evidence before changing the model.

The workspace guidance directs the agent to rebuild a saved entry by filename, recheck a source conflict once and inspect the resulting STEP before publication. It asks the agent to report outcomes in the user's language without handing source edits or rebuilds back to the user.

In a bound CAD workspace the agent asks about missing design decisions and traces drawing relationships across views. The agent names inputs, features and workplanes by purpose in the user’s language, adding a datum or direction when needed. For repeated titles, the agent checks feature IDs and bindings. Versioned source retains labels, feature comments and constraints. STEP import alone supplies no native CATIA history.

When the user asks about the current exported CATPart without a known receipt, the agent uses `currentExport: true` on the first design query only. For multiple exports it lists filenames and available times from `cad_part files` for the user to choose, then uses the exact receipt. A shared input or independent behavior needs evidence. Export records do not establish live changes.

Before listing all solid or reference matches, the agent finishes each row via `native.nextFormulaOffset`, counts it once and then follows `native.nextReceiptOffset` on the same publication, receipt and selector. A single page cannot establish independence. Surface queries use `controlOffset`.

For a visible CATIA tree name, the agent checks the exact export receipt, resolves duplicates using recorded evidence and explains shared inputs using published labels and units. For bore positions, the agent distinguishes standalone holes from pairs, reports only the recorded local axes and checks diameter and depth separately. Missing records cannot establish independence or live behavior. The agent uses recorded dimension owners to distinguish construction point coordinates from sketch dimensions.

When [CAD tools](../tool-castudio/README.md) leave work pending, an ordinary reply can trigger a logged notice naming the unfinished stage and next action. Each stop gets at most one notice. After two consecutive reminders for the same stage and run or exhaustion of the overall budget, another premature stop ends the turn with a visible error and a recovery step. A confirmed active job can end the turn with a progress report. Reaching the requested end stage stops reminders. Cancellation, review, user decisions, token limits and silent waits for a child take precedence. A new user instruction replaces the live task.

On each turn whose CAStudio state changed, the model receives one source-tagged context message naming the service origin, every managed project's name, id, workspace path, and absolute castudio skill-guide path (bounded by `maxProjects`), and, when the session's workspace is no CAD project, a read-only instruction that asks the user to pick or create a project before any modelling, building, publishing, or simulation, one line reporting whether the parametric CAD environment is installed, and a stable summary of each CAD workbench the user currently has open. Readings happen on the first step of a turn only; a project added, renamed, or removed mid-turn is reflected on the next turn.

### Configuration

The minimal mount needs no configuration: the service origin comes from `url`, then the `COSERVE_CASTUDIO_URL` environment variable (the same variable the desktop shell reads), then `http://127.0.0.1:4317`.

```yaml
- name: '@deepseek-ai/dsh-castudio-context'
  config:
    url: http://127.0.0.1:4317
    timeoutMs: 2000
    refreshIntervalMs: 60000
    maxProjects: 20
```

| Field | Default | Meaning |
|---|---|---|
| `url` | `COSERVE_CASTUDIO_URL`, then `http://127.0.0.1:4317` | CAStudio service origin; only http(s) origins load |
| `timeoutMs` | `2000` | Per-request timeout in milliseconds |
| `refreshIntervalMs` | `0` (every changed turn) | Minimum milliseconds between durable injections in one session |
| `maxProjects` | `20` | Maximum projects listed per reading; the rest collapse to a count |
| `continuationBudget` | `8` | Maximum stop reminders for one user instruction. Set to `0` to disable them. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-castudio-context) is the exhaustive source for every accepted field and its JSDoc.

### When the service is known

The probes are `GET /api/dsh/projects`, `GET /api/dsh/viewports`, and `GET /api/parametric/runtime` per eligible turn. A connection failure is the expected "service not running" case and stays silent; a successful but malformed response is logged as a warning. A failed projects probe suppresses the reading; the workbench and parametric-runtime probes are additive and degrade to omitting their sections. Either way the turn proceeds without failing.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design of the plugin; the observable behavior is covered in [Use this package](#use-this-package).

### Design concept

The plugin prepends an `agent/pre-step` listener that runs only on the first step of each turn. When due, it fetches the project list over plain HTTP — no subprocess, no shell — validates the wire payload, sorts projects by id for a stable rendering, and compares the rendered state with its latest durable injection. Timestamps and the service's recent-activity ordering are deliberately excluded from the compared state, so routine project touches never force a re-injection.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: first-step listener, HTTP probe, change suppression, scheduling |

### Main flow

The pre-step listener is installed before awaiting projection registration. Steps arriving during activation wait for the reader; registration failure or owner disposal stops the request, and cancellation while waiting performs no fetch or context injection.

At the first step of a turn, the listener checks whether an injection is due, queries the service, and compares the rendered state with the latest durable injection of this source. Change suppression and interval scheduling scan the raw durable session events, so the schedule survives compaction and resumed processes without process-local cache state; sessions schedule independently. A downstream pre-step listener that rejects or fails prevents the reading from being recorded.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the sibling context plugins to the exhaustive configuration.

- [tmux location context](../tmux-context/README.md) — the sibling per-turn environment reading this package mirrors.
- [time context](../time-context/README.md) — the other opt-in request-preparation context.
- [Context group map](../README.md) — sibling request-context packages.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-castudio-context) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Preparation-time CAStudio context

#### What the model sees

In a scoped project, ordinary text requests and numeric-only confirmations skip detailed visual guidance. Current images, confirmed image evidence or retained visual rows activate it. An older ordinary photo set gets only a short access hint for explicit reuse. The workspace skill links to `references/visual-modeling.md` for visual comparisons. STEP inspection depends on the request, geometry and acceptance requirements.

On each turn whose CAStudio state changed, one source-tagged context message with the header and body below. `<project-list>` is one `- "<name>" — id <id>, workspace <path>; CAD skill guide: <path>/.coserve/skills/castudio/SKILL.md` line per project, sorted by id and capped at `maxProjects`. The guide path uses backslashes when `<path>` contains backslashes and no forward slash, and forward slashes otherwise. `<workbench-list>` appears only while at least one workbench viewport is connected; each entry carries a `Project / Part: "<project>" / "<part name>" (<slug>) — part files are in <location>; model paths are relative to it` line, where `<location>` is the workspace root for part `default` (also assumed when the page reports no part) and `parts/<slug>/ under the workspace root` otherwise, and a `Meshes: <n> total` line counting the viewport's meshes. A part switch changes the stable state and re-injects the reading.

##### Changed-turn reading

```markdown
CAStudio CAD service (turn <turn>):
A local CAStudio CAD service is running at <origin>. It manages these CAD projects:
<project-list>
This conversation is not in a CAD project, so CAD work here is read only: you may read published project files, but do not build, publish, edit parameters, run simulations, or write project files, and do not call the service API. When the user asks to design, model, modify, or simulate a part, ask them in one short sentence to pick a project in the project menu above the message box, or create one with 新建项目 in the CAD workbench, and then send the request again. The parametric CAD environment is installed.

The user currently has these CAD workbenches open:
<workbench-list>
```

#### Token effect

Each reading accumulates until compaction shadows it. Unchanged project sets, workbench summaries, and parametric-runtime status — plus interval suppression — add nothing; a reachable service with zero projects still reports that fact once.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV Cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when CAStudio context is a poor fit. They are current package constraints.

- **First step only** — a project created or renamed mid-turn is reflected on the next turn, not between steps.
- **Project set, not window state** — the service exposes no "currently open project" endpoint, so the reading lists every managed project rather than the one the CAStudio tab has selected.
- **No CAStudio dependency** — the package talks to whatever HTTP service answers at the configured origin; it does not verify the responder is CAStudio beyond the payload shape.
- **Static guidance** — the API-usage paragraph is fixed text; per-project skill contents remain the authoritative detail inside each prepared workspace.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
