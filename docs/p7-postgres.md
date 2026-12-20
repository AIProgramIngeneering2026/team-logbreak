# П7: PostgreSQL, перенос и состояние сервиса

Владелец 7.3, 7.4, 7.5 — ОреховВА (`VLUDD99`).
7.1, 7.2, 7.6 — ТитовДА (`vegetableovosh`), PR #22.
Ветка этой работы основана на PR #22, чтобы проверить совместимость correlation ID.
Личные пункты подтверждаются своим влитым PR; общий отчёт в Zadania оформляется после объединения обоих PR.

## Запуск (7.5)

Требуется Docker Desktop / Docker Engine с Compose v2. На хосте Node, npm,
PostgreSQL и личные токены не нужны. В чистом клоне из корня:

```sh
docker compose up --build -d --wait
curl -i http://127.0.0.1:3000/health/ready
docker compose exec -T -e TEST_DATABASE_URL=postgres://logbreak:local-demo-password@db:5432/logbreak app npm run test:coverage
docker compose down
```

`down` сохраняет том БД. Для удаления **только демонстрационных данных этого
Compose-проекта**: `docker compose down --volumes`.
Конфигурация по умолчанию содержит общедоступный учебный пароль и токен
`local-demo-token`, редактор `demo-editor`. Это не личные секреты.
HTTP опубликован только на loopback хоста; порт БД не опубликован.
В `.env.example` перечислены настройки; копирование в `.env` необязательно.
Без WEBSITE_API_BASE_URL сайт читается из демонстрационного snapshot.
Для внешнего feed задайте адрес: runtime использует Tool П6 с теми же timeout/retry.
При изменении учебного пароля используйте значение, пригодное для URL,
и согласуйте пароль в команде проверки.

Пример создания Job на демоданных:

```sh
curl -i http://127.0.0.1:3000/jobs \
  -H 'Authorization: Bearer local-demo-token' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-p7' \
  -d '{"from":"2026-12-19","to":"2026-12-19","sourceIds":["website"]}'
```

Полученный `id` используется для `GET /jobs/<id>` и `GET /jobs/<id>/results`
с тем же заголовком Authorization. Первый ответ — 202, повтор того же запроса — 200.

## Хранилище и миграции (7.4)

Production Compose использует `src/postgres-job-store-runtime.mjs` и PostgreSQL 17.
SQLite сохранена как прежнее хранилище и для быстрых тестов. При старте PostgreSQL
store применяет `migrations/postgres/*.sql` в транзакции под advisory lock;
`schema_migrations` исключает повторное применение. SQL разных СУБД разделён.

Создание Job и idempotency key — одна транзакция. Advisory lock по паре
`(editorId, key)` сериализует создание на разных соединениях; первичный ключ
дополнительно защищает от дубликатов. TTL — 24 часа, сортировка sourceIds при
сравнении сохранена. Replay не заменяет `creation_correlation_id`.

Worker захватывает queued Job через `FOR UPDATE SKIP LOCKED`, сохраняет
`collecting` и держит session advisory lock до конца работы. Во время HTTP-вызовов
нет открытой транзакции. Синхронный CollectionJob меняет промежуточное состояние
в памяти; API видит durable `collecting`, затем терминальный статус с результатом
в одном UPDATE. Другой worker не исполняет захваченную Job. Восстановление
переводит только осиротевшие collecting/processing в failed/job_interrupted;
Job другого живого worker защищена его session lock.
После успешного коммита восстановления пишется `job_finished` с исходным
`creation_correlation_id`, `jobId` и кодом `job_interrupted`. Откатившаяся транзакция
не создаёт таких событий; повторное восстановление не дублирует их.

Потеря БД после внешнего вызова может помешать сохранить результат. Такая Job
не исполняется автоматически повторно: после восстановления она становится
job_interrupted. Это не гарантия exactly-once для внешних эффектов; операции
сайта здесь — чтение. Нельзя считать таймаут доказательством отсутствия эффекта.

### Перенос существующей SQLite

Остановите прежнее приложение, закройте SQLite (включая WAL), сохраните резервную
копию. Перенос выполняется однократно: источник открывается read-only, jobs и keys
читаются в одном snapshot; target получает всё в одной транзакции. Конфликт ID/ключа
прерывает весь импорт, новые данные не перезаписываются. Исходная SQLite не меняется.
Старые БД без колонки correlation ID поддерживаются: значение будет NULL.

```sh
docker compose cp ./jobs.sqlite app:/tmp/old.sqlite
docker compose exec -T app npm run migrate:postgres -- /tmp/old.sqlite
curl -i http://127.0.0.1:3000/jobs/ID_ИЗ_SQLITE \
  -H 'Authorization: Bearer local-demo-token'
curl -i http://127.0.0.1:3000/jobs/ID_ИЗ_SQLITE/results \
  -H 'Authorization: Bearer local-demo-token'
```

