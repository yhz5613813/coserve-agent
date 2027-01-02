---
description: "The model-facing cad_workbench tool for the live CAStudio CAD workbench: inspect viewport state, select parts, adjust the camera and display, switch workspaces, and save viewport snapshots, for users and maintainers choosing, configuring, or debugging the tool."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-castudio

English | [中文](README.zh.md)

## Summary

Use `cad_part` to read, build and publish the selected part. Use `cad_workbench` for live viewport actions and snapshots. `catpart_export` silently exports a published STEP. `catia_tools` models directly in a new visible CATIA instance. All four use the loopback CAStudio service.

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

Use this package when an agent should see and drive the CAD workbench the user is looking at — inspect what model is loaded, select a part by name, frame a view, adjust display options, or capture the viewport — without desktop screenshots or hand-written requests against the service API. It pairs naturally with [`@deepseek-ai/dsh-castudio-context`](../castudio-context/README.md), which tells the model which workbenches are open.

### When to choose it

Use `cad_workbench` when a workbench page is open and reporting its viewport. To edit Python source or notebook cells in a CAD project, use `cad_part`.

### Minimal configuration

Every field is optional; the plugin resolves the service origin from `url`, then `COSERVE_CASTUDIO_URL`, then `http://127.0.0.1:4317`.

```yaml
- name: '@deepseek-ai/dsh-tool-castudio'
  config:
    url: http://127.0.0.1:4317
    stateTimeoutMs: 3000
    commandTimeoutMs: 12000
```

| Field | Default | Meaning |
|---|---|---|
| `url` | env `COSERVE_CASTUDIO_URL`, then `http://127.0.0.1:4317` | CAStudio service origin; only http(s) origins load |
| `stateTimeoutMs` | `3000` | Timeout for the workbench list and per-project state reads |
| `commandTimeoutMs` | `12000` | Command timeout. When omitted, polling an active build or inspection allows 36000 ms per tool call. Optimization start and delivery creation allow 330000 ms for geometry checks and archive compression. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-castudio) is the exhaustive source for the accepted fields.

### What each call does

Use `keep` with only the original one-based `index`. Put an image crop inside its `reference` row. Never pass a notebook `template` or STEP `sourceHash` to `build`. Repeating these invalid combinations or attempting another build during read-only analysis pauses modeling for clarification. Empty checks and measurements without a verdict leave acceptance unverified.

Editing existing CADFlow parameters can trigger a comparison without images. Review unchanged signatures, major volume reductions, displaced neighbors of split parts and interface changes. When automatic matching covers the assembly or an explicit pair shows lost face contact, interactive publication asks whether to keep the change. Partial automatic matches and headless contact warnings remain advisory. Separate selection protections still apply.

- During constraint analysis, `propose_constraints` submits a complete `constraints` array for human review. Each new row needs a subject and attribute. Use `numeric` with a finite value and unit, `requirement` for explicit qualitative instructions with the user's exact words in `quote`, or `reference` for observations. When the interpretation differs from the quote, the row shows both. A reference may cite a one-based image index and a top-left percentage rectangle. Use `keep` with the prior row index to retain evidence. An invalid row rejects the submission. An empty array proposes no additions. A successful proposal ends the analysis turn for user confirmation. A repeated validation rejection for the same confirmed row and candidate pauses modeling to clarify the datum.

