GO ?= go

BINARY := bin/kubeberth
VERSION ?= $(shell sed -n 's/^var Version = "\(.*\)"/\1/p' cmd/kubeberth/version/version.go)

.PHONY: all build-ui build-go build-linux vet test clean dev-server dev-ui

all: build-ui build-go

build-ui:
	cd web && npm ci && npm run build
	rm -rf internal/server/ui/dist
	mkdir -p internal/server/ui/dist
	cp -R web/dist/* internal/server/ui/dist/

build-go:
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "-s -w -X github.com/kubeberth/kubeberth/cmd/kubeberth/version.Version=$(VERSION)" -o $(BINARY) ./cmd/kubeberth

build-linux: build-ui
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -ldflags "-s -w -X github.com/kubeberth/kubeberth/cmd/kubeberth/version.Version=$(VERSION)" -o bin/kubeberth-linux-amd64 ./cmd/kubeberth

vet:
	CGO_ENABLED=0 $(GO) vet ./...

test:
	CGO_ENABLED=0 $(GO) test ./...

clean:
	rm -rf bin/ internal/server/ui/dist web/dist

dev-server:
	CGO_ENABLED=0 $(GO) run ./cmd/kubeberth serve --addr :8080

dev-ui:
	cd web && npm run dev