Токен должен соответствовать исходному `editor_id`. Переносятся запросы, результаты
завершённых Job, исходные сроки ключей и `creation_correlation_id`; он не генерируется
заново. Осиротевшие `collecting/processing` завершаются как `failed/job_interrupted`
внутри транзакции импорта. Их итог сразу виден через уже работающий HTTP API,
перезапуск не нужен. После коммита импорт пишет события завершения; при rollback
события не отправляются. Импортированные queued Job остаются в очереди.

Воспроизводимый демоперенос с проверкой содержимого через настоящий API:

```sh
docker compose exec -T app node scripts/prove-p7-migration.mjs
```

Скрипт создаёт одну тестовую Job в прежней SQLite, исполняет её прежним Dispatcher,
закрывает SQLite, переносит в PostgreSQL, читает Job и результат через уже работающий
HTTP-сервер. Проверяет тот же ID, результат, replay и correlation ID. Личных данных нет.

## Liveness / readiness (7.3)

- `GET /health/live` → 200 `{ "status": "alive" }`: процесс обслуживает HTTP, БД не вызывается.
- `GET /health/ready` → 200 `{ "status": "ready" }`: сейчас доступен запрос к jobs.
- Ошибка подключения/запроса, отсутствующая таблица или probe → 503 `{ "status": "not_ready" }`.
- Health доступны без токена и не содержат URL, паролей, SQL и исключений.
- Пул имеет таймауты подключения/запросов, обрабатывает ошибки idle-соединений;
  следующий probe снова обращается к БД. Отказ не кешируется навсегда.
- Readiness подтверждает доступ к БД и схеме, а не доступность внешнего поставщика
  или успешность каждой будущей Job. Приём Job в момент гонки с отказом БД может дать 500.

Ручная проверка без перезапуска приложения:

```sh
curl -i http://127.0.0.1:3000/health/ready
docker compose stop db
curl -i http://127.0.0.1:3000/health/ready
curl -i http://127.0.0.1:3000/health/live
docker compose start db
# Дождаться готовности БД и повторить запрос:
curl -i http://127.0.0.1:3000/health/ready
```

Автоматический вариант на хосте с Node >=22: `npm run test:p7:stack`.
Он также проверяет перенос и сравнивает ID контейнера, PID и StartedAt приложения
до/после остановки БД. БД запускается обратно в finally. Локальное свидетельство
сохраняется в `.cache/p7/stack-proof.json`; в git оно не попадает автоматически.

## Проверки и использование ИИ

Без PostgreSQL: `npm ci --ignore-scripts && npm test`. PostgreSQL-тесты явно помечены
skip. Полная проверка с настоящей БД — команда test:coverage в контейнере выше;
CI запускает ту же проверку с сервисом PostgreSQL и TEST_DATABASE_URL.
Тесты создают отдельные временные схемы, не очищают данные приложения.

Проверяются миграции, одновременные запросы с двух store, TTL, конфликт, изоляция
редакторов, конкуренция worker, recovery живой/осиротевшей Job, перенос результата
и ключей, API + worker + внешний fake, retry 503→200, запрет 403 без retry,
сохранение результата после перезапуска, correlation ID и отсутствие текста документа
в событиях. Health unit-тест дополняет живой сценарий stop/start PostgreSQL.

Промпт ИИ: «Реализовать пункты 7.4, 7.5, 7.3 для LogBreak: PostgreSQL с миграциями
и переносом SQLite, Compose без личных токенов, liveness/readiness с восстановлением
после stop/start БД; сохранить idempotency, очередь, timeout/retry П6 и correlation ID PR #22».
Применено: реализация и тесты; проверка — реальный PostgreSQL и Docker, команды выше.
Фактические результаты фиксируются в `docs/p7-verification.md` после выполнения.

Проверка из чистого клона на хосте с Node >=22: `npm run test:p7:clone`.
Скрипт копирует только git-visible файлы в отдельный временный репозиторий,
создаёт там локальный проверочный commit и делает `git clone`. История, индекс и
ветка исходного репозитория не меняются. Запуск использует пустой том PostgreSQL,
случайный порт, общедоступные demo-настройки, без `.env` и `node_modules` хоста.
Проверяются сборка, готовность, полное покрытие тестами, демоперенос, stop/start БД,
тот же процесс приложения и остановка стека. Удаляется только временный Compose-проект.
В CI отдельный job `compose` повторяет запуск и сценарий stop/start;
CI `test` проверяет покрытие с отдельной настоящей PostgreSQL.