- `reference` reads a part mentioned in the current turn at its pinned revision. Use its bare part ID. When there is a single STEP, the metadata suggests the precise measurement call. This never selects a write target.
- `source` normally returns saved code and a digest. For a new entry with no saved file it can return the latest small unpublished candidate in this turn, marked `unpublished`. Revise it with `build`, the entry name and the complete candidate. A draft does not supply a saved-source hash.
- `inspect` accepts a first catalog page. For more rows use `inspection` with the inspection ID. For new checks use the build ID with the same STEP path. The harness can reuse a verified face catalog digest for that exact build and path within a turn. Studio still checks the digest.
- With `catalog: "faces"`, add `cylinder: {diameterMm: 8, axis: "z"}` or either field alone. Diameter matches within 0.0000001 mm and the unit axis matches either sign within 0.000000001 per component. Pages contain up to 32 candidates with original face IDs. Repeat the filter with `nextOffset`. Matching does not establish identity or acceptance.
- Successful inspections marked current list `requirementRefs` for up to 128 measurable rows. Match the one-based `rowNumber` to the confirmed list. Send `target` with either the opaque `requirementRef` or the exact `requirement` in an inspect check. The host restores the original row before validation. Mixed or expired references stop submission. Re-read after a turn, target, revision or list change.
- For staged or published `candidate_views`, isolate solids with `includeBodies` or hide them with `excludeBodies` (1–64 unique one-based STEP IDs). Use `labelBodies` for 1–12 distinct displayed IDs. The renderer must echo all selections exactly. Pair a reference via `imageSource`, `imageIndex` and optional `region`.
- With current, confirmed or eligible previous images, automatic review attempts at most two galleries per turn, once per successful STEP digest. Image limits still apply. Before publication, `candidateReview` highlights sampled changes, possible component matches, affected interfaces and gaps in coverage. Only automatic measurements use the active selection’s `focusBounds` (min XYZ then max XYZ). A positive face area in `contactPatch` supports face contact. Zero distance alone cannot establish it. Review cues grant no approval.
- `change_evidence` takes `run` and `stepPath`. Supply up to eight one-based `pairs` for contact checks. Without pairs, eligible assemblies report `coverage` for bounding boxes overlapping by more than 0.000001 mm on every axis. Exact checks stop at 96 pairs or before starting another pair after six seconds. `checkedPairs` includes `unknown`. Only `complete` covers every candidate conclusively. Up to four examples prioritize overlaps. Look up bodies by index, independent of list order. Separating gaps prove separation along one axis. A missing gap does not prove contact. Repeated changes outside a pinned selection require confirmation. Within the same deadline, `connections` samples up to eight gaps, lost contacts or new overlaps. Cross-version matches are inferred and intentional clearances may appear. For up to 24 changed solids the report also tests whether their faces are all planar and whether the volume and area pairs stayed constant.
- Each build and status result starts with `candidateReview.check`. Studio counts every interference above 1 mm³ and every group of solids without mutual contact (0.25 mm) in the whole candidate, and the result says when a count is partial. An unmeasured candidate is never reported as free of interference. Text-only drafts are counted too. Publication measures a candidate that no status read has measured.
- `readings` records what each photo shows (`count`, `flush`, `beyond`) and how the user's words were understood (`wording` with an exact `quote`), up to 12 rows. `task` takes them before any code exists, and its result asks for them when photos are present. `build` and `status` take them too. Rows first recorded after a build are marked, because they can repeat the model. Counts from different photos are kept side by side, and `task` returns those that disagree as `conflicts`. Studio finds the component first and only then compares the number. A named model is judged by name alone, including the closest name that differs only by added words, which the result states. An unnamed model is judged by `size`, and a direction can only rule a count out. A row it cannot settle is `unchecked`, not a mismatch, and the result lists the component names of the model. For parts that differ between left and right, `count` takes `facing` (the component the camera faces) and `at` (the position in the photo) instead of a model axis. When the number sits at the opposite position, the result says the model may be mirrored. `status` with `readings` corrects the record without a rebuild. A mismatched record changed without opening its photo again is reported as `recount` and is not listed as matching the photo. An unusable row, such as a quotation the user never said, is left out with a reason and never returns the build. A constraint proposal with one is returned once, and the row then becomes a reference.
- `editTarget` with `build` or `status` looks up the component the user named on the published model by name, screen position (`at`) and neighbor (`near`). `facing` names a component on the side the user looks from, such as the fan, and Studio works out the view from where that component sits. It overrides `view`. `all: true` means every instance that fits. When none or several fit, or the only instance sits elsewhere, the first build of the turn is refused and the model asks the user. `source` on a published part returns this request as `beforeEdit`. `part` "整体" means a check of the whole part and cannot be combined with a position. A failed or timed-out lookup is `unchecked` and refuses nothing.
- Publication is refused once per run, and at most twice per turn, while a mismatch, interference, separate group or unresolved edit target has no reply. `responses` records the cause and reason for each. The next attempt publishes, and `userNotes` lists interpretations, matches, reasons, open differences and what was not measured for the final answer. An explained interference or group is asked about again when it grows. `unchecked` rows need no reply.
- Instead of `pairs`, pass `projection` as a JSON string with the candidate `sha256`, disjoint solid lists `first` and `second`, and nonzero `direction`. `projection_mm` reports both spans and the second minimum minus the first maximum. Negative values alone do not prove interference.
- With multiple STEP outputs, name the exact `primaryModel` in `status` for a candidate review. `publish` rechecks the chosen artifact and returns `geometryCheck` when measured. A baseline must match the archived publication digest. The system never chooses by file order.

An optional `feature` on reference images and candidate views names a detail for comparison. The returned crop, original pixel frame and camera directions are observations. Hidden geometry remains unverified. For a local edit, inspect a candidate with `baselineStepPath` and `baselineHash` from the earlier version. Use `role: "target"` and `role: "protected"` to distinguish the dimensions that should change from those that should remain. The two material differences use the supplied coordinates. Check instance identity and alignment separately.

In confirmed mode, quote the complete row. Use axis distance for pitch and alignment only when the row names a projection axis. Repeated features may need an independently confirmed point on the axis or face in model coordinates, for example `Mounting hole · diameter 6 mm【axis point 15,20,0】`. Points are in millimetres, in measured-face order. Never create a locator from the result being tested. An unresolved selection, an uncalibrated photo or a free ray cannot certify a dimension.

For a `side` measurement, optional `evidence` is nonblank text of at most 512 characters describing the view and datum. It supplies no numerical target. Omit `inspectionRun` for a measurement-only run. For judged checks, pass an inspection covering all confirmed dimensions on the same STEP. In-range readings with unresolved identity can return `pendingReview` with the build and inspection IDs. They permit saving for review only, never accepting a missing or failed dimension.

