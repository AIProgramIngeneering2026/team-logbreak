# Проверка П7: 7.3, 7.4, 7.5

Повторно проверено 20 декабря 2026 года на Mac arm64 с Docker Desktop.
Контейнер приложения: Node 22; БД: PostgreSQL 17.
Ветка `feature/p7-postgres-health` основана на commit PR #22
`b291910783f078fab98850ca7834a6e48ccdd791` (исправления ревью включены локальным merge).
Это локальное подтверждение кандидата PR, а не утверждение о его слиянии
или оценке преподавателем. Публикация и CI на GitHub ещё впереди.

## Чистый клон и полный прогон

Команда: `npm run test:p7:clone`.

Скрипт создал временный локальный candidate-репозиторий из файлов текущей
рабочей копии, закоммитил только в нём и сделал отдельный `git clone`.
В этом клоне не было `.env` и `node_modules`. Выполнены:

```sh
docker compose up --build -d --wait
docker compose exec -T -e TEST_DATABASE_URL=postgres://logbreak:local-demo-password@db:5432/logbreak app npm run test:coverage
docker compose exec -T app node scripts/prove-p7-migration.mjs
docker compose stop db
docker compose start db
docker compose down --volumes
```

Использовались отдельное Compose-имя, случайный host-порт и пустой том БД;
после проверки этот временный стек и его демонстрационный том удалены.
Личные токены/файлы конфигурации не передавались. Сначала один тест не передавал
HTTP-события в тестовый приёмник; подключение исправлено, полный прогон повторён.

Итог: **215 тестов прошли, ошибок 0, пропусков 0**.
Покрытие: строки **94,74%**, ветви **88,85%**, функции **92,95%**;
пороги 85/75/80 соблюдены.
[Сводка тестов и покрытия](../artifacts/p7/coverage-summary.log).

## Перенос Job из SQLite

`scripts/prove-p7-migration.mjs` создал Job в прежней SQLite и получил её результат
до переноса. Затем read-only SQLite была перенесена в работающую PostgreSQL.
Ответ скрипта в чистом клоне:

```json
{
  "jobs": 1,
  "idempotencyKeys": 1,
  "jobId": "f1cfcef5-fc92-435e-8734-eb9852408e5c",
  "httpStatus": 200,
  "resultHttpStatus": 200,
  "status": "completed",
  "items": 1,
  "sameResult": true,
  "idempotencyPreserved": true,
  "creationCorrelationPreserved": true
}
```

Проверены `GET /jobs/<id>` и `GET /jobs/<id>/results` через уже запущенное приложение.
Содержимое результата сравнивалось с результатом SQLite, а не только по HTTP-коду.

## Остановка и восстановление PostgreSQL

Проверки выполнялись на одном работающем экземпляре приложения:

| Условие | Запрос | HTTP | Ответ |
| --- | --- | --- | --- |
| БД запущена | GET /health/ready | 200 | `{"status":"ready"}` |
| После docker compose stop db | GET /health/ready | 503 | `{"status":"not_ready"}` |
| БД по-прежнему остановлена | GET /health/live | 200 | `{"status":"alive"}` |
| После docker compose start db | GET /health/ready | 200 | `{"status":"ready"}` |

ID контейнера, его StartedAt и PID до/после совпали: приложение не перезапускалось.
[Машиночитаемое свидетельство](../artifacts/p7/clean-clone-proof.json) содержит
время проверки, hash снимка файлов, ответы health и результат переноса.
Следующий запуск создаёт новые локальные свидетельства в `.cache/p7/`,
коммитные артефакты автоматически не перезаписывает.

Для повторения на обычном демонстрационном стеке:

```sh
docker compose up --build -d --wait
npm run test:p7:stack
```

## Исправления по ревью PR #23

- PostgreSQL recovery получает изменённые строки через `UPDATE ... RETURNING`
  и отправляет `job_finished` с исходным correlation ID только после коммита.
  Повторное восстановление не дублирует событие; rollback не создаёт ложных событий.
- Импорт SQLite завершает осиротевшие collecting/processing внутри транзакции
  как failed/job_interrupted. Итог проверен через API, запущенный **до импорта**,
  без перезапуска. Проверены сохранение idempotency, неизменность источника SQLite,
  отсутствие лишних событий при конфликте импорта и исполнение queued Job.
- Подтянуты исправления Данила из PR #22: безопасная обработка исключений,
  события восстановления SQLite и проверка stdout/stderr дочернего процесса.
  Конфликты в runtime и CLI разрешены с сохранением DATABASE_URL и async recovery.

## Границы результата

Проверка подтверждает локальный запуск и поведение с настоящей серверной СУБД.
Это не нагрузочная проверка и не гарантия доставки внешнего эффекта exactly-once.
В общем отчёте нужно добавить ссылки на свои влитые PR обоих участников,
основную ветку проекта и разбор события отказа Данила из `docs/p7-diagnostics.md`.
Шаблон `teams/logbreak/p7.md` следует проверить отдельно перед сдачей.
