# Public control gateway. Build context: repository root.
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY apps/tracking-plane/gateway/package.json package.json
RUN npm install --omit=dev && npm cache clean --force
COPY apps/tracking-plane/gateway/entrypoint.sh /entrypoint.sh
COPY apps/tracking-plane/gateway/src src
COPY services/tracking-ingestion/direct-batch.mjs services/tracking-ingestion/direct-batch.mjs
COPY services/tracking-integration/scope.mjs services/tracking-integration/scope.mjs
COPY apps/tracking-fanout/db.mjs apps/tracking-fanout/db.mjs
COPY apps/tracking-fanout/database-role.mjs apps/tracking-fanout/database-role.mjs
RUN chmod +x /entrypoint.sh && chown -R node:node /app
USER node
ENTRYPOINT ["/entrypoint.sh"]
