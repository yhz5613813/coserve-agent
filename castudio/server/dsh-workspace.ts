import { Plugins } from './plugins.js';
import type { Express } from 'express';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, jsonRead } from './storage.js';

const resources = fileURLToPath(new URL('../resources/', import.meta.url));
const marker = '<!-- coserve-dsh-workspace -->';
const platformNoteMarker = '<!-- coserve-platform-note -->';
const agentsBlock = 'This is a CoServe AI CAD project. Before CAD, parametric editing, build or simulation tasks, read .coserve/skills/castudio/SKILL.md first, then the relevant bundled engineering skill (cadflow, structural-sim, thermal-sim, heatsink-optimization). A project may hold several parts: files of part <slug> live in parts/<slug>/, part default is the project root; the castudio skill explains how to address a part. Use the configured runtime and existing project services. DSH is the sole conversation and tool-execution harness.';
// The bundled upstream cadflow skill documents PyPI installs for Linux/macOS;
// they cannot run here. Windows parametric CAD instead uses the official
// cadflow wheel CAStudio ships — native cadflow_core backend + OCCT — already
// installed in the parametric environment. Keep upstream files untouched and
// annotate only the per-project copy, right after its frontmatter.
const cadflowPlatformNote = `\n${platformNoteMarker}\n> **Platform note (CoServe AI):** This skill's PyPI install steps target upstream CadFlow on Linux/macOS and do not apply on Windows. CAStudio ships an official \`cadflow\` wheel — the native \`cadflow_core\` C++ backend plus OCCT 7.9.3 — already installed in the parametric environment, so you never install it yourself. For notebook projects write CadFlow Python through the parametric cell API described in the \`castudio\` skill: native \`cad.Model()\` features and the recorded-graph \`make_*_r*\` operators are both available inside cells.\n`;

/**
 * Moves the skills an earlier build prepared in `.claude/skills` to `.coserve/skills`, the project skill root DSH
 * reads. A link there (made by an earlier engine) is not a folder to move.
 */
async function moveLegacySkills(workspacePath: string, skillRoot: string): Promise<void> {
  const legacy = path.join(workspacePath, '.claude', 'skills');
  let found;
  try { found = await fs.lstat(legacy); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return; }
  if (!found.isDirectory()) return;
  await fs.mkdir(skillRoot, { recursive: true });
  for (const name of await fs.readdir(legacy)) {
    const destination = path.join(skillRoot, name);
    if (await fs.access(destination).then(() => true, () => false)) throw new Error(`项目技能 ${name} 同时存在于 .claude/skills 和 .coserve/skills，请合并后重试`);
    await fs.rename(path.join(legacy, name), destination);
  }
  await fs.rmdir(legacy);
}

