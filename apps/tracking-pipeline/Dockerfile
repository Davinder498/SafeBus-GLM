# Candidate only; no published ports and no credentials in the image.
FROM golang:1.27.5-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go ./
COPY cmd/receiver/main.go ./cmd/receiver/main.go
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /pipeline .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /receiver ./cmd/receiver
FROM scratch AS broker
COPY --from=build /pipeline /pipeline
USER 10001:10001
ENTRYPOINT ["/pipeline"]
FROM scratch AS gps-receiver
COPY --from=build /receiver /receiver
USER 10002:10002
ENTRYPOINT ["/receiver"]
