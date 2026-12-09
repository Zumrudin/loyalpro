# MAX через свой шлюз (веб-протокол, QR) — дизайн

Дата: 2026-10-13. Автор: Claude Fable 5.1 по запросу владельца («риски беру на себя, будем реализовывать»). Контекст: Telegram (TDLib) и WhatsApp (Baileys) клиники уже идут через наш шлюз `gateway/`; MAX остаётся на Chatpush, который с 10.10.2026 в MAX ничего не доставляет. Исследование возможностей — `docs/2026-10-13-max-gateway-feasibility.md`: официального API для номерного аккаунта нет, остаётся неофициальный пользовательский протокол.

Сессия автономная, вопросов владельцу задать было нельзя — решения ниже приняты по данным кода, БД и трёх референсных клиентов протокола и помечены как ДОПУЩЕНИЯ там, где владелец может решить иначе.

## 1. Что уже есть и переиспользуется без правок

- `messenger_accounts` (строка на салон+канал, `provider chatpush|gateway`, `status active|pending|disabled`), транзакционное переключение канала `activateAccount`/`promoteIfReady`, откат на Chatpush кнопкой «Сделать активным».
- `services/messaging/transport.js` выбирает аккаунт по салону и каналу — отправки из всех мест бэкенда менять не надо. `services/chat.recipientParams('max')` уже отдаёт `phone` + `max_user_id` (= `chat_id` диалога), `FILE_CHANNELS` агента включает `max`.
- Вебхук `/gateway/webhook` (`routes/chatpush-webhook.js`): провайдер из пути, салон по `payload.customer_id`, гейт «сообщение разбираем только от провайдера активной строки канала»; `outgoing-authorship.classify` для `provider='gateway'` без `delivery_id` сверяет текст с шаблонами уведомлений (фикс 13.10) — работает для любого канала шлюза.
- Бэкенд уже разбирает ПЛОСКУЮ форму события `max_incoming_msg` (`chatpush.envelope()`: `payload.{direction, chat_id, chat_type, sender_phone_number, recipient_phone_number, message, timestamp, delivery_id, customer_id}`), группы MAX узнаёт по отрицательному `chat_id` (`services/chat.isGroupChatId`, `services/agent/group-chat.js`), метка канала в админке есть (`MSG_ACC_CHANNEL.max`).
- Публичный Chatpush-совместимый API шлюза (`/api/v1/delivery`, `/api/v1/send_file`, `/api/v1/delivery/:id`), внутренний (`/internal/accounts/:id/{start,auth,status,logout}`), `gateway_deliveries` (`g<n>`, колонка `provider_message_id`), `gateway_contacts` (`account_id, phone, user_id`), `webhook-sender` с повторами, `lib/media.js`, PM2-процесс `loyalpro-gateway`.
- Мастер подключения в админке (`frontend/js/pages/messaging-accounts.js`) уже умеет оба сценария, которые нужны MAX: QR-картинка (WhatsApp) и шаги номер → код → пароль (Telegram).

## 2. Протокол и библиотека

### 2.1 Что установлено по референсным клиентам и живой проверкой

Референсы (все MIT): `max-account-api` 0.1.1 (TypeScript, типы протокола из декомпилированного клиента), `MaxApiTeam/PyMax` (274★, самый живой), `webmaxsocket` 1.2.7. Живая проверка 13.10.2026 с дев-бокса (Хельсинки): `HELLO` → `{"phone-auth-enabled":true,"location":"FI",…}`, `QR_START` → `{qrLink:"https://max.ru/:auth/<trackId>", trackId, ttl:120000, pollingInterval:5000, expiresAt}`, `QR_POLL` → `{status:{ttl, expiresAt}}` — веб-протокол доступен без российского IP.

