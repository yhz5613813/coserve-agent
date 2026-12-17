---
kind: upgrade-guide
description: "Web 组合在选择语言之前以中文打开，展开的侧边栏标题只显示文字标识，并且不再渲染“更多”菜单。"
---

# 默认中文，去掉标题图标和“更多”菜单

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-web-app` 在其 `locale` 行上设置 `preference: zh`，因此没有已存语言的 profile 以中文打开。浏览器和操作系统的语言不再决定界面语言；在“设置 > 通用 > 语言”中选择的语言仍会替换该默认值，并存入该 profile 的 `cordis.patch.yml`。

展开的侧边栏标题只渲染 `sidebar.brand.name` slot。`sidebar.brand.mark` slot 只出现在收起的轨道上，作为切换按钮的静止图标。

该组合包停用了 `ui-entry-customization`。停用后侧边栏不再渲染“更多”按钮和取消固定按钮，所有面板保持固定；会话视图标签和右侧栏引导也不再有“更多”菜单，这些菜单原本只有创建插件草稿一行。

## 迁移

1. 如需使用浏览器推导的语言，请在“设置 > 通用 > 语言”中重新选择语言；该选择按 profile 保存。
2. 要恢复“更多”菜单，请在 `$COSERVE_HOME/profiles/<profile>/cordis.patch.yml` 的 `entry-customization` 行中加入 `disabled: false`，然后重启 `dsh web`。
