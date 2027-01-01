# Private batch writer. Build context: repository root.
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY apps/tracking-plane/writer/package.json package.json
RUN npm install --omit=dev && npm cache clean --force
COPY apps/tracking-plane/writer/entrypoint.sh /entrypoint.sh
COPY apps/tracking-plane/writer/src src
COPY services/tracking-ingestion/direct-batch.mjs services/tracking-ingestion/direct-batch.mjs
COPY apps/tracking-receiver/private-writer.mjs apps/tracking-receiver/private-writer.mjs
COPY apps/tracking-receiver/database-role.mjs apps/tracking-receiver/database-role.mjs
RUN chmod +x /entrypoint.sh && chown -R node:node /app
USER node
ENTRYPOINT ["/entrypoint.sh"]
