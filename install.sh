#!/usr/bin/env sh
# KubeBerth installer. Network settings are opt-in; never select a public proxy.
# See guide/china-install for trusted mirrors, HTTPS_PROXY and offline bundles.
set -eu

REPO="${KUBEBERTH_REPO:-kubeberth/kubeberth}"
# Default to the stable GA release. An explicit "latest" also resolves to a stable release.
VERSION="${KUBEBERTH_VERSION:-v0.1.1}"
INSTALL_DIR="${KUBEBERTH_INSTALL_DIR:-/usr/local/bin}"
RELEASE_BASE="${KUBEBERTH_RELEASE_BASE:-}"
GH_PROXY="${GH_PROXY:-}"
OFFLINE_DIR="${KUBEBERTH_OFFLINE_DIR:-}"
DOWNLOAD_DIR="${KUBEBERTH_DOWNLOAD_DIR:-}"
MODE="${KUBEBERTH_DOWNLOAD_MODE:-auto}"
fail() { echo "$1; original installation preserved." >&2; exit 1; }
# Bounds cover every online request, fallback and retry in this invocation.
CONNECT_TIMEOUT="${KUBEBERTH_CONNECT_TIMEOUT:-10}"
DOWNLOAD_TIMEOUT="${KUBEBERTH_DOWNLOAD_TIMEOUT:-300}"
TOTAL_TIMEOUT="${KUBEBERTH_TOTAL_TIMEOUT:-600}"
DOWNLOAD_RETRIES="${KUBEBERTH_DOWNLOAD_RETRIES:-0}"
RETRY_DELAY="${KUBEBERTH_RETRY_DELAY:-2}"
SPEED_TIME="${KUBEBERTH_SPEED_TIME:-20}"
SPEED_LIMIT="${KUBEBERTH_SPEED_LIMIT:-1024}"
check_number() {
  case "$2" in ''|*[!0-9]*|0[0-9]*) fail "Invalid $1 (use a decimal integer)" ;; esac
  [ "${#2}" -le 7 ] && [ "$2" -ge "$3" ] && [ "$2" -le "$4" ] || fail "Invalid $1 (outside supported range)"
}
check_number KUBEBERTH_CONNECT_TIMEOUT "$CONNECT_TIMEOUT" 1 300
check_number KUBEBERTH_DOWNLOAD_TIMEOUT "$DOWNLOAD_TIMEOUT" 1 86400
check_number KUBEBERTH_TOTAL_TIMEOUT "$TOTAL_TIMEOUT" 1 86400
check_number KUBEBERTH_DOWNLOAD_RETRIES "$DOWNLOAD_RETRIES" 0 3
check_number KUBEBERTH_RETRY_DELAY "$RETRY_DELAY" 0 30
check_number KUBEBERTH_SPEED_TIME "$SPEED_TIME" 1 300
check_number KUBEBERTH_SPEED_LIMIT "$SPEED_LIMIT" 1 1048576
network_budget() {
  REMAINING=$((NETWORK_DEADLINE - $(date +%s)))
  [ "$REMAINING" -gt 0 ] || fail 'Download time budget exhausted; retry explicitly with a trusted mirror/offline bundle, or adjust KUBEBERTH_TOTAL_TIMEOUT'
}
valid_version() {
  [ "$1" = latest ] && return 0
  printf '%s\n' "$1" | LC_ALL=C grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$'
}
[ "$VERSION" = latest ] || valid_version "$VERSION" || fail 'Invalid release version'
case "$MODE" in auto|api) ;; *) fail 'Download mode must be auto or api' ;; esac
printf '%s\n' "$REPO" | LC_ALL=C grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || fail 'Invalid repository'
# Require encrypted sources and redirects. Do not echo source values or curl errors:
# proxy URLs may contain credentials. curl's normal environment proxy support stays enabled.
for source in "$RELEASE_BASE" "$GH_PROXY"; do
  case "$source" in ''|https://*) ;; *) fail 'Release base and GH_PROXY must use HTTPS' ;; esac
done
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
# Target overrides apply only to download-only bundles, never to host installation.
if [ -n "$DOWNLOAD_DIR" ]; then
  OS="${KUBEBERTH_OS:-$OS}"
  ARCH="${KUBEBERTH_ARCH:-$ARCH}"
