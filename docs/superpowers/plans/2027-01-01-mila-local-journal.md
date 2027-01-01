# Автономный журнал, график сотрудников и Мила в LoyalPro

Решение владельца от 01.01.2027. Исходная версия `62702ad`. [Задачи и критерии приёмки](../../../tasks/todo.md#mila-local).

**LoyalPro — единственная система, в которой ведутся график и журнал записи.** Администратор и Мила получают одни и те же локальные данные. Визит считается сохранённым после успешной фиксации транзакции LoyalPro. Добавленная смена сразу доступна для записи в пределах локальных правил.

Полностью прекратить обмен с YClients для журнала, графика и обеспечивающих их данных в обоих направлениях. Исключить фоновую и ручную отправку, импорт при запуске, периодическое обновление, вебхуки записей, сверки, проверки доступности и резервное обращение к внешнему API. Финальную загрузку и сравнение с YClients не проводить. Не включать интеграцию при откате. Независимые функции других модулей вне объёма задачи, но они не должны менять данные журнала или получать из него задания на синхронизацию.

## Что выявлено в коде

Пути относительно backend. При расхождении со старым [планом графика](2027-01-01-work-schedule.md) и [спецификацией журнала](../specs/2026-11-10-journal-local-first-design.md) действует решение выше.

| Участок | Текущее поведение | Что изменить |
|---|---|---|
| Сохранение визитов | `services/journal/sessions.js` сохраняет localVisit. `dispatch.js` уже исключает такие визиты, `overlay.js` показывает их как сохранённые | Сохранить локальные сессии, аудит, права и ссылки на визиты |
| Смены | `routes/journal.js`, `dispatch.js` и `outbox-worker.js` поддерживают ручную отправку графика | Убрать отправку и ожидание внешнего результата из API, обработчика и интерфейса |
| Фоновые чтения | `server.js` запускает ближнюю и дальнюю загрузку записей, прогрев и обновление смен и справочников | Убрать задания и запуск при старте. Отвязать инициализацию локального журнала от настроек интеграции |
| Другие пути импорта | `services/loyalty.js`, `yclients-reconcile.js` и `journal/mirror.js` записывают данные в общее хранилище записей | Закрыть все пути изменения журнала извне, включая вебхуки, ручные маршруты и служебные скрипты |
| Чтение журнала | `journal/sources.js` объединяет локально сохранённую основу и изменения из journal_outbox. Справочники используются также финансами, складом и мобильным приложением | Сохранить существующие данные, обеспечить локальное редактирование и стабильное чтение без обновления извне |
| Мила | `agent/journal-schedule.js` ограничивает внешние смены. `equipment-context.js`, инструменты поиска, `booking.js` и `booking-modify.js` обращаются к внешним данным и операциям | Перевести весь путь от поиска до подтверждения на общие сервисы журнала |

## Последовательность работ

### 1. Закрепить локальные данные

По каждому salon_id составить локальный перечень смен, будущих и прошлых визитов, изменений, локальных клиентов, назначений, ресурсов и связанных документов. Зафиксировать контрольные количества и связи для проверки сохранности внутри LoyalPro. Не выгружать персональные данные. Источником исходного состояния считать то, что видно в самом журнале с учётом всех сохранённых изменений.

Сохранить прежние идентификаторы для совместимости, включая отрицательные ID локальных визитов. Новые записи, услуги, клиенты и сотрудники должны работать без внешних ID. Не очищать journal_outbox — он хранит часть действующих данных. Для старых пакетов отделить сохранённое локальное состояние от признаков отправки. Проверить отмены, переносы, цепочки правок, старые ошибки и незавершённые операции. Не отправлять их повторно. Неоднозначные случаи показать ответственному сотруднику для решения в LoyalPro.

Смены хранить как полноценные локальные дни с версией, рабочими интервалами и перерывами. Не допускать исчезновения смен после истечения срока кэша. Обеспечить возможность планировать за пределами прежнего горизонта фоновой загрузки. Для сотрудников, услуг, назначений, цен, длительности, оборудования и касс установить локальные источники и путь редактирования. Если нужны изменения схемы, подготовить совместимую идемпотентную миграцию в backend/migrations.js. Сохранить старые связи и историю.

### 2. Отключить обмен в обоих направлениях

Выпустить как единое переключение с готовыми локальными источниками и сервисами из следующих этапов. Закрыть входящие изменения до фиксации окончательного локального состояния. Остановить выдачу заданий на отправку, учесть уже запущенные операции. Исключить обращение к внешней системе из сценариев открытия карточки, поиска клиента, оплаты, истории, обновления справочников и сохранения смены или визита.

Убрать из интерфейса отправку, прогресс, повторы синхронизации, отметки свежести и ожидание внешнего подтверждения. Устаревшие запросы старых клиентов не должны запускать обмен. Сохранить локальные ошибки валидации, историю изменений, роли и права. Обновить разделы CLAUDE.md о журнале и графике при реализации.

### 3. Перевести чтение Милы

Через `journal/sources.js`, `journal/index.js` и `journal/model.js` использовать тот же график, визиты и расчёт доступности, что в журнале. Учитывать смены, выходные, перерывы, технические интервалы, занятость оборудования и полную длительность каждой услуги по сотруднику. Время считать по Москве. Для последовательных и параллельных процедур проверять совместимость всех частей предложения. Сохранить локальные ограничения Милы, минимальное время до записи и ранжирование окон.

Предлагать локально добавленные часы сразу. Различать отсутствие смены, отсутствие подходящего окна и ошибку чтения. При ошибке передавать запрос администратору. Будущие визиты и историю для диалога читать по проверенной локальной связи с клиентом в пределах салона. Убрать зависимость от подключения внешней компании и обязательного внешнего идентификатора на всём пути, включая каталог инструментов и контекст диалога.

### 4. Перевести действия Милы

Создание, перенос, изменение услуг, подтверждение и отмену выполнять через ограниченные локальные операции `journal/sessions.js`. Использовать отдельного автора «Мила». Сохранить [правила согласия](../specs/2026-10-02-agent-booking-consent-fix.md), проверку предложенного окна и защиту дополнительного визита. Не предоставлять агенту права на финансовые операции.

Под общей блокировкой салона проверять владельца, версию, смену и занятость непосредственно перед сохранением. Это защищает от одновременного выбора окна Милой и администратором внутри LoyalPro. Для повтора одной команды использовать стабильный sessionId. Цепочку сохранять целиком в одной транзакции. При конфликте предложить новые локальные окна.

Применять локальные правила отмены журнала, сохранить историю и прекратить будущие напоминания. Исключить техническую услугу и сокращение визита до пяти минут, применявшиеся для внешней системы. Подтверждения и события уведомлений направить через локальные механизмы `notifications/local-confirm.js` и `notifications/local-events.js`. Проверить, что повтор команды не создаёт второе событие.

### 5. Приёмка и восстановление

Проверять только LoyalPro на изолированной базе с синтетическими данными и запрещённой внешней сетью. Любая попытка обращения к интеграции из проверяемого сценария должна провалить тест. Запускать без внешних учётных данных. Проверить старт сервера, периодические задачи, старые маршруты, интерфейс журнала, график и полный диалог Милы. Сравнить локальное состояние до и после перехода, перезапуска и повторного применения миграции.

Критерий готовности — сотрудник добавляет смену, Мила сразу видит окно и создаёт визит, администратор сразу видит его в журнале. После переноса старое окно свободно, новое занято. После отмены окно снова доступно. Все изменения сохраняются после перезапуска. Внешних запросов и заданий на отправку нет.

При сбое приостановить операции записи Милы, сохранить доступ сотрудников к локальному журналу и восстановить последнюю совместимую локальную версию. При необходимости восстановить данные из локальной резервной копии с учётом последующих изменений. Запрет обмена остаётся в силе.

## Исходная проверка

До реализации прошли 165 тестов Jest в шести наборах — agent-journal-schedule, agent-booking-write-guards, journal-model, journal-overlay, journal-sources и journal-schedule-grid. Часть тестов закрепляет старую зависимость от внешнего расписания. При реализации заменить эти ожидания проверками автономного поведения. Производственные данные не исследовались.

## Результат реализации в рабочей копии

Три исполнителя параллельно перевели график, поиск времени и операции Милы. Общая транзакция журнала, локальные справочники, отключение внешних путей и события после визита проверены вместе. Отключение ограничено журналом, графиком и связанными с ними операциями. Остальные интеграции финансов, бонусных карт, клиентских профилей и товаров остаются отдельными.

### Что проверить до рабочего запуска

1. На разрешённой копии данных каждого салона из каталога `backend` выполнить `node scripts/service-catalog-inventory.js --salon=<id>` до и после миграции. Сохранить только агрегаты. `past_base` и `today_future_base` считают исходные строки по московской дате, включая архивные статусы. `visit_changes` и `schedule_changes` считают отдельные операции. Складывать их для получения числа визитов нельзя.
2. При расхождениях проверить локальные карточки, старые незавершённые операции, назначения и связи папок. `review` показывает зависшие и ошибочные операции, `broken_folder_links` — ссылки на отсутствующих клиентов или операции. Отсутствие значения у `resource_groups` означает, что справочник ещё не создан. На восстановленной копии проверить расписание, историю и будущие визиты после полного перезапуска.
3. Для существующих настроек с `local_notifications=false` открыть настройки уведомлений и выполнить локальный предпросмотр переключения на LoyalPro. Проверить ожидающие задания и подтвердить переключение перед рабочим запуском. Старые внешние задания приостановлены. Значение null означает отсутствие настроек. У новых настроек источник LoyalPro, режим по умолчанию выключен. Переключение источника сохраняет историю. «Забота» и напоминания о повторном визите используют собственные правила.
4. На тестовой копии проверить доступ сотрудника и Милы после восстановления. Если результат неудовлетворителен, приостановить запись через Милу и сохранить локальный журнал. Не запускать старые отправщики и импорты. Отключены в том числе ручные загрузки внешних визитов для кэшбэка, повторных напоминаний и «Заботы». Автоматическое доначисление за старые визиты в задачу не входит.

### Проведённые проверки

- В общем прогоне Jest прошли 5742 теста в 228 наборах. Пропущены 33 теста, включая два полностью пропущенных набора. После закрытия последних ручных путей отдельно прошли 66 проверок адаптера, каталога и скриптов. Наборы пересекаются.
- Восемь проверок `journal-agent-atomic-db.test.js` прошли на изолированной PostgreSQL 15. Проверены повторное применение двух блоков миграции, новое соединение, сохранность смены, изоляция салонов, конфликт, откат цепочки, повтор операции, локальная постановка событий и подсчёт связей. Часть зависимостей замещена тестовыми реализациями.
- 68 проверок Node прошли для уведомлений, графика, фильтра услуг и оборудования. В Chromium проверены график, редактор справочников и пять вариантов прав на журнал на большом и малом экране. В браузере использованы синтетические ответы API, отправка продажи перехвачена до сохранения. Отдельные сценарии Милы запускались с блокировкой сетевых соединений.
- Полный запуск приложения на восстановленной копии салона, боевые миграции, сообщения пациентам и развёртывание не выполнялись. Полный набор тестов репозитория и мобильный линтер не запускались. Изменён интерфейс сотрудников, отдельное мобильное приложение не менялось.

### Изменённые файлы

Пути сгруппированы по каталогам. Перечень включает новые файлы и относится к рабочей копии поверх `d32d3db`.

- `./` — `CLAUDE.md`
- `backend/` — `agent-additional-proposals.test.js`, `agent-book-chain.test.js`, `agent-booking-intent-db.test.js`, `agent-booking-modify.test.js`, `agent-booking-privacy.test.js`, `agent-booking-write-guards.test.js`, `agent-booking.test.js`, `agent-catalog-data.test.js`, `agent-chain-reschedule.test.js`, `agent-create-booking-slot-evidence.test.js`, `agent-dispatcher.test.js`, `agent-equipment-context.test.js`, `agent-identity.test.js`, `agent-journal-schedule.test.js`, `agent-local-journal-booking.test.js`, `agent-orchestrator.test.js`, `agent-reschedule-booking.test.js`, `agent-reschedule-record-length.test.js`, `agent-sequential-slots.test.js`, `agent-settings-services-admin.test.js`, `agent-slots-alternative-staff.test.js`, `agent-slots-offer.test.js`, `agent-slots-staff-check.test.js`, `agent-slots-staff-not-working.test.js`, `agent-slots-staff-options.test.js`, `agent-system-prompt.test.js`, `agent-tools.test.js`, `booking-client.test.js`, `care-context.test.js`, `care-enroll.test.js`, `care-preview.test.js`, `cashback-backfill.test.js`, `config.js`, `finance-ops.test.js`, `journal-account-contract.test.js`, `journal-agent-atomic-db.test.js`, `journal-client-loyalty.test.js`, `journal-dispatch.test.js`, `journal-integration.test.js`, `journal-local-ddl.test.js`, `journal-mirror.test.js`, `journal-outbox-worker.test.js`, `journal-overlay.test.js`, `journal-reference-cache.test.js`, `journal-role-ui.test.js`, `journal-routes.test.js`, `journal-schedule-adapter.test.js`, `journal-schedule-batch-db.test.js`, `journal-schedule-grid.test.js`, `journal-service.test.js`, `journal-sessions.test.js`, `journal-sources.test.js`, `journal-staff-schedule.test.js`, `journal-toolbar-grid.test.js`, `journal-ui.test.js`, `migrations.js`, `notification-local-confirm.test.js`, `notifications-catalog.test.js`, `notifications-enroll.test.js`, `notifications-replies.test.js`, `notifications-routes.test.js`, `notifications-settings.test.js`, `notifications-source-switch.test.js`, `reminders-enroll.test.js`, `reminders-routes.test.js`, `server.js`, `service-catalog-routes.test.js`, `service-catalog-ui.test.js`, `staff-goals.test.js`, `webhook-followup-close.test.js`, `webhook-interruption.test.js`, `webhook-notifications.test.js`
- `backend/routes/` — `api.js`, `care.js`, `journal.js`, `notification-rules.js`, `reminders.js`, `service-catalog.js`, `staff.js`, `webhook.js`
- `backend/scripts/` — `agent-booking-consent-live.js`, `agent-consent-dialog-live.js`, `agent-live-sales-e2e.js`, `agent-reschedule-consent-e2e.js`, `agent-reschedule-record-length-e2e.js`, `agent-reschedule-replay-e2e.js`, `agent-reschedule-single-booking-e2e.js`, `agent-structured-booking-live.js`, `care-backfill.js`, `cashback-backfill.js`, `journal-directories-ui-check.js`, `journal-mirror-backfill.js`, `journal-role-ui-e2e.js`, `notifications-backfill-reminders.js`, `notifications-e2e.js`, `notifications-replies-e2e.js`, `run-full-sync.js`, `run-local-journal-checks.js`, `service-catalog-inventory.js`, `work-schedule-ui-e2e.js`, `yclients-reconcile-e2e.js`
- `backend/services/` — `agent-settings.js`, `service-catalog.js`, `staff-goals.js`, `staff.js`
- `backend/services/agent/` — `additional-proposals.js`, `booking-modify.js`, `booking.js`, `catalog-data.js`, `chain-reschedule.js`, `dispatcher.js`, `equipment-context.js`, `equipment.js`, `identity.js`, `journal-schedule.js`, `orchestrator.js`, `sequential.js`, `slot-evidence.js`, `staff-schedule-preflight.js`, `staff-service-guard.js`, `system-prompt.js`
- `backend/services/agent/__fixtures__/` — `availability.js`
- `backend/services/agent/tools/` — `book-chain.js`, `cancel-booking.js`, `create-booking.js`, `get-available-dates.js`, `get-available-slots.js`, `get-client-visit-history.js`, `get-client.js`, `get-parallel-slots.js`, `get-sequential-slots.js`, `list-client-bookings.js`, `list-staff.js`, `modify-booking-services.js`, `prepare-additional-booking.js`, `reschedule-booking.js`
- `backend/services/care/` — `context.js`, `enroll.js`, `preview.js`, `worker.js`
- `backend/services/journal/` — `booking-client.js`, `client-loyalty.js`, `directories.js`, `dispatch.js`, `index.js`, `mirror.js`, `model.js`, `outbox-worker.js`, `overlay.js`, `payments-local.js`, `reference-cache.js`, `schedule-grid.js`, `schedule-overlay.js`, `sessions.js`, `sources.js`, `staff-schedule.js`, `yclients.js`
- `backend/services/notifications/` — `catalog.js`, `enroll.js`, `local-confirm.js`, `local-consumer.js`, `local-events.js`, `replies.js`, `rules.js`, `settings.js`, `source-switch.js`, `worker.js`
- `backend/services/reminders/` — `backfill.js`, `enroll.js`, `test-send.js`, `worker.js`
- `docs/superpowers/plans/` — `2027-01-01-mila-local-journal.md`
- `frontend/` — `index.html`
- `frontend/css/` — `journal.css`, `work-schedule.css`
- `frontend/js/core/` — `dynamic-events.js`, `index-inline.js`, `nav.js`, `static-events.js`
- `frontend/js/pages/` — `dashboard.js`, `journal-card.js`, `journal-dispatch.js`, `journal-forms.js`, `journal-grid.js`, `journal-payment.js`, `journal-staff-menu.js`, `journal-toolbar.js`, `journal.js`, `notifications.js`, `service-catalog.js`, `staff-dashboard.js`, `staff.js`, `work-schedule.js`, `work-schedule.test.js`
- `tasks/` — `todo.md`
