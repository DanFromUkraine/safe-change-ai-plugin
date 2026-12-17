# Hunk integration specification

Дата: 2026-12-17. Статус: **design verified against official docs and tagged source; runtime not yet executed**. Пункти **Contract** — нормативний дизайн `safe-change-plugin`, а не обіцянки upstream. Фактичні твердження мають citations; неперевірене винесено в gaps і acceptance tests.

## 1. Scope і baseline

**Мета:** після `safe_change_finalize` відкривати committed diff у terminal-native Hunk, повторно використовувати одну live session, перемикати review range і отримувати user comments до закриття вікна.

**Initial baseline:**

- OpenCode V2 і наявний `@safe-change/opencode` server plugin.
- Hunk **v0.26.0** — latest stable на момент дослідження, опублікований 2026-12-14. [1]
- Primary launcher: **Ghostty GTK 1.4.0+**. `+new-window` існує з 1.2.0, але `-e`/`--working-directory` додано в 1.3.0, а relevant shell-integration case виправлено в 1.4.0. [2][3][4]
- Публічний `hunk ...` CLI для всіх session operations. Raw daemon HTTP не є integration contract.

**Non-goals для першої версії:** browser/`--web`, synthetic patches, concrete-file comparison, agent annotations/highlights/STML, custom Hunk extensions, automatic support інших terminal emulators і review restored uncommitted edits.

**Platform floor Hunk:** prebuilt binaries — macOS arm64/x64, Linux arm64/x64 glibc, Windows x64; npm install потребує Node 22+, x86-64 потребує SSE4.2. Відсутність prebuilt binary не означає заборону source build. [5] Primary Ghostty launcher додатково є GTK-only. [2]

## 2. Наявні inputs і review ranges

`FinalizedSafeChange` уже містить `base`, `loopStart`, `loopEnd`, `preMergeHead`, `finalHead`; поточний `safe_change_finalize` повертає відповідні три `git diff` commands. [6][7]

Hunk v0.26.0 приймає два positional revision endpoints і перетворює їх на Git two-dot `from..to`; це не merge-base `from...to`. Два positionals не інтерпретуються як filenames. [8][9][10]

**Contract — єдиний mapping:**

| `range` | `from` | `to` | Hunk argv | Зміст |
| --- | --- | --- | --- | --- |
| `agent` | `loopStart` | `loopEnd` | `hunk diff <from> <to>` | Commits після prepare, тобто code-change loop |
| `all` | `base` | `finalHead` | `hunk diff <from> <to>` | Увесь merged tree відносно початкового base |
| `original` | `base` | `preMergeHead` | `hunk diff <from> <to>` | Original-branch commits перед merge |

**Contract:**

- Review доступний лише для `phase === "finalized"`; жодних обчислень `HEAD` замість збережених OID.
- `cwd` для Hunk — absolute canonical original project root, не `change.path`. Tagged implementation використовує launch cwd для Git repository/revision resolution і розрізняє per-worktree/shared metadata. [10]
- Усі три команди є commit-to-commit reviews і не включають restored staged/unstaged/untracked edits. [10] Для них потрібен окремий майбутній workflow.
- Pathspecs не exposures у tool input. Якщо їх буде додано пізніше, вони йдуть лише після `--`: `hunk diff <from> <to> -- <pathspec...>`. [8][11]
- `--watch` не передається для immutable OID ranges. Watch mode вимагає interactive terminal і повторно доступного input. [12]
- `show`, `patch`, `--files` і extension API для цих трьох reviews не потрібні. [11]

## 3. Архітектурна межа

**Contract:** Git lifecycle залишається незмінним. Hunk integration є read-only щодо repository і не викликає `prepare`, `finalize`, `undo`, `rework`, `reset`, `stash` або `worktree remove`.

Логічні компоненти:

1. **ReviewPlanner** — pure mapping `FinalizedSafeChange + range → { from, to, cwd }`.
2. **TerminalLauncher** — direct-argv spawn інтерактивного Hunk у terminal window.
3. **HunkSessionClient** — noninteractive `hunk session ... --json` calls, parsing і validation.
4. **ReviewCoordinator** — discovery, reuse, reload, cancellation і project lock.
5. **ReviewStore** — OpenCode durable JSON metadata, окремо від core Git state.