| Факт | Значение | Источник |
|---|---|---|
| Транспорт веб-клиента | `wss://ws-api.oneme.ru/websocket`, заголовки `User-Agent` (десктопный Chrome) и `Origin: https://web.max.ru` | max-account-api, PyMax, живая проверка |
| Кадр | JSON `{ver:11, cmd, seq, opcode, payload?}`; `cmd` 0 запрос, 1 ответ, 3 ошибка (`payload.error`, `payload.message`); push сервера — `cmd:0` со своим `seq` | max-account-api `transport.ts`, PyMax `protocol/ws` |
| Бинарный msgpack+LZ4 | ТОЛЬКО мобильный TCP-путь (`api.oneme.ru:443`), нам не нужен | max-account-api `opcodes.ts` |
| HELLO (6) | `{userAgent:{deviceType:'WEB', locale, deviceLocale, osVersion, deviceName, headerUserAgent, appVersion, screen, timezone}, deviceId:<uuid>}` | все три |
| QR | 288 `QR_START` → `{qrLink, trackId, ttl, pollingInterval, expiresAt}`; 289 `QR_POLL {trackId}` → `{status:{loginAvailable?}}`; 291 `QR_LOGIN {trackId}` → `{tokenAttrs:{LOGIN:{token}}, profile?}` либо `{passwordChallenge:{trackId, hint}}` → 115 `{trackId, password}` → `{tokenAttrs}` | max-account-api `auth.ts`, PyMax `auth/qr.py` |
| Номер + SMS на веб-транспорте | 17 `AUTH_REQUEST {phone, type:'START_AUTH'}` → `{token, codeLength}`; 18 `AUTH {token, verifyCode, authTokenType:'CHECK_CODE'}` → `{tokenAttrs}` либо `{passwordChallenge}` → 115 | PyMax `auth/sms.py`, `api/auth` (для WEB `mode` не шлётся) |
| LOGIN (19) | `{token, chatsCount:40, interactive:true, chatsSync:0, contactsSync:0, presenceSync:-1, draftsSync:0}` → `{profile:{contact:{id, phone?, names:[{name}]}}, chats:[…], contacts:[…], token?, messages}`; `token` в ответе может быть новым — сохранять | max-account-api, PyMax `WebSyncPayload` |
| Отзыв токена | ошибка LOGIN с `error`/`message` ∈ {`FAIL_LOGIN_TOKEN`, `FAIL_LOGOUT_ALL`} | PyMax `app._is_invalid_login_token_error` |
| Keepalive | 1 `PING {interactive:true}` каждые 30 с | все три (PyMax `ExtraConfig.interactive=True`) |
| Входящие | push 128 `NOTIF_MESSAGE {chatId, message:{id:<строка int64>, sender:<userId>, time:<мс>, text, type:'USER'|'SYSTEM'|'CONTROL', attaches:[{_type:'PHOTO'|'FILE'|'VIDEO'|'AUDIO'|'STICKER'|'CONTACT'|'SHARE'|'CALL'|'CONTROL', …}], status?:'EDITED'|'REMOVED', link?}, unread, mark}`; квитируется `cmd:1` с тем же `opcode`/`seq` и `payload:{chatId, messageId}` | max-account-api `types.ts`/`client.ts`; PyMax push не квитирует |
| Чат | `{id, type:'DIALOG'|'CHAT'|'CHANNEL', title?, participants:{<userId>:<ts>}}`; push 135 `NOTIF_CHAT {chat}`; 48 `CHAT_INFO {chatIds}` → `{chats}` | max-account-api, PyMax |
| Id личного диалога | `chatId = myId XOR peerId` (группы и каналы — отрицательные id) | PyMax `UserService.get_chat_id` |
| Контакт | 32 `CONTACT_INFO {contactIds}` → `{contacts:[{id, phone?, names:[{name,firstName,lastName}], …}]}`; 46 `CONTACT_INFO_BY_PHONE {phone}` → `{contact}` (ошибка — номера нет в MAX или закрыт приватностью) | все три |
| Отправка | 64 `MSG_SEND {chatId, message:{text, cid:<мс, монотонно>, elements:[], attaches:[…], link?:{type:'REPLY', messageId}}, notify:true}` → `{chatId, message:{id, time, …}}`; ошибка `attachment.not.ready` — повторить | PyMax `messages/service.py`, max-account-api |
| Фото исходящее | 80 `PHOTO_UPLOAD {count:1}` → `{url}` → HTTPS POST multipart поле `file` → `{photos:{<id>:{token}}}` → attach `{_type:'PHOTO', photoToken}` | max-account-api `media.ts` |
| Файл исходящий | 87 `FILE_UPLOAD {count:1}` → `{info:[{url, fileId, token}]}` → HTTPS POST сырых байт с `content-disposition: attachment; filename=<percent-encoded>` и `content-range: 0-<n-1>/<n>` → push 136 `NOTIF_ATTACH {fileId}` → attach `{_type:'FILE', fileId}` | max-account-api `media.ts`, PyMax `uploads` |
| Фото входящее | attach `PHOTO {baseUrl, width, height, photoId, photoToken}` — скачивать по `baseUrl` | PyMax `attachments/photo.py` |
| Файл входящий | attach `FILE {fileId, name, size, token}` → 88 `FILE_DOWNLOAD {fileId, chatId, messageId}` → `{url, unsafe}` | PyMax, max-account-api |
| Голосовое | attach `AUDIO {url?, duration, token}`; видео `VIDEO {thumbnail, token, videoId}` (прямой URL — только через 83) | PyMax |
| Разлогин | 20 `LOGOUT` | все три |

### 2.2 Решение: свой клиент, без библиотеки

Веб-протокол — JSON поверх `ws`; весь нужный нам набор — 14 опкодов из таблицы. Обе Node-библиотеки — тонкие обёртки над ним: `max-account-api` — ESM, печатает QR и учётные данные в stdout, хранит сессию в `process.cwd()`, тянет `msgpackr`/`lz4js` ради мобильного пути; `webmaxsocket` — `console.log` в бою, сессии в `process.cwd()/sessions`, 3,5 тыс. строк под все сценарии юзербота. Нам нужны: сессия в `data/acc-<id>/max`, наш логгер, детерминированный реконнект, инъекция зависимостей для тестов без сети — как у `WhatsappClient`. Поэтому: `gateway/lib/max/transport.js` (~150 строк: кадры, корреляция `opcode:seq`, таймаут запроса, PING, push-события, закрытие) + `gateway/lib/max-client.js` + чистый `gateway/lib/max-mapper.js`. Единственная новая зависимость — `ws` (уже есть транзитивно у Baileys; в `package.json` фиксируется явно). Референсы перечислены в шапке клиента; при изменении протокола сверяемся с PyMax.

ДОПУЩЕНИЕ (риск, принят владельцем 13.10.2026): клиент неофициальный; MAX блокирует сторонние клиенты, протокол меняется без предупреждения. Смягчение: веб-сессия, привязанная QR с телефона клиники, ведёт себя как официальный web.max.ru (тот же транспорт, те же опкоды); `appVersion` веб-клиента вынесен в `MAX_WEB_APP_VERSION` (дефолт `26.5.5` — принят сервером 13.10.2026); ответ HELLO логируется (поле `app-update-type`, если придёт); пауза темпа и дневные лимиты бэкенда действуют как для WhatsApp; никаких массовых проверок номеров (поиск по номеру — только при отправке и с кэшем).

