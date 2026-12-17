---
kind: upgrade-guide
description: "The Web composition opens in Chinese until a language is picked, shows only the wordmark in the expanded sidebar header, and no longer renders the More menus."
---

# Open in Chinese, drop the header mark and the More menus

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-web-app` sets `preference: zh` on its `locale` row, so a profile without a stored language opens in Chinese. The browser and operating-system languages no longer choose the language; a language picked in Settings > General > Language still replaces the default and is stored in the profile's `cordis.patch.yml`.

The expanded sidebar header renders only the `sidebar.brand.name` slot. The `sidebar.brand.mark` slot appears only on the collapsed rail, as the resting icon of the toggle.

The bundle disables `ui-entry-customization`. Without it the sidebar renders no More button or unpin buttons, so every panel stays pinned, and the conversation view tabs and the right sidebar guide lose their More menus, which held only the plugin-draft row.

## Migration

1. Pick the language again in Settings > General > Language if the browser-derived language is wanted; the choice is stored per profile.
2. To restore the More menus, add `disabled: false` to the `entry-customization` row in `$COSERVE_HOME/profiles/<profile>/cordis.patch.yml` and restart `dsh web`.
