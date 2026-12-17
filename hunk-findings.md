# Hunk terminal-window integration findings

Досліджено 2026-12-17. Джерела: official docs, installed Ghostty 1.4.0 docs, release metadata й локальний core; Hunk локально не запускався. Поточний stable release Hunk — **v0.26.0** (2026-12-14); CLI reference згенеровано з command metadata, які використовує сам Hunk, але flags інстальованої версії треба звіряти з `hunk --help`. [6][14]

Рекомендований сценарій — interactive Hunk TUI у **новому вікні terminal emulator**, не в браузері. `--web`, `--no-open` і browser-oriented дизайн до рекомендацій не входять.

## 1. Рекомендований інтерфейс

**Для MVP запускати terminal-native `hunk diff/show/patch`; нове вікно створює terminal emulator, а не Hunk.** Hunk типово відкриває термінальний UI, а його публічний CLI, згенерований із command metadata, не документує flag або API для створення нового terminal-emulator window. [6]

Для встановленого Ghostty 1.4.0 GTK первинний argv:

```text
ghostty +new-window --working-directory=<abs-cwd> --title=<title> -e hunk <args...>
```

`+new-window` відкриває нове вікно у вже запущеному екземплярі Ghostty через native IPC; `--working-directory` задає cwd, `--title` необов’язковий, а `-e` має стояти після всіх Ghostty options, бо всі наступні токени стають command argv без shell expansion. [15][16] **Inference:** передавати токени через direct `spawn`, не через shell string. `+new-window` є **GTK-only** і доступний від Ghostty 1.2.0. [15] У поточному середовищі спостережено `TERM_PROGRAM=ghostty`; встановлена версія — 1.4.0 stable, GTK. [16][17]

**Inference — мінімальний configurable launcher contract:** `{ executable, argvTemplate, cwd, env: inherit + optional overlay }`. Backend template містить new-window, cwd і direct-command flags цього емулятора; `{cwd}`/`{title}` замінюють один цілий argv token, `{command...}` розгортає `["hunk", ...args]` у separate tokens. Запуск — direct `spawn` без shell interpolation. Універсальної new-window команди немає: кожен terminal backend має власний template. [9][15][16]

## 2. Terminal-only Hunk argv

| Потреба | Hunk argv після `-e` |
| --- | --- |
| Поточний worktree, live reload | `hunk diff --watch` [7][9] |
| Два Git endpoints | `hunk diff <from> <to>` [6][7] |
| Один target + pathspec | `hunk diff <target> -- <pathspec...>` [6][7] |
| Commit/ref | `hunk show <target> [-- <pathspec...>]` [6][7] |
| Два concrete files | `hunk diff --files <left> <right>`; можна додати `--watch` [6][8][9] |
| Синтетичний багатофайловий patch | `hunk patch <abs-patch-file> --watch` [8][9] |

Два позиційні аргументи `diff` завжди означають revision endpoints; для двох concrete files потрібен `--files`, а pathspecs ідуть після `--`. [6][7] `--watch` вимагає interactive terminal і input, який Hunk може відкрити повторно. [9]

`hunk patch -` читає stdin як snapshot, який не можна watch-ити; stdin patches також не входять до terminal resume scope. [8][9][13] **Inference:** для синтетичного patch матеріалізувати unified diff у durable file, передати absolute path одним argv token і тримати файл, доки триває watch/reload; не використовувати shell pipe у новому вікні. [8][9]

## 3. Мапінг на `safe-change-plugin`

`safe-change-plugin` зберігає `path`, `base`, `loopStart`, а стан після finalize додає `loopEnd`, `preMergeHead`, `finalHead`; diff/patch model у types немає. [1] `loopStart` записується на feature HEAD перед code loop; `loopEnd` — перед merge; `preMergeHead` — на original branch перед merge; `finalHead` — після merge. [2][3]

**Inference, не наявна product behavior і не verified mapping:** [1][2][3][5][7]

| Бажаний review | Hunk argv |
| --- | --- |
| Лише code-change loop | `hunk diff <loopStart> <loopEnd>` |
| Усі committed changes транзакції | `hunk diff <base> <finalHead>` |
| Original-branch changes між створенням гілки і merge | `hunk diff <base> <preMergeHead>` |

Ці ranges треба затвердити й перевірити на fixture repository. `change.path` — єдиний saved worktree path; resolution усіх refs із вибраного cwd також потребує smoke test. [1][3] Поточний буферизований Git helper на `execFile` не є terminal-window launcher; **Inference:** потрібен окремий direct-argv `spawn` адаптер. [4]

## 4. Live control саме термінального review

Кожен звичайний Hunk TUI реєструється у loopback daemon; `hunk session` знаходить зареєстроване вікно й надсилає йому review actions. [10] Discovery: `hunk session list --json`, `hunk session get --repo <path>` і `hunk session context --repo <path>`; за кількох вікон у repo потрібен явний session ID. [10]

| Операція | Інтерфейс |
| --- | --- |
| Читання review | `hunk session review --repo <path> --json`; опції `--include-notes`, `--include-patch` [10] |
| Навігація | `hunk session navigate`: file + 1-based hunk, old/new line, comment ID, next/previous comment [10] |
| Заміна diff у live TUI | `hunk session reload --repo <path> -- diff <target>` або `... -- show <target>`; nested command лише після `--` [10] |
| Коментарі | `hunk session comment add/list/rm/clear`; `comment apply --stdin` приймає `{ "comments": [...] }` і валідовує batch до mutation [11] |
| Highlights | `hunk session highlight add/clear`; тимчасові character-range marks, не notes [6][11] |

