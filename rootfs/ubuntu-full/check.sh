#!/bin/bash
# Verifies the full image has what it promises. Run at the end of the image build and in CI.
set -euo pipefail
fail=0
need() {
  if out="$("$@" 2>&1 | head -1)"; then printf '  ok  %-14s %s\n' "$1" "$out"; else printf '  MISSING %s\n' "$*"; fail=1; fi
}
echo "Tools:"
for cmd in "git --version" "git-lfs --version" "docker --version" "docker buildx version" "docker compose version" \
           "gh --version" "aws --version" "yq --version" "jq --version" "node --version" "npm --version" \
           "corepack --version" "python3 --version" "pip3 --version" "pipx --version" "go version" \
           "java -version" "mvn -v" "gcc --version" "make --version" "cmake --version" "shellcheck --version" \
           "sqlite3 --version" "zstd --version" "ls /usr/sbin/sshd"; do
  # shellcheck disable=SC2086
  need $cmd
done
echo "Tool cache (${AGENT_TOOLSDIRECTORY:-/opt/hostedtoolcache}):"
for tool in node Python go; do
  found="$(ls -d "${AGENT_TOOLSDIRECTORY:-/opt/hostedtoolcache}/$tool"/*/ 2>/dev/null | xargs -n1 basename 2>/dev/null | tr '\n' ' ')"
  if [ -n "$found" ]; then printf '  ok  %-14s %s\n' "$tool" "$found"; else printf '  MISSING %s in tool cache\n' "$tool"; fail=1; fi
done
grep -q AGENT_TOOLSDIRECTORY /opt/actions-runner/.env || { echo "  MISSING runner .env"; fail=1; }
exit $fail
