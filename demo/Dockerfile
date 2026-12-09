FROM node:22-bookworm-slim AS build
WORKDIR /demo
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client.jsx store.mjs document-json.mjs ./
COPY public ./public
RUN npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /demo
COPY --from=build /demo/public ./public
COPY server.mjs ./
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