Use `cad_part` with `action: reference_image`, `imageSource: current` for the current user message or `confirmed` for the selected part’s active confirmed analysis, and a 1-based `imageIndex` counting only images in that source. Use `imageSource: previous` only when an ordinary follow-up explicitly refers to the previous photos available in this session for the same project and selected part, with no current images, review or active constraints. Sources never substitute for one another. Retained confirmed images keep their original indices. Missing slots are unavailable. Omit `region` for the normalized image or pass `[x,y,width,height]` as percentages from the top left for one crop without enlargement. The tool returns pixel metadata and one inline image without a path. A crop cannot recover detail lost during normalization.

Use `action: candidate_views` with an exact relative STEP `stepPath`. Supply the successful `run` for a staged build. Omit it only for the selected part’s current publication, including a notebook STEP listed by `features`. The tool verifies the revision and STEP digest without publishing or moving the viewport. Missing images or a model without image input leave appearance unverified.

For a single closeup use `viewSet: detail` with `camera` encoded as a JSON string. Set `position` outside the model and aim at `target` (absolute model XYZ in mm). Supply a nonzero `up` vector independent of the sight line and either a positive orthographic frame `height` in mm or a perspective vertical `viewAngle` of 1–150 degrees. Compare whole views and details with photos, renders or drawings for curves, transitions, visible counts, relief and connections. Foreground geometry can obscure parts. The view provides no photo calibration, dimensions or tolerances.

`build` and `inspect` return the latest available state after a short wait. Poll `status` or `inspection` with the accepted ID only while the job is active. On a failed status read, keep that ID and retry the read. The tool preserves the verdicts and STEP digests and may shorten large catalogs. To read a page, use `inspection` with the same inspection ID in `run`, `catalog` set to `faces`, `bodies` or `baselineBodies`, and a zero-based `offset`. Each entry in `catalogPages` gives the total and the next offset when more rows exist.

For local measurements use `inspect` with `{kind:"surface_sample",origin:[x,y,z],direction:[x,y,z]}` and optional nonblank `evidence` up to 512 characters. Cast from outside a solid in model coordinates. With known units and a unique regular first hit, check `available` before comparing `actual` distance in mm, `face`, `point_mm`, `surface`, `normal` and `principal_curvatures_per_mm` or `curvature_reason` across a rim, recess or transition. The normal points outward. Convex curvature is negative and concave curvature is positive. Samples cannot establish continuity or hidden geometry. Status remains `unknown`. Evidence cannot satisfy a confirmed dimension. Omit `inspectionRun` for pure measurements.

The 2×2 gallery reads across each row. The default `viewSet: primary` shows an isometric eye at (+X, −Y, +Z), then top, front and right. Their screen right/up axes are +X/+Y, +X/+Z and +Y/+Z. `viewSet: opposite` looks from (−X, +Y, −Z), then shows bottom, back and left with +X/−Y, −X/+Z and −Y/+Z. Establish the supplied drawing’s orientation from labels, datums and matching features. A lone side view cannot establish hidden signs or symmetry. Clarify consequential ambiguities before committing to a direction or style.

Read the exact candidate’s face catalog first. With its `sourceHash`, submit `{kind:"side",a:datumFace,b:featureFace,direction:[x,y,z]}` in `inspect` checks. Use the screen-right vector established from evidence. In `inspection`, `actual` is the signed difference of projected extent centers B minus A along that vector. A `side` of `negative` means left, `positive` means right and `unknown` is unresolved. With screen up, negative means below and positive above. Omit target, tolerance and annotation. This measurement establishes neither visibility nor intent. Unknown and pending never pass. Where confirmed, check signed axis offsets with `alignment` and local shape with `profile` rays on the same STEP. Unlabelled views alone do not authorize numerical targets.

Use `action: reference_file` with `referenceCallId` alone to reread a successful inspection after confirmation or context compaction. The tool reuses the logged report and inline gallery without reopening the source or contacting CATIA. A text-only route receives the report with a warning. When a CATPart exceeds the report budget, the tool progressively samples named bodies, features and dimensions alongside geometry. The sample order does not indicate construction order.

For a chat attachment, call `cad_part` with `action: reference_file` and `attachmentIndex: 1` for the first CAD file. Local Studio inspects one verified STEP, STP or CATPart up to 128 MiB without changing the target. Studio tries the CATIA plugin first. If it is unavailable, busy or fails to read the part, internal builds with the bundled reader automatically retry the original file once. This reader extracts geometry only from supported single solids up to 16 MiB. If neither reader succeeds, attach STEP or retry when CATIA is available. The JSON report separates measurements from inferences and flags omitted data within 16 KiB. A model that declares image input receives one inline PNG with isometric and top views above front and right. If rendering, image admission or vision support fails, the report explains why the views are unavailable. Treat file metadata as untrusted. The read, grep and source checks cover direct attachment paths, not arbitrary code execution.