OpenCode V2 надає namespaced JSON-Schema tools, durable plugin storage, `ctx.options` і `AbortSignal` для cancellable tool work. [13] Hunk preflight є lazy при `review`, а не під час plugin setup: відсутність Hunk не повинна ламати наявні Git lifecycle tools.

## 4. OpenCode tool contract

### 4.1 `safe_change_review`

Input JSON Schema:

```json
{
  "type": "object",
  "properties": {
    "range": { "type": "string", "enum": ["agent", "all", "original"] }
  },
  "required": ["range"],
  "additionalProperties": false
}
```

**Contract:**

1. Перевірити finalized state, побудувати range і виконати lazy preflight.
2. Увесь lifecycle виконується через наявний per-project `exclusive` lock; одна active review per project. [7]
3. Якщо stored session існує й `session get` підтверджує той самий canonical repo:
   - same `range` — повернути наявну session без нового вікна;
   - інший `range` — виконати same-window reload, див. §7.
4. Якщо stored session зникла — позначити її stale, зберегти попередній `capturedFeedback` і дозволити явний новий launch. Не стверджувати, що in-window notes відновлені.
5. Для нового launch виконати baseline discovery, terminal spawn і bounded registration discovery з §6.
6. Лише після unique registration записати active review state.
7. Повернути `sessionId`, range, exact fallback `git diff <from> <to>` і інструкцію:

   > Keep the Hunk window open. When the review is ready, return to OpenCode and send `review ready`; do not close the window before feedback is captured.

Permission: окремий action `safe_change_review` із resource original project root, а не `edit`, бо repository не змінюється. OpenCode permission API підтримує action/resources. [13]

### 4.2 `safe_change_review_feedback`

Input: `{ "type": "object", "properties": {}, "additionalProperties": false }`.

**Contract:**

1. Перевірити finalized state, stored review і збіг `changeFinalHead`.
2. Виконати `hunk session comment list <sessionId> --type user --json`.
3. Validate envelope/items за §8. Не створювати чи редагувати user notes.
4. У разі success замінити `capturedFeedback` новим snapshot із `capturedAt`, `sessionId` і **observed** `range/from/to`; це range під час capture, не доказ того, де кожен note було створено.
5. Повернути comments і `captureStatus: "best-effort"`; completeness не гарантується, див. §8.3.
6. Якщо session уже закрита:
   - повернути останній captured snapshot із `stale: true`, якщо він є;
   - інакше явна помилка `Review session is unavailable; uncaptured in-window notes cannot be recovered`.
7. Failed/invalid новий capture не перезаписує останній успішний snapshot.

Agent-authored comments, highlights, STML, sidecar та removal tools не expose-яться в MVP.

## 5. Preflight і terminal launcher

### 5.1 Preflight

**Contract:**

- Resolve `hunk` і `ghostty` до executable; для command усередині вже running Ghostty передати absolute Hunk executable, щоб не залежати від іншого `PATH`.
- Прочитати `hunk --version`; v0.26.0 — єдина initially supported contract version. Інша version → explicit unsupported-version error, доки її не пройдено runtime contract tests.
- Звірити installed `hunk diff --help` і `hunk session --help`; public reference згенерований з command metadata, але installed flags мають бути джерелом runtime truth. [8]
- Для `ghostty` перевірити GTK і `>=1.4.0`; `TERM_PROGRAM=ghostty` — лише detection hint, не доказ доступності/version.
- Missing executable, unsupported platform/version і parse failure мають різні error messages.

### 5.2 Direct-argv adapter

**Contract:** внутрішній backend contract — `{ executable, argvTemplate, cwd, env }`. Placeholders замінюють лише whole argv tokens; `{command...}` розгортається в `string[]`. Заборонені shell string, concatenation, quoting для shell і `shell: true`.

Primary Ghostty argv:

```text
ghostty +new-window --working-directory=<abs-cwd> -e <abs-hunk> diff <from> <to>
```

`-e` має бути останнім Ghostty option: усі наступні tokens є command argv. Direct `-e` disables shell expansion. [2][14] `--working-directory=<abs-cwd>` передається одним token із `=`, бо саме цю форму source нормалізує перед IPC. [2] `--title` не входить у required argv: exact title-token form у цьому дослідженні не перевірено.

