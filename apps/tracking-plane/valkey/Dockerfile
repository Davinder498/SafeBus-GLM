# Ephemeral engine state, wrapped to take the password from Fly secrets.
FROM valkey/valkey:8.1.13-alpine
USER root
COPY apps/tracking-plane/valkey/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
USER valkey
ENTRYPOINT ["/entrypoint.sh"]
