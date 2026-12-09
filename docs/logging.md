# Журнал версий и SigNoz

[Руководство PostgreSQL](postgresql.html) · [Документация Hocuspocus](hocuspocus/index.html)

## Индивидуальные пользователи

Сервер локально декодирует accessToken; в Compose проверка подписи временно выключена (`ACCESS_TOKEN_VERIFY_SIGNATURE: "false"`). При включении флага проверяет JWT HS256 без сетевых запросов. Поле `username` становится ID и именем автора версии. Общий ключ задаётся через `ACCESS_TOKEN_SECRET`; права на документ определяются динамически через `resolveRole` или таблицу PostgreSQL `crdt_document_restorers`. Роль из JWT не используется. Подробности — в [README](../README.md).

## Включение отправки в SigNoz

Журнал всегда пишется строками JSON в stdout. Все параметры локального корпоративного SigNoz находятся в `environment` сервиса `server` в `compose.yaml`; отдельный env-файл не нужен.

```yaml
SIGNOZ_ENABLED: "false"
OTEL_SERVICE_NAME: hocuspocus-postgres
OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: http://signoz-otel-collector:4318/v1/logs
OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: "3000"
SIGNOZ_LOGIN: ""
SIGNOZ_PASSWORD: ""
LOG_LEVEL: INFO
```

Для отправки установите `SIGNOZ_ENABLED: "true"` и адрес вашего корпоративного OTLP/HTTP endpoint с путём `/v1/logs`. Имя `signoz-otel-collector` — пример: замените его DNS-именем/IP, доступным из контейнера; `localhost` внутри контейнера указывает на само приложение. Затем выполните обычную команду `docker compose up --build`.

`SIGNOZ_LOGIN` и `SIGNOZ_PASSWORD` передаются как HTTP Basic Auth. Это реквизиты OTLP collector/reverse proxy, а не аккаунта веб-интерфейса SigNoz. Если аутентификации на приёмнике нет, оставьте оба поля пустыми. Если она включена, заполните оба поля; логин не должен содержать двоеточие. При передаче реквизитов указывайте HTTPS endpoint корпоративного прокси. Self-hosted SigNoz не требует облачного ingestion key; аутентификация настраивается на proxy/ingress: [документация SigNoz](https://signoz.io/docs/ingestion/self-hosted/overview/).

При `SIGNOZ_ENABLED: "false"` экспортёр не создаётся, даже если endpoint и реквизиты заполнены; stdout продолжает работать. Экспортёр отправляет Protobuf партиями в фоне. Если пакет не доставлен, в stdout появляется `otlp.export_failed` без реквизитов и содержимого ошибки. Очередь экспорта ограничена, а история версий остаётся в PostgreSQL. По завершении сервер отправляет оставшиеся записи. Для подробных событий синхронизации установите `LOG_LEVEL: DEBUG`.

Подключён `@hocuspocus/extension-logger`: при `LOG_LEVEL=DEBUG` события нового подключения, WebSocket upgrade и изменения документа записываются как `hocuspocus.log` с полем `message` через тот же JSON/OTLP-логгер. Дубли событий загрузки, отключения и остановки отключены. Стандартные HTTP-сообщения с полным URL и события `onStoreDocument` отключены; успешное сохранение подтверждается нашими событиями записи в хранилище.

В разделе Logs в SigNoz найдите сервис `hocuspocus-postgres` или имя из `OTEL_SERVICE_NAME`. Имя события передаётся как тело OTLP-записи, остальные поля доступны как атрибуты. При разборе отката найдите `document.restored` и сопоставьте его с `http.request` по `request_id`. Сервер также возвращает этот ID в заголовке `X-Request-ID`.

| Событие | Какие поля искать |
| --- | --- |
| `http.request` | Маршрут, метод, HTTP-статус, длительность, `request_id`, пользователь и целевая версия |
| `ws.authenticated`, `ws.disconnected`, `ws.auth_denied` | `connection_id`, документ, пользователь для подтверждённого подключения |
| `document.loaded`, `document.version_saved` | Документ, пользователь, текущий и предыдущий ID и номер версии, размер обновления |
| `document.restored`, `document.restore_conflict` | Пользователь, `request_id`, запрошенная и фактическая текущая версия, ID и номер версии-источника |
| `document.version_save_failed`, `ws.sync_failed` | Документ, пользователь, версия до ошибки, код ошибки |
| `db.schema_migrated`, `db.ready`, `db.lock_lost` | Состояние PostgreSQL и код ошибки, если он доступен |

`version_id` — идентификатор строки PostgreSQL. `revision` — номер версии внутри документа, начиная с 1. Для записей из предыдущей схемы при первом запуске номера восстанавливаются по порядку ID. Автор у таких записей отсутствует. В WebSocket-сообщениях Yjs клиент передаёт бинарные изменения и векторы состояния. Предыдущая версия в логе — версия на сервере перед принятием обновления.

В журнал не передаются токены, секретные заголовки, содержимое документов и бинарные обновления. Строки stdout нужны и при выключенном SigNoz. Для переноса без интернета образ или установка SigNoz должны быть доступны в вашей сети отдельно.

## Код

- `src/logging.mjs` — формат событий и экспорт OTLP.
- `src/users.mjs` — проверка подписи accessToken и извлечение username и роли.
- `src/server.mjs` — получение ID запроса, HTTP-ответы, хуки WebSocket и поля контекста.
- `src/postgres.mjs` — запись версии с автором, очереди и привязка отката к `request_id`.
- `src/schema.sql` — миграция и номера версий.
