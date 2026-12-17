---
description: "User skill folder management for web clients: the skillManager Remote lists, installs from a folder or ZIP upload, and removes skills under <coserveHome>/skills."
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-manager

English | [中文](README.zh.md)

## Summary

Web clients call the `skillManager` Remote to manage the user skill root `<coserveHome>/skills`: `listSkills` reports every entry with its frontmatter name, description, size, and file count, `installSkill` validates an uploaded folder or ZIP archive and moves it into place atomically, and `removeSkill` deletes one entry without following symbolic links. The package writes files only; [dsh-skill-filesystem](../skill-filesystem/README.md) discovers the result and [dsh-tool-skill](../tool-skill/README.md) gives it to the model.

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

Mount the row on the Host plane of a Web composition; the [Skills page](../../client/ui-skill-manager/README.md) is its only shipped client. The Remote method names carry a `Skill` suffix because the Client namespace service already owns `install` and `remove` members.

### Upload rules

`installSkill({ source, replace? })` accepts either `{ kind: 'archive', fileName, data }` with base64 ZIP bytes or `{ kind: 'files', files: [{ path, data }] }` with each folder file's relative path and base64 bytes. Both sources pass the same checks:

- `SKILL.md` sits at the top level or inside the single top-level folder; otherwise `NO_SKILL_MD` lists up to 20 names found.
- The frontmatter passes the shared `parseSkillDocument` parser from [dsh-skill](../skill/README.md); its `name` becomes the install folder name (`INVALID_NAME`, `INVALID_FRONTMATTER`).
- Every path is relative, uses `/`, and has no empty, `.`, or `..` segment, backslash, colon, control character, trailing dot or space, character Windows file names cannot hold (`<>"|?*`), Windows device name, duplicate under case and Unicode-normalization folding, or use as both a file and a folder (`UNSAFE_PATH`). `__MACOSX/`, `.DS_Store`, and `Thumbs.db` are dropped. An archive entry name may separate folders with a backslash, as Windows PowerShell 5.1 `Compress-Archive` writes it; the Host reads each backslash as `/` before these checks.
- The file count, total bytes, per-file bytes, and archive bytes stay within the `maxFiles` (500), `maxTotalBytes` (16 MiB), `maxFileBytes` (8 MiB), and `maxArchiveBytes` (16 MiB) Config fields. Declared ZIP sizes are checked before inflation, and inflated sizes and CRC-32 values must match the central directory (`TOO_MANY_FILES`, `TOO_LARGE`, `INVALID_ARCHIVE`).
- Non-canonical base64 is `INVALID_ENCODING`; an upload with no files left is `EMPTY`.
- An installed name answers `EXISTS` with that `name` unless `replace` is true.

Every refusal is a value `{ ok: false, code, message }` whose English message names the offending path or field; the Remote call itself only fails for transport errors.

### Results and events

A successful install answers `{ ok: true, name, description, files, bytes, replaced }`; a removal answers `{ ok: true, entry }` or `NOT_FOUND`. `removeSkill(entry)` accepts a listed folder name or a flat `<name>.md` file and refuses any other string with `UNSAFE_PATH`. After each committed change the Host emits `skill-manager/changed` with `{ entry, change }`; [dsh-api-remotes](../../api/remotes/README.md) forwards it so clients can reread the list and drop cached skill catalogs.

`listSkills()` returns `{ root, skills }`. Entries whose names start with `.` are skipped. An entry whose `SKILL.md` is missing or invalid stays listed with `valid: false` and the parser's error, so the user can remove it.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Staging and replacement

Uploads are decoded and checked in memory, then written into `mkdtemp(<coserveHome>/.skill-staging/install-)`, a directory beside the scanned root on the same volume. A new name moves into place with one `rename`. A replacement first renames the installed folder to `<coserveHome>/.skill-staging/trash-<uuid>`, renames the staged folder into place, and renames the old folder back if that second step fails; the trash folder is deleted afterward, and a failed deletion is logged and leaves the copy where discovery cannot see it. Removal also renames to trash before deleting, and `rm` removes a symbolic link itself rather than its target. One promise queue serializes installs and removals.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `SkillManager`: Config, the Remote methods, staging, replacement, removal, and listing |
| [`src/upload.ts`](src/upload.ts) | Upload decoding, path and size admission, ZIP reading, and `SKILL.md` location |
| [`src/types.ts`](src/types.ts) | Request, result, error-code, and event types |

Typert generates the Host and Client Remote artifacts exposed by `./typert` and `./remote`.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Skills subsystem](../../../docs/subsystems/skills.md) — how providers, the registry, and the `skill` tool fit together.
- [dsh-skill-filesystem](../skill-filesystem/README.md) — the provider that discovers `<coserveHome>/skills` and watches it for changes.
- [Skills page](../../client/ui-skill-manager/README.md) — the browser page that calls this Remote.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through dsh-skill-filesystem and dsh-tool-skill, which discover the installed folders and render them in the session skill catalog.

#### KV Cache effect

An install or removal changes the skill catalog that later catalog updates carry; this package itself neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **User root only** — the Remote manages `<coserveHome>/skills`; project skill directories and packaged skills are outside its scope, and it has no enable, disable, or editing operation.
- **One request per upload** — the whole upload travels as base64 JSON in one Remote call, so the default 16 MiB limits become about 21.4 MiB on the wire; this stays below the 300 MiB HTTP body limit of [dsh-client-connection](../../client/connection/README.md).
- **Leftover staging folders** — a crash or a failed delete leaves `install-*` or `trash-*` folders under `<coserveHome>/.skill-staging`, which skill discovery does not scan; nothing removes them automatically.
- **Synchronous inflate** — `unzipSync` decodes each entry to the end of its stream before the size and CRC-32 checks run, so a ZIP that understates an entry's size is rejected only after it has blocked the Host for about 2.4 s per MiB of compressed input, up to tens of seconds at the default 16 MiB archive limit; memory stays bounded by the declared sizes.
- **Live Share** — every method is owner-only, and the namespace is excluded from shared catalogs.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