## 3. Архитектура

Тот же процесс `gateway/`. `MaxClient` реализует интерфейс `TelegramClient`/`WhatsappClient`: `start()`, `authStep(step)`, `status()`, `sendText({text, phone, maxUserId, replyToMessageId})`, `sendFile({filePath, fileName, caption, type, phone, maxUserId, mimeType})`, `logout()`, `close()`, поля `id`, `authState`, `closed`, статический `dirsFor(config, id)` → `{max: data/acc-<id>/max, base, session: …/max/session.json}`. `registry.clientClassFor` получает ветку `channel === 'max'`; `registry.logout` у незапущенного аккаунта признаком сессии MAX считает ФАЙЛ `session.json` (наряду с `db`/`wa` других каналов), а не каталог: каталог создаётся на старте и без входа, и по нему запуск начал бы бессмысленный QR-раунд. `accounts-repo.listActive` — `channel IN ('tdlib','whatsapp','max')`.

### 3.1 Транспорт (`lib/max/transport.js`)

Класс `MaxTransport({url, headers, requestTimeoutMs, pingIntervalMs, ws, now})`: `connect()`, `request(opcode, payload)` → промис ответа (`cmd:3` → `Error` с полями `code = payload.error`, `message`, `opcode`), `ack(frame, payload)`, `close()`, события `push(frame)`, `close(code, reason)`, `error`. Реконнект транспорт НЕ делает — им управляет клиент (после переподключения нужен новый HELLO + LOGIN). PING шлёт сам с `{interactive:true}`, как оба референса: с «неактивной вкладкой» сервер мог бы перестать слать push. Полуоткрытое соединение (TCP жив, сервер молчит) транспорт рвёт сам: `maxPingFailures`=2 таймаутов PING подряд → `ws.terminate()` → событие `close` → клиент переподключается; ответ на PING даже ошибкой (`cmd:3`) счётчик обнуляет. Рукопожатие ограничено `handshakeTimeout` 15 с — без него зависший TCP-connect вешал бы `start()` навсегда. Ошибка `transport_closed` несёт `sent`: `false` — кадр не уходил (отправку можно отдать другому каналу), `true` — ушёл, ответа нет (исход неизвестен). `'error'` эмитится только при наличии слушателя: у снятого транспорта клиент оставляет заглушку, иначе позднее событие сокета уронило бы процесс вместе с Telegram/WhatsApp. Тесты — фейковый `ws`-объект, без сети.

### 3.2 Сессия и авторизация

Файл `data/acc-<id>/max/session.json`: `{deviceId, loginToken, ownerId, phone, displayName, aliveAt}` — пишется атомарно (tmp + rename) с правами 0600 (в нём токен входа в аккаунт клиники), `deviceId` создаётся один раз (к нему привязан токен), `aliveAt` — граница догона после рестарта (§3.3). Состояния `auth_state`: `starting → wait_qr → ready`, с ответвлениями `wait_code → wait_password` (вход по номеру), `logged_out`, `error`.

Запись состояния в `messenger_accounts` — по возможности: сбой БД пишется WARN, а не бросается. Иначе исключение из LOGIN уходило бы в реконнект, и сбой БД превращался бы в новый LOGIN каждые 2–60 с — шторм входов, который MAX может счесть подозрительным. Статус для мастера бэкенд берёт у живого клиента (`/internal/…/status` → `promoteIfReady`), колонка — для списка аккаунтов; незаписанное состояние дописывается при следующей активности (push, отправка). Запись контактов (`rememberContact(s)`) тоже по возможности, включая синхронный отказ (нет метода — так упал спайк с неполным фейком repo).

