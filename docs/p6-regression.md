# П6: регрессия содержимого внешнего ответа (6.3)

## Gherkin

```gherkin
Feature: Website feed respects the requested publication period
  Scenario: A valid HTTP response contains a publication outside the requested period
    Given a Job requests publications from 2026-11-01 through 2026-11-30 UTC
    And the external feed responds with HTTP 200 and Content-Type application/json
    And the JSON page has all required fields
    But its publication is dated 2026-12-01T12:00:00Z
    When the Dispatcher executes the Job through the feed response validator
    Then the Job is failed with source failure invalid_source_response
    And GET /jobs/{id}/results responds with 409 job_results_unavailable
    And the publication is not exposed as a successful result
```

## Один тест, две версии

Сценарий реализован в `test_job_when_feed_is_outside_period_fails_without_result`
в [test/website-feed.test.mjs](../test/website-feed.test.mjs). Здесь настоящий
HTTP fake, HTTP API проекта, SQLite, Dispatcher и Job. Сетевой вызов в тестовой
композиции использует реальный fetch, а не подставной успешный результат Tool.
Production wiring и собственные таймауты адаптера остаются в 6.1/6.4–6.5.

```sh
npm run test:p6:regression
```

Скрипт копирует src, support, migrations и этот тест во временную папку.
В первой копии удаляется ровно одна проверка `if (!withinWindow) return
invalidResponse();`. HTTP-статус, заголовок, проверка структуры, fake и сам тест
остаются теми же. Поиск проверки допускает изменение отступа, но требует ровно
одного вхождения. Из-за пропущенной проверки Job ошибочно получает completed;
assert ожидания failed падает. Затем в той же копии восстанавливается исходный
валидатор и тот же тест проходит. Рабочие файлы не изменяются, временная папка
удаляется даже при ошибке. Новые логи по умолчанию пишутся в игнорируемую
`.cache/p6-regression/`, не меняя сохранённые доказательства. Обновить их намеренно:
`npm run test:p6:regression -- --update-evidence`.
Проверяется не просто ненулевой exit code, а падение
assert с completed/failed: отсутствие файла или ошибка запуска не считаются
доказательством регрессии.

Доказательства реального локального прогона:

- [summary.json](../artifacts/p6-regression/summary.json) — Node, команда, SHA-256 обеих версий и коды завершения;
- [without-check.log](../artifacts/p6-regression/without-check.log) — тест падает без проверки;
- [with-check.log](../artifacts/p6-regression/with-check.log) — тест проходит после восстановления.

Это воспроизводимая локальная версия без одной проверки, а не выдуманный
исторический коммит. Для отчёта после merge нужно заменить относительные ссылки
ссылками на эти артефакты в main и указать свой влитый PR.

## Помощь ИИ и самостоятельная проверка

Промпт: «Подготовь пункты 6.2, 6.3 и 6.6 для logbreak: явный контракт HTTP feed,
проверку содержимого при 200 application/json, управляемый HTTP fake, тесты
через настоящие Job/Dispatcher/API и доказательство, что один регрессионный
тест падает без смысловой проверки и проходит с ней. Не выдавай тестовую
композицию за production адаптер Данила; таймауты и политику повторов оставь
в пунктах 6.1, 6.4 и 6.5».

ИИ подготовил код, тесты и этот сценарий. Автору PR нужно проверить diff,
выполнить команды и просмотреть оба лога. Статус HTTP и Content-Type сами по
себе не доказывают корректность данных; тест проверяет состояние Job и отказ
выдачи результата через API. Успех всех тестов этой ветки не закрывает шесть
пунктов П6 без интеграции с производственным адаптером и тестов Данила.
