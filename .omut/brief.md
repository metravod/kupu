---
status: active
updated: 2026-12-29
verified: 2026-12-29
by: devin/swe-2-1-medium
---
## Why
Писать текст и тут же спрашивать про него агента: выделил кусок — он стал
контекстом вопроса; агент правит документ. Готового под это сценарий не
нашлось: редакторы с AI говорят с LLM API, а не с CLI-агентом.

## What it is
Локальный редактор markdown (левое поле) с чатом справа. Выделение уходит в
запрос вместе с offset'ами; пустое выделение = «вопрос про весь файл». Агент
работает в папке документов и правит файл сам, либо возвращает
```` ```suggestion ````-блок, вставляемый кнопкой на место выделения.
Движок — [zori](../../zori), закреплён на теге `v0.5.2` (D9). Диалог сохраняет общий ID и транскрипт.
Каждая смена модели начинает отдельную CLI-сессию под `TrackedRun`;
история и авторы реплик хранятся в общем снимке `Emitter` (см. `src/chat.rs`). Своё — документ, confine
папки, контракт редактирования, UI (`web/index.html`).

## Where it lives
- [Публичный репозиторий](https://github.com/metravod/kupu), ветка master · how: gh repo view metravod/kupu · seen 2026-12-29
- Установка из Homebrew: `brew install metravod/tap/kupu` (формула в [тапе](https://github.com/metravod/homebrew-tap), генерируется из релиза) · verified 2026-12-06: `brew test` и `kupu --version` → `kupu 0.1.0` · seen 2026-12-29: формула обновлена до v0.4.0 workflow `Update Kupu` (`ruby -c` зелёный). Либо `cargo install --git https://github.com/metravod/kupu`.
- [Релиз v0.4.0](https://github.com/metravod/kupu/releases/tag/v0.4.0) — четыре архива (mac/linux × arm/intel) + SHA256SUMS · how: gh release view v0.4.0 --repo metravod/kupu · seen 2026-12-29

## Now
Интерфейс агента на доске и оформление Zori Desktop реализованы, независимо приняты QA и опубликованы в v0.4.0. Один диалог доски работает в плавающем окне, панели, сплошном тексте и редакторе карточки; контекст прикрепляется чипами карточки, цитаты, разбора или документа; очередь продолжает работу при закрытом окне, а предложения `kupu-board` применяются выборочно и откатываются на сервере.
**Verified:** 2026-12-29 · 43 JS-теста (`web/*.test.mjs`), 104 Rust-теста (`cargo test --all-targets`), `clippy -D warnings`, регрессии `board-check.cjs` и `board-links-check.cjs`, сквозной Playwright-прогон 30/30 с живым `codex`; независимая QA проверила очередь, отмену, облачко, уведомления по явному разрешению, частичное применение, undo, реальные 409, обе темы и 390 px, плюс живой codex; release build, server smoke и скачанные архивы по SHA256SUMS зелёные → [web/board-chat.js](../web/board-chat.js).
**Known issue:** на экранах до 500 px закреплённый диалог схлопывает текстовую область; обход — плавающий режим или закрыть панель.
**Not verified:** нативные системные уведомления macOS Notification Center; живые прогоны `coddy`/`opencode` для board chat (в UI для `opencode` показано предупреждение об отсутствии write confinement); реальные телефоны и трекпад.
Отдельный проект на zori `v0.5.2` (D9). Опубликован v0.4.0: редактор markdown с чатом,
доска карточек, фоновый разбор источников, сборка доски в документ и агент на доске с пользовательским интерфейсом. Проверки по датам: [log](log.md).
В master и релизе (D11–D13):
- **доска**: документ раскладывается на карточки, порядок разделов, связи, сплошной текст, `kupu build`.
  **Verified:** 2026-12-28 · Rust- и JS-тесты, Chromium, живой агент из карточки → [доска](threads/board-workspace.md);
- **разбор источников**: сервер скачивает страницу, codex без права записи пишет вывод о разделе; интерфейс готов в `web/` (метки, подсказка без перекрытия раздела, окно разбора с цитатами и выбором агента/модели, живое обновление по опросу).
  Backend исправлен по приёмке: пустой заголовок не разбирается, `fetch_error` виден, повтор не затирает готовый разбор.
  **Verified:** 2026-12-28 · живой codex на 8 источниках и из интерфейса (Уагаду → «Спорит»), живой DOI 403 через HTTP, 38 JS-тестов, 73 Rust unit + 15 `analysis` + `shared_chat`, clippy, Chromium со всеми подменёнными состояниями → [разбор](threads/source-analysis.md).

В master и релизе v0.3.0 backend агента на доске (этап 3): один диалог на доску с refs, очередью и восстановлением; предложения `kupu-board` с применением/undo; codex работает в папке доски через свежие confined invocations, coddy получает `accept_edits`, opencode пока без write confinement.
**Verified:** 2026-12-28 · живой codex на копии статьи (10 разделов, 19 источников, byte-exact split, продолжение после перезапуска), 77 Rust unit + 15 `analysis` + 4 `board_chat` + 7 `board_proposals` + `shared_chat`, clippy → [src/board_chat.rs](../src/board_chat.rs).
**Verified:** 2026-12-29 · release gates v0.3.0: те же Rust tests, 62 JS tests, clippy `-D warnings`, release build, server smoke, скачанные архивы по SHA256SUMS.
**Not verified:** живой цикл протокола правок с переподключением SSE; повседневная работа v0.3.0 на машине человека.

## Next
- Починить закреплённый диалог доски на экранах до 500 px: сейчас он схлопывает текстовую область.
- Доска с карточками (D11): этап 1 и [разбор источников](threads/source-analysis.md) (D13) вошли в v0.2.1; backend агента на доске вошёл в v0.3.0, frontend этапа 3 реализован и принят QA, дальше проба человека и этап 2б — раздел с карточками по бокам.
  См. [thread](threads/board-workspace.md).
- Проверить живой цикл с обновлённым протоколом и переподключение SSE.
  См. [thread](threads/live-inline-review.md).
- Поднимать тег zori вручную, когда нужна новая возможность движка (D9).
- `cargo fmt` расходится с кодом в `src/chat.rs`/`tests/shared_chat.rs` (старые места).
- CI на оба набора тестов по пушам и PR. Релизный [release.yml](../.github/workflows/release.yml)
  прогоняет fmt-agnostic clippy, Rust- и web-тесты по тегу `v*` перед сборкой, но
  отдельного CI на `push`/`pull_request` (как `ci.yml` у zori) пока нет.
- Автосейв черновика (сейчас сохранение только по ⌘S).
- Релизный macOS CI подвержен hosted-runner acquisition failure (отмена без шагов через ~15 минут). Для v0.2.1 помогли focused retries; стоит завести bounded auto-rerun workflow.
