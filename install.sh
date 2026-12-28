#!/usr/bin/env sh
# KubeBerth installer. Network settings are opt-in; never select a public proxy.
# See guide/china-install for trusted mirrors, HTTPS_PROXY and offline bundles.
# Wrapped in main() so truncated pipe downloads (e.g. curl | sudo sh) never partially execute.
set -eu

main() {
PINNED_SERVER_VERSION="v0.1.2-beta.1"
OFFICIAL_REPO="kubeberth/kubeberth"
REPO="${KUBEBERTH_REPO:-$OFFICIAL_REPO}"
# Default to the v0.1.2-beta.1 preview release. An explicit "latest" resolves to a stable release (non-server mode).
VERSION="${KUBEBERTH_VERSION:-$PINNED_SERVER_VERSION}"
INSTALL_DIR="${KUBEBERTH_INSTALL_DIR:-/usr/local/bin}"
RELEASE_BASE="${KUBEBERTH_RELEASE_BASE:-}"
GH_PROXY="${GH_PROXY:-}"
OFFLINE_DIR="${KUBEBERTH_OFFLINE_DIR:-}"
DOWNLOAD_DIR="${KUBEBERTH_DOWNLOAD_DIR:-}"
MODE="${KUBEBERTH_DOWNLOAD_MODE:-auto}"
CNB_RELEASE_BASE="https://cnb.cool/kubeberth/releases/-/releases/download"

# Pre-scan solely for --cn so even unknown/conflicting option errors stay single-language.
USE_CN=0
for arg in "$@"; do
  case "$arg" in
    --) break ;;
    --cn) USE_CN=1; break ;;
  esac
done

server_fail() {
  if [ "$USE_CN" = 1 ]; then
    printf '%s\n' "$1" >&2
  else
    printf '%s\n' "$2" >&2
  fi
  exit 1
}

FLAG_SERVER=0
FLAG_BINARY_ONLY=0
FLAG_ONLY_CP=0
FLAG_WITH_CLUSTER=0
FLAG_DRY_RUN=0
HAS_KUBECONFIG=0
ARG_KUBECONFIG=''
HAS_PUBLIC_HOST=0
ARG_PUBLIC_HOST=''

# Strict argument parsing (no eval, no stdin reading, reject unknown/conflicting flags).
while [ "$#" -gt 0 ]; do
  case "$1" in
    --server) FLAG_SERVER=1 ;;
    --binary-only) FLAG_BINARY_ONLY=1 ;;
    --cn) USE_CN=1 ;;
    --only-control-plane) FLAG_ONLY_CP=1 ;;
    --with-cluster) FLAG_WITH_CLUSTER=1 ;;
    --dry-run) FLAG_DRY_RUN=1 ;;
    --kubeconfig)
      [ "$HAS_KUBECONFIG" = 0 ] || server_fail "参数冲突：--kubeconfig 只能指定一次。" "Conflicting arguments: --kubeconfig may only be specified once."
      shift
      [ "$#" -gt 0 ] || server_fail "参数错误：--kubeconfig 需要指定路径。" "Invalid argument: --kubeconfig requires a non-empty path."
      case "$1" in
        ''|-*) server_fail "参数错误：--kubeconfig 需要有效路径（不能以 - 开头）。" "Invalid argument: --kubeconfig requires a path (cannot start with -)." ;;
      esac
      HAS_KUBECONFIG=1
      ARG_KUBECONFIG="$1"
      ;;
    --kubeconfig=*)
      [ "$HAS_KUBECONFIG" = 0 ] || server_fail "参数冲突：--kubeconfig 只能指定一次。" "Conflicting arguments: --kubeconfig may only be specified once."
      val="${1#--kubeconfig=}"
      case "$val" in
        ''|-*) server_fail "参数错误：--kubeconfig 需要有效路径（不能以 - 开头）。" "Invalid argument: --kubeconfig requires a path (cannot start with -)." ;;
      esac
      HAS_KUBECONFIG=1
      ARG_KUBECONFIG="$val"
      ;;
    --public-host)
      [ "$HAS_PUBLIC_HOST" = 0 ] || server_fail "参数冲突：--public-host 只能指定一次。" "Conflicting arguments: --public-host may only be specified once."
      shift
      [ "$#" -gt 0 ] || server_fail "参数错误：--public-host 需要指定主机名或 IP。" "Invalid argument: --public-host requires a non-empty host or IP."
      case "$1" in
        ''|-*) server_fail "参数错误：--public-host 需要有效主机名或 IP（不能以 - 开头）。" "Invalid argument: --public-host requires a host or IP (cannot start with -)." ;;
      esac
      HAS_PUBLIC_HOST=1
      ARG_PUBLIC_HOST="$1"
      ;;
    --public-host=*)
      [ "$HAS_PUBLIC_HOST" = 0 ] || server_fail "参数冲突：--public-host 只能指定一次。" "Conflicting arguments: --public-host may only be specified once."
      val="${1#--public-host=}"
      case "$val" in
        ''|-*) server_fail "参数错误：--public-host 需要有效主机名或 IP（不能以 - 开头）。" "Invalid argument: --public-host requires a host or IP (cannot start with -)." ;;
      esac
      HAS_PUBLIC_HOST=1
      ARG_PUBLIC_HOST="$val"
      ;;
    --)
      shift
      [ "$#" -eq 0 ] || server_fail "不支持的位置参数：$1" "Unexpected positional argument: $1"
      break
      ;;
    -*)
      server_fail "未知参数：$1" "Unknown option: $1"
      ;;
    *)
      server_fail "不支持的位置参数：$1" "Unexpected positional argument: $1"
      ;;
  esac
  shift
