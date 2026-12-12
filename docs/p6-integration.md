# Практика 6: внешняя интеграция

Операция — сбор страниц сайта бренда (`WebsiteTool`) через HTTP-адаптер
[`createWebsiteHttpReader`](../src/http-source-adapter.mjs). Тесты —
[`test/http-source-adapter.test.mjs`](../test/http-source-adapter.test.mjs); запуск: `npm test`.

## 6.1 Адаптер и успешный вызов

`createWebsiteHttpReader({ baseUrl, fetchImpl, attemptTimeoutMs })` возвращает `readSnapshot` для
`websiteTool`. Адрес зависимости задаётся `baseUrl` (в приложении — `WEBSITE_API_BASE_URL`), в тестах это
адрес локального fake-сервиса. Запрос: `GET {baseUrl}/pages?source=<id>`, успешный ответ — `200` и
JSON `{ "pages": [...] }`. Тест проверяет, что Job завершается `completed`, а карточка сохраняет `originalUrl`.

| Ответ зависимости | Код Tool | Повтор |
|---|---|---|
| 200, JSON со списком `pages` | — | — |
| 403 | `collection_not_allowed` | нет |
| 429 (`Retry-After`) | `source_rate_limited` | да |
| 5xx, сетевая ошибка | `source_unavailable` | да |
| зависшая попытка | `source_timeout` | да, пока не истёк общий предел |
| прочие 4xx, не JSON, неверная форма | `invalid_source_response` | нет |

## 6.4 Ограничение ожидания

- Таймаут попытки — `attemptTimeoutMs` (по умолчанию 5 с); попытка не живёт дольше остатка до `deadline`.
- Общий предел операции — `timeoutMs` в `Dispatcher.run` (по умолчанию 30 с); отмена Job тоже прерывает запрос.
- Тесты: зависший fake при `attemptTimeoutMs=50` даёт `source_timeout` после 3 попыток; при
  `attemptTimeoutMs=10000` и `timeoutMs=150` операция завершается за общий предел, одним запросом.

## 6.5 Ограниченные повторы

Повторяет Dispatcher: не более 3 попыток на страницу, только для `source_timeout`, `source_rate_limited`,
`source_unavailable`; задержка 25 мс × 2^n либо `Retry-After`, но не дольше оставшегося времени.
Тесты: 503 → 200 успешен с 2 запросами; 429 с `Retry-After: 0` → 200; постоянный 503 — ровно 3 запроса;
403, 400 и неверное тело — один запрос, без повтора. Операция только читает данные (GET без побочных
эффектов), поэтому защита от дубликатов на стороне сервиса не требуется.
