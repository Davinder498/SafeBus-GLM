# Guardian connection broker, wrapped to generate config from Fly secrets.
FROM centrifugo/centrifugo:v6.10.6
USER root
COPY apps/tracking-plane/centrifugo/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && chown centrifugo:centrifugo /entrypoint.sh
USER centrifugo
ENTRYPOINT ["/entrypoint.sh"]