Notes прив’язані до вікна й видаляються при його закритті; agent notes спочатку приховані. [11] `hunk open` не реєструє review session, тому для live control потрібні `diff/show/patch`. [8] Daemon типово працює на `127.0.0.1:47657`; `HUNK_RUNTIME_DIR` і нестандартний `HUNK_MCP_PORT` мають бути однаковими в TUI та всіх викликах `hunk session`. Не вмикати `HUNK_MCP_UNSAFE_ALLOW_REMOTE`; sandbox, що блокує loopback, може приховати вікно з `session list`. [10]

**Inference:** після launch робити bounded polling `session list/get`, бо час негайної реєстрації не задокументований; не використовувати exit статус `ghostty +new-window` як ознаку закриття review, доки return/blocking semantics не перевірені. [10][15]

## 5. Суміжні API

- **Sidecar:** `--agent-context <file>` додає JSON annotations при terminal launch; file sidecar може перечитуватися з `--watch`, stdin sidecar — ні. [12] `files[]` вимагає `path`; annotations — `summary`, optional 1-based inclusive `newRange`/`oldRange`. [12] Для live dialogue публічні docs рекомендують `hunk session comment`. [11]
- **Extension:** `hunkdiff/extension` явно позначений experimental і може ламатися між minor releases; для зовнішнього new-window MVP не потрібен. [18][19]

## 6. Межі й мінімальні перевірки

- **Runtime gap:** Hunk локально не встановлено; жодного Hunk TUI або нового вікна під час дослідження не запускали. Hunk commands підтверджені official docs, Ghostty — встановленими official help/man page. [6][15][16]
- **Не перевірено:** `ghostty +new-window` не документує propagation modified environment (особливо `HUNK_RUNTIME_DIR`/`HUNK_MCP_PORT`) до вже запущеного Ghostty instance, а також return/blocking semantics. [15][16] Direct `ghostty -e hunk ...` запускає new instance, має задокументований `-e` без shell expansion і blocking behavior, тому **Inference:** це fallback для явної env/process semantics, не первинний template. [16]
- **Не перевірено:** patch-only session matching через `--repo` не підтверджений; після launch використовувати `hunk session list --json` і явний session ID. [10]
- **Gap:** exact JSON response schemas не опубліковані в переглянутих docs; не вигадувати поля. [6][10]
- **Лише inference:** три Git range mappings, cwd resolution, patch-file retention і bounded registration polling потребують smoke/fixture tests на pinned версії. [1][2][3][8][10]
- **Platform:** Ghostty template розрахований на GTK >=1.2.0; macOS та інші terminals потребують окремих backend templates. [15][16] Hunk потребує сучасний terminal із Unicode/truecolor, alternate screen, mouse protocol і OSC 52 для terminal clipboard. [13]

## Sources

[1] `core/types.ts`, working tree 2026-12-17.
[2] `core/stages/prepare-safe-change.ts`, working tree 2026-12-17.
[3] `core/stages/finalize-safe-change.ts`, working tree 2026-12-17.
[4] `core/utils.ts`, working tree 2026-12-17.
[5] `README.md`, working tree 2026-12-17.
[6] Hunk. “CLI reference.” https://www.hunk.dev/docs/reference/cli/. Updated 2026-12-12.
[7] Hunk. “Working trees and commits.” https://www.hunk.dev/docs/workflows/working-trees-and-commits/. Updated 2026-12-07.
[8] Hunk. “Files and patches.” https://www.hunk.dev/docs/workflows/files-and-patches/. Updated 2026-12-07.
[9] Hunk. “Watch mode.” https://www.hunk.dev/docs/workflows/watch-mode/. Updated 2026-12-07.
[10] Hunk. “Live session control.” https://www.hunk.dev/docs/agents/live-session-control/. Updated 2026-12-12.
[11] Hunk. “Comments and annotations.” https://www.hunk.dev/docs/agents/comments-and-annotations/. Updated 2026-12-07.
[12] Hunk. “Agent context and STML.” https://www.hunk.dev/docs/agents/agent-context-and-stml/. Updated 2026-12-05.
[13] Hunk. “Terminal and platform compatibility.” https://www.hunk.dev/docs/help/compatibility/. Updated 2026-12-12.
[14] modem-dev. “Latest Hunk GitHub release.” https://api.github.com/repos/modem-dev/hunk/releases/latest. v0.26.0, 2026-12-14.
[15] Ghostty 1.4.0. Installed `ghostty(1)` manual page, `+new-window`. file:///etc/profiles/per-user/linkava/share/man/man1/ghostty.1.gz. Read 2026-12-17.
[16] Ghostty 1.4.0. Installed `ghostty --version`, `--help`, `+show-config --default --docs`. file:///etc/profiles/per-user/linkava/bin/ghostty. Read 2026-12-17.
[17] Current OpenCode process environment. `TERM_PROGRAM=ghostty`, `XDG_CURRENT_DESKTOP=niri`. Observed 2026-12-17.
[18] Hunk. “Extensions.” https://www.hunk.dev/docs/extend/extensions/. Accessed 2026-12-17.
[19] Hunk. “Extension API.” https://www.hunk.dev/docs/extend/extension-api/. Updated 2026-12-05.