fi
case "$ARCH" in x86_64|amd64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) fail 'Unsupported architecture' ;; esac
case "$OS" in linux|darwin) ;; *) fail 'Unsupported OS' ;; esac
BIN_NAME="kubeberth-${OS}-${ARCH}"
WORK="$(mktemp -d)"
STAGED=''
trap 'rm -rf "$WORK"; if [ -n "$STAGED" ]; then rm -f "$STAGED"; fi' 0
trap 'exit 1' HUP INT TERM
TMP_FILE="$WORK/binary"
SUM_FILE="$WORK/sha256sums.txt"
fetch() {
  attempt=0
  while :; do
    network_budget
    request_timeout="$DOWNLOAD_TIMEOUT"
    [ "$request_timeout" -le "$REMAINING" ] || request_timeout="$REMAINING"
    # Restart partial files rather than trusting range/resume support from proxies.
    : > "$2"
    if HTTP_STATUS=$(curl -q -fLs --proto '=https' --proto-redir '=https' \
        --connect-timeout "$CONNECT_TIMEOUT" --speed-time "$SPEED_TIME" \
        --speed-limit "$SPEED_LIMIT" --max-time "$request_timeout" \
        --write-out '%{http_code}' -H "Accept: $3" "$1" -o "$2" 2>/dev/null); then
      return 0
    else
      curl_status=$?
    fi
    if [ "$curl_status" = 28 ]; then
      echo 'Download timed out or stayed below the configured speed threshold.' >&2
    fi
    [ "$attempt" -lt "$DOWNLOAD_RETRIES" ] || return 1
    case "$curl_status" in
      5|6|7|18|28|52|55|56) ;;
      22) case "$HTTP_STATUS" in 408|429|500|502|503|504) ;; *) return 1 ;; esac ;;
      *) return 1 ;; # Includes TLS/certificate failures; never weaken verification.
    esac
    network_budget
    [ "$RETRY_DELAY" -lt "$REMAINING" ] || fail 'Insufficient download time budget for another retry; use a trusted mirror or offline bundle'
    attempt=$((attempt + 1))
    echo "Retrying download ($attempt/$DOWNLOAD_RETRIES); bounded by remaining total time." >&2
    [ "$RETRY_DELAY" = 0 ] || sleep "$RETRY_DELAY"
  done
}

API_READY=0
load_api() {
  [ "$API_READY" = 0 ] || return 0
  command -v python3 >/dev/null 2>&1 || fail 'Official API metadata needs Python 3; use a pinned version with a trusted release base, or an offline bundle'
  if [ "$VERSION" = latest ]; then api_path=latest; else api_path="tags/$VERSION"; fi
  fetch "https://api.github.com/repos/$REPO/releases/$api_path" "$WORK/release.json" application/vnd.github+json || fail 'Official release API unavailable (network, TLS or rate limit); configure a trusted HTTPS_PROXY, release base with a pinned version, or offline bundle'
  # Parse JSON, never execute metadata. Exact names and unique numeric IDs only.
  python3 - "$WORK/release.json" "$VERSION" "$BIN_NAME" > "$WORK/assets" 2>/dev/null <<'PY' || fail 'Invalid or ambiguous official release metadata'
import json, re, sys
with open(sys.argv[1], encoding='utf-8') as f:
    r = json.load(f)
def require(condition):
    if not condition:
        raise ValueError('invalid release metadata')
tag = r['tag_name']
require(re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?', tag))
require(r.get('draft') is False)
if sys.argv[2] == 'latest':
    require(r.get('prerelease') is False and '-' not in tag.split('+')[0])
else:
    require(tag == sys.argv[2])
    if '-beta.' in tag.split('+')[0]:
        require(r.get('prerelease') is True)
print(tag)
for name in (sys.argv[3], 'sha256sums.txt'):
    assets = [a for a in r['assets'] if a['name'] == name]
    require(len(assets) == 1)
    ident = assets[0]['id']
    require(type(ident) is int and ident > 0)
    print(ident)
PY
  VERSION="$(sed -n '1p' "$WORK/assets")"
  BIN_ID="$(sed -n '2p' "$WORK/assets")"
  SUM_ID="$(sed -n '3p' "$WORK/assets")"
  API_READY=1
}

if [ -n "$OFFLINE_DIR" ]; then
  if [ -f "$OFFLINE_DIR/release-version.txt" ]; then
    bundle_version="$(cat "$OFFLINE_DIR/release-version.txt")"
    valid_version "$bundle_version" || fail 'Invalid offline release version'
    if [ "$VERSION" = latest ]; then
      case "${bundle_version%%+*}" in *-*) fail 'latest refuses a prerelease offline bundle; select its version explicitly' ;; esac
    else
      [ "$VERSION" = "$bundle_version" ] || fail 'Offline bundle version does not match requested version'
    fi
    VERSION="$bundle_version"
  else
    [ "$VERSION" != latest ] || fail 'Offline latest requires release-version.txt; otherwise select a fixed version'
  fi
  cp "$OFFLINE_DIR/$BIN_NAME" "$TMP_FILE" 2>/dev/null || fail 'Offline binary missing'
  cp "$OFFLINE_DIR/sha256sums.txt" "$SUM_FILE" 2>/dev/null || fail 'Offline checksums missing'
