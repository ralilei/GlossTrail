export type CleanroomLocale = "en" | "ru" | "zh-CN";
export type PlaceholderToken = "{0}" | "{1}";

export interface CleanroomI18nRecord {
  readonly keySha8: string;
  readonly placeholders: readonly PlaceholderToken[];
  readonly lengthBudget: Readonly<{ en: number; ru: number }>;
  readonly en: string;
  readonly ru: string;
  readonly "zh-CN": string;
}

const entry = (
  keySha8: string,
  enBudget: number,
  ruBudget: number,
  placeholders: readonly PlaceholderToken[],
  en: string,
  ru: string,
  zhCN: string,
): CleanroomI18nRecord => Object.freeze({
  keySha8,
  placeholders: Object.freeze([...placeholders]),
  lengthBudget: Object.freeze({ en: enBudget, ru: ruBudget }),
  en,
  ru,
  "zh-CN": zhCN,
});

const records = {
  "I18N-001": entry("0e5c5b12", 15, 14, [], "Use host theme", "Тема Obsidian", "跟随主程序主题"),
  "I18N-002": entry("6c149c20", 14, 17, [], "Reader layout", "Макет чтения", "阅读版式"),
  "I18N-003": entry("fc591ee1", 18, 13, [], "Target language", "Язык перевода", "目标语言"),
  "I18N-004": entry("aec799c7", 18, 18, [], "Reading stats", "Статистика чтения", "阅读统计"),
  "I18N-005": entry("f3f80d52", 10, 12, [], "Daily goal", "Цель на день", "每日目标"),
  "I18N-006": entry("43ecbdee", 12, 15, [], "Goal met", "Цель достигнута", "已达成目标"),
  "I18N-007": entry("04ba4b65", 14, 17, [], "Open settings", "Открыть настройки", "打开设置"),
  "I18N-008": entry("915d0166", 17, 32, [], "Device sync", "Синхронизация устройств", "跨设备同步"),
  "I18N-009": entry("11e9037f", 12, 18, [], "Open Library", "Открыть библиотеку", "打开书库"),
  "I18N-010": entry("66e7853c", 16, 17, [], "Recent books", "Недавние книги", "最近阅读"),
  "I18N-011": entry("588c8850", 10, 13, [], "Close book", "Закрыть книгу", "关闭书籍"),
  "I18N-012": entry("e3b326fa", 127, 128, [], "Choose a vault folder for exported highlights. Leave blank to save at the vault root; for example, use Reading/Highlights.", "Выберите папку заметок для цитат. Пустое поле сохранит их в корне хранилища; пример: Reading/Highlights.", "选择摘录笔记的保存文件夹。留空时存入库根目录，例如 Reading/Highlights。"),
  "I18N-013": entry("e25e465e", 155, 163, [], "Optionally choose a note template. Templater syntax is applied when that plugin is available; otherwise the built-in note format is used.", "Можно выбрать шаблон заметки. Синтаксис Templater применяется, если плагин доступен; иначе используется встроенный формат.", "可选用模板文件。安装 Templater 时会处理其模板语法，否则使用内置笔记格式。"),
  "I18N-014": entry("8bb72125", 30, 35, ["{0}"], "{0}% progress mark", "Закладка: {0}%", "进度书签：{0}%"),
  "I18N-015": entry("db707927", 44, 43, [], "Ask before adding metadata", "Запрашивать метаданные", "添加元数据前询问"),
  "I18N-016": entry("a477a84e", 239, 225, [], "Save exported highlight notes beside the book folder. A folder chosen here takes priority; when none is selected, notes go to the vault root.", "Сохраняйте заметки с цитатами рядом с папкой книги. Выбранная здесь папка важнее; если она не задана, используется корень хранилища.", "将摘录笔记保存在书籍文件夹旁。此处指定的文件夹优先；未指定时保存到库根目录。"),
  "I18N-017": entry("1e31eb41", 10, 14, [], "Import", "Импортировать", "导入书籍"),
  "I18N-018": entry("16110e99", 216, 224, [], "Adds a translate action for selected text. Its result stays in the reader, where you can copy or save it. Reopen the book to see a saved translation.", "Добавляет перевод выделенного текста. Результат появится в читалке: его можно скопировать или сохранить. Сохранённый перевод виден после повторного открытия книги.", "为选中文本添加翻译操作。译文会显示在阅读器中，可复制或保存；重新打开书籍即可查看已保存的译文。"),
  "I18N-019": entry("0cf33806", 59, 48, ["{0}"], "Send quote to {0}", "Цитата в «{0}»", "将摘录写入 {0}"),
  "I18N-020": entry("af517c10", 17, 20, [], "Separate files", "Отдельные файлы", "分别保存为文件"),
  "I18N-021": entry("4c1d5c24", 26, 23, [], "Append to book note", "Добавить в заметку", "追加到书籍笔记"),
  "I18N-022": entry("0580df55", 22, 27, [], "Ask for note title", "Спрашивать заголовок", "询问笔记标题"),
  "I18N-023": entry("28f86db8", 16, 18, [], "Back to reader", "Назад к чтению", "返回阅读器"),
  "I18N-024": entry("a7af7f36", 212, 211, [], "The title dialog starts with an editable suggestion. If you skip it, the selected passage itself becomes the filename.", "В окне заголовка показан редактируемый вариант. Если пропустить ввод, именем файла станет выделенный отрывок.", "标题窗口会预填可编辑的建议名称。跳过输入时，将直接用选中的段落作为文件名。"),
  "I18N-025": entry("c42e2dca", 17, 18, ["{0}"], "Removed {0}", "Удалено: {0}", "已移除 {0}"),
  "I18N-026": entry("710c52a4", 19, 21, ["{0}"], "Book {0} not found", "Книга {0} не найдена", "未找到书籍 {0}"),
  "I18N-027": entry("5a35d549", 15, 15, [], "Remove color", "Убрать цвет", "清除颜色"),
  "I18N-028": entry("b3046e8b", 14, 13, [], "Close reader", "Закрыть книгу", "关闭阅读器"),
  "I18N-029": entry("c969fb89", 22, 23, [], "Annotate this quote", "Заметка к цитате", "为摘录添加注释"),
  "I18N-030": entry("f80ae1c8", 15, 18, [], "Note cleared", "Заметка очищена", "注释已清除"),
  "I18N-031": entry("dbb46c26", 13, 20, [], "Note saved", "Заметка сохранена", "注释已保存"),
  "I18N-032": entry("58d73ef4", 8, 13, [], "Copied", "Скопировано", "已复制"),
  "I18N-033": entry("7d3a1690", 15, 22, [], "Copy as quote", "Копировать цитатой", "复制为引文"),
  "I18N-034": entry("b0ac9cea", 9, 16, [], "Copy text", "Копировать текст", "复制文本"),
  "I18N-035": entry("e61283ca", 16, 18, [], "Copy result", "Копировать перевод", "复制译文"),
  "I18N-036": entry("d5cb934f", 14, 22, [], "Copy failed", "Не удалось скопировать", "复制失败"),
  "I18N-037": entry("605ae31a", 25, 24, [], "Book deletion failed", "Не удалось удалить книгу", "删除书籍失败"),
  "I18N-038": entry("c160ff4e", 78, 59, [], "Translation needs a connection. Check your network, then try again.", "Нет связи для перевода. Проверьте сеть и повторите попытку.", "翻译服务连接失败。请检查网络后重试。"),
  "I18N-039": entry("0a02d581", 26, 32, [], "Comment could not be saved", "Не удалось сохранить заметку", "无法保存注释"),
  "I18N-040": entry("6e0ccb93", 30, 28, [], "Create notes from highlights", "Создание заметок из цитат", "从标注创建笔记"),
  "I18N-041": entry("cb5f3545", 15, 21, [], "New quote note", "Заметка к цитате", "新建摘录笔记"),
  "I18N-042": entry("c60b4414", 20, 20, ["{0}"], "Creating {0} notes…", "Заметок: {0}…", "正在创建 {0} 条笔记…"),
  "I18N-043": entry("9ccfe250", 19, 19, [], "Daily reading goal", "Цель: минут в день", "每日阅读时长目标"),
  "I18N-044": entry("d40885e8", 24, 27, [], "Default comment color", "Цвет заметки по умолчанию", "默认注释颜色"),
  "I18N-045": entry("1baf99db", 11, 13, [], "Delete book", "Удалить книгу", "删除书籍"),
  "I18N-046": entry("03c52100", 12, 14, [], "Delete book?", "Удалить книгу?", "删除这本书？"),
  "I18N-047": entry("5fb95768", 16, 17, [], "Delete highlight", "Удалить выделение", "删除标注"),
  "I18N-048": entry("85eb9060", 42, 47, [], "Drop book files here to add them.", "Перетащите сюда файлы книг.", "将书籍文件拖到此处以导入。"),
  "I18N-049": entry("4f346f77", 12, 20, [], "Edit note", "Изменить заметку", "编辑注释"),
  "I18N-050": entry("fa2ac57c", 15, 16, [], "No quote text", "Цитата пуста", "没有摘录文本"),
  "I18N-051": entry("b0baa6d6", 162, 175, [], "Example: a brief comment appears beneath the quote in an exported note, preserving context without interrupting the passage.", "Например, краткая заметка в экспортированном файле располагается под цитатой и сохраняет контекст, не прерывая текст.", "例如，导出的笔记会在摘录下方显示简短注释，保留上下文且不打断原文。"),
  "I18N-052": entry("3e062e79", 21, 30, ["{0}"], "Export {0} highlights", "Экспортировать: {0}", "导出 {0} 条标注"),
  "I18N-053": entry("6f6216a5", 23, 30, [], "Add quote to book note", "Добавить цитату в заметку", "将摘录添加到书籍笔记"),
  "I18N-054": entry("82ad655c", 10, 16, [], "Support:", "Поддержка:", "支持："),
  "I18N-055": entry("b7e536bb", 20, 23, [], "Notes folder", "Папка заметок", "笔记文件夹"),
  "I18N-056": entry("615f768d", 59, 50, ["{0}"], "Ignored {0} folders; only book files can be added.", "Пропущено папок: {0}; только файлы книг.", "已忽略 {0} 个文件夹；这里只能导入书籍文件。"),
  "I18N-057": entry("6d784d95", 9, 13, [], "Text size", "Размер текста", "文字大小"),
  "I18N-058": entry("6f0b7b80", 174, 157, [], "In the note dialog, enter a title, choose a folder, and add tags. These choices are available when the title prompt is enabled.", "В окне заметки задайте заголовок, папку и теги. Эти поля доступны, если включён запрос заголовка.", "在笔记窗口中填写标题、选择文件夹并添加标签。启用标题提示后可设置这些选项。"),
  "I18N-059": entry("47e1aaa2", 30, 26, [], "e.g. reading notes", "например, заметки", "例如：阅读笔记"),
  "I18N-060": entry("09d0a802", 48, 40, ["{0}"], "Found {0}; matches are highlighted in the text.", "Найдено: {0}; совпадения отмечены.", "找到 {0} 处；匹配内容已标出。"),
  "I18N-061": entry("7ecbeceb", 10, 18, [], "Go to page", "Перейти к странице", "跳转到页码"),
  "I18N-062": entry("a54685b1", 137, 140, [], "The public translation service may briefly limit requests. Wait a moment before retrying; repeated attempts can take longer to succeed.", "Общедоступный переводчик иногда временно ограничивает запросы. Подождите немного и повторите попытку; частые повторы могут замедлить ответ.", "公共翻译服务可能会暂时限制请求。请稍等片刻再试；频繁重试可能会延长等待时间。"),
  "I18N-063": entry("b42ab4ff", 39, 32, [], "Select a color first", "Сначала выберите цвет", "请先选择颜色"),
  "I18N-064": entry("cf4e8cea", 184, 176, [], "Select a passage, open its context menu, and choose the note action. Enter a title, folder, and tags in the dialog before saving.", "Выделите фрагмент, откройте контекстное меню и выберите создание заметки. Перед сохранением задайте заголовок, папку и теги.", "选择一段文字，打开上下文菜单并选择笔记操作。保存前可在对话框中填写标题、文件夹和标签。"),
  "I18N-065": entry("ad7d73e0", 19, 20, [], "Highlight not found", "Выделение не найдено", "未找到标注位置"),
  "I18N-066": entry("ab14bf3c", 14, 14, [], "Highlight text", "Выделить текст", "文本标注"),
  "I18N-067": entry("d2b0dcc1", 14, 13, ["{0}"], "Marked: {0}", "Отмечено: {0}", "已标记：{0}"),
  "I18N-068": entry("d7717760", 151, 151, [], "Inline comments sit below a quote; separate note files can be organized and linked later.", "Встроенная заметка отображается под цитатой; отдельные файлы можно упорядочить и связать позднее.", "行内注释显示在摘录下方；独立笔记可另行整理并建立链接。"),
  "I18N-069": entry("6c0efcd2", 20, 19, [], "Notes and exports", "Заметки и экспорт", "笔记与导出"),
  "I18N-070": entry("60752d3b", 85, 82, [], "Your reports help shape upcoming improvements.", "Ваши отзывы помогают планировать улучшения.", "你的反馈将帮助我们规划后续改进。"),
  "I18N-071": entry("6e77ec3e", 143, 129, [], "Exports group passages by chapter, add page references, and place comments beside their related quotes.", "Экспорт группирует фрагменты по главам, добавляет номера страниц и комментарии рядом с цитатами.", "导出内容按章节分组，附带页码，并将注释放在对应摘录旁。"),
  "I18N-072": entry("41878d09", 13, 14, [], "Widen covers", "Шире обложки", "加宽封面"),
  "I18N-073": entry("67871a2e", 21, 22, [], "Preparing pages…", "Подготовка страниц…", "正在分页…"),
  "I18N-074": entry("f65c28e5", 14, 14, [], "Match Obsidian", "Тема Obsidian", "跟随 Obsidian 外观"),
  "I18N-075": entry("30460173", 26, 29, [], "Export highlights to notes", "Экспорт выделений в заметки", "将标注导出到笔记"),
  "I18N-076": entry("a7381147", 25, 26, [], "Create a quote note", "Создать заметку к цитате", "创建摘录笔记"),
  "I18N-077": entry("0342560d", 141, 146, [], "Send feedback without an account. Reports about bugs or mobile usability help us choose what to improve next.", "Можно сообщить о проблеме или неудобстве на телефоне без учётной записи. Такие отзывы помогают выбрать дальнейшие улучшения.", "无需账户即可反馈。报告错误或移动端使用问题，有助于确定后续改进方向。"),
  "I18N-078": entry("af9469c2", 41, 62, [], "No book note; files will be separate.", "Нет заметки книги: будут созданы отдельные файлы.", "未关联书籍笔记：将创建多个独立文件。"),
  "I18N-079": entry("4b820530", 52, 53, [], "No chapters are available in this book's contents.", "В оглавлении книги нет разделов.", "本书目录中没有可显示的章节。"),
  "I18N-080": entry("0c4ba345", 17, 16, [], "Select one item", "Выберите пункт", "请至少选择一项"),
  "I18N-081": entry("fc3fd21b", 51, 56, [], "Set a Markdown book note in settings first.", "Сначала укажите заметку книги в настройках.", "请先在设置中关联书籍 Markdown 笔记。"),
  "I18N-082": entry("d41c129f", 12, 15, [], "Note created", "Заметка создана", "笔记已创建"),
  "I18N-083": entry("9833befc", 18, 20, ["{0}"], "Created {0} notes", "Создано заметок: {0}", "已创建 {0} 条笔记"),
  "I18N-084": entry("0c04634f", 31, 33, ["{0}", "{1}"], "Created {0}; {1} failed", "Готово: {0}, ошибок: {1}", "已创建 {0} 条，失败 {1} 条"),
  "I18N-085": entry("9f5cac3c", 13, 17, [], "No matches", "Совпадений нет", "没有匹配项"),
  "I18N-086": entry("24974abe", 12, 18, [], "Open library", "Открыть библиотеку", "打开书库"),
  "I18N-087": entry("3fcf5558", 37, 35, [], "Open library in a new window", "Открыть библиотеку в новом окне", "在新窗口中打开书库"),
  "I18N-088": entry("7061cff3", 210, 225, [], "The Highlights panel lists saved passages as jump targets. Open a row to move to its place in the book, edit its inline comment, or export selected highlights to notes.", "На панели цитат показаны сохранённые фрагменты и переходы к ним. Откройте запись, чтобы перейти к тексту, изменить заметку или экспортировать выбранные цитаты.", "标注面板列出已保存的摘录，可跳转到原文。打开条目可编辑行内注释，也可将选中的标注导出为笔记。"),
  "I18N-089": entry("cfeae178", 18, 13, [], "Two-page spread", "Две страницы", "双页排版"),
  "I18N-090": entry("e1f5210c", 189, 193, [], "Set a template path, for example Templates/Quote.md. If the file is missing or the path is blank, the built-in note format is used.", "Укажите путь к шаблону, например Templates/Quote.md. Если файл не найден или поле пусто, будет применён встроенный формат заметки.", "设置模板路径，例如 Templates/Quote.md。路径为空或文件不存在时，将使用内置笔记格式。"),
  "I18N-091": entry("07847cb9", 20, 21, [], "Vertical alignment", "По вертикали", "垂直对齐"),
  "I18N-092": entry("b6451e24", 39, 47, [], "Quote copied for notes", "Цитата скопирована для заметки", "引文已复制，可粘贴到笔记"),
  "I18N-093": entry("b3f07f0e", 14, 18, [], "Go back", "Вернуться назад", "返回原处"),
  "I18N-094": entry("64704961", 16, 18, [], "Rebuild pages", "Пересчёт страниц", "重新分页"),
  "I18N-095": entry("aafa2da0", 153, 145, [], "On desktop, right-click a passage to create a templated note with a link back to its location in the book.", "На компьютере нажмите фрагмент правой кнопкой, чтобы создать заметку по шаблону со ссылкой на место в книге.", "在桌面端右键点击段落，可按模板创建笔记并附上返回书中位置的链接。"),
  "I18N-096": entry("42ad6a21", 100, 103, [], "Press Ctrl/Cmd+Enter to save. Submitting an empty comment removes it from the highlight.", "Нажмите Ctrl/Cmd+Enter для сохранения. Пустой комментарий удаляет заметку, но не выделение.", "按 Ctrl/Cmd+Enter 保存。提交空注释会移除注释，但保留标注。"),
  "I18N-097": entry("f7565a79", 14, 12, [], "Search library", "Поиск книг", "搜索书库"),
  "I18N-098": entry("263ec353", 15, 14, [], "Search in book", "Поиск в книге", "书内搜索"),
  "I18N-099": entry("2fa83ad2", 26, 30, [], "Use an automatic title", "Автоматический заголовок", "自动生成标题"),
  "I18N-100": entry("9d1a00a6", 14, 14, [], "Narrow covers", "Узкие обложки", "缩窄封面"),
  "I18N-101": entry("79f19928", 13, 13, [], "Start reading", "Начать чтение", "开始阅读"),
  "I18N-102": entry("e299c21c", 12, 17, [], "Add bookmark", "Добавить закладку", "添加进度书签"),
  "I18N-103": entry("087dc649", 151, 179, [], "Tap an existing highlight to copy or translate its quote, edit the comment, change its color, or remove the mark.", "Нажмите на сохранённое выделение, чтобы скопировать или перевести цитату, изменить заметку, цвет либо удалить отметку.", "点击已有标注，可复制或翻译摘录、编辑注释、更改颜色或移除标记。"),
  "I18N-104": entry("f66b0c5e", 48, 49, [], "Pinch or double-tap to zoom; tap to close.", "Жест: масштаб; касание: закрыть.", "双指或双击缩放；轻触关闭。"),
  "I18N-105": entry("9a5e5afe", 14, 19, [], "Justify text", "По ширине", "两端对齐"),
  "I18N-106": entry("963e3e49", 339, 351, [], "Choose saved passages in the multi-highlight export dialog. Previously exported items can be skipped to prevent duplicates. Send selected quotes to one shared book note, or create a separate linked note for each passage.", "В окне экспорта выберите нужные фрагменты. Уже отправленные записи можно пропустить, чтобы не создавать копии. Сохраните цитаты в общей заметке книги или создайте отдельные связанные заметки.", "在多条标注导出窗口中选择摘录。可跳过已导出的项目以避免重复。将内容写入同一书籍笔记，或为每段摘录创建独立的关联笔记。"),
  "I18N-107": entry("d6c2b5a6", 105, 109, [], "Comments stay with highlights; clearing one removes only the comment.", "Комментарий хранится с выделением; его очистка не удаляет сам фрагмент.", "注释会与标注一起保存；清除注释不会移除摘录标记。"),
  "I18N-108": entry("fb9927ca", 133, 112, [], "Folder and tag choices can carry into future notes. The title may be shortened, but the passage body is kept in full.", "Папка и теги сохраняются для новых заметок. Заголовок можно сократить, текст цитаты остаётся целиком.", "文件夹和标签可沿用到后续笔记。标题可缩短，但摘录正文会完整保留。"),
  "I18N-109": entry("fd85e723", 200, 185, [], "Folder suggestions appear as you type, and comma-separated tag suggestions retain earlier choices for reuse.", "Папка подсказывается при вводе, а варианты тегов через запятую учитывают ранее выбранные значения.", "输入时会提示文件夹；逗号分隔的标签建议会保留先前选择以便复用。"),
  "I18N-110": entry("93d457e9", 112, 82, [], "Choose a language above. Saved translations appear below the original passage when enabled.", "Выберите язык выше. Сохранённый перевод появится под исходным фрагментом.", "请在上方选择语言。启用后，已保存的译文会显示在原文下方。"),
  "I18N-111": entry("fbc439bb", 162, 153, [], "When automatic titles are enabled, names stop at a word boundary. Otherwise, the full passage is used for the filename.", "При автозаголовке имя обрезается по границе слова. Иначе именем файла станет весь фрагмент.", "启用自动标题时，会在词语边界截断名称；否则使用完整段落作为文件名。"),
  "I18N-112": entry("e5792a0d", 82, 78, ["{0}"], "Translation request failed (HTTP {0}).", "Ошибка перевода (HTTP {0}).", "翻译请求失败（HTTP {0}）。"),
  "I18N-113": entry("679623e3", 31, 24, [], "No translation was returned.", "Перевод не получен.", "未返回译文。"),
  "I18N-114": entry("f34bc8c7", 144, 148, [], "Use one shared book note for all exports, or create separate quote notes linked back to the book.", "Собирайте экспорт в одной заметке книги или создавайте отдельные заметки с обратной ссылкой.", "可将导出内容集中到一篇书籍笔记，也可分别创建并链接回书籍的摘录笔记。"),
  "I18N-115": entry("63f28ffe", 28, 27, [], "Type 2+ characters", "Введите от 2 символов", "请输入至少 2 个字符"),
  "I18N-116": entry("d67d5462", 34, 32, [], "Use full passage as filename", "Весь фрагмент — имя файла", "使用完整段落作为文件名"),
  "I18N-117": entry("0e98c2e5", 25, 18, [], "Search this book", "Поиск по книге", "搜索本书"),
  "I18N-118": entry("ef032880", 171, 176, [], "Each quote note can link back to the unified book note, making a passage easy to open from the shared collection.", "Каждая заметка с цитатой может ссылаться на общую заметку книги, чтобы быстро открыть фрагмент из подборки.", "每篇摘录笔记都可链接回统一的书籍笔记，方便从汇总内容中打开原文。"),
  "I18N-119": entry("a6fcf212", 214, 236, [], "Keep per-quote notes in a separate folder, or place them beside the shared book note. The first choice separates passages; the second keeps book material together.", "Храните заметки к отдельным цитатам в своей папке или рядом с общей заметкой книги. Первый вариант разделяет фрагменты, второй собирает материалы книги вместе.", "可将每段摘录的笔记放入独立文件夹，或放在统一书籍笔记旁边。前者按摘录分开保存，后者将同一本书的资料集中管理。"),
  "I18N-120": entry("950754f9", 153, 172, [], "Adding a comment directly can create a highlight automatically, keeping the annotation anchored to the selected passage.", "При добавлении заметки можно автоматически создать выделение, чтобы комментарий был привязан к выбранному фрагменту.", "直接添加注释时可自动创建标注，使注释始终关联到选中的段落。"),
  "I18N-121": entry("e7afd24f", 32, 29, [], "Write a note about this passage…", "Заметка к фрагменту…", "写下这段文字的注释…"),
  "I18N-122": entry("379c310d", 13, 13, ["{0}", "{1}"], "{0}h {1}m", "{0} ч {1} мин", "{0}小时{1}分"),
  "I18N-123": entry("8027f432", 18, 15, [], "Interface language", "Язык интерфейса", "界面语言"),
  "I18N-124": entry("30ff2453", 20, 18, [], "Open reading library", "Открыть библиотеку", "打开阅读书库"),
} satisfies Readonly<Record<SpecID, CleanroomI18nRecord>>;

