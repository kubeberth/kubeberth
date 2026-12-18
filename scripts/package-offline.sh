#!/usr/bin/env sh
# Usage: sh scripts/package-offline.sh linux arm64 v1.1.0-rc.1 ./kubeberth-offline.tar.gz
# Accepts the installer's explicit network settings. Does not install or execute binaries.
set -eu
[ "$#" = 4 ] || { echo 'Usage: package-offline.sh OS ARCH VERSION OUTPUT.tar.gz' >&2; exit 1; }
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
output=$4
[ ! -e "$output" ] || { echo 'Output exists; choose a new archive path.' >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' 0
trap 'exit 1' HUP INT TERM
KUBEBERTH_OS=$1 KUBEBERTH_ARCH=$2 KUBEBERTH_VERSION=$3 \
  KUBEBERTH_DOWNLOAD_DIR="$work/kubeberth-offline" KUBEBERTH_OFFLINE_DIR='' \
  sh "$script_dir/../install.sh"
cp "$script_dir/../install.sh" "$work/kubeberth-offline/install.sh"
cat > "$work/kubeberth-offline/install-offline.sh" <<'OFFLINE'
#!/usr/bin/env sh
set -eu
bundle=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# Preserve the recorded version or stable-latest selector, including explicit RCs.
KUBEBERTH_VERSION=$(cat "$bundle/release-version.txt")
export KUBEBERTH_VERSION
KUBEBERTH_OFFLINE_DIR="$bundle" KUBEBERTH_DOWNLOAD_DIR='' sh "$bundle/install.sh"
OFFLINE
# Make transferred bundles readable/traversable even with a restrictive caller umask.
chmod 755 "$work/kubeberth-offline" "$work/kubeberth-offline/install.sh" \
  "$work/kubeberth-offline/install-offline.sh" "$work/kubeberth-offline"/kubeberth-*
chmod 644 "$work/kubeberth-offline/sha256sums.txt" "$work/kubeberth-offline/release-version.txt"
# Publish a complete archive only after tar succeeds; preserve any existing output.
parent=$(dirname "$output")
mkdir -p "$parent"
archive=$(mktemp "$parent/.kubeberth-archive.XXXXXX")
trap 'rm -rf "$work"; rm -f "$archive"' 0
# macOS must not synthesize AppleDouble entries; also exclude existing sidecars.
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$work" --exclude='._*' kubeberth-offline
# Hard-link publication refuses to overwrite an archive created concurrently.
ln "$archive" "$output"
echo 'Offline archive ready: includes verified binary, release checksums, release selector and installers.'
