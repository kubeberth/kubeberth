# Stage 1: Build Frontend SPA
FROM node:22-alpine AS ui-builder
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# Stage 2: Build CGO_ENABLED=0 Static Go Binary
FROM golang:1.26-alpine AS go-builder
ARG VERSION
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN rm -rf internal/server/ui/dist
COPY --from=ui-builder /src/web/dist ./internal/server/ui/dist
RUN version_flags=""; \
    if [ -n "$VERSION" ]; then version_flags="-X github.com/kubeberth/kubeberth/cmd/kubeberth/version.Version=${VERSION}"; fi; \
    CGO_ENABLED=0 go build -trimpath \
    -ldflags "-s -w ${version_flags}" \
    -o /out/kubeberth ./cmd/kubeberth

# Stage 3: Minimal Runtime Image
FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /var/lib/kubeberth
COPY --from=go-builder /out/kubeberth /usr/local/bin/kubeberth
EXPOSE 8080 8443
VOLUME ["/var/lib/kubeberth"]
ENTRYPOINT ["/usr/local/bin/kubeberth"]
CMD ["serve", "--addr", ":8080", "--db-driver", "sqlite", "--db-dsn", "/var/lib/kubeberth/kubeberth.db"]
