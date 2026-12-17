---
kind: upgrade-guide
description: "Desktop Settings > General no longer shows the Update channel row; the channel comes from the desktop settings file or the package default."
---

# Remove the update channel row from Settings

English | [中文](guide.zh.md)

## Change

The Desktop preload no longer exposes the update channel API to the Web client, so **Settings → General** shows no **Update channel** row and no channel switch notice. The channel does not change at run time: Desktop uses `updates.channel` (`stable` or `nightly`) from the [desktop settings file](../../../../apps/desktop/README.md#local-desktop-settings) when it holds a valid value, and the package default otherwise.

`DshDesktopProductApi.updates` loses its `channels` member. The update indicator (`status`, `open`, `subscribe`) is unchanged.

A package without `resources/app-update.yml`, such as the offline build, has no update source, so its application menu no longer offers **Check for Updates…**; every check there would fail.

## Migration

1. A channel chosen in an earlier build stays in `updates.channel` and still applies.
2. To change the channel, edit `updates.channel` in `desktop/settings.json` under Desktop's user data folder, then quit and restart Desktop.
3. Code that calls `dshDesktop.updates.channels` must stop; the Web client treats a missing `channels` member as no channel support.