- `start()`: каталог, `starting`, HELLO. Есть `loginToken` → LOGIN → `ready`. Нет → QR-раунд: `QR_START`, QR-картинка `qrcode.toDataURL(qrLink)` в `status().qr`, `wait_qr`; опрос `QR_POLL` каждые `pollingInterval` (не чаще 2 с); `loginAvailable` → `QR_LOGIN` → токен (или `passwordChallenge` → `wait_password`) → LOGIN → `ready`. Срок QR — от СВОИХ часов по `ttl` (`expiresAt` сервера — только если `ttl` нет): при рассинхроне часов чужая метка обрывала бы раунд сразу. Раунд считается ТОЛЬКО по истечении неотсканированного QR: обрывы сети (реконнект → новый `QR_START`) лимит не тратят, а успешный `QR_START` обнуляет бэкофф реконнекта. После `MAX_QR_ROUNDS`=5 истёкших раундов — `error` «QR не отсканирован», клиент закрыт; «Подключить»/«Запустить заново» запускает заново (тот же приём, что у WhatsApp). `QR_START` отвергнут сервером (не обрыв: лимит, устаревший клиент, таймаут) или ответил без `trackId`/`qrLink` — сразу `error` с текстом, ждать нечего (раньше ответ без полей оставлял клиента висеть в `starting`).
- Первое подключение не удалось (сеть, MAX недоступен) — `start()` НЕ бросает, а запускает фоновый реконнект: `registry.startAllActive` зовёт `start()` один раз при старте процесса, и сдавшийся клиент не поднялся бы до следующего рестарта шлюза.
- `authStep({phone})` в `wait_qr` — `AUTH_REQUEST` → `wait_code` (+ `codeLength` в статусе), QR-опрос останавливается; `authStep({code})` в `wait_code` — `AUTH` → токен или `wait_password`; `authStep({password})` в `wait_password` — op 115. Ошибка сервера (например, `verify.code.wrong`, региональный отказ) возвращается текстом в ответе и в `auth_error`, состояние не меняется. Из `wait_code`/`wait_password` назад к QR — кнопка «Запустить заново» (logout + start: повторный «Подключить» идемпотентен и вернул бы тот же шаг; токена на этих шагах ещё нет, сбрасывать нечего). Обрыв соединения на этих шагах сам возвращает к QR: `token` запроса кода и `trackId` пароля привязаны к соединению — пользователь сканирует QR заново (с 2FA — и пароль заново). ДОПУЩЕНИЕ: вход по номеру на веб-транспорте повторяет PyMax и живьём не проверялся — QR остаётся основным путём, форма в мастере подписана «если QR недоступен».
- LOGIN: `chatsCount` 40, как оба референса (большее значение живьём не проверено, а отказ LOGIN стоил бы входа; снимок чатов нужен для участников и для догона, есть запасной путь XOR; история из `messages` ответа НЕ форвардится — пропущенное берёт догон, §3.3), `ownerId`/`phone`/`displayName` из `profile.contact` (`names[0].name`; телефон — `normalizePhone`); без `profile.contact.id` — `ownerId` из сессии, нет и там — `error` (без своего id ни входящих, ни отправки: смена протокола), ротация `token` → в файл, контакты ответа — в `gateway_contacts` ОДНОЙ пачкой (`rememberContacts`), `ready` с `{phone, displayName}`, `deliveries.failStale`, затем догон (если был разрыв). LOGIN упал уже ПОСЛЕ выдачи токена (QR/код приняты, токен сохранён) — не новый QR и не повтор кода, а фоновый реконнект и вход по сохранённому токену.
- LOGIN отверг токен (`FAIL_LOGIN_TOKEN`/`FAIL_LOGOUT_ALL`, в том числе после реконнекта) → `logged_out`: файл сессии удалён, `closed=true`, реконнекта нет — как `loggedOut` у WhatsApp.
- Обрыв сокета в любом другом случае → реконнект с бэкоффом 2 с → 60 с (`RECONNECT_MS` как у WhatsApp): новый транспорт, HELLO, LOGIN по токену; в `wait_qr`/`wait_code`/`wait_password` — новый QR-раунд (старый `trackId` привязан к старому соединению). Цикл реконнекта один на клиент, но обрыв, пришедший, пока вход ещё дописывается (запись `ready` в БД, первый запрос догона), не теряется: после `connect()` цикл проверяет, что соединение открыто, и иначе делает ещё круг (найдено тестом догона — раньше клиент оставался без соединения и без реконнекта). Пока соединения нет, отправка — 422 ДО создания доставки.
- `logout()`: `LOGOUT` best-effort; нет соединения при живом токене — WARN «устройство останется в „Устройствах“ MAX на телефоне — удалите вручную» (сессия сервера жива, мы удалили только свою копию); закрытие, удаление каталога `max`, `logged_out`. `close()`: отметка `aliveAt` (плановая остановка — точная граница догона), `closed=true`, ждущие входа отпущены, транспорт закрыт, таймеры сняты.

### 3.3 Входящие → вебхук

Форма — ПЛОСКАЯ `max_incoming_msg` Chatpush (`type:'max_incoming_msg'`, `payload.{customer_id:<accountId>, provider:'gateway', direction, chat_id, chat_type, chat_name, sender_id, sender_name, sender_phone_number, recipient_id, recipient_name, recipient_phone_number, delivery_id, timestamp:<секунды>, message:{id, type, text, file_data?:{download_url, mime_type, file_name, caption}}}`). Собирает чистый `max-mapper.buildWebhookBody`.

