import type { UiLocale } from "../index";

interface GuideSection {
  readonly title: string;
  readonly body: readonly [string, string];
}

interface ReaderGuideCopy {
  readonly title: string;
  readonly navigationLabel: string;
  readonly sections: readonly [GuideSection, GuideSection, GuideSection, GuideSection, GuideSection, GuideSection];
}

export const readerGuideCopy: Readonly<Record<UiLocale, ReaderGuideCopy>> = {
  en: {
    title: "Reading guide",
    navigationLabel: "Guide sections",
    sections: [
      {
        title: "Set up your library",
        body: [
          "Run “Open library” from the command palette or use the book icon. For a new library, use the suggested GlossTrail/ folder or choose another location in your Vault. You can start with the sample EPUB or create an empty library. If you already have a GlossTrail reading library, select its original folder. Check the selected location before continuing.",
          "Use the + button in Library to import EPUBs. Imported books belong to the managed reading library. If another plugin handles EPUB files in the Vault explorer, open your imported books from this Library.",
        ],
      },
      {
        title: "Read and annotate",
        body: [
          "Open a book from its Library card. Use the reader menu for the table of contents, search, bookmarks, highlights and Theme and settings. Choose paging or scrolling in the reading settings. In paging mode, tap the sides of the text to turn pages.",
          "Select text to highlight it, add a note or copy an excerpt. The reader saves positions and reading records in the active workspace. Its managed Markdown notes can contain “Return to text” links back to the corresponding book location.",
        ],
      },
      {
        title: "Upgrade or move a library",
        body: [
          "Before updating the plugin or moving to another device, open Backup and restore and make a Full backup. Save it somewhere you can access after the change. It includes original books and their reading records and managed Markdown notes.",
          "After updating, open Library and check that it points to the original folder, such as ob-ebook/ or a custom folder. If an older reader tab does not reopen, open the same book from its card in that Library. Verify the saved position, notes and bookmarks before closing the old tab. Keep the original workspace and use its existing book records.",
        ],
      },
      {
        title: "Restore a backup or recover a missing book",
        body: [
          "Open Backup and restore to choose an archive and inspect the operation and its destination before confirming. If workspace validation fails, check the reported folder and workspace identity and use Retry workspace validation or Recover workspace when offered.",
          "If a book source is missing or changed, use the original book operations or the backup workflow to find the exact EPUB that belongs to the book record. Retain the existing notes and reading state. Use a copy of your backup if you need to inspect its contents.",
        ],
      },
      {
        title: "Copy diagnostics",
        body: [
          "For a reader problem use “Copy diagnostics” from the command palette when available. It copies the build and runtime status and certain recent reader events. A book identifier and layout details can be included.",
          "For workspace validation or recovery problems use “Copy workspace diagnostics” when offered. That report can include Vault-relative folder and file names. Diagnostic reports omit the contents of books and notes. The commands use your clipboard. Review the report before sharing it.",
        ],
      },
      {
        title: "Clipboard and translation",
        body: [
          "Library operations, reading, notes and backups use local data. Copying a passage, a quote, a translation or a diagnostic report puts the requested material on your clipboard. You choose where to paste it.",
          "Translation is off by default. To use it, enable Translation in plugin settings, choose a target language, select a passage, then choose Translate in the selection’s More menu. The selected text and language parameters go to Google at translate.googleapis.com. Long selections can be sent in several requests.",
        ],
      },
    ],
  },
  "zh-CN": {
    title: "阅读指南",
    navigationLabel: "指南目录",
    sections: [
      {
        title: "设置阅读库",
        body: [
          "在命令面板执行“打开书库”，或点击书本图标。新建时可使用建议目录 GlossTrail/，也可选择 Vault 内的其他位置。可以使用随附的 EPUB 样书，也可以创建空库。如果已有循页阅读库，请选择原目录。继续前请核对位置。",
          "用书库的加号按钮导入 EPUB。导入的书籍归当前阅读库管理。如果另一个插件接管了 Vault 文件列表中的 EPUB，请从本插件的书库打开已导入的书。",
        ],
      },
      {
        title: "阅读与批注",
        body: [
          "从书库卡片打开书籍。阅读器菜单提供目录、搜索、书签、高亮和“主题与设置”。在阅读设置中选择分页或滚动模式。分页时可点按正文两侧翻页。",
          "选中正文后可以高亮、添加札记或复制摘录。阅读位置和阅读记录保存在当前工作区。受管理的 Markdown 读书笔记可含“返回正文”链接，打开书中的对应位置。",
        ],
      },
      {
        title: "升级或迁移阅读库",
        body: [
          "更新插件或换设备前，在“备份与恢复”中创建“完整备份”，保存到变更后仍可访问的位置。完整备份包含原书、阅读记录及受管理的 Markdown 笔记。",
          "更新后打开书库，确认它仍指向原目录，例如 ob-ebook/ 或自定义目录。如果旧阅读标签页无法恢复，请在该库中从书卡打开同一本书。核对已保存的阅读位置、札记和书签后，再关闭旧标签页。请保留原工作区并使用已有书籍记录。",
        ],
      },
      {
        title: "恢复备份或找回原书",
        body: [
          "在“备份与恢复”中选择备份，并在确认前核对操作和目标位置。工作区验证失败时，请检查提示中的目录和工作区身份，并在可用时执行“重新验证工作区”或“恢复工作区”。",
          "书籍源文件缺失或已更改时，请通过原书操作或备份流程找回与记录相符的原始 EPUB。保留现有笔记和阅读状态。需要检查备份内容时，使用备份的副本。",
        ],
      },
      {
        title: "复制诊断",
        body: [
          "遇到阅读器问题时，可在命令面板执行“复制诊断”。报告包含构建信息、运行状态和部分近期事件，可能包含书籍标识与布局信息。",
          "遇到工作区验证或恢复问题时，可使用“复制工作区诊断”。报告可能含 Vault 内的相对文件夹和文件名。诊断报告省略书籍正文和笔记内容。命令会写入剪贴板，请在分享前检查报告。",
        ],
      },
      {
        title: "剪贴板与翻译",
        body: [
          "阅读库操作、阅读、笔记和备份使用本地数据。复制正文、摘录、译文或诊断时，会把所请求的内容写入剪贴板。粘贴位置由你选择。",
          "翻译默认关闭。如需翻译，请在插件设置中开启翻译并选择目标语言，选取正文后在选区的“更多”菜单点“翻译”。所选文字和语言参数会发送给 Google 的 translate.googleapis.com。较长的选文可能拆分为多次请求。",
        ],
      },
    ],
  },
  ru: {
    title: "Руководство по чтению",
    navigationLabel: "Разделы руководства",
    sections: [
      {
        title: "Настройка библиотеки",
        body: [
          "Выполните команду «Открыть библиотеку» или нажмите значок книги. Для новой библиотеки используйте предложенную папку GlossTrail/ или выберите другую папку в Vault. Можно начать с демонстрационной книги EPUB или создать пустую библиотеку. Если у вас уже есть библиотека GlossTrail, выберите её исходную папку. Перед продолжением проверьте путь.",
          "Кнопка + в библиотеке импортирует файлы EPUB. Импортированными книгами управляет текущая библиотека. Если в проводнике Vault файлы EPUB открывает другой плагин, открывайте импортированные книги из этой библиотеки.",
        ],
      },
      {
        title: "Чтение и заметки",
        body: [
          "Откройте книгу по её карточке. В меню читалки доступны оглавление, поиск, закладки, выделения и настройки оформления. В настройках чтения выберите страницы или прокрутку. В постраничном режиме нажимайте по бокам текста для перелистывания.",
          "Выделите отрывок, чтобы добавить выделение или заметку либо скопировать цитату. Позиции и записи чтения сохраняются в рабочей области. В управляемых Markdown-заметках могут быть ссылки «Вернуться к тексту», которые открывают нужное место книги.",
        ],
      },
      {
        title: "Обновление и перенос библиотеки",
        body: [
          "Перед обновлением плагина или сменой устройства в разделе резервного копирования и восстановления создайте полную копию. Сохраните её в доступном после переноса месте. Полная копия включает исходные книги, записи чтения и управляемые Markdown-заметки.",
          "После обновления откройте библиотеку и проверьте её путь. Используйте исходную папку, например ob-ebook/ или ранее выбранную папку. Если старая вкладка читалки не открывается, откройте ту же книгу по её карточке в этой библиотеке. Перед закрытием старой вкладки проверьте сохранённую позицию чтения, заметки и закладки. Сохраните прежнюю рабочую область и используйте существующие записи книг.",
        ],
      },
      {
        title: "Восстановление копии или оригинала книги",
        body: [
          "Откройте панель резервного копирования и восстановления, выберите архив и проверьте операцию и папку назначения перед подтверждением. Если рабочая область не прошла проверку, проверьте указанную папку и идентификатор. Используйте повторную проверку или восстановление рабочей области, когда эти команды доступны.",
          "Если исходный файл книги отсутствует или изменился, найдите нужный EPUB через операции с оригиналом или резервную копию. Сохраните имеющиеся заметки и состояние чтения. Для просмотра содержимого архива используйте его копию.",
        ],
      },
      {
        title: "Копирование диагностики",
        body: [
          "При проблеме с читалкой выберите в палитре «Копировать диагностику», если команда доступна. В отчёт входят сведения о сборке, состоянии плагина и некоторых последних событиях. Также в нём могут быть идентификатор книги и данные о раскладке.",
          "Если рабочая область не проходит проверку или восстановление, выберите «Копировать диагностику рабочего пространства», когда команда доступна. В отчёте могут быть относительные имена файлов и папок Vault. Текст книг и заметок опускается. Команды используют буфер обмена. Просмотрите отчёт перед отправкой.",
        ],
      },
      {
        title: "Буфер обмена и перевод",
        body: [
          "Операции с библиотекой, чтение, заметки и резервные копии используют локальные данные. При копировании отрывка, цитаты, перевода или диагностики запрошенные данные попадают в буфер обмена. Место вставки выбираете вы.",
          "Перевод по умолчанию выключен. Включите его в настройках плагина, выберите язык, выделите отрывок и нажмите «Перевести» в меню выделения. Выбранный текст и параметры языка отправляются Google по адресу translate.googleapis.com. Длинный отрывок может передаваться несколькими запросами.",
        ],
      },
    ],
  },
};
