GO ?= /Users/zhangqihang/sdk/go1.24.6/bin/go
ifeq ($(wildcard $(GO)),)
GO := go
endif

BINARY := bin/kubeberth
VERSION ?= v0.2.0

.PHONY: all build-ui build-go build-linux test clean dev-server dev-ui

all: build-ui build-go

build-ui:
	cd web && npm install && npm run build
	rm -rf internal/server/ui/dist
	mkdir -p internal/server/ui/dist
	cp -R web/dist/* internal/server/ui/dist/

build-go:
	CGO_ENABLED=0 $(GO) build -ldflags "-s -w -X github.com/kubeberth/kubeberth/cmd/kubeberth/version.Version=$(VERSION)" -o $(BINARY) ./cmd/kubeberth

build-linux: build-ui
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -ldflags "-s -w -X github.com/kubeberth/kubeberth/cmd/kubeberth/version.Version=$(VERSION)" -o bin/kubeberth-linux-amd64 ./cmd/kubeberth

test:
	CGO_ENABLED=0 $(GO) test ./...

clean:
	rm -rf bin/ internal/server/ui/dist web/dist

dev-server:
	CGO_ENABLED=0 $(GO) run ./cmd/kubeberth serve --addr :8080

dev-ui:
	cd web && npm run dev
