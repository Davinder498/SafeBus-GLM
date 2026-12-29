# Candidate only; no published ports and no credentials in the image.
FROM golang:1.27.5-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /pipeline .
FROM scratch
COPY --from=build /pipeline /pipeline
USER 10001:10001
ENTRYPOINT ["/pipeline"]
