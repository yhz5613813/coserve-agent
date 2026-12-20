import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../server/storage.js';
import { prepareDshWorkspace, refreshDshGuides } from '../server/dsh-workspace.js';
import { createApp } from '../server/app.js';
import type { AddressInfo } from 'node:net';

test('desktop plugin routes update discoverable project skills and their reference files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-plugin-'));
  const { app, store, plugins } = await createApp(root);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const api = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  try {
    const id = 'example-cad', project = await store.createProject('Desk');
    const directory = path.join(plugins.root, id);
    const source = '---\nname: sample-cad\ndescription: Read reference.txt.\n---\nSample instructions.';
    await fs.mkdir(path.join(directory, 'skills/sample'), { recursive: true });
    await fs.writeFile(path.join(directory, 'skills/sample/SKILL.md'), source);
    await fs.writeFile(path.join(directory, 'skills/sample/reference.txt'), 'fixture');
    await fs.writeFile(path.join(directory, 'plugin.json'), JSON.stringify({ id, enabled: true, revision: 'fixture', skills: [{ path: 'skills/sample', name: 'sample-cad', description: 'Read reference.txt.' }] }));
    assert.equal((await fetch(api + '/dsh/projects/' + project.id + '/prepare', { method: 'POST' })).status, 200);
    const skillRoot = path.join(store.workspace(project.id), '.coserve/skills');
    const installed = async () => (await fs.readdir(skillRoot)).filter(name => name.startsWith('castudio-plugin-'));
    const [skill] = await installed();
    assert.equal(await fs.readFile(path.join(skillRoot, skill, 'SKILL.md'), 'utf8'), source);
    assert.equal(await fs.readFile(path.join(skillRoot, skill, 'reference.txt'), 'utf8'), 'fixture');
    for (const enabled of [false, true]) {
      assert.equal((await fetch(api + '/plugins/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) })).status, 200);
      assert.deepEqual(await installed(), enabled ? [skill] : []);
    }
    assert.equal((await fetch(api + '/plugins/' + id, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await installed(), []);
    await fs.access(path.join(skillRoot, 'cadflow/SKILL.md'));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
});

const resources = fileURLToPath(new URL('../resources/', import.meta.url));

test('the guide points at COSERVE_CASTUDIO_URL and startup refresh rewrites the example port of prepared projects only', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-dsh-port-'));
  const previous = process.env.STUDIO_PORT;
  try {
    const store = new Store(root); await store.init();
    const prepared = await store.createProject('Prepared'), untouched = await store.createProject('Untouched');
    process.env.STUDIO_PORT = '41111';
    await prepareDshWorkspace(store, prepared.id);
    const guide = path.join(store.workspace(prepared.id), '.coserve/skills/castudio/SKILL.md');
    assert.match(await fs.readFile(guide, 'utf8'), /\$env:COSERVE_CASTUDIO_URL[\s\S]*\$COSERVE_CASTUDIO_URL[\s\S]*127\.0\.0\.1:41111/);
    process.env.STUDIO_PORT = '42222';
    assert.deepEqual(await refreshDshGuides(store), [prepared.id]);
    const text = await fs.readFile(guide, 'utf8');
    assert.match(text, /127\.0\.0\.1:42222/); assert.doesNotMatch(text, /41111/);
    await assert.rejects(fs.access(path.join(store.workspace(untouched.id), '.coserve')));
  } finally {
    if (previous === undefined) delete process.env.STUDIO_PORT; else process.env.STUDIO_PORT = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('DSH gets the real project, engineering skills and preserved local instructions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-dsh-'));
  try {
    const store = new Store(root); await store.init();
    const project = await store.createProject('Native CAD');
    const instructions = path.join(store.workspace(project.id), 'CLAUDE.md');
    await fs.writeFile(instructions, '# Project rules\nPreserve these instructions.\n');
    const prepared = await prepareDshWorkspace(store, project.id);
    assert.equal(prepared.workspacePath, store.workspace(project.id));
    const text = await fs.readFile(instructions, 'utf8');
    assert.match(text, /Preserve these instructions/);
    assert.match(text, /DSH is the sole conversation and tool-execution harness/);
    const workflow = await fs.readFile(path.join(prepared.workspacePath, '.coserve/skills/castudio/SKILL.md'), 'utf8');
    assert.match(workflow, /engine: 'gmsh'/);
    assert.match(workflow, /PLATE\.py.*expectedSource/);
    assert.match(workflow, /primaryModel.*Never supply confirmFiles/);
    assert.match(workflow, /insert_cell.*run_cells/);
    assert.match(workflow, /thermal_start.*structural_start/);
    assert.match(workflow, /save_assembly.*etag/);
    assert.match(workflow, /baselineRunId/);
    assert.match(workflow, /optimization_driver and optimization_list/);
    assert.match(workflow, /optimization_start.*baselineRunId/);
    assert.match(workflow, /optimization_status.*optimization_cancel.*optimization_resume/);
    assert.match(workflow, /optimization_deliveries.*optimization_delivery/);
    assert.match(workflow, /Batch the edits, then use run_cells once/)
    assert.match(workflow, /Use the notebook workflow for an existing notebook/)
    assert.match(workflow, /publish_parametric.*worker is stopped.*Never fabricate editor confirmation/);
    assert.doesNotMatch(workflow, /workflow-result\.json|workflow-delivery\.json/);
    assert.match(workflow, /deliveries/);
    assert.match(workflow, /archive.sha256/);
    assert.match(workflow, /selected.kind/);
    assert.match(workflow, /Hand the user the files they asked for with the `present` tool/);
    assert.match(workflow, /thermal` with/);
    assert.doesNotMatch(workflow, /finish the turn instead of polling/);
    for (const skill of ['castudio', 'cadflow', 'thermal-sim', 'structural-sim', 'heatsink-optimization'])
      assert.ok((await fs.stat(path.join(prepared.workspacePath, '.coserve', 'skills', skill, 'SKILL.md'))).isFile());
    const structural = await fs.readFile(path.join(prepared.workspacePath, '.coserve/skills/structural-sim/SKILL.md'), 'utf8');
    assert.match(structural, /solid_static/);
    assert.match(workflow, /\.coserve\/skills\/structural-sim\/SKILL\.md/);
    // Snapshots open with DSH's read_image tool, and the message markers the CAD panel writes are explained.
    assert.match(workflow, /open one with the `read_image` tool/);
    assert.match(workflow, /<cad-part>\{"projectId","part","name","folder"\}<\/cad-part>/);
    assert.match(workflow, /<cad-selection>\{"projectId","part","label","selection"/);
    assert.match(workflow, /On Windows the shell tool runs PowerShell/);
    assert.match(workflow, /model\.smooth_fillet\(shape, setback, edges, continuity="G2"\)/);
    assert.match(workflow, /model\.import_step\("model.step"\)/);
    assert.match(workflow, /constant-radius fillets/);
    await assert.rejects(fs.access(path.join(prepared.workspacePath, '.claude')));
    const cadflow = await fs.readFile(path.join(prepared.workspacePath, '.coserve/skills/cadflow/SKILL.md'), 'utf8');
    assert.match(cadflow, /<!-- coserve-platform-note -->/);
    assert.ok(cadflow.indexOf('<!-- coserve-platform-note -->') > cadflow.indexOf('---', 3));
    assert.match(cadflow, /parametric cell API/);
    assert.match(cadflow, /native `cadflow_core`/);
    assert.match(text, /castudio\/SKILL\.md first/);
    await prepareDshWorkspace(store, project.id);
    assert.equal(await fs.readFile(instructions, 'utf8'), text);
    const cadflowAgain = await fs.readFile(path.join(prepared.workspacePath, '.coserve/skills/cadflow/SKILL.md'), 'utf8');
    assert.equal(cadflowAgain.match(/<!-- coserve-platform-note -->/g)?.length, 1);
    await assert.rejects(prepareDshWorkspace(store, '../outside'));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('local customized copies of the packaged optimization skill are preserved', async () => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'castudio-dsh-skill-'));
  try {
    const store=new Store(root);await store.init();const project=await store.createProject('Custom skill');
    const prepared=await prepareDshWorkspace(store,project.id);
    const file=path.join(prepared.workspacePath,'.coserve/skills/heatsink-optimization/SKILL.md');
    const custom='---\nname: heatsink-optimization\ndescription: Local design guidance\n---\nCustom manufacturing notes.\n';
    await fs.writeFile(file,custom);await prepareDshWorkspace(store,project.id);
    assert.equal(await fs.readFile(file,'utf8'),custom);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('DSH refreshes a stale CLAUDE.md marker block and backfills the cadflow platform note', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-dsh-refresh-'));
  try {
    const store = new Store(root); await store.init();
    const project = await store.createProject('Legacy CAD');
    const workspacePath = store.workspace(project.id);
    const legacyRoot = path.join(workspacePath, '.claude', 'skills');
    const skillRoot = path.join(workspacePath, '.coserve', 'skills');
    // Simulate a project prepared before the platform note, the marker refresh and the `.coserve` folder existed.
    await fs.cp(path.join(resources, 'cadflow'), path.join(legacyRoot, 'cadflow'), { recursive: true });
    for (const name of ['thermal-sim', 'structural-sim'])
      await fs.cp(path.join(resources, name), path.join(legacyRoot, name), { recursive: true });
    await fs.mkdir(path.join(legacyRoot, 'my-skill'), { recursive: true });
    await fs.writeFile(path.join(legacyRoot, 'my-skill', 'SKILL.md'), 'mine');
    const instructions = path.join(workspacePath, 'CLAUDE.md');
    await fs.writeFile(instructions, `# Rules\n\n<!-- coserve-dsh-workspace -->\nThis is a CoServe AI CAD project. Before CAD, parametric editing, build or simulation tasks, read .claude/skills/castudio/SKILL.md and the relevant bundled engineering skill. Use the configured runtime and existing project services. DSH is the sole conversation and tool-execution harness.\n\nUser notes stay.\n`);
    await prepareDshWorkspace(store, project.id);
    const text = await fs.readFile(instructions, 'utf8');
    assert.match(text, /castudio\/SKILL\.md first, then the relevant bundled engineering skill/);
    assert.doesNotMatch(text, /SKILL\.md and the relevant bundled engineering skill/);
    assert.match(text, /User notes stay\./);
    const cadflow = await fs.readFile(path.join(skillRoot, 'cadflow', 'SKILL.md'), 'utf8');
    assert.equal(cadflow.match(/<!-- coserve-platform-note -->/g)?.length, 1);
    assert.ok(cadflow.indexOf('<!-- coserve-platform-note -->') < cadflow.indexOf('# CadFlow'));
    // The skills of the old folder, the project's own included, now live in `.coserve/skills`.
    assert.equal(await fs.readFile(path.join(skillRoot, 'my-skill', 'SKILL.md'), 'utf8'), 'mine');
    await assert.rejects(fs.access(legacyRoot));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a project whose skills are only in the old .claude/skills folder is refreshed and moved at startup', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-dsh-legacy-'));
  try {
    const store = new Store(root); await store.init();
    const project = await store.createProject('Old layout');
    const legacyGuide = path.join(store.workspace(project.id), '.claude', 'skills', 'castudio', 'SKILL.md');
    await fs.mkdir(path.dirname(legacyGuide), { recursive: true });
    await fs.writeFile(legacyGuide, 'old guide');
    assert.deepEqual(await refreshDshGuides(store), [project.id]);
    assert.match(await fs.readFile(path.join(store.workspace(project.id), '.coserve', 'skills', 'castudio', 'SKILL.md'), 'utf8'), /# CAD workspace/);
    await assert.rejects(fs.access(path.join(store.workspace(project.id), '.claude', 'skills')));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a skill in both the old and the new folder stops the preparation without losing either', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-dsh-conflict-'));
  try {
    const store = new Store(root); await store.init();
    const project = await store.createProject('Both folders');
    const workspacePath = store.workspace(project.id);
    for (const [folder, text] of [['.claude', 'old'], ['.coserve', 'new']]) {
      await fs.mkdir(path.join(workspacePath, folder, 'skills', 'same'), { recursive: true });
      await fs.writeFile(path.join(workspacePath, folder, 'skills', 'same', 'SKILL.md'), text);
    }
    await assert.rejects(prepareDshWorkspace(store, project.id), /项目技能 same 同时存在于 \.claude\/skills 和 \.coserve\/skills/);
    assert.equal(await fs.readFile(path.join(workspacePath, '.claude', 'skills', 'same', 'SKILL.md'), 'utf8'), 'old');
    assert.equal(await fs.readFile(path.join(workspacePath, '.coserve', 'skills', 'same', 'SKILL.md'), 'utf8'), 'new');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a .claude/skills link left by the engine is not an old folder to move', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-dsh-link-'));
  try {
    const store = new Store(root); await store.init();
    const project = await store.createProject('Linked');
    const workspacePath = store.workspace(project.id);
    await prepareDshWorkspace(store, project.id);
    await fs.mkdir(path.join(workspacePath, '.claude'), { recursive: true });
    await fs.symlink(path.join(workspacePath, '.coserve', 'skills'), path.join(workspacePath, '.claude', 'skills'), 'junction');
    await prepareDshWorkspace(store, project.id);
    assert.ok((await fs.lstat(path.join(workspacePath, '.claude', 'skills'))).isSymbolicLink());
    assert.ok((await fs.stat(path.join(workspacePath, '.coserve', 'skills', 'castudio', 'SKILL.md'))).isFile());
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