done

HAS_SERVER_FLAG=0
if [ "$FLAG_SERVER" = 1 ] || [ "$FLAG_ONLY_CP" = 1 ] || [ "$FLAG_WITH_CLUSTER" = 1 ] || \
   [ "$HAS_KUBECONFIG" = 1 ] || [ "$HAS_PUBLIC_HOST" = 1 ] || [ "$FLAG_DRY_RUN" = 1 ]; then
  HAS_SERVER_FLAG=1
fi

if [ "$FLAG_BINARY_ONLY" = 1 ] && [ "$HAS_SERVER_FLAG" = 1 ]; then
  server_fail "参数冲突：--binary-only 不能与服务器安装参数同时使用。" "Conflicting arguments: --binary-only cannot be combined with server install options."
fi

MODE_COUNT=$((FLAG_ONLY_CP + FLAG_WITH_CLUSTER + HAS_KUBECONFIG))
if [ "$MODE_COUNT" -gt 1 ]; then
  server_fail "参数冲突：--only-control-plane、--with-cluster 与 --kubeconfig 互斥。" "Conflicting arguments: --only-control-plane, --with-cluster, and --kubeconfig are mutually exclusive."
fi

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
CURRENT_UID="$(id -u)"

# Detect whether explicit non-server legacy environment variables are set.
HAS_LEGACY_ENV=0
if [ "${KUBEBERTH_INSTALL_DIR+x}" = x ] || [ -n "$DOWNLOAD_DIR" ] || [ -n "$OFFLINE_DIR" ] || \
   [ -n "$RELEASE_BASE" ] || [ -n "$GH_PROXY" ] || [ "${KUBEBERTH_VERSION+x}" = x ] || \
   [ "${KUBEBERTH_REPO+x}" = x ]; then
  HAS_LEGACY_ENV=1
fi

# --cn without explicit --binary-only is treated as an explicit server request (cannot be silently downgraded).
EXPLICIT_SERVER=0
if [ "$HAS_SERVER_FLAG" = 1 ] || { [ "$USE_CN" = 1 ] && [ "$FLAG_BINARY_ONLY" = 0 ]; }; then
  EXPLICIT_SERVER=1
fi

SERVER_MODE=0
if [ "$EXPLICIT_SERVER" = 1 ]; then
  SERVER_MODE=1
elif [ "$FLAG_BINARY_ONLY" = 1 ]; then
  SERVER_MODE=0
