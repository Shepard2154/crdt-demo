FROM node:22-bookworm-slim AS build
WORKDIR /demo
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client.jsx store.mjs document-json.mjs ./
COPY public ./public
RUN npm run build

FROM nginx:stable-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /demo/public /usr/share/nginx/html
EXPOSE 80
