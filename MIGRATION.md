# GlossTrail · Migration · 迁移 · Переход

[English](#en) · [简体中文](#zh-cn) · [Русский](#ru)

<a id="en"></a>

## Upgrading from a test build

**Upgrading from the `ob-ebook` test build?** Back up the Vault including its configuration, disable the old plugin, then quit Obsidian. Install the three new files in `.obsidian/plugins/glosstrail/`. Before first use, copy only the old plugin’s `data.json` from `.obsidian/plugins/ob-ebook/` if it exists and the new folder has no settings yet. Never overwrite an existing configuration. Use your actual configuration folder if it differs. Keep the old plugin disabled. After verifying the new installation, quit Obsidian and move the old plugin folder outside the plugins directory to avoid enabling both copies. Leave the library folder and existing links in place. Confirm the library location and reassign any custom hotkeys to GlossTrail. Without the settings file, select the existing library during setup.

Existing libraries, including `ob-ebook/`, keep their location. Earlier `ob-ebook-backup-` folders and ZIPs can be verified and restored without renaming.

<a id="zh-cn"></a>

## 从测试版升级

**从 `ob-ebook` 测试版升级时**，先备份整个 Vault 和配置目录，停用旧插件并退出 Obsidian。将新版三件放入 `.obsidian/plugins/glosstrail/`。首次启用前，若旧目录 `.obsidian/plugins/ob-ebook/` 有 `data.json` 且新目录还没有此文件，只复制这份设置文件，切勿覆盖已有设置。使用自定义配置目录时相应替换路径。保持旧插件停用，原书库与回链无需移动或改写。确认新版可正常使用后，退出 Obsidian，将旧插件目录移到插件目录之外备份，避免误启两个同名插件。确认书库位置，并为循页重新绑定自定义快捷键。未复制设置时，在引导中选择已有书库。

已有阅读库（包括 `ob-ebook/`）继续使用原目录。旧版 `ob-ebook-backup-` 目录和 ZIP 可直接核验与恢复，无需改名。

<a id="ru"></a>

## Переход с тестовой версии

**При переходе с тестовой версии `ob-ebook`** сделайте резервную копию Vault вместе с настройками, отключите старый плагин и закройте Obsidian. Установите три новых файла в `.obsidian/plugins/glosstrail/`. До первого запуска скопируйте только `data.json` из `.obsidian/plugins/ob-ebook/`, если файл существует и в новой папке ещё нет настроек. Не перезаписывайте существующие настройки. Учитывайте свой путь к папке конфигурации. Оставьте старый плагин отключённым. Проверив новую версию, закройте Obsidian и перенесите папку старого плагина за пределы каталога плагинов, чтобы случайно не включить обе версии. Не переносите библиотеку и не меняйте старые ссылки. Проверьте папку библиотеки и назначьте горячие клавиши заново. Если файл настроек не скопирован, выберите существующую библиотеку при первом запуске.

Существующие библиотеки, включая `ob-ebook/`, остаются в своих папках. Старые каталоги и ZIP-архивы с префиксом `ob-ebook-backup-` можно проверять и восстанавливать без переименования.