elif [ "$OS" = linux ] && [ "$CURRENT_UID" = 0 ] && [ "$HAS_LEGACY_ENV" = 0 ]; then
  SERVER_MODE=1
fi

if [ "$SERVER_MODE" = 1 ]; then
  if [ "$OS" != linux ]; then
    server_fail "服务器安装模式仅支持 Linux 主机。" "Server install mode is only supported on Linux hosts."
  fi
  if [ "$CURRENT_UID" != 0 ]; then
    server_fail "服务器安装模式需要 root 权限（请使用 sudo 运行）。" "Server install mode requires root privileges (run with sudo)."
  fi
  # Server mode strictly pins version, repository, and official source (never silently ignore contradictions).
  if [ "${KUBEBERTH_INSTALL_DIR+x}" = x ] || [ -n "$DOWNLOAD_DIR" ] || [ -n "$OFFLINE_DIR" ]; then
    server_fail "参数冲突：服务器安装模式不支持 KUBEBERTH_INSTALL_DIR、KUBEBERTH_DOWNLOAD_DIR 或 KUBEBERTH_OFFLINE_DIR。" \
                "Conflicting options: server install mode cannot be combined with KUBEBERTH_INSTALL_DIR, KUBEBERTH_DOWNLOAD_DIR, or KUBEBERTH_OFFLINE_DIR."
  fi
  if [ -n "$RELEASE_BASE" ] || [ -n "$GH_PROXY" ]; then
    server_fail "参数冲突：服务器安装模式不支持自定义 KUBEBERTH_RELEASE_BASE 或 GH_PROXY，请使用官方源或 --cn。" \
                "Conflicting options: server install mode does not allow custom KUBEBERTH_RELEASE_BASE or GH_PROXY; use official GitHub or --cn (CNB)."
  fi
  if [ "$VERSION" != "$PINNED_SERVER_VERSION" ]; then
    server_fail "参数冲突：服务器安装模式仅支持 ${PINNED_SERVER_VERSION}（如需安装旧版请使用 --binary-only 或离线包）。" \
                "Conflicting options: server install mode only supports ${PINNED_SERVER_VERSION} (use --binary-only or offline bundle for older versions)."
  fi
  if [ "$REPO" != "$OFFICIAL_REPO" ]; then
    server_fail "参数冲突：服务器安装模式仅支持官方仓库 ${OFFICIAL_REPO}。" \
                "Conflicting options: server install mode only supports the official repository ${OFFICIAL_REPO}."
  fi
  if [ "$USE_CN" = 1 ] && [ "${KUBEBERTH_DOWNLOAD_MODE:-auto}" != "auto" ]; then
    server_fail "参数冲突：--cn 服务器模式固定使用 CNB 源，不支持自定义 KUBEBERTH_DOWNLOAD_MODE。" \
                "Conflicting options: --cn server mode uses CNB exclusively and cannot be combined with custom KUBEBERTH_DOWNLOAD_MODE."
  fi
fi

fail() {
  if [ "$SERVER_MODE" = 1 ] && [ "$USE_CN" = 1 ]; then
    printf '%s\n' "${1}；原有安装未修改。" >&2
  else
    printf '%s\n' "${2:-$1}; original installation preserved." >&2
  fi
  exit 1
}