else
  command -v curl >/dev/null 2>&1 || fail 'curl is required for online downloads'
  NETWORK_DEADLINE=$(( $(date +%s) + TOTAL_TIMEOUT ))
  echo "Network limits: ${CONNECT_TIMEOUT}s connect, ${DOWNLOAD_TIMEOUT}s/request, ${TOTAL_TIMEOUT}s total; ${DOWNLOAD_RETRIES} retries/request."
  # Try a direct versioned download before API metadata. This keeps
  # working when API quotas are exhausted and when an explicit proxy streams assets.
  echo "Downloading KubeBerth $VERSION ($OS/$ARCH)..."
  if [ -n "$RELEASE_BASE" ]; then
    base="${RELEASE_BASE%/}/$VERSION"
    fetch "$base/$BIN_NAME" "$TMP_FILE" application/octet-stream && \
      fetch "$base/sha256sums.txt" "$SUM_FILE" application/octet-stream || fail 'Explicit release base unavailable; check network/TLS or use an offline bundle'
  elif [ -n "$GH_PROXY" ]; then
    if [ "$VERSION" = latest ]; then release_path=latest/download; else release_path="download/$VERSION"; fi
    base="${GH_PROXY%/}/https://github.com/$REPO/releases/$release_path"
    fetch "$base/$BIN_NAME" "$TMP_FILE" application/octet-stream && \
      fetch "$base/sha256sums.txt" "$SUM_FILE" application/octet-stream || fail 'Explicit GH_PROXY unavailable; check network/TLS or use an offline bundle'
  else
    direct_ok=0
    if [ "$MODE" = auto ]; then
      if [ "$VERSION" = latest ]; then release_path=latest/download; else release_path="download/$VERSION"; fi
      base="https://github.com/$REPO/releases/$release_path"
      if fetch "$base/$BIN_NAME" "$TMP_FILE" application/octet-stream && \
          fetch "$base/sha256sums.txt" "$SUM_FILE" application/octet-stream; then direct_ok=1; fi
    fi
    if [ "$direct_ok" = 0 ]; then
      echo 'Using official GitHub release asset API (redirects may still require external connectivity).'
      load_api
      fetch "https://api.github.com/repos/$REPO/releases/assets/$BIN_ID" "$TMP_FILE" application/octet-stream && \
        fetch "https://api.github.com/repos/$REPO/releases/assets/$SUM_ID" "$SUM_FILE" application/octet-stream || fail 'Official asset API or its redirect unavailable; configure a trusted HTTPS_PROXY, explicit release base/GH_PROXY, or offline bundle (TLS verification stays enabled)'
    fi
  fi
fi
EXPECTED_SHA="$(awk -v asset="$BIN_NAME" '
  ($2 == asset || $2 == "*" asset) { count++; if (NF == 2 && length($1) == 64 && $1 !~ /[^0-9a-fA-F]/) digest=tolower($1); else invalid=1 }
  END { if (count != 1 || invalid) exit 1; print digest }
' "$SUM_FILE")" || fail 'Release checksum missing or ambiguous'
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "$TMP_FILE" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA="$(shasum -a 256 "$TMP_FILE" | awk '{print $1}')"
else
  fail 'Install sha256sum or shasum to verify downloads'
fi
[ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || fail 'SHA256 verification failed'
MAGIC="$(od -An -tx1 -N4 "$TMP_FILE" | tr -d ' \n')"
case "$OS:$MAGIC" in
  linux:7f454c46|darwin:cffaedfe|darwin:feedfacf|darwin:cafebabe) ;;
  *) fail 'Downloaded file is not a supported executable' ;;
