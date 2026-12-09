# Hocuspocus и PostgreSQL

Актуальная конфигурация приведена в [README](../README.md).

```sh
docker compose up --build
```

Compose запускает сервер и одну PostgreSQL. База доступна серверу по внутренней сети, данные сохраняются в томе `pgdata`. Роль и пароль восстанавливаются также в существующем томе; данные не удаляются.

Для подключения без Compose укажите адрес своей PostgreSQL в `DATABASE_URL` и выполните `node src/server.mjs`. Приложение применяет `src/schema.sql` автоматически; пользователь БД должен иметь права на создание и изменение таблиц.

`crdt_documents` хранит актуальное состояние Yjs, `crdt_document_versions` — историю с debounce. Проверенные JSON-снимки сохраняются в `crdt_verified_documents` и остаются после удаления рабочего документа по сроку хранения. Поля `actor_id` и `actor_name` заполняются из `username` декодированного accessToken (проверка подписи зависит от ACCESS_TOKEN_VERIFY_SIGNATURE).

Все тесты находятся в `tests/`. Для интеграционных тестов используйте отдельную базу:

```sh
npm test
TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:5432/crdt_test npm run test:postgres
```

Для подготовки отдельных `.tgz` и загрузки в Nexus используйте [npm-tgz-nexus-uploader](https://github.com/Shepard2154/npm-tgz-nexus-uploader#подготовка-архивов-зависимостей). Для установки без сети перенесите актуальные `package.json`, `package-lock.json` и заполненный `.npm-cache`, затем выполните `npm ci --offline --cache ./.npm-cache --include=dev --include=optional --include=peer --no-audit --no-fund`.
