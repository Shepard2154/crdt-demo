# Demo через nginx

Запускается вместе с сервером и PostgreSQL из корня репозитория:

```sh
docker compose up --build
```

Откройте http://localhost:3000/?bucket=demo&key=demo.json. Вход и токен не нужны; все операторы могут редактировать, восстанавливать версии и доставлять документы.

Dockerfile собирает React/Zustand-клиент, затем копирует его в nginx. `nginx.conf` раздаёт статику и проксирует `/api/` и WebSocket `/hocuspocus` к `server:1234`. Отдельного Node.js-сервера demo и отдельного Compose нет.

Для разработки bundle можно собрать командами `npm ci` и `npm run build` из этой папки. Для работы синхронизации нужен сервер и доступный ему сервис исходных JSON, заданный в `src/config.mjs`.
