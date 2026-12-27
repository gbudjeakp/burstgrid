#!/bin/bash
# Installs Node, Python and Go into the GitHub Actions tool cache layout:
#   $AGENT_TOOLSDIRECTORY/<tool>/<version>/<arch>/ plus a <arch>.complete marker
# which is where actions/setup-node, setup-python and setup-go look before downloading.
# The newest of each listed line becomes the default on PATH.
set -euo pipefail

CACHE="${AGENT_TOOLSDIRECTORY:-/opt/hostedtoolcache}"
ARCH_DOCKER="${TARGETARCH:-amd64}"
case "$ARCH_DOCKER" in
  amd64) ARCH=x64; GOARCH=amd64 ;;
  arm64) ARCH=arm64; GOARCH=arm64 ;;
  *) echo "unsupported arch $ARCH_DOCKER" >&2; exit 1 ;;
esac
mkdir -p "$CACHE"

mark() { touch "$CACHE/$1/$2/$ARCH.complete"; }

# ── Node: newest release of each major ──
node_index="$(curl -fsSL https://nodejs.org/dist/index.json)"
node_default=""
for major in ${NODE_VERSIONS:-22}; do
  v="$(echo "$node_index" | jq -r --arg m "v$major." '[.[] | select(.version | startswith($m))][0].version' | sed 's/^v//')"
  [ -n "$v" ] && [ "$v" != null ] || { echo "no Node $major release found" >&2; exit 1; }
  echo "node $v"
  dest="$CACHE/node/$v/$ARCH"
  mkdir -p "$dest"
  curl -fsSL "https://nodejs.org/dist/v$v/node-v$v-linux-$ARCH.tar.xz" | tar -xJ -C "$dest" --strip-components=1
  mark node "$v"
  node_default="$v"
done
for bin in node npm npx corepack; do ln -sf "$CACHE/node/$node_default/$ARCH/bin/$bin" "/usr/local/bin/$bin"; done

# ── Python: actions/python-versions builds, installed by their own setup.sh ──
manifest="$(curl -fsSL https://raw.githubusercontent.com/actions/python-versions/main/versions-manifest.json)"
os_version="$(. /etc/os-release && echo "$VERSION_ID")"
py_default=""
for line in ${PYTHON_VERSIONS:-3.12}; do
  url="$(echo "$manifest" | jq -r --arg l "$line." --arg a "$ARCH" --arg o "$os_version" '
    [.[] | select(.stable and (.version | startswith($l)))][0].files[]
    | select(.platform == "linux" and .arch == $a and .platform_version == $o) | .download_url' | head -1)"
  [ -n "$url" ] || { echo "no Python $line build for linux $os_version $ARCH" >&2; exit 1; }
  echo "python $(basename "$url")"
  work="$(mktemp -d)"
  curl -fsSL "$url" | tar -xz -C "$work"
  (cd "$work" && AGENT_TOOLSDIRECTORY="$CACHE" RUNNER_TOOL_CACHE="$CACHE" bash ./setup.sh >/dev/null)
  rm -rf "$work"
  py_default="$line"
done
# The system python3 stays the default; tool-cache Pythons are for setup-python.

# ── Go: newest stable releases ──
go_index="$(curl -fsSL 'https://go.dev/dl/?mode=json')"
if [ "${GO_VERSIONS:-latest}" = latest ]; then
  GO_LIST="$(echo "$go_index" | jq -r '.[] | select(.stable) | .version' | sed 's/^go//' | head -2)"
else
  GO_LIST="$GO_VERSIONS"
fi
go_default=""
for v in $GO_LIST; do
  echo "go $v"
  dest="$CACHE/go/$v/$ARCH"
  mkdir -p "$dest"
  curl -fsSL "https://go.dev/dl/go$v.linux-$GOARCH.tar.gz" | tar -xz -C "$dest" --strip-components=1
  mark go "$v"
  [ -z "$go_default" ] && go_default="$v"
done
ln -sf "$CACHE/go/$go_default/$ARCH/bin/go" /usr/local/bin/go
ln -sf "$CACHE/go/$go_default/$ARCH/bin/gofmt" /usr/local/bin/gofmt

echo "tool cache ready: node $node_default (default), python ${PYTHON_VERSIONS:-}, go $go_default (default)"
