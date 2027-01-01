# Credential-free GPS ingress. Build context: repository root.
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY apps/tracking-pipeline/go.mod apps/tracking-pipeline/go.sum ./
RUN go mod download
COPY apps/tracking-pipeline ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/receiver ./cmd/receiver
FROM gcr.io/distroless/static:nonroot
COPY --from=build /out/receiver /receiver
USER nonroot
ENTRYPOINT ["/receiver"]