export const SPEC_IDS = Object.freeze([
  "I18N-001", "I18N-002", "I18N-003", "I18N-004", "I18N-005", "I18N-006", "I18N-007", "I18N-008", "I18N-009", "I18N-010",
  "I18N-011", "I18N-012", "I18N-013", "I18N-014", "I18N-015", "I18N-016", "I18N-017", "I18N-018", "I18N-019", "I18N-020",
  "I18N-021", "I18N-022", "I18N-023", "I18N-024", "I18N-025", "I18N-026", "I18N-027", "I18N-028", "I18N-029", "I18N-030",
  "I18N-031", "I18N-032", "I18N-033", "I18N-034", "I18N-035", "I18N-036", "I18N-037", "I18N-038", "I18N-039", "I18N-040",
  "I18N-041", "I18N-042", "I18N-043", "I18N-044", "I18N-045", "I18N-046", "I18N-047", "I18N-048", "I18N-049", "I18N-050",
  "I18N-051", "I18N-052", "I18N-053", "I18N-054", "I18N-055", "I18N-056", "I18N-057", "I18N-058", "I18N-059", "I18N-060",
  "I18N-061", "I18N-062", "I18N-063", "I18N-064", "I18N-065", "I18N-066", "I18N-067", "I18N-068", "I18N-069", "I18N-070",
  "I18N-071", "I18N-072", "I18N-073", "I18N-074", "I18N-075", "I18N-076", "I18N-077", "I18N-078", "I18N-079", "I18N-080",
  "I18N-081", "I18N-082", "I18N-083", "I18N-084", "I18N-085", "I18N-086", "I18N-087", "I18N-088", "I18N-089", "I18N-090",
  "I18N-091", "I18N-092", "I18N-093", "I18N-094", "I18N-095", "I18N-096", "I18N-097", "I18N-098", "I18N-099", "I18N-100",
  "I18N-101", "I18N-102", "I18N-103", "I18N-104", "I18N-105", "I18N-106", "I18N-107", "I18N-108", "I18N-109", "I18N-110",
  "I18N-111", "I18N-112", "I18N-113", "I18N-114", "I18N-115", "I18N-116", "I18N-117", "I18N-118", "I18N-119", "I18N-120",
  "I18N-121", "I18N-122", "I18N-123", "I18N-124",
] as const);