# Bounds cover every online request, fallback and retry in this invocation.
CONNECT_TIMEOUT="${KUBEBERTH_CONNECT_TIMEOUT:-10}"
DOWNLOAD_TIMEOUT="${KUBEBERTH_DOWNLOAD_TIMEOUT:-300}"
TOTAL_TIMEOUT="${KUBEBERTH_TOTAL_TIMEOUT:-600}"
DOWNLOAD_RETRIES="${KUBEBERTH_DOWNLOAD_RETRIES:-0}"
RETRY_DELAY="${KUBEBERTH_RETRY_DELAY:-2}"
SPEED_TIME="${KUBEBERTH_SPEED_TIME:-20}"
SPEED_LIMIT="${KUBEBERTH_SPEED_LIMIT:-1024}"
check_number() {
  case "$2" in ''|*[!0-9]*|0[0-9]*)
    fail "无效的 $1（请使用十进制整数）" "Invalid $1 (use a decimal integer)"
    ;;
  esac
  [ "${#2}" -le 7 ] && [ "$2" -ge "$3" ] && [ "$2" -le "$4" ] || \
    fail "无效的 $1（超出支持范围）" "Invalid $1 (outside supported range)"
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
  [ "$REMAINING" -gt 0 ] || fail \
    "下载超时预算已耗尽，请稍后重试或调整 KUBEBERTH_TOTAL_TIMEOUT" \
    "Download time budget exhausted; retry explicitly with a trusted mirror/offline bundle, or adjust KUBEBERTH_TOTAL_TIMEOUT"
}

valid_version() {
  [ "$1" = latest ] && return 0
  printf '%s\n' "$1" | LC_ALL=C grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$'
}

[ "$VERSION" = latest ] || valid_version "$VERSION" || fail \
  "无效的发布版本号" \
  "Invalid release version"

case "$MODE" in auto|api) ;; *) fail \
  "下载模式必须为 auto 或 api" \
  "Download mode must be auto or api" ;;
esac

printf '%s\n' "$REPO" | LC_ALL=C grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || fail \
  "无效的仓库名称" \
  "Invalid repository"

# Require encrypted sources and redirects. Do not echo source values or curl errors:
# proxy URLs may contain credentials. curl's normal environment proxy support stays enabled.
for source in "$RELEASE_BASE" "$GH_PROXY"; do
  case "$source" in ''|https://*) ;; *) fail \
    "发布源地址与 GH_PROXY 必须使用 HTTPS" \
    "Release base and GH_PROXY must use HTTPS" ;;
  esac
done

# Target overrides apply only to download-only bundles, never to host installation.
if [ "$SERVER_MODE" = 0 ] && [ -n "$DOWNLOAD_DIR" ]; then
  OS="${KUBEBERTH_OS:-$OS}"
  ARCH="${KUBEBERTH_ARCH:-$ARCH}"
fi
case "$ARCH" in x86_64|amd64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) fail \
  "不支持的系统架构" \
  "Unsupported architecture" ;;
esac
case "$OS" in linux|darwin) ;; *) fail \
  "不支持的操作系统" \
  "Unsupported OS" ;;
esac
BIN_NAME="kubeberth-${OS}-${ARCH}"

OLD_UMASK="$(umask)"
if [ "$SERVER_MODE" = 1 ]; then
  # Use a trusted absolute system directory for root execution; never trust user TMPDIR.
  SAFE_TMP_ROOT="/var/tmp"
  [ -d "$SAFE_TMP_ROOT" ] && [ -w "$SAFE_TMP_ROOT" ] || SAFE_TMP_ROOT="/tmp"
  umask 077
  WORK="$(mktemp -d "${SAFE_TMP_ROOT}/kubeberth-install.XXXXXX")"
  chmod 700 "$WORK"
else
  WORK="$(mktemp -d)"
fi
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
      if [ "$SERVER_MODE" = 1 ] && [ "$USE_CN" = 1 ]; then
        printf '%s\n' '下载超时或速率低于阈值。' >&2
      else
        echo 'Download timed out or stayed below the configured speed threshold.' >&2
      fi
    fi
    [ "$attempt" -lt "$DOWNLOAD_RETRIES" ] || return 1
    case "$curl_status" in
      5|6|7|18|28|52|55|56) ;;
      22) case "$HTTP_STATUS" in 408|429|500|502|503|504) ;; *) return 1 ;; esac ;;
      *) return 1 ;; # Includes TLS/certificate failures; never weaken verification.
    esac
    network_budget
    [ "$RETRY_DELAY" -lt "$REMAINING" ] || fail \
      "剩余总时间不足以重试，请检查网络后重试" \
      "Insufficient download time budget for another retry; use a trusted mirror or offline bundle"
    attempt=$((attempt + 1))
    if [ "$SERVER_MODE" = 1 ] && [ "$USE_CN" = 1 ]; then
      printf '正在重试下载（%s/%s），受总超时预算限制。\n' "$attempt" "$DOWNLOAD_RETRIES" >&2
    else
      echo "Retrying download ($attempt/$DOWNLOAD_RETRIES); bounded by remaining total time." >&2
    fi
    [ "$RETRY_DELAY" = 0 ] || sleep "$RETRY_DELAY"
  done
}

