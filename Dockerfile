FROM node:22-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=1234
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
USER node
EXPOSE 1234
CMD ["node", "src/server.mjs"]