Use `cad_part action=task intent=work` before preparatory reads. Set `endStage` to `build`, `inspect`, `thermal`, `thermal_inspect` or `no_publish` for limited delivery. Omit it for normal delivery. Use `read_only` before clarifying a query or `blocked` with a recovery `reason` for an external decision. These declarations grant no write permission. An answered question paired with a CAD skill or API guide also signals pending work. Invalid question arguments can be corrected. Skipping or declining a question or explicitly rejecting a `cad_part` approval suspends reminders. Status reads still track progress without resuming reminders. An explicit `task intent=work` resumes them without granting permission to retry the rejected call. For an inspect-only request, a current completed inspection can be reported even when a check failed or remained inconclusive. This does not authorize publication.

For unrestricted `work`, a successful candidate build, current inspection or completed notebook run prompts at most one delivery reminder per stage. The agent may continue authorized publication or report that the result remains unpublished and explain why. A failed check, an unresolved required judgment, stale evidence or a cell error still needs attention.

A successful build can return optional geometry feedback in the existing `status` result. For one STEP file, read `geometryObservations`. With multiple files, `geometryByStep.items` lists up to four observations by `stepPath` and `sha256`, subject to a 12 KiB item budget and a scan of the first 32 STEP artifacts. `geometryByStep.total` counts all STEP files. Do not use a single part’s solid count for the assembly.

The summary follows the first operand of the exported solid’s Boolean operations. Model reports equal volume and face and solid counts, or a change in solid count. For supported GraphSession chains, `sameOperand` records a Boolean that returned the first input object itself. Compare `compared` with `total`, check `stopped` for partial coverage and use `finalSolids` when available. These observations cannot establish geometric identity or compliance. Missing data makes no claim. Feedback adds no tool call, confirmation or retry.

[CAStudio context](../castudio-context/README.md) tracks the submitted run. Reads remain available while duplicate submissions are blocked. A matching status 404 releases the lock. A failed read or HTTP 409 leaves later actions eligible for tracking. A write with an unknown outcome suspends reminders. Build and inspection status calls can issue four more cancellable GETs within the command deadline. If the matching job remains active, the tool supplies its ID and resume query for a progress report.

Read `cad_part relations` before registering offsets. Submit the returned `version`, named `anchors` and signed `offsets` (B minus A in mm), including evidence and tolerance sources. Each update replaces the corresponding STEP or assembly set. Supply `changeReason` for changed or omitted offsets. The harness checks registered constraints on candidate publication or assembly save in that session. STEP rays measure the first surface hit. Assembly points are supplied local coordinates, not inferred features.

Use `cad_part files` to identify the Python entry. To rebuild it, pass `source` to `build`. The build inherits the published entry’s engine and defaults to CadFlow for new entries. For an independent input, add `parameterEdit`. The tool pins the saved bytes and parameters without sending the source through the model. For a full replacement, read `cad_part source` and pass its `expectedSourceHash` with the complete `candidate`. If the encoded result exceeds 32 KiB, `source` returns the digest and directs the agent to read the file in ranges. Replacements retain the saved BOM and line endings. Non-UTF-8 entries support byte-preserving rebuilds only. Legacy `expectedSource` must match exactly. A new entry needs a root filename and candidate only. The candidate guidance asks for purpose comments immediately before meaningful operations and shared variables only for intended dependencies. Two failed source digest checks (HTTP 412) without an accepted build stop further builds for the target this turn. Other conflicts (HTTP 409) do not count. Only accepted builds spend repair attempts.

After a manual adjustment, read `cad_part source` again. For the same part and published entry, a stable read returns the current `revision` and `expectedSourceHash`. Preserve adjusted values and their uses. Prefer `parameterEdit` for explicit dimension changes. Only when it cannot express the user's request, submit `build` for an existing entry with a complete `candidate`, `expectedSourceHash` and a `parameterChanges` array such as `[{"name":"R","from":32,"to":30}]`. List each explicitly requested input once with its exact source name, current saved value and distinct requested value. Both values must be finite numbers. Omit `expectedSource` and `parameterEdit`. A conflict grants no permission to change dimensions.

After Studio rejects a stale dimension or publication baseline, reread the source and use the new build for checks and publication. For the same revision and source digest, the tool blocks replay of a rejected candidate with the same declarations. One corrected replacement can follow a fresh read. A second manual dimension conflict stops further replacements against that version this turn.

If a legacy `expectedSource` converts CRLF to LF or drops one final line break, the tool can reuse the original digest from a prior `source` read of the same target and entry. Studio checks the original bytes. After a 412 on an explicit source pin, read `source` again before retrying with its digest.

Poll `status` and inspect the resulting STEP before publication. For multiple STEPs select the relative `primaryModel` path. The generated castudio skill lists scoped notebook, simulation and assembly actions. External overwrite conflicts require user review.

For repeated or mirrored cuts, name the defining operation once and keep the actual tool reuse or transforms in the source. Query `cad_part design` with `parameter` or `parameterLabel` and no receipt. Each feature’s `usage.local` lists applicable kinds across all bindings. Check `direct` and `derived` against the binding formulas. For `dependency` and `untraced`, inspect the source. Use the exact feature ID for details.