export type SpecID = typeof SPEC_IDS[number];

export const CLEANROOM_REWRITTEN_124: Readonly<Record<SpecID, CleanroomI18nRecord>> = Object.freeze(records);

export function getCleanroomI18nRecord(specId: SpecID): CleanroomI18nRecord {
  return CLEANROOM_REWRITTEN_124[specId];
}

export function cleanroomText(
  locale: CleanroomLocale,
  specId: SpecID,
  ...args: readonly unknown[]
): string {
  const template = CLEANROOM_REWRITTEN_124[specId][locale];
  return template.replace(/\{(\d+)\}/g, (token, rawIndex: string) => {
    const value = args[Number(rawIndex)];
    if (value === null || value === undefined) return token;
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" || typeof value === "symbol") {
      return String(value);
    }
    return Object.prototype.toString.call(value);
  });
}

function tokensIn(message: string): readonly PlaceholderToken[] {
  return Array.from(message.matchAll(/\{(\d+)\}/g), (match) => `{${match[1]}}` as PlaceholderToken)
    .sort();
}

export function validateCleanroomI18n(): readonly string[] {
  const errors: string[] = [];
  const actualIds = Object.keys(CLEANROOM_REWRITTEN_124).sort();
  const expectedIds = [...SPEC_IDS].sort();
  if (actualIds.length !== 124 || actualIds.some((id, index) => id !== expectedIds[index])) {
    errors.push("Expected exactly I18N-001 through I18N-124.");
  }

  for (const specId of SPEC_IDS) {
    const item = CLEANROOM_REWRITTEN_124[specId];
    const expectedTokens = [...item.placeholders].sort();
    if (!/^[0-9a-f]{8}$/.test(item.keySha8)) {
      errors.push(`${specId}: keySha8 must be eight lowercase hexadecimal characters.`);
    }
    for (const locale of ["en", "ru", "zh-CN"] as const) {
      const actualTokens = tokensIn(item[locale]);
      if (actualTokens.length !== expectedTokens.length || actualTokens.some((token, index) => token !== expectedTokens[index])) {
        errors.push(`${specId}/${locale}: placeholder tokens do not match metadata.`);
      }
    }
    if (item.en.length > item.lengthBudget.en) errors.push(`${specId}/en: exceeds its ${item.lengthBudget.en}-character budget.`);
    if (item.ru.length > item.lengthBudget.ru) errors.push(`${specId}/ru: exceeds its ${item.lengthBudget.ru}-character budget.`);
  }

  return Object.freeze(errors);
}
