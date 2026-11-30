# Production: защита логирования, 30.11.2026

По запросу владельца установлен `logging-guard-20261130` поверх
`materials-service-20261129`. Единственный изменённый runtime-файл приложения:
`backend/logger.js`. Добавлен регрессионный тест; остальные существующие обычные
файлы релиза сверены с предыдущим по SHA256, различий нет. Ссылки на общие
загрузки, данные, зависимости и логи сохранены.

SHA256 logger.js:
`0f5d39e9fb13e1ffb3fdd20dd2af0e7413ae74740bd5bafcfa4b8451cfbef77e`.

## Установлено

- На Selectel: новый релиз, `log-preflight.py` и `runtime-probe.py` в
  `/opt/loyalpro-production-health`, две обёртки в `/usr/local/sbin`:
  `loyalpro-run-script`, `loyalpro-release-check`.
- Владельцы четырёх прежних root-owned журналов/audit JSON исправлены на
  loyalpro:loyalpro. Исходные владельцы/права записаны в root-only backup.
  Рекурсивного изменения прав релиза и удаления журналов не было.
- Gate выполнен перед переключением current: синтаксис и права PASS.
- Перезапущен только PM2 loyalpro через существующий ecosystem от loyalpro,
  с прежним PM2_HOME. Счётчик 5069 → 5070; PID 1156433, фактический cwd —
  `/srv/loyalpro/releases/logging-guard-20261130/backend`. PM2 save выполнен.
- На отдельном dev-хосте установлен observer под системным пользователем
  `loyalpro-monitor`. Systemd `loyalpro-production-health.timer` enabled/active,
  опрос раз в минуту. Код root-owned, конфигурация и ключ недоступны посторонним.
- Отдельный ключ на production привязан к IP observer и forced command probe,
  с `restrict`; host key закреплён. Доступа к произвольному shell, forwarding,
  root SSH или sudo через этот ключ нет.
- Уведомления **выключены** (`delivery_enabled=false`): канал и получатель
  ещё не заданы. Монитор пишет технические результаты в systemd journal.
  Автоматического переключения на резерв и перезапуска приложения он не делает.

Схема БД и бизнес-данные вручную не менялись; gateway, dev-приложение и боты
не перезапускались. Startup нового backend использует прежние миграции/cron.

## Проверки

- Локально: 10 Jest тестов логгера PASS и 16 Python тестов монитора/gate PASS.
- На самом production, с его установленными Node/Winston/rotator и точным
  кандидатом: 6 изолированных smoke-сценариев PASS — нормальная файловая запись,
  console-only, запуск от root, реальный root-owned 0644 файл под UID loyalpro,
  ENOSPC потока и ошибка Winston transport. Бизнес-модули не импортировались,
  журналы проверок отдельные, реальные файлы приложения для симуляции не ломались.
- Production gate: обычный fixture с root-owned логом отклонён, после смены
  владельца fixture принят. Некорректные пути обеих обёрток отклонены.
- Реальный SSH probe с observer PASS. Попытка произвольной команды возвращает
  только результат probe; TCP forwarding отклонён administratively prohibited.
- После переключения: HTTPS `/`=200, `/api/clients` без токена=401;
  фактический cwd, SHA, права и обновление app-лога PASS. Новые
  EACCES/uncaught/fatal/file_transport_failed/MODULE_NOT_FOUND/ENOSPC не обнаружены
  в проверенном участке stderr.
- Установленный observer испытан с изолированным состоянием, синтетическими
  результатами проверок и настоящим локальным HTTPS-приёмником с проверяемым
  сертификатом: outage + recovery, два POST, дублей 0; Bearer и Idempotency-Key
  проверены. Рабочие state/config не менялись; внешних уведомлений не было.
- Во время согласованного рестарта timer зафиксировал один плохой HTTP-сэмпл,
  последующие проверки здоровы. Это краткая недоступность при выкладке,
  подтверждённого двумя сэмплами нового инцидента не возникло.
- Финальное наблюдение: 6 реальных проверок за 308 секунд, последние четыре
  подряд healthy. PM2 по-прежнему 5070 рестартов (только один согласованный),
  uptime 280 секунд, logs_ok=true. Повторные HTTPS 200/401; критических ошибок
  в stderr после переключения 0. Итоги сохранены в production backup
  `final-check.json`, а на observer —
  `/var/backups/loyalpro-production-health-20261130/observation.json`.

Полный backend suite, browser E2E и mobile lint не запускались: UI/mobile
не изменялись. Jest на production не установлен: там выполнены описанные
smoke-проверки, а не объявлен локальный Jest за production-прогон.
Реальная доставка в выбранный административный канал пока не проверена.

## Эксплуатация

Перед последующими ручными выкладками обязательна команда:

```bash
sudo /usr/local/sbin/loyalpro-release-check /srv/loyalpro/releases/CANDIDATE
```

В этом репозитории нет единого автоматизированного deploy pipeline; команда
включена в текущую процедуру, но технически ручной обход проверки возможен.
Диагностические скрипты запускать через `loyalpro-run-script` либо явно от
loyalpro с console-only логированием; не импортировать приложение от root.

На observer: `systemctl status loyalpro-production-health.timer` и
`journalctl -u loyalpro-production-health.service`. Подробная настройка канала,
пределы мониторинга и контракт webhook — в
`docs/2026-11-30-logging-incident-prevention.md`.
Отказ самого observer требует независимого контроля его живости.

## Backup и откат

Root-only backup на production:
`/srv/loyalpro-backups/logging-guard-20261130/`.
Сохранены прежний logger, previous/candidate, метаданные прав журналов,
исходный authorized_keys при наличии, пакет и результаты smoke.
Предыдущий релиз: `/srv/loyalpro/releases/materials-service-20261129`.

По согласованному решению атомарно вернуть current на предыдущий релиз и
перезапустить только loyalpro от loyalpro через прежний ecosystem/PM2_HOME.
Правильные владельцы логов сохранять: возвращение к root воспроизведёт сбой.
Миграции/откат БД не нужны. Монитор независим от версии backend и может остаться;
при его отключении сохранить state, чтобы не потерять дедупликацию.