API_READY=0
load_api() {
  [ "$API_READY" = 0 ] || return 0
  command -v python3 >/dev/null 2>&1 || fail \
    "官方 API 元数据解析需要 Python 3" \
    "Official API metadata needs Python 3; use a pinned version with a trusted release base, or an offline bundle"
  if [ "$VERSION" = latest ]; then api_path=latest; else api_path="tags/$VERSION"; fi
  fetch "https://api.github.com/repos/$REPO/releases/$api_path" "$WORK/release.json" application/vnd.github+json || fail \
    "官方发布 API 不可用（网络、TLS 或限流）" \
    "Official release API unavailable (network, TLS or rate limit); configure a trusted HTTPS_PROXY, release base with a pinned version, or offline bundle"
  # Parse JSON, never execute metadata. Exact names and unique numeric IDs only.
  python3 - "$WORK/release.json" "$VERSION" "$BIN_NAME" > "$WORK/assets" 2>/dev/null <<'PY' || fail \
    "官方发布元数据无效或存在歧义" \
    "Invalid or ambiguous official release metadata"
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

if [ "$SERVER_MODE" = 0 ] && [ -n "$OFFLINE_DIR" ]; then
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
  command -v curl >/dev/null 2>&1 || fail \
    "在线下载需要 curl 命令" \
    "curl is required for online downloads"
  NETWORK_DEADLINE=$(( $(date +%s) + TOTAL_TIMEOUT ))
  if [ "$SERVER_MODE" = 1 ] && [ "$USE_CN" = 1 ]; then
    printf '[1/4] 正在从 CNB 下载 KubeBerth %s（%s/%s）并校验 SHA256...\n' "$VERSION" "$OS" "$ARCH"
  elif [ "$SERVER_MODE" = 1 ]; then
    printf '[1/4] Downloading KubeBerth %s (%s/%s) and verifying SHA256...\n' "$VERSION" "$OS" "$ARCH"
  else
    echo "Network limits: ${CONNECT_TIMEOUT}s connect, ${DOWNLOAD_TIMEOUT}s/request, ${TOTAL_TIMEOUT}s total; ${DOWNLOAD_RETRIES} retries/request."
    echo "Downloading KubeBerth $VERSION ($OS/$ARCH)..."
  fi
  if [ -n "$RELEASE_BASE" ]; then
    base="${RELEASE_BASE%/}/$VERSION"
    fetch "$base/$BIN_NAME" "$TMP_FILE" application/octet-stream && \
      fetch "$base/sha256sums.txt" "$SUM_FILE" application/octet-stream || fail \
        "指定的发布源不可用，请检查网络或 TLS 证书" \
        "Explicit release base unavailable; check network/TLS or use an offline bundle"
  elif [ "$USE_CN" = 1 ]; then
    base="${CNB_RELEASE_BASE}/$VERSION"
    fetch "$base/$BIN_NAME" "$TMP_FILE" application/octet-stream && \
      fetch "$base/sha256sums.txt" "$SUM_FILE" application/octet-stream || fail \
        "CNB 国内源下载失败，请检查网络或稍后重试" \
        "CNB China mirror unavailable; check network or retry later"
  elif [ -n "$GH_PROXY" ]; then
    if [ "$VERSION" = latest ]; then release_path=latest/download; else release_path="download/$VERSION"; fi
    base="${GH_PROXY%/}/https://github.com/$REPO/releases/$release_path"
    fetch "$base/$BIN_NAME" "$TMP_FILE" application/octet-stream && \
      fetch "$base/sha256sums.txt" "$SUM_FILE" application/octet-stream || fail \
        "指定的 GH_PROXY 不可用，请检查网络或 TLS 证书" \
        "Explicit GH_PROXY unavailable; check network/TLS or use an offline bundle"
  else
    direct_ok=0
    if [ "$MODE" = auto ]; then
      if [ "$VERSION" = latest ]; then release_path=latest/download; else release_path="download/$VERSION"; fi
      base="https://github.com/$REPO/releases/$release_path"
      if fetch "$base/$BIN_NAME" "$TMP_FILE" application/octet-stream && \
          fetch "$base/sha256sums.txt" "$SUM_FILE" application/octet-stream; then direct_ok=1; fi
    fi
    if [ "$direct_ok" = 0 ]; then
      if [ "$SERVER_MODE" = 1 ] && [ "$USE_CN" = 1 ]; then
        printf '%s\n' '改用官方 GitHub 发布 API 下载（重定向仍需外网可达）。'
      else
        echo 'Using official GitHub release asset API (redirects may still require external connectivity).'
      fi
      load_api
      fetch "https://api.github.com/repos/$REPO/releases/assets/$BIN_ID" "$TMP_FILE" application/octet-stream && \
        fetch "https://api.github.com/repos/$REPO/releases/assets/$SUM_ID" "$SUM_FILE" application/octet-stream || fail \
          "官方资源 API 或重定向不可用，请检查网络或 TLS 证书" \
          "Official asset API or its redirect unavailable; configure a trusted HTTPS_PROXY, explicit release base/GH_PROXY, or offline bundle (TLS verification stays enabled)"
    fi
  fi
fi

EXPECTED_SHA="$(awk -v asset="$BIN_NAME" '
  ($2 == asset || $2 == "*" asset) { count++; if (NF == 2 && length($1) == 64 && $1 !~ /[^0-9a-fA-F]/) digest=tolower($1); else invalid=1 }
  END { if (count != 1 || invalid) exit 1; print digest }
' "$SUM_FILE")" || fail \
  "发布校验和缺失或存在歧义" \
  "Release checksum missing or ambiguous"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "$TMP_FILE" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA="$(shasum -a 256 "$TMP_FILE" | awk '{print $1}')"
else
  fail \
    "请先安装 sha256sum 或 shasum 以校验下载文件" \
    "Install sha256sum or shasum to verify downloads"
fi

[ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || fail \
  "SHA256 校验失败" \
  "SHA256 verification failed"

MAGIC="$(od -An -tx1 -N4 "$TMP_FILE" | tr -d ' \n')"
case "$OS:$MAGIC" in
  linux:7f454c46|darwin:cffaedfe|darwin:feedfacf|darwin:cafebabe) ;;
  *) fail \
    "下载的文件不是受支持的可执行文件" \
    "Downloaded file is not a supported executable" ;;
esac
chmod 755 "$TMP_FILE"

if [ "$SERVER_MODE" = 1 ]; then
  # Hand off directly to the verified temp binary's install-host command (never overwrite existing binary here).
  # Redirect stdin from /dev/null so piped scripts cannot bleed into install-host (it uses /dev/tty for prompts).
  set -- install-host
  [ "$USE_CN" = 1 ] && set -- "$@" --cn
  [ "$FLAG_ONLY_CP" = 1 ] && set -- "$@" --only-control-plane
  [ "$FLAG_WITH_CLUSTER" = 1 ] && set -- "$@" --with-cluster
  [ "$HAS_KUBECONFIG" = 1 ] && set -- "$@" --kubeconfig "$ARG_KUBECONFIG"
  [ "$HAS_PUBLIC_HOST" = 1 ] && set -- "$@" --public-host "$ARG_PUBLIC_HOST"
  [ "$FLAG_DRY_RUN" = 1 ] && set -- "$@" --dry-run
  umask "$OLD_UMASK"
  rc=0
  "$TMP_FILE" "$@" </dev/null || rc=$?
  exit "$rc"
fi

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
}

main "$@"
