# Журнал записи: production, 27.11.2026

По прямому запросу владельца все оставшиеся локальные доработки журнала установлены на https://zumrudin.ru/.

Активный релиз: `/srv/loyalpro/releases/journal-20261127`.
Предыдущий: `/srv/loyalpro/releases/primary-folders-20261125`.
Резервная копия конфигурации, manifest, offsets логов и результаты проверки: `/srv/loyalpro-backups/pre-journal-20261127`.

## Состав

Сверены все локальные JS/CSS frontend, index, сервисы и маршрут журнала, home-care route, конфигурация прав, маршрутизация и миграции с действующим production. Отличались только восемь runtime-файлов листов назначений. Прежние изменения журнала, доступа сотрудников, папок, каталога и Милы сохранены.

- `backend/routes/home-care.js`
- `frontend/index.html`
- `frontend/css/journal.css`
- `frontend/js/core/dynamic-events.js`
- `frontend/js/pages/home-care.js`
- `frontend/js/pages/journal.js`
- `frontend/js/pages/journal-card.js`
- `frontend/js/pages/journal-prescriptions.js`

В карточке доступны список назначений клиента, выделение текущего визита, встроенное создание и редактирование, существующие действия домашнего ухода. Контекст назначения ограничен owner/admin, связи клиента и визита проверяются по серверному salon_id. Связь с исходным визитом при редактировании сохраняется.

При проверке найдено: после вложенного редактора повторный Escape в Chromium может породить non-cancelable cancel и закрыть карточку с черновиком. В journal.js добавлена обработка клавиши до native close watcher, сохранён cancel fallback. Добавлен регрессионный тест в backend/journal-ui.test.js. В браузерных сценариях устранены гонки клика во время анимации и перезагрузки сетки: backend/scripts/journal-sections-ui-e2e.js и journal-role-ui-e2e.js.

Кандидат основан на production без секретов, с точечным переносом runtime-файлов. Версии семи frontend-ресурсов обновлены. На сервере релиз скопирован с сохранением действующей конфигурации; current переключён атомарно, перезапущен только loyalpro штатным ecosystem под пользователем loyalpro. Схема БД и конфигурация окружения не менялись.

## Проверки

На точном кандидате:

- `JWT_SECRET=<synthetic> node node_modules/jest/bin/jest.js --runInBand --silent --runTestsByPath journal-*.test.js home-care-journal.test.js home-care-send.test.js tenant-independent-audit.test.js staff-auth-security.test.js` из backend: 42 suites, 991 tests PASS.
- `node --test frontend/js/core/ui-events.test.js frontend/js/pages/home-care-preview.test.js`: 9 tests PASS.
- `node backend/scripts/journal-sections-ui-e2e.js --prescriptions-only`: PASS до исправления Escape; затем полный `node backend/scripts/journal-sections-ui-e2e.js`: PASS после исправления, включая назначения, остальные разделы, черновик, stale response, Escape, 390px и reduced motion.
- `node backend/scripts/journal-role-ui-e2e.js`: owner/admin/admin_cashier/specialist PASS, desktop/mobile, настоящий index, синтетические API.
- Синтаксис JS пакета, совпадение package-lock и `git diff --check` по изменённым файлам PASS.

Первый Jest-запуск ошибочно выбрал лишние тесты из-за слова journal в имени каталога; остановлен, заменён явным --runTestsByPath. Первые browser-прогоны выявили две гонки тестового стенда и описанный дефект Escape; они не считаются успешными. После исправлений выполнены указанные успешные проверки.

После переключения: PM2 online, фактический cwd нового релиза; 8/8 SHA-256 совпали; 7 frontend-ресурсов HTTPS200 и SHA-256 совпали; journal/day, home-care/journal-context и список назначений без авторизации HTTP401. Новых ERROR/FATAL/WITHOUT DB/MaxListeners/MODULE_NOT_FOUND в двух логах: 0.

Playwright MCP недоступен, browser-проверки выполнены Puppeteer с синтетическими API. Авторизованные production-сценарии с пациентами, отправки, оплаты, записи и бонусные операции не выполнялись. Mobile не менялся, npm run lint для mobile не запускался.

При чтении старого локального ecosystem.config.js обнаружены открытые секреты; файл не переносился, значения не включены в отчёт. Требуется отдельная оценка их актуальности и ротация действующих секретов.

## Откат

Сначала проверить отсутствие более поздних релизов. Атомарно вернуть current на `/srv/loyalpro/releases/primary-folders-20261125`; выполнить штатный `pm2 startOrRestart /srv/loyalpro/ecosystem.config.js --only loyalpro --update-env` от loyalpro с PM2_HOME=/srv/loyalpro/.pm2. Повторить HTTPS/auth/cwd/log проверки. Восстановление БД не требуется. Откат в этой задаче не выполнялся.
