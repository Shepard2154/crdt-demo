# Отдельный demo-клиент

Эту папку можно скопировать и запускать отдельно от исходников сервера синхронизации. Здесь собственные package.json, package-lock.json, Dockerfile и Compose. Сервер синхронизации не содержит demo и не запускает его.

## Docker

Из этой папки:

```sh
docker compose up --build
```

Откройте http://localhost:3000/?bucket=demo&key=demo.json.

В `compose.yaml` задайте `SYNC_SERVER_URL` — HTTP(S) адрес отдельного сервера синхронизации, без пути. По умолчанию это `http://host.docker.internal:1234` (сервер, опубликованный на Docker-хосте). Для удалённого сервера укажите его DNS-имя или IP. Demo запускается даже без backend; синхронизация требует доступного backend и его сервиса исходных JSON.

## Node.js

```sh
npm ci
npm start
```

`npm start` сам собирает React-клиент и запускает demo на порту 3000. По умолчанию Node.js-версия подключается к `http://127.0.0.1:1234`; переопределение: `SYNC_SERVER_URL=http://sync-host:1234 npm start`. Можно отдельно выполнить `npm run build` и `node server.mjs`.

Demo раздаёт только интерфейс и проксирует `/api/*` и WebSocket `/hocuspocus` к заданному серверу. JWT передаётся без изменения; токен остаётся в памяти вкладки. Demo не выпускает токены и не хранит документы. UI, API и WebSocket имеют один origin браузера — настройка CORS не требуется.