For downstream-only rows, Studio follows one input chain in the complete published graph before paging. A cut prefers the first affected tool over stock. Other operations follow the first affected input. `usage.source` identifies the local use, `via` the immediate input, `inputIndex` its zero-based position before trimming, and `hops` the edge count. When space permits, `path` lists IDs from source through consumer for multi-hop chains. Otherwise pass `viaOffset` as `featureOffset` on the same revision and selector to read the predecessor. Keep `nextFeatureOffset` separately for forward paging. One chain establishes a recorded dependency only. Other paths may exist and the consumer’s dimensions may stay fixed. If `usage` is absent, do not infer complete paths from a partial page.

For parameter pages, only `nextFeatureOffset` signals more rows. Earlier pages do not make the last page `truncated`. If the last page still reports truncation, identify the omitted inputs, bindings or workplanes and stop forward paging.

For `stock-prism`, relay `native.editScope`. The imported stock’s tree name locates a fixed body. Only attribute a formula to its recorded step. A conflicting stock driver invalidates the receipt. Report both `native.samplingTolerance` values in mm when present. When absent, say the limits were not reported, even if `boundaryVerification` gives an intersection tolerance. That evidence records a failed raw STEP check and a separate native intersection check.

For a selected part, `cad_part features` reads the published Python annotations. One line can drive several instances. In `cad_part design`, only `directHeading: true` confirms a heading declared on that operation. If absent, check the source before assigning a purpose. For an overview omit selectors. Without a receipt, select one of `feature`, `parameter` (exact internal name) or `parameterLabel` (exact, unique label authored in the source). Only `feature` without a receipt accepts `bindingOffset`. Label lookup is read-only and never falls back to a name. An available result echoes `requestedParameterLabel` and resolves `selectedParameter` for follow-up queries by name. Automatic translations and spacing added by the UI do not define source labels. If a label is unclear or duplicated, verify the parameter name in the selected publication’s source before identifying it. Do not guess or edit. Parameter queries return `parameterEvidence` and may include `parameterUsage`. For `parameter` or `parameterLabel` without a receipt, pass each `nextFeatureOffset` unchanged as `featureOffset` on the same query and revision until absent. The offset must be a nonnegative safe integer and cannot accompany `bindingOffset`. Available pages must echo a requested offset. Report omissions when `truncated` is set. `localUseCount` counts each mapped, dependency-only or untraced node once, even when categories overlap. It cannot establish hole counts or live links. If `controlAnalysis` is missing or `unknown`, other uses remain possible. `inspect` reads a workspace STEP or a build artifact selected by `run`. Poll with `inspection` and the inspection id. Use the returned SHA-256 for follow-up face checks. Face numbers apply only to those bytes. Under a confirmed list, a check quoting a row without ± must equal its nominal value within 0.0001; a check without a target only measures and does not block publication. Publishing a build under a confirmed list requires an `inspectionRun` that quotes every length and angle row; count, range and text rows are exempt.

For the current exported CATPart with no known receipt, use `cad_part design` with `currentExport: true`, one selector and no path or offsets. The host must resolve a single registered export for the active publication and confirm `native.projectCopyState` is `as_exported`. Relay the export warning. For all later pages, replace `currentExport` with the returned `native.receiptPath` as `receiptPath`. Omit `currentExport` for source queries and explicit receipts. A source-only response from an older host cannot answer this request.

For `ambiguous_current_export`, show the verified `candidates` with their exact relative `receiptPath` and recorded method or action. If `truncated`, report how many of `candidateCount` are shown. The host validates all registered pairs for the publication before listing up to 12 within 16 KiB. Ask which export to use. Keep the same selector and revision and replace `currentExport` with the chosen `receiptPath`. Neither the directory number nor a file’s modification time establishes the export time. Never auto-select by name, ordering or selector match.

For a selected CATPart receipt, `cad_part design` checks the saved file against the export and the bound publication. A feature’s `drivenBy` entries identify the actual formula step and the root parameter. `drivenStepCount` counts the steps sharing that input. A built-in cutter can point to its consuming Pocket without having a separate feature in the tree. The report describes the original export. Later CATIA edits require a fresh check.

With `receiptPath`, choose exactly one of `feature`, `parameter`, `parameterLabel`, `controlPoint` (exact point name) or `treeName` (exact exported feature or sketch name). A `treeName` query accepts only `formulaOffset` for a unique match. The reply echoes the name and gives `treeState`, total `treeMatchCount` and up to 12 `treeMatches`. Only a unique match can report drivers. `driverScope` distinguishes the operation, its tool or the bore diameter from the sketch used to locate it. `publishedInputs` describes source values at publication. Match `positionInputs[].name` to the published source name for its label. Each input lists local axes for this sketch and counts sites across the export. `pairCount` counts each pair once and can be zero. `standaloneCount` appears only for a positive standalone count. On reverse lookup, compare `native.parameter` separately with each position input name, `diameterDriver.parameter` and `depthDriver.parameter`.

Solid and reference replies that fit in 16 KiB keep their original format without explicit offsets. For `design` with `feature`, `parameter` or `parameterLabel`, pass `native.nextReceiptOffset` unchanged as `receiptOffset` until absent. Keep the part, revision, selector and `receiptPath` fixed. Use a nonnegative safe integer for each offset. Surface queries use `controlOffset`.