esac
chmod 755 "$TMP_FILE"
if [ -n "$DOWNLOAD_DIR" ]; then
  [ ! -e "$DOWNLOAD_DIR" ] || fail 'Bundle destination already exists; choose a new directory'
  # Same-parent staging avoids partially published bundles on a failed copy.
  bundle_parent="$(dirname "$DOWNLOAD_DIR")"
  mkdir -p "$bundle_parent"
  bundle_stage="$(mktemp -d "$bundle_parent/.kubeberth-bundle.XXXXXX")"
  cp "$TMP_FILE" "$bundle_stage/$BIN_NAME"
  cp "$SUM_FILE" "$bundle_stage/sha256sums.txt"
  printf '%s\n' "$VERSION" > "$bundle_stage/release-version.txt"
  mv "$bundle_stage" "$DOWNLOAD_DIR"
  echo 'Verified release files downloaded. No host installation performed.'
  exit 0
fi
# Create a missing user-writable destination without prompting for elevation.
case "$INSTALL_DIR" in -*) INSTALL_DIR="./$INSTALL_DIR" ;; esac
if [ -e "$INSTALL_DIR" ] && [ ! -d "$INSTALL_DIR" ]; then
  fail 'Install path exists and is not a directory'
fi
if [ ! -d "$INSTALL_DIR" ]; then
  mkdir -p "$INSTALL_DIR" 2>/dev/null || :
fi
[ ! -d "$INSTALL_DIR/kubeberth" ] || fail 'A directory occupies the target binary path'
# Stage on the destination filesystem, then atomically rename over the old binary.
if [ -d "$INSTALL_DIR" ] && [ -w "$INSTALL_DIR" ]; then
  STAGED="$(mktemp "$INSTALL_DIR/.kubeberth.XXXXXX")"
  cp "$TMP_FILE" "$STAGED"
  chmod 755 "$STAGED"
  mv -f "$STAGED" "$INSTALL_DIR/kubeberth"
  STAGED=''
else
  echo 'Installing to selected directory (requires sudo)...'
  sudo sh -c '
    set -eu
    mkdir -p "$1"
    [ ! -d "$1/kubeberth" ] || exit 1
    stage=$(mktemp "$1/.kubeberth.XXXXXX")
    trap '\''rm -f "$stage"'\'' 0
    cp "$2" "$stage"
    chmod 755 "$stage"
    mv -f "$stage" "$1/kubeberth"
  ' sh "$INSTALL_DIR" "$TMP_FILE"
fi
sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
LOGICAL_INSTALL_DIR="$(cd "$INSTALL_DIR" 2>/dev/null && pwd -L || printf '%s' "$INSTALL_DIR")"
ABS_INSTALL_DIR="$(cd "$INSTALL_DIR" 2>/dev/null && pwd -P || printf '%s' "$INSTALL_DIR")"
case "$ABS_INSTALL_DIR" in
  /) BIN_PATH="/kubeberth" ;;
  *) BIN_PATH="$ABS_INSTALL_DIR/kubeberth" ;;
esac
QUOTED_BIN="$(sh_quote "$BIN_PATH")"
QUOTED_DIR="$(sh_quote "$ABS_INSTALL_DIR")"
IN_PATH=0
old_ifs=$IFS
IFS=:
for path_entry in ${PATH:-}; do
  if [ "$path_entry" = "$ABS_INSTALL_DIR" ] || [ "$path_entry" = "$LOGICAL_INSTALL_DIR" ]; then
    IN_PATH=1
    break
  fi
done
IFS=$old_ifs
echo 'KubeBerth installed and SHA256 verified.'
printf 'Binary / 安装路径: %s\n' "$BIN_PATH"
if [ "$IN_PATH" = 0 ]; then
  printf 'Note: install dir is not in PATH (no shell profile modified). Add it for this shell:\n'
  printf '提示：安装目录不在当前 PATH 中（未修改任何 profile）。可仅在当前终端临时生效：\n'
  printf '  export PATH=%s:"$PATH"\n' "$QUOTED_DIR"
fi
printf 'Existing cluster (loopback) / 已有集群（本机回环）：\n'
printf '  %s serve --addr 127.0.0.1:8080 --public-url http://127.0.0.1:8080\n' "$QUOTED_BIN"
printf 'Fresh Linux host (preview only, no gateway/changes by default) / 空白 Linux 主机（先预览，不默认建网关）：\n'
printf '  %s init-cluster --dry-run\n' "$QUOTED_BIN"
printf '  Guide / 快速开始 2B: https://kubeberth.github.io/guide/quickstart#empty-host\n'
