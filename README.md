# GlossTrail · 循页

[English](#en) · [简体中文](#zh-cn) · [Русский](#ru)

<a id="en"></a>

Read EPUB books alongside editable Markdown notes. Follow a highlight back to its passage, keep your own text outside the managed annotations, and switch libraries without moving your books. Preview and verify a backup before restoring it to an empty folder.

## Install and set up

If you used an earlier test build, [check the migration steps](MIGRATION.md#en) before enabling GlossTrail.

1. Build the plugin or obtain the three installation files from the same build. Put `main.js`, `manifest.json`, and `styles.css` in the Vault’s plugin folder, normally `.obsidian/plugins/glosstrail/`. Enable **GlossTrail** under **Settings → Community plugins**.
2. Click the book icon or run **Open library** from the command palette. If you already have a GlossTrail library, select its existing folder and check the location before confirming. For a new library, use the suggested `GlossTrail/` folder or choose another folder in the Vault and follow the setup prompts. Start with an empty library or the sample EPUB if offered. The optional sample is 《河湾小记》, a short story in Simplified Chinese. Existing sample books and their reading records stay in your library.
3. Use **+** in Library to import EPUB files, then open the imported book’s card. Use this entry if another plugin handles EPUB files in the Vault’s file explorer. **Open the guide** in the command palette or plugin settings opens the in-app instructions.

The reader is designed for unprotected EPUB 2 and EPUB 3 books. The plugin provides a desktop tab and a mobile reader. Its manifest declares Obsidian 1.15.1 as the minimum version. File selection, backup delivery, and other host features depend on the device and Obsidian version.

## Read and annotate

- Use the reader menu for contents, search, bookmarks, and **Theme and settings**. Choose paged or scrolling layout and adjust the theme and typography. On touch devices, tap the sides of the text to turn pages in paged mode.
- Select text to highlight it, add a note, or copy an excerpt. Open **Notes and exports** to review saved highlights and notes. Managed Markdown book notes can include links that return to the passage in its original reading library. Use the reader to change linked highlights and their notes. Keep personal text outside managed annotation blocks.
- A new library uses `GlossTrail/` by default on desktop and mobile in every language. An existing library stays at its current location, including custom folders. It holds EPUBs in `library/`, book records and reading state in `workspace/`, and managed Markdown in `notes/`. The plugin identifies a library using `workspace/workspace.json`. Plugin preferences and the active library association are stored separately in the plugin’s `data.json`.

## Back up, move, and recover

Finish any recovery in progress before upgrading. Keep a separate snapshot of the original library, including unregistered EPUBs and files retained during recovery. A full backup covers registered books and can omit those other files. If an older recovery cannot resume, keep all the folders and inspect the recovery again before making changes.

1. Before upgrading or moving your library, save and close your editing drafts. Run **Backup and restore**, choose **Entire reading library**, and select **Full backup**. It includes original EPUBs, saved reading records, and managed book notes. **Reading data and notes** omits original books. **Knowledge notes only** exports Markdown for reading.
2. New backup folders and suggested ZIP names start with `GlossTrail-backup-`. GlossTrail can still open compatible folders and ZIPs created by earlier versions. Keep a verified copy outside the current Vault. ZIP backups are unencrypted. If you use a system share panel, verify the file at the destination. If saving a ZIP is unavailable, use **Create backup folder in this Vault (advanced)** and copy the folder to your backup location. Keep a separate copy of plugin settings if you need to preserve them.
3. After upgrading, check that Library points to the original workspace. If an old tab asks you to confirm a library, check the folder and book ID. Choose **Open in this library** only if you recognize both. If you are unsure or the tab does not reopen, open the same book from its card in the original Library. Check the saved position, bookmarks, and notes before closing the old tab. Keep the existing book record. To use a library already present in the Vault, choose **Switch reading library** in plugin settings and verify the selected folder. This changes the association and leaves its files in place.
4. To restore a reading library, select and inspect a compatible backup in **Backup and restore**, check the books and destination, then confirm restoration to an empty target. Restoration preserves the original library identity. Keep the original backup until you have checked the restored books and records, and avoid syncing two writable copies of the same library. For validation problems use **Retry workspace validation** or **Recover workspace** when available.
5. If a book’s EPUB is missing or changed, use **Restore original EPUB** from the book’s Library actions. Choose a matching original EPUB or a verified full backup that contains it. **Import reading records** on the book card has a separate replacement action. Read its preview carefully, since replacement overwrites the saved position, bookmarks, highlights, and the free-form text in that book’s note.

In an older library (schema 2), you can still read, make backups and restore missing records after verification. Replacing all reading records for a book requires schema 3. Do not edit the library marker by hand or overwrite your original library.

**Inspect identity rebuild** is for a damaged library marker. Prefer the original marker if you can verify it. Rebuilding creates a new library identity and can break old external links. Close the library on other devices, pause sync and review the proposed identity, retained files and any change of association before confirming. Keep the retained files separately. After success, let sync finish and reload each device before reading.

## Settings and privacy

Plugin settings include the interface language, copied quote template, library controls, and translation. Reading layout is available under **Theme and settings** in the reader. Reading statistics have device-local storage and can write data into the Vault when **Multi-device sync** is enabled. Vault sync and sharing are handled by your host or sync setup.

The plugin uses local data for library operations, reading, notes, and backups. Translation is off by default. To use it, go to **Settings → GlossTrail → Selection tools**, enable **Translation**, and pick a target language. Select text and choose **More → Translate**. This sends the selected text and language parameters to Google at `translate.googleapis.com`. Long selections can be sent in multiple requests.

- The system picker can read an EPUB or backup you select outside the Vault. On desktop the plugin can use Electron and Node.js to create a new ZIP at your chosen location and read it back for verification. It also uses desktop file system APIs to check file identities, compare the Vault index with the disk and remove empty working folders it manages. On mobile the plugin never loads these desktop modules. If your device offers neither ZIP saving nor sharing, create a backup folder in the Vault and copy it elsewhere.
- For system sharing, the plugin may temporarily store an unencrypted ZIP on this device in the app’s private file system (OPFS), outside the Vault. It keeps the file available for the receiving app and tries to remove it at the next export or when the plugin unloads. The file may remain after a crash or if the plugin cannot verify it still owns the file. Opening the share panel does not confirm delivery.
- Device-local reading statistics require Obsidian 1.8.7 or later. If local storage is unavailable, Library view preferences last only for the session. Restoring a missing EPUB on mobile depends on host support for CapacitorAdapter, a public API since Obsidian 1.7.2.

**Copy diagnostics** and **Copy workspace diagnostics**, when available, put a report on your clipboard. Reports can include book identifiers, layout details, or Vault-relative paths. Review them before sharing.

## Build and license

To build the installation files, use Node.js 24 and npm in the project root.

```bash
npm ci
npm run build
```

Install the three files from `dist/` together. For a manual check, use a separate test Vault and an EPUB you are authorized to use.

For development, `npm run check` runs type checking, tests, linting, and the build in order. It stops at the first failed step.

[Development guide](docs/DEVELOPMENT.md) · [Testing guide](docs/TESTING.md)

GlossTrail is distributed under the MIT license.

License texts, component attributions, and sample EPUB credits are included with the source. [LICENSE](LICENSE) · [NOTICE](NOTICE.md)

---

<a id="zh-cn"></a>

# 循页（GlossTrail）· 简体中文

在 Obsidian 里读 EPUB，从 Markdown 读书笔记回到原文。你可以在受管批注区外保留自己的文字，切换阅读库时让书留在原处。恢复前可预览并核验备份，再将内容还原到空目录。

## 安装和设置

用过早期测试版的用户，请在启用循页前先阅读[迁移说明](MIGRATION.md#zh-cn)。

1. 构建插件，或取得同一次构建的三个安装文件。将 `main.js`、`manifest.json` 和 `styles.css` 放到 Vault 的插件目录，通常为 `.obsidian/plugins/glosstrail/`。在 Obsidian 的**设置 → 第三方插件**中启用 **GlossTrail**。插件内的简体中文名称为「循页」。
2. 点击书本图标，或在命令面板执行**打开书库**。如果已有循页书库，请选择原阅读库目录并核对位置后确认。新建时，可使用建议目录 `GlossTrail/`，也可选择 Vault 内的其他位置，并按提示设置。可以从空库或可选样书开始。可选样书为简体中文短篇《河湾小记》。已有样书和阅读记录会保留在原书库中。
3. 用书库的 **+** 导入 EPUB，再点击书卡打开。如果另一个插件接管了 Vault 文件列表中的 EPUB，请从本插件的书卡打开。可在命令面板或插件设置中选择**打开阅读指南**。

阅读器适用于无保护的 EPUB 2 和 EPUB 3 书籍，提供桌面阅读标签页和移动阅读界面。安装清单声明最低 Obsidian 版本为 1.15.1。文件选择、备份交付等功能取决于设备和 Obsidian 版本。

## 阅读与批注

- 在阅读器菜单中打开目录、搜索、书签或**主题与设置**。可选择分页或滚动，并调节主题和排版。触屏设备在分页模式下可点按正文两侧翻页。
- 选中正文后可高亮、添加札记或复制摘录。在**高亮与札记**中查看已保存的高亮和札记。受管理的 Markdown 读书笔记可以包含返回对应正文的链接，链接指向原阅读库。用阅读器修改关联的高亮及其札记，手写内容请放在受管理的批注区块之外。
- 桌面端和移动端的新建书库均默认使用 `GlossTrail/`，切换语言不会改变路径。已有阅读库继续使用原目录，包括自定义目录。`library/` 保存 EPUB，`workspace/` 保存书籍记录和阅读状态，`notes/` 保存受管理的 Markdown。插件通过 `workspace/workspace.json` 识别阅读库。插件偏好和当前阅读库关联另存在插件的 `data.json`。

## 备份、迁移与恢复

升级前请先完成正在进行的恢复，另存一份原库快照，保留未登记的 EPUB 和恢复时留存的原件。完整备份以已登记的书为范围，可能不含这些文件。旧恢复若无法继续，请保留全部相关目录，重新预览后再操作。

1. 升级或迁移前，先保存并关闭编辑草稿。执行**备份与恢复**，选择**整个阅读库**及**完整备份**。它包含原书、已保存的阅读记录和受管理的读书笔记。**阅读数据与笔记**省略原书。**仅知识笔记**导出供阅读的 Markdown。
2. 新建备份目录和 ZIP 建议文件名以 `GlossTrail-backup-` 开头。循页仍可读取旧版创建的兼容目录和 ZIP。请在当前 Vault 之外保留一份经过核验的副本。ZIP 备份未加密。若打开系统分享面板，请在目标位置确认文件确已保存。设备无法保存 ZIP 时，可选择**在当前 Vault 中创建备份目录（高级）**，再将目录复制到备份位置。如需保留插件设置，请单独备份。
3. 升级后先确认书库指向原工作区。旧标签页要求确认时，请核对阅读库路径和书籍 ID。两者都正确时才能选择**在此阅读库中打开**。如果无法确认或标签页没有恢复，请在原阅读库中点击同一本书的书卡，核对位置、书签和札记后再关闭旧标签页。保留原有书籍记录。若要使用 Vault 中已有的另一阅读库，可在插件设置中选择**切换阅读库**并核对所选目录。这项操作只切换关联，文件仍留在原处。
4. 恢复阅读库时，在**备份与恢复**中选择并检查兼容备份，核对书籍和目标位置后，确认恢复到空目录。恢复会保留原阅读库的身份。请保留原备份，直到核对已恢复的书籍和阅读记录。避免同步同一阅读库的两个可写副本。验证失败时，可在对应命令可用时选择**重新验证工作区**或**恢复工作区**。
5. EPUB 缺失或已修改时，在书卡操作中选择**补回原书**，使用相符的原始 EPUB 或包含原书且经过核验的完整备份。书卡中的**导入阅读记录**另有替换操作。请先核对预览，替换会覆盖现有阅读位置、书签、高亮及该书笔记中的手写内容。

旧版书库（schema 2）仍支持阅读和备份，核验通过后可以补回缺失的记录。替换一本书的整套阅读记录需要 schema 3 书库。请勿手动修改书库标记或覆盖原书库。

**检查新身份重建**用于库标记损坏的情况。能核实原标记时，优先用它恢复。重建会创建新的库身份，旧外链可能失效。先关闭其他设备上的书库，暂停同步，核对新身份、原件留存位置和可能的关联变更，再确认。请单独保管原件。成功后，等同步完成并重新加载各设备再阅读。

## 设置与隐私

插件设置提供界面语言、引文格式、阅读库和翻译选项。排版可在阅读器的**主题与设置**中调整。阅读统计可在当前设备本地保存，启用**多端同步**后可在 Vault 内写入统计数据。Vault 的同步和分享由宿主或你的同步配置管理。

插件的书库、阅读、笔记及备份操作使用本地数据。翻译默认关闭。需要时，在**设置 → GlossTrail → 选区工具**中开启**翻译**并选择目标语言，然后选中正文，点击选区的**更多 → 翻译**。所选文字和语言参数会发往 Google 的 `translate.googleapis.com`。长选文可能拆成多次请求。

- 使用系统文件选择器时，插件可以读取你在 Vault 外选定的 EPUB 或备份。桌面端可通过 Electron 和 Node.js 在你选择的位置新建 ZIP 并读回核验，也会通过桌面文件系统接口核对文件身份、比对 Vault 索引与磁盘，以及移除插件管理的空工作目录。移动端不会加载这些桌面模块。若设备无法保存或分享 ZIP，可在 Vault 内创建备份文件夹，再将它复制到其他位置。
- 使用系统分享时，插件可能在本机应用的私有文件系统（OPFS）中暂存一份未加密的 ZIP，位于 Vault 之外。为供接收方读取，插件会保留该文件，并在下次导出或插件停用时尝试清理。异常退出或无法确认文件仍归插件管理时，副本可能残留。打开分享面板不代表文件已送达。
- 本机阅读统计需要 Obsidian 1.8.7 或更高版本。宿主缺少本机存储接口时，书库视图偏好只在本次会话内保留。移动端补回缺失的 EPUB 需要宿主支持 CapacitorAdapter，该接口自 Obsidian 1.7.2 起公开。

**复制诊断**与**复制工作区诊断**在可用时将报告写入剪贴板。报告可能包含书籍标识、布局信息或 Vault 内相对路径。分享前请检查。

## 构建与许可

使用 Node.js 24 和 npm，在项目根目录执行以下命令生成安装文件。

```bash
npm ci
npm run build
```

将 `dist/` 中的三个文件一并安装。手动检查时请用独立的测试 Vault 和获准使用的 EPUB。

开发时可运行 `npm run check`，依次执行类型检查、测试、代码检查和构建。任一步骤失败，后续步骤就不会执行。

[开发指南（英文）](docs/DEVELOPMENT.md) · [测试指南（英文）](docs/TESTING.md)

循页以 MIT 许可分发。

源码附有许可证、组件署名和样书来源。 [LICENSE](LICENSE) · [NOTICE](NOTICE.md)

---

<a id="ru"></a>

# GlossTrail · Русский

Читайте EPUB и возвращайтесь из заметок Markdown к выделенным отрывкам. Оставляйте собственные записи за пределами управляемых блоков и переключайтесь между библиотеками без переноса книг. Перед восстановлением в пустую папку можно просмотреть и проверить резервную копию.

## Установка и настройка

Если вы пользовались тестовой версией, перед включением GlossTrail прочитайте [инструкцию по переходу](MIGRATION.md#ru).

1. Соберите плагин или возьмите три установочных файла из одной сборки. Поместите `main.js`, `manifest.json` и `styles.css` в папку плагина в Vault. Обычно это `.obsidian/plugins/glosstrail/`. Включите **GlossTrail** в разделе Obsidian **Настройки → Сторонние плагины**.
2. Нажмите значок книги или выполните команду **Открыть библиотеку**. Если у вас уже есть библиотека GlossTrail, выберите её папку и проверьте путь перед подтверждением. Для новой библиотеки используйте предложенную папку `GlossTrail/` или выберите другую папку в Vault и следуйте подсказкам. Можно начать с пустой библиотеки или с демонстрационной книги, если она предложена. Демонстрационная книга 《河湾小记》 — короткий рассказ на упрощённом китайском языке. Прежние демонстрационные книги и записи о чтении сохраняются в вашей библиотеке.
3. Нажмите **+** в библиотеке, чтобы импортировать EPUB, и откройте карточку книги. Используйте этот способ, если EPUB в проводнике Vault открывает другой плагин. Команда **Открыть руководство** доступна в палитре команд и в настройках плагина.

Читалка предназначена для EPUB 2 и EPUB 3 без защиты. На компьютере книга открывается во вкладке, на мобильном устройстве — в отдельном интерфейсе чтения. В манифесте плагина указана минимальная версия Obsidian 1.15.1. Выбор файлов, сохранение резервных копий и другие возможности зависят от устройства и версии Obsidian.

## Чтение и заметки

- В меню читалки доступны оглавление, поиск, закладки и **Тема и настройки**. Выберите постраничный режим или прокрутку и настройте оформление текста. В постраничном режиме на сенсорном экране можно листать нажатием по краям текста.
- Выделите отрывок, чтобы отметить его цветом, добавить заметку или скопировать цитату. Сохранённые выделения и заметки доступны в разделе **Заметки и экспорт**. Управляемые Markdown-заметки могут содержать ссылки на соответствующее место книги в исходной библиотеке. Меняйте связанные выделения и заметки в читалке. Свободный текст размещайте вне управляемых блоков.
- Для новой библиотеки по умолчанию используется папка `GlossTrail/` на компьютере и мобильных устройствах при любом языке интерфейса. Существующая библиотека остаётся в своей папке. В `library/` хранятся EPUB, в `workspace/` — записи о книгах и состояние чтения, в `notes/` — управляемые Markdown-заметки. Плагин определяет библиотеку по `workspace/workspace.json`. Настройки плагина и привязка к активной библиотеке хранятся отдельно в файле плагина `data.json`.

## Резервное копирование, перенос и восстановление

До обновления завершите начатое восстановление. Отдельно сохраните копию всей исходной библиотеки, в том числе незарегистрированные EPUB и оригиналы, оставленные при восстановлении. Полная резервная копия охватывает зарегистрированные книги и может не включать эти файлы. Если прежнее восстановление не возобновляется, сохраните все папки и заново проверьте план восстановления перед изменениями.

1. Перед обновлением или переносом сохраните и закройте черновики. Выполните команду **Резервное копирование и восстановление**, выберите **Вся библиотека чтения** и **Полная копия**. Полная копия включает исходные EPUB, сохранённые записи чтения и управляемые заметки. **Данные чтения и заметки** сохраняются без исходных книг. **Только заметки знаний** экспортирует текст для чтения в Markdown.
2. Имена новых папок резервных копий и предлагаемые имена ZIP начинаются с `GlossTrail-backup-`. GlossTrail по-прежнему открывает совместимые папки и ZIP из предыдущих версий. Храните проверенную копию за пределами текущего Vault. ZIP-архивы не зашифрованы. Если вы воспользовались системным меню «Поделиться», проверьте, что файл появился в нужном месте. Если устройство не может сохранить ZIP, выберите **Создать папку копии в этом хранилище (дополнительно)** и скопируйте папку в место хранения. При необходимости отдельно сохраните настройки плагина.
3. После обновления убедитесь, что открыта исходная библиотека. Если старая вкладка просит подтвердить библиотеку, сверьте путь и идентификатор книги. Выберите **Открыть в этой библиотеке**, только если оба значения верны. Если есть сомнения или вкладка не открывается, откройте ту же книгу по карточке в исходной библиотеке. Перед закрытием старой вкладки проверьте позицию чтения, закладки и заметки. Сохраните существующую запись книги. Чтобы использовать другую библиотеку, уже находящуюся в Vault, выберите **Переключить библиотеку чтения** в настройках плагина и проверьте папку. Операция меняет привязку. Файлы остаются на месте.
4. Чтобы восстановить библиотеку, откройте **Резервное копирование и восстановление** и проверьте выбранную копию, список книг и путь назначения. Подтвердите восстановление в пустую папку. При восстановлении сохраняется исходный идентификатор библиотеки. Храните резервную копию до проверки восстановленных книг и записей. Избегайте синхронизации двух доступных для записи копий одной библиотеки. Если проверка рабочего пространства не прошла, используйте доступную команду **Повторить проверку рабочего пространства** или **Восстановить рабочее пространство**.
5. Если EPUB отсутствует или изменился, в действиях с карточкой выберите **Восстановить исходный EPUB**. Укажите подходящий исходный EPUB или проверенную полную копию, в которой он есть. У команды **Импортировать записи чтения** есть отдельное действие для замены. Проверьте предварительный просмотр. Замена перезапишет позицию чтения, закладки, выделения и свободный текст в заметке этой книги.

В библиотеке старого формата (схема 2) можно читать книги, создавать резервные копии и восстанавливать недостающие записи после проверки. Для полной замены записей чтения одной книги нужна схема 3. Не редактируйте маркер библиотеки вручную и не перезаписывайте исходную библиотеку.

Если маркер библиотеки повреждён, по возможности восстановите его из проверенного оригинала. Действие **Проверить создание новой идентичности** позволяет проверить другой способ восстановления. При таком восстановлении идентификатор библиотеки изменится, и старые внешние ссылки могут перестать работать. Закройте библиотеку на других устройствах, приостановите синхронизацию, проверьте новый идентификатор, расположение оригиналов и возможное изменение привязки. Только затем подтвердите действие. Сохраните оригиналы отдельно. После успешного восстановления дождитесь завершения синхронизации и перезагрузите библиотеку на каждом устройстве перед чтением.

## Настройки и приватность

В настройках плагина можно изменить язык интерфейса и шаблон цитаты, управлять библиотекой и включить перевод. Оформление книги доступно в разделе **Тема и настройки** в читалке. Статистика чтения хранится на устройстве. Когда включена **Синхронизация устройств**, плагин может сохранять данные в Vault. Синхронизацией и передачей Vault управляют Obsidian или настроенные вами средства синхронизации.

Работа с библиотекой, чтение, заметки и резервное копирование используют локальные данные. Перевод по умолчанию выключен. Чтобы его использовать, включите **Перевод** в разделе **Настройки → GlossTrail → Действия с выделением** и выберите язык перевода. Выделите текст и нажмите **Ещё → Перевести**. Выделенный текст и параметры языка будут отправлены в Google по адресу `translate.googleapis.com`. Длинные фрагменты могут отправляться несколькими запросами.

- Через системное окно выбора файлов плагин может прочитать выбранный вами EPUB или резервную копию за пределами Vault. На компьютере плагин может с помощью Electron и Node.js создать новый ZIP в выбранном месте и прочитать его для проверки. Системные функции также позволяют сверить файлы и индекс Vault с данными на диске и удалить пустые рабочие папки плагина. На мобильных устройствах эти модули не загружаются. Если сохранить ZIP или поделиться им не удаётся, создайте папку резервной копии в хранилище и скопируйте её в другое место.
- При отправке через системное меню «Поделиться» плагин может временно сохранить незашифрованный ZIP на этом устройстве вне Vault, в закрытой файловой системе приложения (OPFS). Чтобы принимающее приложение успело прочитать файл, плагин пытается удалить его при следующем экспорте или при выгрузке плагина. После сбоя или если принадлежность файла не удалось подтвердить, копия может остаться на устройстве. Открытие меню не подтверждает доставку файла.
- Локальная статистика чтения требует Obsidian 1.8.7 или новее. Если нет доступа к локальному хранилищу, настройки вида библиотеки сохраняются только на время сеанса. Для восстановления отсутствующего EPUB на мобильном устройстве нужна поддержка CapacitorAdapter. Этот интерфейс открыт с Obsidian 1.7.2.

Команды **Копировать диагностику** и **Копировать диагностику рабочего пространства**, когда они доступны, помещают отчёт в буфер обмена. Отчёт может содержать идентификаторы книг, параметры макета или относительные пути внутри Vault. Просмотрите его перед отправкой.

## Сборка и лицензия

Чтобы собрать файлы для установки, выполните следующие команды в корне проекта с Node.js 24 и npm.

```bash
npm ci
npm run build
```

Устанавливайте все три файла из `dist/` вместе. Для ручной проверки используйте отдельный тестовый Vault и EPUB, на использование которого у вас есть разрешение.

Для полной проверки при разработке запустите `npm run check`. Команда последовательно запускает проверку типов, тесты, линтер и сборку. При первой ошибке выполнение останавливается.

[Руководство по разработке (на английском)](docs/DEVELOPMENT.md) · [Тестирование (на английском)](docs/TESTING.md)

GlossTrail распространяется по лицензии MIT.

Тексты лицензий, сведения о компонентах и источниках демонстрационной книги приложены к исходному коду. [LICENSE](LICENSE) · [NOTICE](NOTICE.md)
