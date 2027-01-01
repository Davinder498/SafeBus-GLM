# Private snapshot broker. Build context: repository root.
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY apps/tracking-pipeline/go.mod apps/tracking-pipeline/go.sum ./
RUN go mod download
COPY apps/tracking-pipeline ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/broker .
FROM alpine:3.21
RUN adduser -D -u 10001 broker
COPY --from=build /out/broker /broker
COPY apps/tracking-plane/broker/entrypoint.sh /entrypoint.sh
USER broker
ENTRYPOINT ["/entrypoint.sh"]