- Только `cmd:0` push 128; квитируем сразу. Push, пришедший РАНЬШЕ ответа LOGIN (сервер сразу шлёт накопленное), уже квитирован — его не выбрасываем, а ждём входа до `LOGIN_WAIT_MS` (60 с); вход не случился — WARN и пропуск. Пропускаем: `status: REMOVED` (удаление) и `status: EDITED` в push (повтор уже пересланного; в истории догона правка — ещё не виденное сообщение и проходит); незнакомый `status` — НЕ повод терять сообщение (набор у MAX не исчерпывающий): пересылаем, значение пишем в лог раз; `type !== 'USER'`, чат с собой (`chatId === 0` или участник только я), канал (тип `CHANNEL` из снимка чата; пост канала, которого нет в снимке, не отличить от группы — уйдёт как группа, Мила там молчит), вложения `CALL`/`CONTROL` — с текстом и без (служебные события звонка/чата), старше `MAX_MESSAGE_AGE_S` (6 ч, по `message.time`), id из `ownSends` (своя отправка — эхо уже синтезировано), id из `recentIds` (уже переслано: push и догон одного сообщения, повтор push).
- Личка: `chat_type:'person'`, `chat_id` = id собеседника (как у Chatpush: диалоги без номера ключуются им, 24 таких в истории). Собеседник = второй участник чата из кэша, иначе `chatId XOR ownerId`; расхождение кэша и XOR пишется в лог один раз (проверка формулы живым трафиком). Группа (`CHAT`, отрицательный id): `chat_type:'group'`, `chat_id` = id чата, `chat_name` = `title`, `sender_phone_number` — номер участника из кэша контактов, иначе null; медиа в группах не качаем — как Telegram/WhatsApp.
- Направление: `message.sender === ownerId` → `outgoing` (набрано в приложении на телефоне или другим устройством) → эхо без `delivery_id` → бэкенд ставит `authored_by='operator'` и паузу Милы, ровно как в Telegram; иначе `incoming`.
- Номер и имя собеседника: кэш контактов (из `LOGIN.contacts`, push 135/159 и ответов 32/46; кэш ограничен 20 000 записей на любом пути заполнения) → при промахе один запрос `CONTACT_INFO` (32) с кэшированием (и записью номера в `gateway_contacts`, если виден) → номер всё ещё неизвестен — `gateway_contacts` (`user_id` = id пользователя MAX; номер, запомненный раньше, когда он был виден). Номер может быть скрыт приватностью → `sender_phone_number:null`, диалог живёт по `chat_id`; когда номер всплывёт текстом, его подхватит `chat-persist.adoptPhoneForChat` (тот же путь, что Telegram).
- `message.type` и файлы: без вложений → `text`; `PHOTO` → `image`, качаем `baseUrl`, MIME — по СИГНАТУРЕ файла (JPEG/PNG/WEBP/GIF), а не по Content-Type CDN: тот живьём не проверен, и `application/octet-stream` дал бы `.bin` вместо картинки; `FILE` → `document`, URL через 88, имя/размер из attach; `AUDIO` с `url` → `audio` (так Chatpush типизировал аудио MAX во всей истории БД — 3 из 3; бэкенд показывает и `audio`, и `voice` как «Аудио»); `VIDEO` → `video` без файла (ссылка только через отдельный запрос 83 — YAGNI); `STICKER` → `sticker` без файла; `CONTACT` → `contact`; `SHARE` (превью ссылки) — текст. Скачивание: кап `MAX_MEDIA_BYTES` (20 МБ, заявленный `size` — ранний отказ, факт — по байтам), ОБЩИЙ дедлайн 90 с (`AbortSignal`: `timeout` axios в Node — лишь простой сокета, «капельная» отдача держала бы очередь чата сколько угодно), расширение ТОЛЬКО из `EXT_BY_MIME`: у `FILE` MIME берётся из расширения имени (обратная карта), неизвестное расширение — из Content-Type ответа, и уже он проходит белый список (вне списка — `.bin`); путь `frontend/uploads/gateway/<accountId>/<ts>_<hex><ext>` — как у WhatsApp. Файл не скачан → сообщение уходит без `file_data`, WARN в лог.
- Порядок: обработка по чату сериализуется очередью (`enqueueChat`), как у других клиентов.
- Своё сообщение, пришедшее push'ем РАНЬШЕ ответа на `MSG_SEND` (сервер рассылает его всем сессиям): если в этот чат есть отправка в пути, ждём её и сверяемся с `ownSends` снова. Ожидание — от таймаута запроса: 2 × `MAX_REQUEST_TIMEOUT_MS` + пауза повтора вложения 2 с + 5 с запаса (≈47 с при дефолтных 20 с) — отправка с повтором `attachment.not.ready` длится до двух таймаутов. Иначе своя отправка ушла бы в бэкенд «набранной на телефоне» без `delivery_id`, а журнал авторства мог ещё не лечь — ложная пауза Милы на её же реплике (тот же приём, что `waitInflight` у WhatsApp).

#### Догон пропущенного после обрыва и рестарта

Push приходит только живой сессии; что пришло, пока соединения не было (обрыв до 60 с бэкоффа, рестарт или деплой шлюза), сервер повторно не шлёт. Поэтому после повторного входа клиент сам берёт историю: 49 `CHAT_HISTORY {chatId, from:<сейчас>, forward:0, backward:30, getMessages:true}` → `{messages}` (формат — max-account-api `getHistory`, PyMax `ChatHistoryPayload`).

- Граница (`gapSince`): момент обрыва в этом процессе; после рестарта — `aliveAt` из файла сессии. `aliveAt` обновляется на push и успешной отправке не чаще раза в минуту и точно — при плановой остановке (`close()`); пока разрыв не догнан, НЕ двигается (упади процесс посреди догона — следующий старт начнёт с прежней границы). Первый вход аккаунта (QR, `aliveAt` нет) не догоняет — до привязки историю вёл Chatpush; он только ставит границу.
- Отсечка: граница минус `CATCHUP_MARGIN_MS` 3 мин (обрыв замечается по PING не сразу — до 2 × (интервал + таймаут) — плюс рассинхрон часов), но не старше 6 ч (тот же `MAX_MESSAGE_AGE_S`).
- Чаты: из снимка LOGIN (и push 135) с `lastMessage.time` (нет — `lastEventTime`) новее отсечки, без каналов и «Избранного»; чат, последнее сообщение которого уже переслано в этом процессе, не запрашивается; не больше 30 чатов, последовательно. Сообщения новее отсечки — по возрастанию времени через тот же `onMessage` (все фильтры, `ownSends`, ожидание отправок в пути, медиа) в очереди чата.
- Дубли: push и догон одного сообщения режет `recentIds` (LRU 5 000 id); после рестарта перекрытие на запас отсечки уходит в бэкенд повторно и упирается в UNIQUE `(salon_id, external_message_id)` — сообщение MAX уходит под своим id, синтезированное эхо своей отправки тоже, так что повтор не создаёт строку, не будит Милу и не ставит паузу. Цена — повторное скачивание медиа в окне перекрытия.
- Смена соединения посреди догона (обрыв, `transport_closed`) — догон прерывается без сдвига границы, следующий вход начинает заново; ошибка истории одного чата — WARN и следующий чат. Итог — строка INFO «догон после обрыва: чатов с движением N, запрошено M, сообщений новее границы K, переслано F[, ошибок E][, в C чатах могли остаться более ранние (лимит 30)]».
- ДОПУЩЕНИЕ: в 40 чатов снимка LOGIN не попадёт чат, где за время разрыва было движение, только если таких чатов больше 40 (клиника получает ~10–20 диалогов MAX в день); больше 30 сообщений в одном чате за разрыв — более ранние теряются, это видно в логе.