If a row spans pages, follow `native.nextFormulaOffset` as `formulaOffset` first. Keep the publication, receipt, selector and `native.receiptOffset` fixed (default zero, omit for `treeName`). Append formulas and their corresponding targets in order. `native.formulaCount` covers the entire row across drivers. Count the placement once. Only then omit `formulaOffset` and follow `native.nextReceiptOffset` if present.

Pages echo `native.receiptOffset` and follow export order across `occurrences`, then `holes`, then `referenceFrames`. The corresponding totals are `occurrenceCount`, `holeCount` and `referenceFrameCount`. Status applies to the full match. Top-level `truncated: true` marks a subset, including the last page of a split reply. One page cannot prove independence.

For feature, tree name and parameter queries, a non-null `targets[i]` gives the `owner` and `dimension` driven by `formulas[i]` at export. A missing target leaves the dimension unknown. A step can include operation, sketch, support and construction dimensions. The entry alone cannot establish that the selected sketch owns a dimension or that it can be edited independently.

For surface controls, each entry in `native.surfaceControls` describes one export target with `patch`, `sourceId`, `kind`, optional `label`, `point`, `axes` (X, Y or Z), optional `weightScale`, `name` and `root`. `surfaceTargetCount` counts targets and `surfacePointCount` counts distinct point names. Pass `native.nextControlOffset` as `controlOffset` on the same query and revision until absent. Use a nonnegative safe integer and omit other offsets. Available results must echo any requested `native.controlPoint` and `native.controlOffset`. Older receipts or missing maps give `surfaceMapping: not_recorded`, so associations are unknown.

For `controlPoint`, `native.pointState` describes the pole at export. `free` means no direct XYZ equations were recorded for a known pole, `driven` means at least one directly driven axis, `dependent` means an indirect relation, `reference` means transform reference only, and `unknown` means the name is absent from the catalog. A missing field means no legacy catalog is available. `native.freeAxes` and `native.drivenAxes` list verified coordinates independently of the weight slot. Follow `native.surfaceUpdate` and each target’s `role`. `native-control` denotes native control at export, `motion-reference` locates a transform controlled by verified Net dimensions, and `rebuild-control` requires plugin rebuild. For older entries without a role, require rebuild only for a recorded `control-net` or `rebuild-net` association. No receipt verifies live CATIA behavior.

Use `cad_part parts` to list registered parts without changing the target. With no target, `choose` accepts a listed `partId` and asks the user to select that existing part for editing in this chat. The server checks the revision and requires the chat to remain unbound. Use the composer for protected parts. `create` checks for a matching name before asking for approval. A duplicate returns the existing identity and leaves the target unchanged.

With no selected target, use `create` with `name` to request confirmation for an independent part. Read-only references remain available. A creation attempt against a selected part blocks fallback edits to it for this turn.

`cad_part` reads each mentioned part with `action: reference` and its `partId` in `reference`. Supply a published `stepPath` to measure the frozen STEP. Use `assembly` to read the selected target and pass its `etag` to `save_assembly` with the complete document. New instances require the mentioned slug, stable ID, revision and a published path. Use `assembly_history` to list target snapshots and `restore_assembly` with `restoreRevision` and the current `etag` to restore only the assembly.

If a direct file edit is blocked and the model stops before addressing an existing entry, the current turn can receive one reminder to read the entry with `cad_part`. The reminder never submits code or grants permission.

For silent export, `catpart_export status` reads the installation, enablement and version of the separate CATIA Use plugin without contacting a CATIA instance. Call `actions` with the selected part’s published `stepPath` from `cad_part features`, then `create` with the same path and an offered `method`. This saves a new project CATPart with the offered defaults. It cannot inspect an active document or rebuild from an active control net. After a lost response, check `cad_part files` before requesting another export.

For interactive modeling, `catia_tools status` lists the windows owned by this project and chat. Use `create` for a part and `create_product` for an assembly. Set `newWindow=true` to deliberately add another window. Each other command needs the exact `windowId`. Existing user windows remain separate.