/** Prepare CAD project instructions (`CLAUDE.md`, which DSH reads beside `AGENTS.md`) and skills (`.coserve/skills`, DSH's project skill root) for the project workspace. */
export async function prepareDshWorkspace(store: Store, id: string, plugins = new Plugins(store.root)) {
  const project = await store.project(id);
  const workspacePath = store.workspace(id);
  const skillRoot = path.join(workspacePath, '.coserve', 'skills');
  await moveLegacySkills(workspacePath, skillRoot);
  await fs.mkdir(skillRoot, { recursive: true });
  for (const name of ['cadflow', 'thermal-sim', 'structural-sim', 'heatsink-optimization']) {
    const destination = path.join(skillRoot, name);
    try { await fs.access(destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await fs.cp(path.join(resources, name), destination, { recursive: true, filter: source => !source.split(path.sep).some(part => ['__pycache__', 'data', '.venv'].includes(part)) });
    }
  }
  await fs.copyFile(path.join(resources, 'structural-sim', 'SKILL.md'), path.join(skillRoot, 'structural-sim', 'SKILL.md'));
  // The upstream cadflow skill's PyPI install cannot run on Windows; annotate
  // only the project copy (resources stay untouched), marker-guarded so repeat
  // prepares and already-copied projects get exactly one note.
  const cadflowSkill = path.join(skillRoot, 'cadflow', 'SKILL.md');
  let cadflowText: string | undefined;
  try { cadflowText = await fs.readFile(cadflowSkill, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (cadflowText !== undefined && !cadflowText.includes(platformNoteMarker)) {
    const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(cadflowText);
    const at = frontmatter === null ? 0 : frontmatter[0].length;
    await fs.writeFile(cadflowSkill, `${cadflowText.slice(0, at)}${cadflowPlatformNote}${cadflowText.slice(at)}`);
  }
  const runtime = await jsonRead<{ executable?: string }>(path.join(store.root, 'runtime.json'), {});
  const thermal = await jsonRead<{ executable?: string }>(path.join(store.root, 'thermal-runtime.json'), {});
  const parametric = await jsonRead<{ python?: string }>(path.join(store.root, 'parametric-runtime.json'), {});
  const service = `http://127.0.0.1:${Number(process.env.STUDIO_PORT || 4317)}`;
  const api = `${service}/api/projects/${id}`;
  const skill = `---
name: castudio
description: Use the integrated CAD project, parametric editor, model files, build and simulation services when designing, editing or inspecting engineering models.
---

# CAD workspace

**Decision rule:** for any request to change, inspect or explain geometry, colour, parameters or model appearance, read this skill first and follow it — never guess service endpoints and never take screenshots of the desktop.

This directory is the current CAD project's source of truth. In a scoped CAD session use cad_part for changes and inspections. The HTTP examples below are for direct API clients. Never use shell commands to bypass the selected target or call /prompt.

## Scoped cad_part actions

- For a new model with no write target, use cad_part action=create with a short name. The tool asks the user before creating a separate part. Continue only with the returned target. Respect rejection, explicit read-only requests and review-only turns. Never treat an unpublished reference as a write target or a published model.

- For a local change, read selection.regionContext from the quoted selection or cad_workbench state. Check part, file, revision and geometry. Groups are matched by surviving face bounds. Mesh and face indices belong to this preview only. Use centerMm, axis and estimated radiusMm to locate the instance. Never copy preview indices into inspection checks. Missing source means geometry only. Read features and the saved source to resolve ambiguous ownership. Inputs are candidates, not proof of what drives the dimension.
- For an isolated feature, use cad_part build with exact expectedSource and parameterEdit (JSON string containing revision, feature line, name, from, to) instead of candidate. For notebooks edit the driving cell and run_cells. Distinguish radius from diameter. Check alsoUsedBy, loops and dependencies. For a single instance of an array or a shared input, isolate the instance in a candidate or cell instead of changing the common parameter. Inspect the rebuilt target and unchanged neighbours before publishing. Do not apply a stale, truncated or ambiguous selection blindly.

- Use files to inspect the selected part. For build, pass the complete Python candidate. Keep the published entry or the only existing root Python file (for example PLATE.py), read it and pass its exact saved text as expectedSource. With multiple entries ask the user which source to use. With no entry, pass a simple root source filename such as design.py and omit expectedSource. Never write a candidate directly into the workspace.
- Poll status with run. Inspect the STEP with inspect (run and stepPath), then poll inspection with the inspection id in run. Use publish with the build run. With multiple STEP files pass primaryModel as the exact relative artifact path from status. If external files conflict, stop and ask the user to review them in the workbench. Never supply confirmFiles. Resolve drafts in the reported windows first.
- For notebooks check parametric, then template (blank, cylinder or plate) only if missing, then start and cells. Use edit_cell with cell id and candidate code, or insert_cell with candidate, optional name and after (default end). Edits and inserts save without executing. Batch the edits, then use run_cells once and check errors. On a missing cell refresh cells once and use its current id. Never loop on an unchanged failure or insert diagnostic cells to probe the service. Use publish_parametric only when the editor worker is stopped and edits have been saved. If parametric reports running, the panel must confirm the saved state. Ask the user to publish in the panel. Never fabricate editor confirmation or stop the worker to bypass it.
- For simulations pass a part-relative source and encode settings as a JSON object string in payload. Use thermal_schema, thermal_inspect with units, thermal_inspection and thermal_surface with the inspection id in run. Use thermal_resolve with selection and surfaceHash, thermal_validate with config, then thermal_start with units, config, expectedHash, inspectionId and surfaceHash. For solid_static use structural_inspect then structural_start with a case object inside payload. List with thermal or structural, poll thermal_status or structural_status with run, and use thermal_cancel or structural_cancel to cancel. Publish successful thermal results with thermal_publish.
- Read assembly before save_assembly. Pass its etag and the complete version 1 assembly document as the JSON string payload. Never redirect the write to a component part.

Without drawings, recover constraints from the request and existing geometry. Ask only for missing design decisions. With drawings, use the configured local or approved intranet main model only. Trace outlines, centre lines, leaders and section arrows across views. Record page, original region, projection direction, datum and conflicting interpretations before modelling. Never scale a screenshot. Check alignment along each constrained axis, sample both end profiles and seams, and compare mating hole axes on the exported STEP. No tolerance means report deviation only.

Service origin: the environment variable \`COSERVE_CASTUDIO_URL\` (PowerShell \`$env:COSERVE_CASTUDIO_URL\`, bash \`$COSERVE_CASTUDIO_URL\`). Its port changes when the app restarts, so build every URL from it. The URLs in this file use its value when the file was written (${service}) only as an example.
Project API: <service origin>/api/projects/${id} (currently ${api})
Parametric CAD Python: ${parametric.python || 'not configured; check GET /api/parametric/runtime'}
Plain-build Python: ${runtime.executable || 'not configured; inspect GET /api/runtime'}
Thermal Python: ${thermal.executable || 'not configured; inspect GET /api/thermal/runtime'}

## Thermal analysis with live results

To show live temperatures in the right workbench, submit the published project STEP/STL through \`POST ${api}/thermal\` with \`{source,units,config,expectedHash}\`. Read the thermal-sim schema and inspect the actual thermal surface before choosing the case. DSH does not hold the legacy Pi editing lock: poll \`GET ${api}/thermal/<run-id>\` until succeeded, failed, cancelled or interrupted, then inspect the actual result and errors. Starting a job is not completion. Do not edit geometry during calculation. Switch the workbench to the thermal workspace using cad_workbench if a view is connected; an absent viewport does not prevent calculation. The right panel follows real saved temperature frames and curves. Standalone CLI jobs are useful for inspecting geometry and schema; the workbench tracks jobs submitted through its thermal API.
The thermal workbench also has a visual case editor. Preserve its separate case.editor metadata and advanced physics fields when editing saved cases. Read \`GET /api/thermal/schema\`, prepare \`POST ${api}/thermal/inspections\`, then use the returned thermal surface and selection resolver instead of CAD viewport face numbers. Rectangle patches use SI local axes/dimensions and bind source SHA plus thermal surface hash; pass inspectionId and surfaceHash when reusing these selections. Reconfirm selections after geometry changes. Material presets and trial values are examples requiring physical confirmation.

## Simulation-driven heatsink optimization

For autonomous heatsink redesign, read \`.coserve/skills/heatsink-optimization/SKILL.md\` and use the scoped cad_part actions below. The task service freezes physics, checks geometry, rebinds selections and controls GPU solves. Its design children receive the packaged skill automatically.

## Complete design → simulation → redesign → delivery

Use this continuation when the user asks for the complete loop or autonomous feedback-driven redesign and final export. A request for only CAD or a single simulation does not authorize optimization. First finish the Gmsh build, publication and baseline thermal workflow below, using the user's physical conditions (or clearly identified illustrative assumptions already accepted). Do not choose a sequence of candidate dimensions on the user's behalf; the optimization controller and design children own those iterations.

1. Check optimization_driver and optimization_list. Reuse the active task for the same baseline. If the driver is unavailable, report that the desktop host must be running.
2. Call optimization_start with run set to the successful thermal baselineRunId. Omit payload for the default policy. Only when the user specifies constraints, encode the policy fields directly as a JSON object string in payload. Keep the returned task id and sourceProjectId in the conversation.
3. Poll optimization_status with the task id in run at bounded intervals. Terminal phases are completed, no_improvement, cancelled, failed, interrupted and unverified. The task continues after a view closes. Use optimization_cancel only on a stop request and optimization_resume only when continuation is requested.
4. After the task is terminal and children have stopped, use optimization_deliveries with the task id in run to recover previous exports. Use optimization_delivery with the same run to create a delivery. If children are still stopping, wait before retrying. Report other errors. After a timeout check existing deliveries before starting another export.
5. Give the user the ZIP and report links for the selected part at \`${service}/api/projects/<selected-part-id>/optimizations/<task>/deliveries/<delivery>/file\` and the same delivery path ending in \`/view/reports/overview.html\` instead of \`/file\`. Include archive.sha256. Inspect selected.kind. Only verified_candidate is a verified redesign. For baseline retain the original recommendation and explain the verification outcome. Never claim a failed or interrupted loop produced a validated improvement.

Report separately: whether CAD construction and GPU solves completed; whether feedback produced valid alternative designs; whether paired fine-mesh verification confirmed cooling; and where the complete design/report package can be downloaded. Editable design means Gmsh Python source plus STEP, not a proprietary CAD feature tree or production tolerance drawings. Actual manufacturing and airflow claims need their own evidence. The existing “将结果加入设计对话” action remains an unsent draft and must not be described as automatic execution.

## Smooth visible surfaces and reflection quality

For new styled surfaces, smooth highlights, zebra quality or G2 continuity, use the native CadFlow script path below in preference to the default notebook. Keep dimensioned constant-radius fillets, sharp edges and mating faces as specified: a G2 setback is not a constant radius. Preserve existing notebooks and their materials. Do not substitute a native shape for a recorded graph body.

1. Use the configured CAD Python to check for \`cad.Model.smooth_fillet\` and \`cad.Model.blend_surface\`; version 0.2.0 alone cannot distinguish the old kernel. Report missing capabilities instead of silently substituting G1.
2. In a project Python file use \`import cadflow as cad\` and \`with cad.Model() as model:\`. Select the required edges on the current shape. For styled rounds use \`model.smooth_fillet(shape, setback, edges, continuity="G2")\` (omit edges only to round every edge). Between two supports use \`model.blend_surface(face_a, edge_a, face_b, edge_b, continuity="G2")\`. Do not round intentional creases or change dimensions to hide a failed blend.
3. Check the intended seams in \`shape.continuity()["edges"]\` or \`blend.continuity_with(support)["edges"]\` on both sides. Require nonempty measurements, G2 on the targeted boundaries and no errors in \`shape.surface_quality()["issues"]\`. Inspect zebra lines for kinks or waviness with \`cad.surface_analysis.render_png(shape.curvature_mesh(0.01), "zebra.png", mode="zebra")\` after importing the submodule. Stripes themselves are expected.
4. Export the validated shape with \`shape.export_step("model.step")\`, reopen with \`model.import_step("model.step")\` and check validity, dimensions and target seams again. Fail the build on an unmet continuity requirement. Use the build and publish endpoints below with \`engine:"cadflow"\` and the saved source text as \`expectedSource\`. Report what was measured and any unsupported transitions. Mesh preview quality alone does not prove continuity.

## Automatic new solid design through Gmsh/OpenCASCADE

Use the explicit Gmsh build engine below for edits to an existing Gmsh Python source, when the user explicitly asks for Gmsh, or for the complete design → simulation → redesign loop above (its optimizer only redesigns Gmsh builds); other new geometry goes to a parametric notebook (next section). This path uses the installed Gmsh/OpenCASCADE geometry library from Thermal Python and supports automatic publication. It does not require the CadFlow notebook. Keep an existing CadFlow notebook on its own parametric path unless the user explicitly requests conversion. Do not change Windows application control or install substitute DLLs. State which geometry engine was used. If the requested geometry is unsupported, report that limitation rather than replacing it with a simpler shape.

1. Prepare a Python candidate for the selected part using \`import gmsh\`, \`gmsh.initialize(interruptible=False)\`, \`gmsh.model.occ\` solid operations, \`synchronize()\`, and \`finalize()\` in a finally block. Use millimetres consistently for CAD; thermal dimensions use metres. Create real geometry from the requested dimensions, including holes and other features. Keep this design source self-contained so the thermal optimizer can redesign it: import only \`gmsh\`, \`math\`, \`json\`, \`pathlib\`, \`numpy\`, \`itertools\` and \`collections\`, never read files or command-line input, and put HTTP submission and STEP re-verification in separate scripts. Export a STEP with \`gmsh.write('model.step')\` only after \`gmsh.model.occ.synchronize()\`; without it gmsh writes a STEP with no geometry, and the build fails. STEP itself is supported by the viewer.
2. Validate the actual solid count, bounding box and volume using \`getEntities(3)\`, \`getBoundingBox\`, and \`occ.getMass\`. Clear and reopen the exported STEP using \`occ.importShapes\` and recheck the measurements. Save \`geometry-check.json\` with engine, units, dimensions, measured values and checks; fail the build if they disagree. No placeholder geometry or results.
3. Submit \`POST ${api}/builds\` with \`{source:'design.py',candidate:<complete code>,expectedSource:<exact saved text or null for a new entry>,engine: 'gmsh'}\`. If a parameter sidecar exists, obtain its hash from \`GET ${api}/parameters?source=design.py\` and pass expectedParameters. This freezes the sources and uses the configured Thermal Python; the default omitted engine still uses the plain CAD interpreter.
4. Poll \`GET ${api}/builds/<id>\` to a terminal state and inspect log/artifacts. After success, \`POST ${api}/builds/<id>/publish\` with primaryModel when multiple STEP artifacts exist. This verifies the artifact hashes and returns \`{path:'builds/<id>'}\`. The thermal source is that returned path plus the exported STEP filename. Do not use the source workspace's stale or unpublished STEP. External overwrite conflicts require user review; the notebook's separate editor-publish guard remains intact.
5. Read the thermal-sim skill and \`GET ${service}/api/thermal/schema\`; inspect \`POST ${api}/thermal/inspections\` with \`{source,units:'mm'}\`, poll its GET route to succeeded, and read its \`/surface\`. Use the actual thermal selectors, not CAD preview face IDs. Read schema/reference files before choosing fields. Save \`PUT ${api}/thermal/case\` with the source, units and config; POST \`/thermal\` with the same fields plus inspectionId and surfaceHash from the inspection. The server validates and freezes the actual geometry hash. Device is configured by the host; after success verify \`result.backend.device\` is cuda if GPU was requested.
6. Poll thermal_status with the run id until completion. Read result, sourceHash, warnings and report files. Explain geometry checks, solver/device, frame count and temperature extrema from the saved result. Preserve prior runs. Never report scheduling as completion. Ask for missing physical conditions when they alter the problem.

On Windows the shell tool runs PowerShell (no \`&&\` in Windows PowerShell 5.1, and \`curl\` is an alias of Invoke-WebRequest, so use Invoke-RestMethod or curl.exe). Use a saved Python script and the absolute Thermal Python executable for JSON HTTP requests (httpx with trust_env=False), rather than shell-dependent heredocs, quoting or a guessed system Python. Do not read or print credentials. Inspect installed gmsh function help for uncertain geometry operations.

## CadFlow notebook geometry, colour and parameter edits — parametric code API

Changes to a CadFlow notebook part's geometry, dimensions, colour or material go through the project's parametric editor, which executes cadflow notebook cells.

For a new part needing named adjustable dimensions or automated publication, use cad_part build with a plain Python source and slider comments. Use the notebook workflow for an existing notebook or when the user requests notebook editing or conversion. Never switch an existing notebook to plain build to bypass publication confirmation. Without a program, install \`{"template":"blank"}\`, or \`cylinder\` / \`plate\` when the part is that shape. Put the main dimensions in a params cell as named UPPER_CASE parameters with \`# ui: slider(min, max, step=, unit="mm", label="长度")\` comments, like the existing params cell. The same comments on literals under \`# ---- params: <name> ----\` in a plain Python source show as sliders too. State each design rule there as \`# constraint: <quantity>不小于 <n> 倍<label>\` or \`… 不超过 <n> mm\`: the workbench lists it, works out its limit and marks it unmeasured until a geometry check measures it.
In \`blank\`, rewrite the geometry cell but keep the final solid (one connected solid) in the variable \`body\` and the product's \`part_id\` \`"castudio-part"\`; publishing exports \`body\` as STEP, for thermal or solid structural simulation.

Work in this order:

1. \`GET ${service}/api/parametric/runtime\` — when \`configured\` is \`false\` the optional parametric CAD environment is not installed: tell the user and give them the install command under "Installing the CAD environment" below; do not substitute another engine.
2. \`GET ${api}/parametric\` — reports whether the parametric notebook exists (\`exists\`) and whether its worker is running (\`running\`, \`url\`).
3. \`POST ${api}/parametric/template\` — only when \`exists\` is \`false\`; installs a parametric template, body \`{"template":"blank"}\` (parameters plus a box \`body\` to rewrite, STEP only), \`{"template":"cylinder"}\` (the default when the body is omitted; stiffened cylinder) or \`{"template":"plate"}\` (rectangular plate with holes, STEP only) (201; 409 when it already exists).
4. \`POST ${api}/parametric/start\` — starts the cadflow editor worker; the first start can take a minute.
5. \`GET ${api}/parametric/agent/cells\` — lists cells with id, name and status; read the current code before editing.
6. \`POST ${api}/parametric/agent/cells/edit\` replaces a cell's code, \`/cells/insert\` adds one, and \`/cells/run\` executes; every response returns the refreshed cell list. A cell reporting \`status\` \`exception\` with \`errors\` failed — fix the code and re-run.
7. While the editor is open, \`POST ${api}/parametric/publish\` needs the modelling panel's editor payload and answers 409 to a bare API call — publishing is a user action in the parametric panel; tell the user when an edit is ready to publish.

Cell code rules (verified against the running editor):

- Cells take code-mode bodies: plain statements with no \`@app.cell\` decorator and no \`def\`. A trailing \`return (name,)\` marks the cell's outputs for downstream cells.
- Cells run inside a shared recorded graph session, so build graph-owned values with the operator forms: \`cad.make_part_rpart(part_id=..., body=...)\`, \`cad.make_material_rmaterial('id', name=..., color=(r,g,b))\` with colour components in 0..1, and \`cad.assign_material_rpart(part, material)\`. A raw \`cad.Part(...)\` constructor is not graph-owned — convert it to \`cad.make_part_rpart(...)\` (keep the same \`part_id\`) before attaching a material.
- The environment also ships the native CadFlow backend, so \`cad.Model()\` and the other native APIs documented in the bundled \`cadflow\` skill work inside cells. For the product's returned parts/materials keep using the recorded operator forms above — native \`Model\` shapes are not graph-owned and cannot carry scene materials.
- The cylinder template already imports \`cadflow as cad\`; reuse the existing cell variable names (\`tagged\`, \`cylinder\`, ...) and keep the product's \`part_id\` (\`"castudio-stiffened-cylinder"\`).

Example — make the part bright blue by editing the last cell that builds \`cylinder\` (replace \`cad.Part(\` with \`cad.make_part_rpart(\` first so the part is graph-owned):

~~~python
cylinder = cad.make_part_rpart(part_id="castudio-stiffened-cylinder", body=tagged)
blue_paint = cad.make_material_rmaterial('paint-blue', name='蓝色涂层', color=(0.0, 0.0, 1.0))
cylinder = cad.assign_material_rpart(cylinder, blue_paint)
return (cylinder,)
~~~

A viewport showing demonstration geometry is a UI sample, not project source: there is nothing to edit until a parametric project exists (steps 2–4 above).

### Installing the CAD environment

${parametric.python ? `The CAD environment is already installed (Parametric CAD Python above). Never reinstall it or run \`setup-cad-env.mjs\`; the machine may have no network access.` : `Parametric editing needs an optional Python environment of about 1.1 GB; install it only when the user asks. It needs network access to PyPI. Run the bundled \`setup-cad-env.mjs\` script: in a packaged install, launch \`"<CoServe AI install dir>\\resources\\castudio\\scripts\\setup-cad-env.mjs"\` with \`ELECTRON_RUN_AS_NODE=1\` through \`"CoServe AI.exe"\`; from a source checkout, run \`node scripts/setup-cad-env.mjs\` at the cadflow-studio root. The script creates the environment, installs the pinned dependencies and writes \`parametric-runtime.json\` itself; check \`GET /api/parametric/runtime\` afterwards for \`configured:true\`.`}

## Inspecting and operating the workbench — view only

The \`cad_workbench\` tool inspects and operates the live 3D workbench the user has open: read state, select parts or faces, move the camera, toggle visibility and display options, switch between the model, parameter program and analyses, open a model file or switch part, expand or collapse a workbench panel, and save viewport snapshots as PNG files. It changes the view only — geometry, colour, material and parameter edits go through the parametric code API above, never through the workbench tool. Agents without the tool can call the same operations over \`GET/POST ${api}/viewport/state|command\` (actions: fit, select, select_face, visible, options, workspace, snapshot, open, panel); snapshot PNGs land in the project's \`artifacts/viewport/\`; open one with the \`read_image\` tool to see it. \`connected:false\` means no workbench tab is open — ask the user to open the CAD workbench.

### Parts

One CAD project holds one or more parts. Part \`default\` is the project workspace root and holds all files of a project without parts; every other part <slug> lives in \`parts/<slug>/\` under the workspace root. Read the "Project / Part" line of the CAStudio context to learn which part the viewer shows; \`state.model.path\` and every file path you read, write or open are relative to that part's folder, so work on part <slug> inside \`parts/<slug>/\`. Pass \`partSlug\` on every \`cad_workbench\` call (or \`part\` in the HTTP command body) so the command only runs while the viewer shows that part; the service answers 409 when it shows another one. Use the \`open\` action with \`path\` (relative to the part's folder) to show a model file, adding \`partSlug\` to switch to another part first. Use the \`panel\` action with \`panel\` (\`viewer\`, \`editor\`, \`files\` or \`properties\`) and \`state\` (\`expand\` or \`collapse\`) to expand or collapse a workbench panel. The tool's \`part\` argument is a mesh name or id inside the viewport, never a CAD part.

- \`PATCH ${api}/parts/<slug>\` with \`{"name":"..."}\` renames a part's display name only (1–60 characters, unique; the folder and slug stay); the default part cannot be renamed.
- \`DELETE ${api}/parts/<slug>\` moves a part's folder and record to \`.trash/\` in the projects folder (409 while an agent run is active, 400 for \`default\`); call it only when the user explicitly asks to delete a part.
- \`GET ${api}/parts\` also reports per-part status: \`updatedAt\`, \`published\` (parametric publication or STEP present), \`structural\` / \`thermal\` (\`succeeded\` | \`failed\` | \`running\` of the latest run, absent when none).
- Read another part's file with \`GET ${api}/parts/<slug>/file?path=<path relative to that part>\` (\`default\` = workspace root). This is read-only: write only inside the current part's folder.
- An assembly is \`assembly.json\` at a part's folder root: \`{"version":1,"components":[{"id":"base","part":"<slug>","path":"<STEP/GLB/STL path in that part>","name":"底座","position":[x,y,z],"rotation":[rx,ry,rz],"visible":true}]}\` (mm; degrees applied X, Y, Z; \`name\`/\`visible\` optional). \`GET ${api}/assembly\` (part default) or \`${api}--<slug>/assembly\` (part <slug>) returns it with each component's file URL and a \`missing\` reason for unreadable references; \`PUT\` the same URL with \`{"etag":"<etag from GET>","assembly":{...}}\` replaces it (409 when stale or busy). Opening \`assembly.json\` in the viewer shows all components.

A user message can begin with \`<cad-part>{"projectId","part","name","folder"}</cad-part>\`: the part the message is about (\`folder\` is relative to the workspace root); work in that folder and pass \`part\` as \`partSlug\`. A message can also carry viewport selections as \`<cad-selection>{"projectId","part","label","selection":{"meshId","name","file","isDemo","triangle"?,"cadFace":{"id","index"?}?}}</cad-selection>\`; \`selection.file\` is relative to the part named by \`part\`.

Viewport selections inserted in the conversation are preview context. Only cadFace explicitly identifies an imported STEP face; a triangle index is a mesh index, not BREP topology. A selection marked isDemo is a UI sample. cadFace.hint may identify a region and candidate source/line. Its radiusMm, diameterMm, centerMm and axis are estimates from tessellation. Verify the current source and geometry before editing. For a local change trace the selected operation to its driving parameter, check shared uses and confirm the rebuilt geometry.

## Other project services

- Plain builds with omitted engine use the Python configured at \`GET /api/runtime\`; explicit \`engine: 'gmsh'\` uses the absolute executable from \`GET /api/thermal/runtime\`. Both use the same source snapshots, artifact verification and publish API.
- Structural simulation: read \`.coserve/skills/structural-sim/SKILL.md\` and inspect \`GET ${api}/structural\`. Inspect the STEP faces before submitting a solid_static case.
- Thermal simulation: read \`.coserve/skills/thermal-sim/SKILL.md\`; its runtime is configured at \`GET /api/thermal/runtime\`.
- Model files, build history, measurements and reviews use the project API under \`${api}\`.

The bundled \`cadflow\` skill documents the CadFlow Python modelling API. The parametric editor runs the official CadFlow engine — the native \`cadflow_core\` C++ backend with OCCT 7.9.3 on Windows — so cells can use native \`cad.Model()\` features as well as the recorded-graph \`make_*_r*\` operators for parts and materials. CadFlow notebook edits use the parametric code API above; publication with an open editor remains a user action in the modelling panel. This restriction does not apply to the explicit Gmsh plain-build workflow.

Keep generated files in this project. Export STEP plus GLB or STL for preview. Never report a model or solver result before checking the actual files and output.

Hand the user the files they asked for with the \`present\` tool once they exist in the project (a report PDF, an exported model, an image, a ZIP): it shows a card that opens in the Sidebar. A path or a URL in the reply is not delivery. Download a report or archive from a service URL into the project first, then present the saved file.
`;
  await fs.mkdir(path.join(skillRoot, 'castudio'), { recursive: true });
  await fs.writeFile(path.join(skillRoot, 'castudio', 'SKILL.md'), skill);
  const instructions = path.join(workspacePath, 'CLAUDE.md');
  let existing = '';
  try { existing = await fs.readFile(instructions, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const at = existing.indexOf(marker);
  if (at === -1) {
    await fs.writeFile(instructions, `${existing.trimEnd()}\n\n${marker}\n${agentsBlock}\n`);
  } else {
    // Refresh only the marker's own block (marker line plus its single text
    // line) so projects prepared before the current wording pick it up;
    // user content after the block is preserved.
    const markerBreak = existing.indexOf('\n', at);
    const blockEnd = markerBreak === -1 ? existing.length : existing.indexOf('\n', markerBreak + 1);
    const tail = blockEnd === -1 ? '' : existing.slice(blockEnd);
    const updated = `${existing.slice(0, at)}${marker}\n${agentsBlock}${tail}`;
    if (updated !== existing) await fs.writeFile(instructions, updated);
  }
  await plugins.syncWorkspace(workspacePath);
  return { ...project, workspacePath };
}

/** Re-prepares every project whose workspace already has the castudio skill, in either skills folder, so its example service URL names the current port. Returns the ids refreshed. */
export async function refreshDshGuides(store: Store, plugins = new Plugins(store.root)): Promise<string[]> {
  const refreshed: string[] = [];
  for (const project of await store.records()) {
    const workspace = store.workspace(project.id);
    const guides = ['.coserve', '.claude'].map(folder => path.join(workspace, folder, 'skills', 'castudio', 'SKILL.md'));
    if (!(await Promise.all(guides.map(guide => fs.access(guide).then(() => true, () => false)))).some(Boolean)) continue;
    await prepareDshWorkspace(store, project.id, plugins); refreshed.push(project.id);
  }
  return refreshed;
}

/** Loopback-only routes used by the native DSH CAD tab; these never start Pi. */
export function dshWorkspaceRoutes(app: Express, store: Store, plugins: Plugins): void {
  app.get('/api/dsh/projects', async (_req, res) => res.json((await store.projects()).map(project => ({ ...project, workspacePath: store.workspace(project.id) }))));
  app.post('/api/dsh/projects/:id/prepare', async (req, res) => res.json(await prepareDshWorkspace(store, String(req.params.id), plugins)));
}