`+new-window` використовує native IPC; exit 0 означає accepted IPC request, не Hunk exit і не window close. IPC/platform failure повертає non-zero. [2]

Direct fallback для явної process/env semantics:

```text
ghostty --working-directory=<abs-cwd> -e <abs-hunk> diff <from> <to>
```

Top-level `ghostty -e` створює new instance і documented як blocking until command exits. [14][15] **Contract:** review tool чекає session registration, а не завершення цього process. Process handle не використовується як review-ready signal.

### 5.3 Environment

Ghostty `+new-window` IPC payload містить arguments, але не environment map. Тому modified `HUNK_RUNTIME_DIR`/`HUNK_MCP_PORT` не можна вважати переданими у вже running instance. [16]

**Contract:** non-default Hunk runtime env спочатку або обирає direct-instance backend, або повертає explicit unsupported error. Direct env propagation має пройти smoke test до того, як ця поведінка буде вважатися підтвердженою. Жоден env var не додається мовчки лише до noninteractive session CLI, якщо TUI його не отримала.

## 6. Session discovery і identity

Кожен normal Hunk TUI реєструється у loopback daemon. Кілька windows можуть мати однаковий repo, тому `--repo` не є однозначним selector; після discovery використовується explicit `sessionId`. [17]

Tagged `session list --json` envelope — `{ "sessions": ListedSession[] }`. Для discovery доступні `sessionId`, `pid`, `cwd`, optional `repoRoot`, `launchedAt`, `inputKind`, `title`, `sourceLabel` та інші fields. [18]

**Contract — deterministic initial discovery:**

1. До launch виконати `hunk session list --json` і зберегти baseline `sessionId` set.
2. Після successful launcher spawn polling `session list --json` кожні **250 ms**, загальний timeout **10 s**, з forwarding OpenCode `AbortSignal`. Ці значення — adapter defaults, не upstream guarantees.
3. Candidate має новий `sessionId` поза baseline і canonical-realpath `repoRoot` + `cwd`, що відповідають original project root. `sourceLabel` не використовується як stable machine identity.
4. Один candidate → persist `sessionId`. Zero після timeout → `Hunk session registration timed out`, включивши останню daemon/CLI error. Кілька → `Ambiguous Hunk sessions`, без випадкового вибору.
5. Timeout/ambiguity/cancellation не запускають автоматично ще одне вікно. Already-opened window може потребувати manual close; plugin не видає це за rollback.
6. Для всіх наступних calls використовувати positional `sessionId`, а не `--repo`.

## 7. Reuse і range reload

**Contract:** на зміну range використовувати одну session:

```text
hunk session reload <sessionId> -- diff <from> <to>
```

Tagged v0.26.0 parser передає nested tokens знову через `parseCli`, а `parseDiffCommand` приймає два endpoints. [9] Public reload synopsis показує лише `diff [ref]`, тому two-endpoint reload є **source-verified, runtime-test-required**, а не повністю документованою стабільною формою. [9][17]

Reload зберігає notes; після content change anchors можуть бути marked stale в UI. Reviewed JSON schema не має machine-readable stale field. [5][17][18]

**Contract:** після reload оновити stored current range/OIDs і додати warning до наступного feedback, що старі anchors можуть не відповідати новому diff. Попередній `capturedFeedback` лишається прив’язаним до власного observed range; не вигадувати `stale` field у Hunk JSON.

## 8. JSON contracts

### 8.1 Discovery subset

Це required adapter subset, а не повний upstream object:

```ts
type HunkInputKind = "vcs" | "show" | "stash-show" | "diff" | "patch" | "difftool";

type HunkSessionList = {
  sessions: Array<{
    sessionId: string;
    pid: number;
    cwd: string;
    repoRoot?: string;
    launchedAt: string;
    inputKind: HunkInputKind;
    title: string;
    sourceLabel: string;
  }>;
};
```

Tagged schema також вимагає file information і snapshot у повному `ListedSession`; adapter може валідовувати лише потрібний subset, але не повинен називати цей subset повним upstream schema. [18]

### 8.2 User feedback

Command:

