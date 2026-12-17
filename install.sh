#!/usr/bin/env sh
# KubeBerth One-Line Static Binary Installer
# Usage:
#   curl -sfL https://raw.githubusercontent.com/kubeberth/kubeberth/main/install.sh | sh
# China Mirror Usage:
#   curl -sfL https://ghfast.top/https://raw.githubusercontent.com/kubeberth/kubeberth/main/install.sh | GH_PROXY=https://ghfast.top/ sh
set -eu

REPO="${KUBEBERTH_REPO:-kubeberth/kubeberth}"
VERSION="${KUBEBERTH_VERSION:-latest}"
INSTALL_DIR="${KUBEBERTH_INSTALL_DIR:-/usr/local/bin}"
GH_PROXY="${GH_PROXY:-}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

case "$OS" in
  linux|darwin) ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac

BIN_NAME="kubeberth-${OS}-${ARCH}"
if [ "$VERSION" = "latest" ]; then
  URL="${GH_PROXY}https://github.com/${REPO}/releases/latest/download/${BIN_NAME}"
else
  URL="${GH_PROXY}https://github.com/${REPO}/releases/download/${VERSION}/${BIN_NAME}"
fi

TMP_FILE="$(mktemp)"
trap 'rm -f "$TMP_FILE"' EXIT

echo "Downloading KubeBerth (${OS}/${ARCH}) from ${URL} ..."
curl -fL --progress-bar "$URL" -o "$TMP_FILE"
chmod +x "$TMP_FILE"

if [ -w "$INSTALL_DIR" ]; then
  mv "$TMP_FILE" "${INSTALL_DIR}/kubeberth"
else
  echo "Installing to ${INSTALL_DIR}/kubeberth (requires sudo)..."
  sudo mv "$TMP_FILE" "${INSTALL_DIR}/kubeberth"
fi

echo ""
echo "KubeBerth installed successfully!"
"${INSTALL_DIR}/kubeberth" version
echo ""
echo "Quick Start:"
echo "  kubeberth serve --addr :8080 --public-url http://127.0.0.1:8080"
echo "  # Or enable native HTTPS immediately:"
echo "  kubeberth serve --addr :8443 --public-url https://127.0.0.1:8443 --tls-self-signed"
