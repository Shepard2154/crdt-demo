FROM node:22-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=1234
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY src ./src
COPY demo ./demo
RUN npm run build && npm prune --omit=dev && mkdir runtime && chown node:node runtime
USER node
EXPOSE 1234
CMD ["node", "src/server.mjs"]
