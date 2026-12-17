---
kind: upgrade-guide
description: "Desktop 保留工作区依赖工具，移除内置 Office 技能。"
---

# 在 Desktop 中使用工作区依赖工具

[English](guide.md) | 中文

## 变更

编辑区的 `/` 列表显示当前会话预设可用的技能。

Windows 沙箱默认保留 ACL 诊断技能。

Desktop Host 不再挂载 `desktop-office` 插件，它此前注册 `office`、`office-docx`、`office-xlsx`、`office-pptx`、`office-render`、`office-recalculate` 和 `office-export-pdf` 技能。Host 现在直接挂载 `tool-workspace-dependencies`，因此 `load_workspace_dependencies` 工具及其内置产物保留。

## 迁移

1. 如需补充 Office 技能，请将技能目录放入 `$COSERVE_HOME/skills`。
2. 重启 Desktop，在编辑区输入 `/` 查看可用技能。