```text
hunk session comment list <sessionId> --type user --json
```

Tagged CLI/source для `--type user` повертають `{ "comments": ReviewNote[] }`. [17][18][19]

```ts
type HunkReviewNote = {
  noteId: string;
  parentId?: string;
  source: "ai" | "agent" | "user";
  filePath: string;
  hunkIndex?: number;
  oldRange?: [number, number];
  newRange?: [number, number];
  body: string;
  title?: string;
  author?: string;
  createdAt: string;
  updatedAt?: string;
  editable: boolean;
};
```

Tagged schema робить ці objects strict і визначає ranges як tuples двох nonnegative integers. [18] **Contract:** adapter додатково приймає лише `source === "user"`, зберігає `noteId` як stable item identity й не присвоює ranges недоведеної line-number semantics.

### 8.3 Completeness boundary

List/get snapshot projections можуть пропускати notes за internal count/byte budget у reviewed pinned-main source. [21] Немає evidence, що dedicated `comment list` гарантовано повний для необмеженої кількості/розміру notes.

**Contract:**

- Feedback є **best-effort capture**, не “guaranteed complete export”.
- Parse/count inconsistency або CLI failure → `feedback capture incomplete`; partial/empty result не видається за повний успіх.
- Навіть успішно parsed response не доводить global completeness.
- Large-count/large-byte acceptance test є release blocker. Якщо silent truncation реально існує без detection, потрібен upstream pagination/completeness API або явне обмеження supported review size; не приховувати це в коді.
- JSON schemas pinned до v0.26.0, але не мають окремої documented future-stability guarantee; кожен upgrade проходить contract tests. [18]

## 9. Feedback lifecycle і completion

Notes живуть у Hunk window; ordinary close видаляє їх. [20] Hunk не документує review-complete/close event або subscription у public session surface. [17]

**Contract — єдиний completion protocol:**

```text
finalized
  → review opens and registers
  → user comments while window stays open
  → user sends "review ready" to OpenCode
  → safe_change_review_feedback captures and persists notes
  → user may close Hunk / agent may continue with undo or rework
```

Terminal Program Resume Protocol може відновити `hunk resume <session-id>` із тими самими session/note IDs після terminal restart; це не стосується ordinary quit і не замінює capture. Resume state має власні terminal requirements/expiry. [5][17]

**Contract:** відсутність comments після successful capture означає лише “no user notes returned”, а не автоматичне approve, undo або rework. Наступну дію обирає користувач.

## 10. Daemon, security і errors

Daemon типово слухає `127.0.0.1:47657`, використовує owner-private auto-discovered credential, стартує з першим window і зупиняється приблизно через хвилину після останнього. Hunk, daemon і agent мають ділити `HUNK_RUNTIME_DIR`; sandbox loopback blocking може приховати visible window. [17]

**Contract:**

- Не вмикати `HUNK_MCP_UNSAFE_ALLOW_REMOTE`; loopback problem вирішується local-network permission, не remote exposure. [17]
- `HUNK_MCP_DISABLE=1` несумісний з live-control integration і має дати explicit registration diagnostic. [17]
- `daemon-build-mismatch` → показати `hunk daemon status` і попередити, що restart disconnects old-build windows із note loss. Не робити automatic restart. [17]
- Не використовувати raw HTTP/internal wire fields замість public CLI; documented CLI batch keys і internal daemon schema можуть відрізнятися. [18][19]

| Failure | Required behavior |
| --- | --- |
| No finalized change | `No finalized safe change for this project`; no launch |
| Missing Hunk / unsupported version | Назвати binary/version; повернути fallback `git diff`; Git state unchanged |
| Unsupported terminal / Ghostty version | Назвати backend і expected baseline; no state mutation |
| Ghostty IPC non-zero | Capture stderr; не робити session discovery success assumption |
| Registration timeout / ambiguity | Назвати причину; не відкривати ще одне вікно автоматично |
| Cancelled OpenCode call | Скасувати polling/spawn wait; already-opened window не вважати rolled back |
| Stored session missing | Stale warning; captured snapshot зберігається, uncaptured notes не вигадуються |
| JSON/schema mismatch | `Unsupported or incompatible Hunk response`; preserve raw diagnostic, no state overwrite |
| Daemon build mismatch | Не restart-ити; повідомити про note-loss risk |
| Undo/rework failure | Не очищати review state, оскільки lifecycle operation не завершилася |