### 3.4 Отправка

`POST /api/v1/delivery` с `dispatch_routing[]=max`: получатель — `max_user_id` (приоритет: это id диалога из нашей БД; отрицательный → id группы как есть; положительный → `chatId = ownerId XOR userId`), иначе `phone` → кэш контактов/`gateway_contacts` → `CONTACT_INFO_BY_PHONE` (46; результат кэшируется в памяти и `gateway_contacts`). Любой отказ поиска получателя — 422, потому что ничего ещё не отправлено и каскад вправе уйти на другой канал: номера нет в MAX или он закрыт приватностью (ошибка 46) — «номер не найден в MAX»; таймаут/обрыв поиска или соединение пропало, пока ждали БД, — «нет соединения с MAX». После поиска (он мог ждать `CONTACT_INFO`/БД) готовность проверяется ещё раз ДО создания доставки — раньше закрытие клиента в этот момент давало `TypeError`/500 или доставку-пустышку со статусом 5.

Текст: доставка `gateway_deliveries` создаётся ДО `MSG_SEND`; `cid` — миллисекунды, монотонно (PyMax); `reply_to_message_id` → `link:{type:'REPLY', messageId}` только если id числовой (id MAX — строка цифр; чужой формат игнорируется); ответ → `provider_message_id` = `message.id`, статус `2 Отправлено` условным переходом из «Принято», `ownSends` запоминает id (TTL 30 мин), эхо СИНТЕЗИРУЕТСЯ из ответа (`direction:'outgoing'`, `delivery_id:'g<n>'`) тем же `emitMessage`; `MSG_SEND` бросил → `5 Невозможно доставить` + 422 наружу (текст ошибки сервера, 429 при `rate|limit|too.many`); таймаут или обрыв ПОСЛЕ отправки кадра → 503 (исход неизвестен, каскад на другой канал не идёт), обрыв ДО отправки (`sent:false`) → 422.

Защита от отправки не тому человеку: при `max_user_id` И номере диалога клиент сверяет видимый номер контакта (кэш → `CONTACT_INFO` → `gateway_contacts`). Номер расходится — id указывает на другого человека (например, если id эпохи Chatpush окажутся из другого пространства) → отправка по номеру + WARN; номер скрыт приватностью → доверяем id, как Chatpush. Данные Chatpush подтверждают допущение «`chat_id` лички = id собеседника»: `sender_id = chat_id` у всех 1240 входящих и `recipient_id = chat_id` у всех 1934 исходящих.

Файлы: читаем временный файл, удаляем его сразу (как WhatsApp); `type=image` и MIME `image/*` → фото (80 + multipart), иначе документ (87 + сырой POST + ожидание 136 не дольше `FILE_READY_TIMEOUT_MS`=60 с); `attachment.not.ready` → одна пауза 2 с и повтор `MSG_SEND`; подпись — `text` сообщения. Пока грузился файл, соединение могло упасть — готовность проверяется ещё раз ДО создания доставки (422, ничего не ушло). HTTP наружу — `axios` (уже зависимость), инжектируется в тестах.

Статусы: `1 Принято` при создании, `2 Отправлено` по ответу `MSG_SEND`, `5` при ошибке; `3/4` не пишем (бэкенду нужны только 2 и 5). Повторная отправка/правка не поддерживаются.

### 3.5 Бэкенд и админка

- `routes/messaging-accounts.js`: `GATEWAY_CHANNELS.max = 'MAX (свой шлюз)'`, маршрут `POST /api/messaging/accounts/max`; `/auth` и `/status` — без изменений (прозрачно отдают `qr`, `codeLength`, `error`).
- `gateway/server.js`: `/api/v1/delivery` и `/api/v1/send_file` пробрасывают `max_user_id` (`maxUserId`) в клиент; `/internal/accounts/:id/status` отдаёт `qr` для любого канала (уже так).
- Фронт `messaging-accounts.js`: кнопка «Подключить MAX напрямую», мастер: шаг `qr` — QR-картинка и подпись «MAX на телефоне клиники → Профиль → Устройства → Подключить устройство», ниже открытая (как у WhatsApp) форма «если QR недоступен: номер → код из SMS → пароль», состояния `wait_code`/`wait_password` используют существующие шаги Telegram. «Запустить заново» у MAX — после `error` (повторный start без logout) и на шагах `wait_code`/`wait_password` (logout + start — единственный путь назад к QR); правило — `msgAccRestartPlan(channel, status, authState)`/`msgAccRestartVisible`, Telegram и WhatsApp не изменились. Правки JS — с бампом `?v=`.

## 4. Данные

Новых таблиц и колонок нет: `gateway_deliveries.provider_message_id` (строковый id MAX), `gateway_contacts` (`user_id` = id пользователя MAX, аккаунты разных каналов — разные `account_id`). Файлы сессии — в `data/acc-<id>/max/`.

## 5. Переключение и откат

Как у WhatsApp: строка `pending` → шлюз `ready` → `activateAccount` гасит Chatpush `max`; затем выйти из MAX в кабинете Chatpush (иначе две сессии и лишние события; гейт провайдера дубли в «Чат» не пустит). Откат — «Сделать активным» у строки Chatpush `max`. Автоуведомления YClients по-прежнему идут через Chatpush и придут эхом без `delivery_id` — их классифицирует фикс 13.10 (`isKnownNotificationTemplate`); та же оговорка, что у Telegram/WhatsApp.

