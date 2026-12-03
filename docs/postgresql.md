# Hocuspocus и PostgreSQL

Актуальная конфигурация приведена в [README](../README.md).

```sh
npm ci --cache ./.npm-cache --no-audit --no-fund
npm run build
cp postgres.env.example postgres.env
# Заполнить пароль БД, ключ ACCESS_TOKEN_SECRET и RESTORER_USERNAMES.
# Заменить TODO с URL предзагрузки в src/config.mjs.
docker compose --env-file postgres.env up -d --build
```

Compose запускает сервер и одну PostgreSQL. База доступна серверу по внутренней сети, данные сохраняются в томе `pgdata`. Пароль применяется при создании пустого тома.

Для подключения без Compose укажите адрес своей PostgreSQL в `DATABASE_URL` и выполните `node --env-file=postgres.env src/server.mjs`. Приложение применяет `src/schema.sql` автоматически; пользователь БД должен иметь права на создание и изменение таблиц.

`crdt_documents` хранит актуальное состояние Yjs, `crdt_document_versions` — историю с debounce. Проверенные JSON-снимки сохраняются в `crdt_verified_documents` и остаются после удаления рабочего документа по сроку хранения. Поля `actor_id` и `actor_name` заполняются из `username` проверенного accessToken.

Все тесты находятся в `tests/`. Для интеграционных тестов используйте отдельную базу:

```sh
npm test
TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:5432/crdt_test npm run test:postgres
```

Для подготовки отдельных `.tgz` и загрузки в Nexus используйте [npm-tgz-nexus-uploader](https://github.com/Shepard2154/npm-tgz-nexus-uploader#подготовка-архивов-зависимостей). Для установки без сети перенесите актуальные `package.json`, `package-lock.json` и заполненный `.npm-cache`, затем выполните `npm ci --offline --cache ./.npm-cache --include=dev --include=optional --include=peer --no-audit --no-fund`.