- For `pad` and `pocket`, choose `plane` XY (default), YZ or ZX. Local axes follow the letters in order. Pads extend along +Z, +X or +Y respectively. Pockets cut in the opposite direction. Specify a positive `depth` in mm. Global sketch origin `x`, `y`, `z` defaults to (0, 0, 0). Center a rectangle with positive `width` and `height` or a circle with positive `radius` there, or set `shape` to `profile`.
- Pass `profile` as 3–128 numeric rows. Each `[u,v]` starts a line to the next vertex. A row `[u,v,midU,midV]` starts an arc through the midpoint to the next vertex. The final row connects to the first, so omit the repeated start. For example, `[[0,0],[10,0],[10,5,5,7],[0,5]]` has an arched top.
- `shaft` adds material and `groove` removes it by revolving the same row format about global Z at the origin. Use axial Z and nonnegative radius for both vertices and arc midpoints. Supply `angle` in degrees above 0 through 360. Omit origin, shape and plane.
- `hole` creates a native Hole along −Z from the required XY center `x`, `y`, `z`. Supply positive `diameter` and a positive blind `depth` in mm. Omit depth for through-all.
- Use `inspect` before `adjust`. Supply a tracked `featureId` and exactly one pair, such as `expectedDepth` and `depth`. The other editable dimensions are hole diameter, shaft or groove angle, rectangle width and height, circle or fillet radius, equal chamfer distance, pattern count, linear spacing and circular step angle. Supply the matching current value for each edit.
- Use `mirror` on the current body about a principal plane. Set the seed `featureId` for a rectangular or circular pattern. Counts include the seed. For `rect_pattern` specify X or Y, count and spacing. Supply both second-direction fields for a grid. For `circular_pattern` supply the step angle around global Z.
- Use `create_parameter` to define a positive length in mm or angle in degrees. With `bind_parameter`, `expectedValue` refers to the current feature depth, diameter or angle. Binding immediately applies the parameter. With `set_parameter`, `expectedValue` refers to the current parameter value. Inspect the driven features after each change.
- Set `view` to `front`, `back`, `left`, `right`, `top`, `bottom` or `isometric`. Use `fit` to frame the part.
- Only on explicit request, `save` creates a new project CATPart or CATProduct and returns its path. Pass a `name` of 1–60 Unicode letters or numbers, spaces, underscores or hyphens without outer spaces, extension or path. If the response is lost, check project files before saving again. `release` detaches without saving or closing.

- For a slot, set `shape` to `slot` and supply overall `length`, `width` and optional `orientation` in degrees. Call `edges` before `fillet` or `chamfer`, choose measured edges and pass their IDs with the fresh edge set.
- Use `surface_extrude` or `surface_loft` for open splines. Inspect the surface before moving a station with `surface_move` and its original XYZ coordinates.
- Use `surface_revolve` to rotate an open spline around a global axis. Use `surface_fill` for a closed polygon, omitting the repeated endpoint. Use `surface_offset` with signed distance, `surface_split` with a principal plane, offset and side, and `surface_join` for adjoining surfaces. Check the measured center in mm and area in square mm.
- Insert a CATPart saved in the same chat with `insert_component`. Keep that file alongside its linked assembly. Use `inspect` for the component ID and pose before `move_component`. Translation is in mm and rotation is extrinsic XYZ in degrees.
- Use `constrain` to fix one component or constrain local origin planes on two occurrences by coincidence, offset, parallelism, perpendicularity or angle. Check solved poses. Use `edit_constraint` with the current and new offset or angle. Remove only on explicit request with `remove_constraint`, the original ID, type and current dimension where applicable.

`cad_workbench` accepts these actions:

- `state` reads the workbench's live viewport state: workspace tab, model file or demonstration geometry with load status, up to 200 parts with id/name/visibility, selection, display options, and camera. The model-facing text lists each part on its own line (`"name" (id …)`, marked `[hidden]` when hidden, with an `…and N more` line past 200) so the model can name one for `select`, `select_face`, or `visible`; the other actions answer with the part count only.
- `snapshot` asks the service to render the viewport to a PNG under the project's `artifacts/viewport/` directory (the service keeps the newest 10) and returns its paths, dimensions, and byte count; the rendered result tells the model to open the absolute path with the `Read` tool.
- `fit` frames the model from `iso`, `top`, `front`, or `right`.
- `select` picks a part by id or exact name; `select_face` picks one CAD face on a part; `visible` shows or hides a part.
- `options` merges any subset of `edges`, `grid`, `ortho`, `section` (0–100), `explode` (0–180), and `mode` (`component`/`face`).
- `workspace` switches the `model`, `parametric`, `structural`, or `thermal` tab.
- `open` opens the model file `path`, relative to the target part's workspace, in the viewer; with `partSlug` it first switches the viewer to that part.
- `panel` expands or collapses the `viewer`, `editor`, `files`, or `properties` panel.

When several workbenches are connected the call must name one through `project`; with exactly one connected it is the default, and with none the call fails with instructions to ask the user to open the CAD workbench tab. The `part` argument is a mesh (viewport object) id or exact name, resolved against the freshly reported mesh list: an exact id wins, then an exact name; ambiguous or unknown names fail with the candidate list.

A CAD project holds parts: part `default` is the workspace root and every other part lives in `parts/<slug>/`. Every action accepts an optional `partSlug`, sent as the command's `part`: on `open` it is the part to switch to, on every other command it is the part the caller expects the viewer to show, and the service refuses the command with HTTP 409 when the viewer shows another part. `state` reads whatever part is shown. Every result names the part the viewer shows, taken from the returned state (`default` when the page reports none).

### Errors the model sees

An offline project must reconnect to CAStudio before viewport discovery. A session exposing only `run_code` needs the standard native tools preset to call `cad_part` directly. CAD workspaces block `run_code` even for queries.

In a CAD workspace, direct file edits, patches and shell commands fail before execution. The result names the blocked tool and explains how to use the selected part’s Python entry or resolve a missing target, read-only task or pending job. Reading the working directory is allowed. Changing it is blocked. Goal and background job queries and plan review remain available.

