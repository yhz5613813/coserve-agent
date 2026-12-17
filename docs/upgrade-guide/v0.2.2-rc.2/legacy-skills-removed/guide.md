---
kind: upgrade-guide
description: "Desktop keeps the workspace dependency tool and removes the built-in Office skills."
---

# Use workspace dependencies in Desktop

English | [中文](guide.zh.md)

## Change

The composer's `/` list shows the skills available to the session preset.

The Windows sandbox keeps its ACL diagnosis skill enabled by default.

The Desktop host no longer mounts the `desktop-office` plugin, which registered the `office`, `office-docx`, `office-xlsx`, `office-pptx`, `office-render`, `office-recalculate`, and `office-export-pdf` skills. It mounts `tool-workspace-dependencies` directly, so the `load_workspace_dependencies` tool and its bundled payload stay.

## Migration

1. To add Office skills, place their directories in `$COSERVE_HOME/skills`.
2. Restart Desktop and type `/` in the composer to see available skills.
