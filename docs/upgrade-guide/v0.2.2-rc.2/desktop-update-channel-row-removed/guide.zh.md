---
kind: upgrade-guide
description: "桌面版“设置 → 通用设置”不再显示“更新渠道”行；渠道取自桌面设置文件或包内默认值。"
---

# 从设置中移除“更新渠道”行

[English](guide.md) | 中文

## 变更

桌面版 preload 不再向 Web 客户端暴露更新渠道 API，因此**设置 → 通用设置**不再显示**更新渠道**行，也不再有渠道切换提示。渠道在运行期间不会改变：桌面版取[桌面设置文件](../../../../apps/desktop/README.zh.md#local-desktop-settings)中有效的 `updates.channel`（`stable` 或 `nightly`），否则取包内默认值。

`DshDesktopProductApi.updates` 不再有 `channels` 成员。更新入口（`status`、`open`、`subscribe`）不变。

没有 `resources/app-update.yml` 的包（例如离线构建）没有更新源，其应用菜单不再提供**检查更新…**；那里的每次检查都会失败。

## 迁移

1. 早先版本中选择的渠道仍保存在 `updates.channel` 中，继续生效。
2. 如需更改渠道，编辑桌面版用户数据目录下 `desktop/settings.json` 中的 `updates.channel`，然后退出并重启桌面版。
3. 调用 `dshDesktop.updates.channels` 的代码必须停止这样做；Web 客户端把缺失的 `channels` 成员视为不支持渠道。
