---
description: "The sidebar Skills page for the dsh web client: add a skill folder or .zip archive, list, search, open, and remove user skills through the skillManager Remote."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-skill-manager

English | [中文](README.zh.md)

## Summary

The **Skills** sidebar entry opens a page that manages the user skills under `<coserveHome>/skills` through the [`skillManager` Remote](../../skill/skill-manager/README.md). Users add a skill by choosing a folder or a `.zip` archive, confirm before replacing an installed name, search the list, open a skill's `SKILL.md` in the right sidebar, and remove a skill after confirmation. Host refusals appear inline with their localized reason and the Host's detail.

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

Mount the row beside the Host `skill-manager` row; the entry and page appear only while the current Peer may call `skillManager/listSkills`. The shipped web-app composition puts the entry first in the sidebar panel list, where the Plugins entry used to be.

### The page

- **Add skill** opens a menu with **Choose a folder…** (a directory picker) and **Choose a .zip archive…**. The browser checks only that `SKILL.md` sits at the top level or inside the single top-level folder, then base64-encodes the selection and sends it; the Host repeats every check and decides.
- A running upload shows its file count and size; success, replacement, and failures show a dismissible notice, and failures use `role="alert"`.
- An `EXISTS` answer opens a confirmation dialog; **Replace** resends the same upload with replacement allowed.
- Each row shows the skill name, a two-line description, the file count and size, and a **Cannot load** tag with the parser error for an invalid entry.
- **Open SKILL.md** returns to the selected Session view and opens the file in the right sidebar; it is disabled with a tooltip while no Session is selected.
- **Remove** asks for confirmation and keeps the dialog open with the reason when the Host refuses.

The list rereads after each change, when the Host emits `skill-manager/changed`, and after a connection reset.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`SkillManagerController` owns one snapshot store with the catalog state and a single upload state machine (`idle`, `reading`, `installing`, `confirm`, `installed`, `failed`). It keeps the last good list across a failed refresh, lets a later read supersede an earlier one, ignores a second selection while one upload runs, and ignores answers after its access scope ends. The page component receives that store and its callbacks through the inject `hooks` compartment and renders only from props.

| File | Role |
|---|---|
| [`src/client/index.ts`](src/client/index.ts) | Access-scoped registration of the sidebar entry, the page, and the refresh subscriptions |
| [`src/client/controller.ts`](src/client/controller.ts) | Catalog and upload state over the `skillManager` Remote |
| [`src/client/upload.ts`](src/client/upload.ts) | Base64 encoding and the browser-side `SKILL.md` location check |
| [`src/client/SkillManagerPage.tsx`](src/client/SkillManagerPage.tsx) | The page, rows, notices, and dialogs |
| [`src/client/locales.ts`](src/client/locales.ts) | `skillManager` dictionaries for every shipped language |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [dsh-skill-manager](../../skill/skill-manager/README.md) — the Host Remote, its upload rules, and its error codes.
- [Skills subsystem](../../../docs/subsystems/skills.md) — how installed skills reach the model.
- [ui-skill](../ui-skill/README.md) — the `/` skill references, whose cached catalogs also clear on `skill-manager/changed`.

-----

<a id="model-experience"></a>
## Model Experience

None, as the page only calls the Host Remote that writes user skill folders and registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Not a fixed launcher** — `ui-sidebar` keeps only the `plugins` id as its fixed launcher, so with `ui-entry-customization` enabled the Skills entry can be unpinned from the More menu like other launchers; the default `dsh-web-app` bundle disables it and renders no More menu.
- **Browser pre-check is partial** — a selection whose `SKILL.md` is misplaced never reaches the Host; every other rule, including names, paths, and limits, is reported by the Host after the upload.
- **No management beyond add and remove** — the page has no enable, disable, edit, project-skill, or registry operation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
