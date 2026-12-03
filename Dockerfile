FROM node:22-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=1234
WORKDIR /app
COPY package.json package-lock.json ./
COPY node_modules ./node_modules
COPY *.mjs schema.sql ./
COPY public ./public
USER node
EXPOSE 1234
CMD ["node", "server.mjs"]