## 6. Известные ограничения (осознанно)

- Не проверено живым трафиком до привязки тестового номера: форма push 128 для СВОИХ сообщений с телефона, формула XOR, видимость номера собеседника, вход по SMS на веб-транспорте, заголовки загрузки файлов, квитирование push, ответ `CHAT_HISTORY` (догон). Диагностика в логе клиента, по разу на процесс: «своё сообщение с телефона (не через шлюз) пришло push-ом», «диалог N: участник …, XOR даёт … — совпадает/НЕ совпадает», «CONTACT_INFO: номер собеседника виден/скрыт приватностью», «первая отправка фото (PHOTO_UPLOAD)/файла (FILE_UPLOAD) прошла», «сообщение со status=… (незнакомый)»; итог каждого догона — INFO. Спайк `gateway/scripts/max-spike.js` печатает сырые push-кадры — первым делом после привязки.
- Общее пространство id с Chatpush проверяется на привязке тестового номера: в данных Chatpush у +79200255591 (сообщения в группе администраторов) `sender_id = 62232990`; id из ответа LOGIN нашего клиента для того же номера обязан совпасть (спайк: `--expect-owner 62232990`). Совпало — отправка по `max_user_id` старых диалогов безопасна; нет — выкат на прод останавливается до правки.
- Группы: `sender_phone_number` только для участников из кэша контактов; Мила в группах и так молчит.
- Видео и стикеры — без файла; реакции, правки, удаления, звонки, опросы — не форвардятся.
- `reply_to` работает только на id MAX; статусы «доставлено/прочитано» не пишутся.
- Один аккаунт MAX = один салон (строка). Поиск по номеру — только при отправке.
- Фингерпринт веб-клиента (`appVersion`) надо обновлять вслед за web.max.ru, если сервер начнёт отвечать «Приложение устарело»: env `MAX_WEB_APP_VERSION` без правки кода.

## 7. Проверка

Юнит (`node --test` в `gateway/`): `max-transport.test.js` (кадры, корреляция, ошибка `cmd:3`, таймаут, PING, push/ack, закрытие), `max-mapper.test.js` (контент, направление, XOR, тело вебхука — контракт с `backend/services/chatpush.envelope()` проверяется тестом, грузящим бэкендовый `envelope` как `mapper-contract.test.js`), `max-client.test.js` (фейковый транспорт: QR-раунды и лимит, раунды по истечению и срок по `ttl`, вход по номеру, LOGIN/ротация токена/отзыв/без id, реконнект и обрыв посреди входа, сбой БД без шторма LOGIN, push до ответа LOGIN, догон после обрыва и рестарта (в том числе прерванный), фильтры входящих и незнакомый `status`, диагностика, медиа, отправка текста/фото/файла с эхом и статусами, поиск по номеру с 422 и обрыв во время поиска, кэш контактов, logout/close), правки `registry.test.js`/`server.test.js`/`accounts-repo.test.js`; бэкенд `messaging-accounts-routes.test.js`; фронт `messaging-accounts.test.js`. Живьём: `gateway/scripts/max-spike.js` на деве с тестовым номером 79200255591 (QR в терминал/файл, сырые push в лог, `--send` одно сообщение), затем подключение из админки, `backend/scripts/gateway-whatsapp-e2e.js`-подобная проверка отправки через transport → эхо → статус, ручной чек-лист (входящее с телефона, ответ с телефона → пауза, фото в обе стороны, рестарт без QR).

### Исправление привязки исходящих MAX к номеру (09.12.2026, локально)

При `max_user_id + phone` и скрытом номере контакт раньше не получал привязку:
отправка проходила, но эхо сохранялось под MAX ID вместо номера клиента.
Теперь шлюз пытается подтвердить номер через существующий поиск по телефону.
Подтверждённая пара сохраняется до отправки и используется для эха и входящих
ответов. Проверяются салон, активный аккаунт, обе стороны существующей привязки,
конфликты истории и незавершённое состояние диалога. Неоднозначный обратный поиск
возвращает отсутствие номера. Неподтверждённая пара не сохраняется: прежняя
отправка по известному ID остаётся доступной, но автоматического объединения нет.

Схема БД/API не меняется. Короткая транзакция сохранения связи имеет lock timeout
1 с и statement timeout 3 с; блокировка таблицы контактов сериализует существующих
писателей. При недоступной проверке сохраняется прежний путь по ID.
Автоматическое дополнение старой истории для MAX ограничено салоном, каналом,
провайдером и аккаунтом; конфликтующие номера, активный оператор/собранные данные
и запланированные followup препятствуют объединению.

Ручное восстановление: `backend/scripts/restore-max-contact.js` поддерживает
`--salon=<id> --account=<id> --peer=<id> --delivery-message=<internal_message_id>`.
Без `--apply` выполняется только read-only проверка. Номер не передаётся вручную:
он извлекается из доставки, точно сопоставленной по аккаунту и provider message ID,
и сверяется с прежней историей и единственной карточкой клиента того же салона.
Режим `--confirmation-message` сохранён; два вида подтверждения несовместимы.
Запись атомарно добавляет связь и заполняет номер/client_id только выбранного
исходящего сообщения; повторное применение не меняет уже восстановленную строку.
Тексты, отправки, записи, бонусы и состояние агента инструмент не меняет.
Вывод содержит только режим и счётчики, без номеров и содержимого сообщений.

