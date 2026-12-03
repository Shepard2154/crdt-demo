# Офлайн-установка npm и загрузка пакетов в Nexus

## Загрузка зависимостей

Используйте Node.js 22.15+ и npm. Команда `npm run download` скачивает все зависимости текущего `package-lock.json` (включая транзитивные, dev, peer и optional) отдельными оригинальными `.tgz` в `npm-tarballs/`. Используется `npm pack`; контрольные суммы файлов сверяются с lock-файлом. Прежние `npm-tarballs/` и `.npm-cache` очищаются. Команда не устанавливает пакеты в `node_modules` и не создаёт общий архив.

```sh
npm run download
```

На Windows доступны те же команды через `npm.cmd`. Для загрузки из npm proxy в Nexus можно передать registry:

```sh
npm run download -- --registry=https://nexus.intranet/repository/npm-proxy/
```

Для установки без сети перенесите проект с `.npm-cache` и выполните `npm ci --offline --cache ./.npm-cache --include=dev --include=optional --include=peer --no-audit --no-fund`.

## Публикация в локальный Nexus Repository

Скачанные файлы из `npm-tarballs/` можно опубликовать скриптом `publish-nexus.mjs`. В Nexus выберите репозиторий типа **npm (hosted)**. Ниже `nexus.intranet` и `npm-hosted` — примеры. Подставьте ваш хост и имя репозитория.

Для входа через npm включите в Nexus **npm Bearer Token Realm** и выполните:

```sh
npm login --auth-type=legacy --registry=https://nexus.intranet/repository/npm-hosted/
```

На Windows можно вызвать `npm.cmd login`. Если учётные данные уже настроены в вашем `.npmrc`, используйте их. Скрипт берёт аутентификацию из конфигурации npm. URL репозитория передаётся без пароля и токена.

```sh
node publish-nexus.mjs --dir npm-tarballs --registry https://nexus.intranet/repository/npm-hosted/ --dry-run
node publish-nexus.mjs --dir npm-tarballs --registry https://nexus.intranet/repository/npm-hosted/
```

`--dry-run` проверяет локальные архивы и выводит план без запросов к Nexus. Публикация проверяет имя, версию и контрольную сумму, затем вызывает `npm publish` для каждого нового пакета. Повторный запуск пропускает совпадающие версии. Если в Nexus под той же версией лежит другой архив, скрипт сообщает о конфликте, продолжает со следующими пакетами и завершает работу с кодом 1. По умолчанию используется тег `offline-import`. При необходимости можно задать тег через `--tag`.

`--dir` может указывать на любую папку с npm-архивами `.tgz` или `.tar.gz`. Передавайте каталог с отдельными пакетами. Кэш `.npm-cache` для этого скрипта не подходит; он предназначен для установки через npm.