Service unreachable, non-OK listings, malformed payloads, an unresponsive workbench, rejected commands (the service's own error text is surfaced), ambiguous mesh names, and missing cross-field arguments all fail the call with a `cad_workbench:`-prefixed message so the model can correct its next attempt. A 409 on a command that named `partSlug` additionally tells the model to call `open` with that `partSlug` or read the shown part with `state`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the tool and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

- **One aggregate read, then one command.** Project discovery always goes through `GET /api/dsh/viewports` — a single request that already filters to connected workbenches — so the tool never probes every project. Mesh-targeting actions fetch the per-project state once for part-name resolution, then dispatch exactly one whitelist command.
- **The service owns the effects.** Selection, camera, visibility, options, workspace, and the snapshot PNG are all applied by the open page through the CAStudio viewport bridge; the tool only maps arguments onto the documented command shapes and never writes project files itself.
- **Wire helpers are shared, not duplicated.** Origin resolution (`resolveCAStudioOrigin`), the timeout+abort fetch (`caStudioFetch`), and the viewport payload parsers live in [`@deepseek-ai/dsh-castudio-context`](../castudio-context/README.md) so context injection and this tool can never disagree about the service contract.
- **Fail visibly, degrade never silently.** Every transport or shape failure throws a `cad_workbench:`-prefixed error; only caller cancellation propagates untouched.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` schema, tool registration, workbench/part resolution, command mapping, canonical output and presenters |

### Export shape

The plugin is a function/namespace plugin: it exports `name` / `inject` / `Config` / `apply` and no default export. A stray `export default` would make the Loader's `unwrapExports` collapse the module and drop `inject` (see [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)).

### Call mechanics

`execute` validates the per-action field set by hand (the parameter root is an open object, so schema alone cannot reject fields belonging to other actions), lists connected workbenches, resolves the target project, resolves `part` to a mesh id against a fresh state read when the action needs one, POSTs the mapped `ViewportCommand` with `partSlug` as its `part`, and returns a bounded canonical value: project identity, the part the viewer shows, echoed action, the projected viewport state (parts capped at 200 rows plus totals), and the snapshot block when present.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the sibling context package to the generated catalogs and the service-side bridge.

- [`@deepseek-ai/dsh-castudio-context`](../castudio-context/README.md) — the per-step context that names the open workbenches and exports the shared wire helpers.
- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-castudio) — the `cad_workbench` schema the model receives.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-castudio) — every accepted config field and its source declaration.
- CAStudio service README — the viewport bridge endpoints, command whitelist, staleness rule, and snapshot retention this tool calls.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The model sees the generated [`cad_workbench` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-castudio): a required `action` enum (`state`, `snapshot`, `fit`, `select`, `select_face`, `visible`, `options`, `workspace`, `open`, `panel`) plus optional `project`, `partSlug`, `view`, `path`, `panel`, `state`, `part` (a mesh name or id), `face`, `visible`, `options`, and `workspace` fields with per-action descriptions. The description states the workbench-inspection purpose, the part layout (`default` is the workspace root, others live in `parts/<slug>/`), the `partSlug` rule, and the `project` selection rule.

#### Token effect

Fixed schema cost on every request where the tool is visible; the description and schema are stable for a given origin.

#### KV Cache effect

Prefix-stable while the definition and visibility are unchanged. Plugin lifecycle or scoped restrictions may invalidate reuse from this schema.

### Tool-call history and result

#### What the model sees

Each call renders one text result headed `CAD workbench "<name>" (id <id>), part "<part name>" (<slug>)`. `state` returns the tab, model subject and load status, mesh totals with a 200-row listing cap, selection, display options, and camera; command actions return `… applied.` plus the same state block when the service reports one; `snapshot` returns the absolute PNG path, dimensions, byte count, and an instruction to open it with the `Read` tool. Failures render as `Error: cad_workbench: …` with correction guidance (open the workbench tab, pass `project`, use a part id).

#### Token effect

Results are bounded: at most 200 part rows plus fixed fields per call, and snapshot results are a few lines. Arguments stay in history until compaction like any tool call.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the tool is a poor fit. They are current package constraints, not a task backlog.

- **A live workbench page is required** — state lives only in the browser viewport; with no connected page every action fails with instructions to ask the user to open the CAD workbench tab. State is memory-only on the service and is lost on service restart until the page reports again.
- **Viewport commands** — `cad_workbench` controls the view. Use `cad_part` to edit geometry or run builds.
- **Part resolution is exact** — ids or exact names only; substring or fuzzy matching is deliberately absent so ambiguous CAD names fail loudly instead of picking wrong.
- **Single command in flight per call** — each invocation issues its requests sequentially and the tool declares no concurrency safety, so overlapping `cad_workbench` calls are not parallelized by the executor.
- **Viewport snapshots** — `cad_workbench` returns a snapshot path for `read_image`. Use `cad_part` for inline references and STEP views.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open questions and directions that are not decided. It is explicitly non-authoritative — shipped behavior, limits, and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

#### Future: richer workbench actions

The command whitelist mirrors the CAStudio viewport bridge exactly. New bridge actions (measurements, review locations, section presets) would extend `Action`, `ACTION_FIELDS`, and `buildCommand` without changing the output contract.

</details>