## 11. Review state і взаємодія з lifecycle

**Contract — окремий OpenCode storage record:**

```ts
type SafeChangeReviewState = {
  changeFinalHead: string;
  sessionId: string;
  status: "active" | "stale";
  range: "agent" | "all" | "original";
  from: string;
  to: string;
  cwd: string;
  hunkVersion: string;
  capturedFeedback?: {
    sessionId: string;
    range: "agent" | "all" | "original";
    from: string;
    to: string;
    capturedAt: string;
    comments: HunkReviewNote[];
  };
};
```

- Key прив’язаний до canonical project root, наприклад `review:${directory}`; core `FinalizedSafeChange` не змінюється.
- `changeFinalHead` запобігає використанню review для іншого finalized change.
- Active/stale metadata переживає OpenCode reload, але кожен новий call перевіряє session через `session get`.
- Після **successful** `undo`/`rework` review record очищається. Hunk window не kill-ається через terminal process; користувачу повідомляється, що це більше не active plugin review.
- Review operations не змінюють finalized Git fingerprint і не повинні робити наступний `undo`/`rework` неможливим.

## 12. Acceptance tests / release gate

Усі tests виконуються на **Hunk v0.26.0 + Ghostty 1.4.0 GTK**, якщо явно не unit-only. До їх passage статус лишається source-verified design, не verified runtime integration.

### A. Pure mapping і argv

1. Три ranges дають точні OID pairs з таблиці; `HEAD` не підставляється.
2. Path із spaces, Unicode і shell metacharacters лишається одним argv token; command не проходить shell.
3. `-e` передує Hunk executable; жоден Hunk arg не парситься як Ghostty option.
4. `--watch`, `--web`, `--files`, `show`, `patch` відсутні у baseline argv.

### B. Fixture repository

Fixture містить base, pre-existing edits committed during prepare, agent commits, незалежний original-branch commit, restored pending edits і successful merge.

5. `agent` відповідає `git diff loopStart loopEnd` і не містить pre-existing commit.
6. `all` відповідає `git diff base finalHead`.
7. `original` відповідає `git diff base preMergeHead`.
8. Усі ranges працюють з original root; окремі fixtures перевіряють subdirectory і linked worktree.
9. Restored pending edits не з’являються в commit-to-commit review.

### C. Launcher і discovery

10. Missing Hunk, unsupported Hunk version, non-GTK/old Ghostty і IPC failure дають distinct actionable errors.
11. Exit 0 від `+new-window` не завершує tool без unique registered session.
12. Baseline IDs виключають already-open windows; один new canonical match успішний, duplicates → ambiguity error.
13. Timeout і AbortSignal працюють без автоматичного duplicate launch.
14. Direct fallback перевіряє `HUNK_RUNTIME_DIR`/custom port end-to-end; до цього custom env не advertised як supported.

### D. Live review і feedback

15. Same-range reuse не створює друге вікно; different range виконує two-endpoint reload у тій самій `sessionId`.
16. User comment round-trip повертає exact `noteId/body/filePath/ranges`; empty comments не викликають lifecycle action.
17. Reload warnings не вигадують machine-readable stale field.
18. Large count і large bytes доводять completeness або блокують release до explicit size/upstream решення.
19. Close перед capture дає stale/unrecoverable diagnostic; close після successful capture лишає persisted snapshot доступним.
20. Terminal restart/resume перевіряє той самий session ID лише на supported terminal; ordinary quit не очікує resume.
21. `daemon-build-mismatch` не запускає automatic restart.
22. Successful undo/rework invalidates review record; failed undo/rework зберігає його.
23. Жоден Hunk failure не змінює Git refs, worktrees, index, pending edits або safe-change state.

## 13. Відкриті gaps

