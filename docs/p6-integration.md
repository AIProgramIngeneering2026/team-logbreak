# Практика 6: адаптер, ожидание и повторы (6.1, 6.4, 6.5)

Операция и контракт ответа описаны в [website-feed-contract.md](website-feed-contract.md): `GET /publications`,
успех только `200 application/json`, проверку статуса, заголовков и содержимого делает
`readWebsiteFeedResponse` ([src/website-feed-response.mjs](../src/website-feed-response.mjs)).
Рабочий Tool — [`websiteHttpTool`](../src/website-http-tool.mjs), тесты —
[`test/website-http-tool.test.mjs`](../test/website-http-tool.test.mjs). Запуск: `npm test`.

## 6.1 Адаптер и успешный вызов

`websiteHttpTool({ baseUrl, fetchImpl, attemptTimeoutMs })` — Tool с `sourceType: 'website'`. Он подключён к runtime:
если задана переменная `WEBSITE_API_BASE_URL` (или параметр `websiteApiBaseUrl` у `createStore`), сайты читаются
по HTTP, иначе остаётся прежний режим с `entries` в `JOB_SOURCES_FILE`. Для сайта в HTTP-режиме `entries` не нужны.
`WEBSITE_API_ATTEMPT_TIMEOUT_MS` задаёт таймаут попытки.

Тест `test_runtime_6.1_...` создаёт Job через HTTP API, worker вызывает fake по настроенному адресу, результат
сохраняется в SQLite и отдаётся через `GET /jobs/{id}/results`.

## 6.4 Ограничение ожидания

- Таймаут попытки: `attemptTimeoutMs` (по умолчанию 5 с). Один таймер покрывает ожидание заголовков и чтение
  тела; попытка не живёт дольше остатка до `deadline`.
- Общий предел операции: `timeoutMs` в `Dispatcher.run` (по умолчанию 30 с); отмена Job прерывает запрос.
- Тесты: зависший fake при 50 мс даёт `source_timeout` после 3 попыток; тело, которое приходит через 2 с после
  заголовков, тоже обрывается; при `attemptTimeoutMs=10000` и `timeoutMs=150` операция завершается за общий предел
  одним запросом.

## 6.5 Ограниченные повторы

Повторяет только Dispatcher: не более 3 попыток на страницу, для `source_timeout`, `source_rate_limited`,
`source_unavailable`; задержка 25 мс × 2^n либо `Retry-After`, но не дольше оставшегося времени. Tool повторов не
делает, поэтому попытки не перемножаются.

Тесты: 503, затем 200 завершается успешно с 2 запросами; 429 с `Retry-After: 0`, затем 200; постоянный 503 даёт
ровно 3 запроса; 403 и неверный `Content-Type` дают один запрос без повтора. Операция только читает данные
(GET без побочных эффектов), поэтому защита от дубликатов на стороне поставщика не нужна.