Порядок будущей установки: сохранить исходные версии изменяемых файлов;
установить scoped-путь backend до обновления шлюза; повторить dry-run выбранных
сообщений; перед согласованным apply сохранить значения phone/client_id этих
строк и существующую связь в защищённый backup. Откат кода — восстановление
сохранённых файлов с согласованным рестартом. Откат данных — только выбранные
поля из backup и только созданная этим запуском связь, после проверки отсутствия
более поздних изменений; всю БД не восстанавливать. Production-установка,
рестарты и apply требуют отдельного точного разрешения по AGENTS.md.

Проверено локально: gateway MAX/accounts/mapper — 77 тестов; backend recovery,
chat-persist и webhook route — 69 тестов; SQL на TEMP-таблицах loyalpro_test:
сопоставление доставки, dry-run, идемпотентность, конфликты, ограничения салона,
аккаунта/канала и состояния диалога. Тест потери номера падает без новой ветки
подтверждения и проходит с ней. Production dry-run для двух сообщений инцидента:
оба пригодны, изменений 0. Живые отправки, браузер и mobile lint не запускались.

Файлы этой доработки (существовавшие незакоммиченные правки сохранены):
- `gateway/lib/max-client.js`, `gateway/lib/accounts-repo.js`;
- `backend/routes/chatpush-webhook.js`, `backend/services/chat-persist.js`;
- `backend/services/messaging/restore-max-contact.js`, `backend/scripts/restore-max-contact.js`;
- `gateway/test/max-client.test.js`, `gateway/test/accounts-repo.test.js`;
- `backend/restore-max-contact.test.js`, `backend/chatpush-webhook-route.test.js`,
  `backend/scripts/restore-max-contact-db-test.js`;
- настоящий раздел спецификации.

### Выкладка 09.12.2026

По прямому разрешению пользователя установлен фикс MAX-привязок на dev и
production; код `64cc5b8` перенесён fast-forward в main. Коммит содержит только
12 перечисленных выше файлов. Из общих max-client/webhook/test файлов взяты
только участки этого исправления. Незакоммиченные правки основной рабочей копии,
в том числе прежняя диагностика MAX и поддержка вложений Милы, в коммит не вошли.
Необходимый сервис восстановления и его тесты добавлены в main, где их не было.

Каждое окружение собрано поверх собственного фактического состояния. На dev и
production установлены по четыре backend-файла: route chatpush-webhook,
chat-persist, service messaging/restore-max-contact и CLI restore-max-contact.
На production-шлюзе установлены только lib/max-client.js и lib/accounts-repo.js.
Dev-шлюз отдельно не создавался и не подключался; конфигурация транспорта dev
не менялась. Существовавшие production-изменения диагностики сохранены. Файлы
конфигурации, зависимостей, миграций, frontend и остальных сервисов не менялись.

Доказательства проверки точных кандидатов:
- Main: 57 backend Jest +72 gateway Node; PostgreSQL TEMP-проверки PASS.
- Dev: 57 backend Jest; PostgreSQL TEMP-проверки PASS.
- Production: 57 backend Jest +77 gateway Node; PostgreSQL TEMP-проверки PASS.
- Синтаксис изменяемых runtime-файлов и diff whitespace PASS.
- PostgreSQL проверяет dry-run, доказательство доставки, идемпотентность,
  конфликты, салон/аккаунт/канал, активный диалог и followup; только loyalpro_test.
- Production gate прав/логирования до и после установки PASS.
- SHA всех установленных файлов совпадают с кандидатами. Полные исходные
  инвентаризации каждого target подтвердили ноль изменений вне allowlist.
- Dev/production HTTPS 200; chat API без авторизации 401.
- Dev, production backend и production gateway online; каждый перезапущен ровно
  один раз, пути запуска и хеш окружения сохранены. MAX/Telegram/WhatsApp —
  ready/connected. Новых fatal/EACCES/MODULE_NOT_FOUND и тегов ERROR в проверенном
  участке логов не обнаружено.

Тесты запускаются только в изолированных копиях, с синтетическим JWT/настройками
шлюза; для main использован modulePaths на установленные тестовые зависимости,
без установки или коммита node_modules. Команды: Jest --runTestsByPath для
restore-max-contact, chat-persist, chatpush-webhook-route; Node --test для
max-client, accounts-repo, max-mapper; scripts/restore-max-contact-db-test.js.
Браузер/MCP недоступен, UI не менялся; browser E2E, mobile lint, полный suite и
реальные тестовые отправки не выполнялись.

Root-only пакеты, исходные файлы и manifests:
- dev: `/srv/loyalpro-dev/updates/max-phone-binding-20261209/`;
- production: `/srv/loyalpro-backups/max-phone-binding-20261209/`;
- gateway: `/srv/loyalpro-updates/max-phone-binding-20261209/`.
Локальные кандидаты, тесты и manifests:
`/tmp/max-binding-release-20261209/`; изолированный feature worktree:
`/tmp/loyalpro-max-binding-main/`. release.py verify повторяет SHA/inventory и
проверку владельцев/прав. Для согласованного отката восстановить только файлы
из backup соответствующего пакета с прежними владельцами/правами и перезапустить
только соответствующий процесс. Новые dev CLI/service можно оставить неиспользуемыми;
откат схемы/БД не требуется.

Две старые привязки на production всё ещё требуют отдельного разрешения на apply:
подготовленный dry-run показал возможность восстановления обеих строк, изменений
данных и повторной отправки в этой выкладке не выполнялось.