- **Runtime:** Hunk/Ghostty end-to-end під час дослідження не запускалися; installed flags, registration timing, env inheritance, exit codes і close behavior потребують acceptance tests.
- **Reload:** public synopsis занадто вузький відносно tagged two-endpoint parser. [9][17]
- **Feedback completeness:** dedicated comment-list completeness для extreme sizes недоведена.
- **Cwd:** subdirectory path scoping і linked-worktree behavior не документовані достатньо, незважаючи на tagged implementation evidence. [10]
- **Lifecycle:** no documented review-complete/close event; explicit OpenCode handshake є обов’язковим. [17][20]
- **Інше:** exact `--repo` ambiguity error, non-TTY behavior без watch і machine-readable stale-note field не визначені в inspected public docs/schema. [8][17][18]

## Sources

[1] Hunk. “Latest release.” https://api.github.com/repos/modem-dev/hunk/releases/latest. v0.26.0, 2026-12-14. Release data.
[2] Ghostty. `src/cli/new_window.zig`, v1.4.0. https://github.com/ghostty-org/ghostty/blob/v1.4.0/src/cli/new_window.zig. Primary source.
[3] Ghostty. “1.3.0 Release Notes.” https://ghostty.org/docs/install/release-notes/1-3-0. 2026-03-09. Official docs.
[4] Ghostty. “1.4.0 Release Notes.” https://ghostty.org/docs/install/release-notes/1-4-0. 2026-10-27. Official docs.
[5] Hunk. “Terminal and platform compatibility.” https://www.hunk.dev/docs/help/compatibility/. Updated 2026-12-12. Official docs.
[6] safe-change-plugin. `core/types.ts`. Working tree 2026-12-17. Primary source.
[7] safe-change-plugin. `integrations/opencode/tools.ts`. Working tree 2026-12-17. Primary source.
[8] Hunk. “CLI reference.” https://www.hunk.dev/docs/reference/cli/. Updated 2026-12-12. Official docs.
[9] Hunk. `packages/hunk/src/app/cli.ts`, v0.26.0. https://github.com/modem-dev/hunk/blob/v0.26.0/packages/hunk/src/app/cli.ts. Primary source.
[10] Hunk. `packages/hunk-git/src/commands.ts`, v0.26.0. https://github.com/modem-dev/hunk/blob/v0.26.0/packages/hunk-git/src/commands.ts. Primary source.
[11] Hunk. “Working trees and commits.” https://www.hunk.dev/docs/workflows/working-trees-and-commits/. Updated 2026-12-07. Official docs.
[12] Hunk. “Watch mode.” https://www.hunk.dev/docs/workflows/watch-mode/. Updated 2026-12-07. Official docs.
[13] OpenCode. “Server plugins.” https://opencode.ai/docs/build/plugins/server/. Accessed 2026-12-17. Official docs.
[14] Ghostty. `src/config/Config.zig`, v1.4.0. https://github.com/ghostty-org/ghostty/blob/v1.4.0/src/config/Config.zig. Primary source.
[15] Ghostty. “GTK Single Instance.” https://ghostty.org/docs/help/gtk-single-instance. Accessed 2026-12-17. Official docs.
[16] Ghostty. `src/apprt/ipc.zig`, v1.4.0. https://github.com/ghostty-org/ghostty/blob/v1.4.0/src/apprt/ipc.zig. Primary source.
[17] Hunk. “Live session control.” https://www.hunk.dev/docs/agents/live-session-control/. Updated 2026-12-12. Official docs.
[18] Hunk. `packages/hunk/src/session/protocolSchemas.ts`, v0.26.0. https://github.com/modem-dev/hunk/blob/v0.26.0/packages/hunk/src/session/protocolSchemas.ts. Primary source.
[19] Hunk. `packages/hunk/src/session/agent/commands.ts`; `brokerServer.ts`, v0.26.0. https://github.com/modem-dev/hunk/tree/v0.26.0/packages/hunk/src/session. Primary source.
[20] Hunk. “Comments and annotations.” https://www.hunk.dev/docs/agents/comments-and-annotations/. Updated 2026-12-07. Official docs.
[21] Hunk. `packages/hunk/src/app/review/reviewSessionProjections.ts`, commit `5547a0cf1f58da1cd053e2f8b461287ae07229a9`. https://github.com/modem-dev/hunk/blob/5547a0cf1f58da1cd053e2f8b461287ae07229a9/packages/hunk/src/app/review/reviewSessionProjections.ts. Primary source.
