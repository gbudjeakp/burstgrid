#!/bin/bash
# burstgrid-debug: pause a BurstGrid job so you can SSH into its VM.
#
#   - run: burstgrid-debug                 # pause here until burstgrid-continue (or 30 idle minutes)
#   - run: burstgrid-debug --no-wait       # print how to connect and carry on
#   - if: failure()
#     run: burstgrid-debug                 # pause only when an earlier step failed
#
# Needs burstgrid:debug in the job's runs-on labels. The VM lets in the SSH keys on the GitHub
# account of whoever triggered the run (burstgrid:debug=<user> names someone else).
set -u

RUN_DIR="${BURSTGRID_RUN_DIR:-/run/burstgrid}"
POLL_SEC="${BURSTGRID_DEBUG_POLL_SEC:-5}"
wait=1
timeout="${BURSTGRID_DEBUG_TIMEOUT:-30m}"

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  echo "Options: --no-wait, --timeout <30m|2h|900s> (idle time before the job carries on by itself)"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --no-wait) wait=0 ;;
    --timeout) timeout="${2:-}"; shift ;;
    --timeout=*) timeout="${1#--timeout=}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "burstgrid-debug: unknown option $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

seconds() {
  case "$1" in
    *h) echo $(( ${1%h} * 3600 )) ;;
    *m) echo $(( ${1%m} * 60 )) ;;
    *s) echo "${1%s}" ;;
    *) echo "$1" ;;
  esac
}
if ! idle_limit="$(seconds "$timeout")" || ! [ "$idle_limit" -gt 0 ] 2>/dev/null; then
  echo "burstgrid-debug: bad --timeout '$timeout' (use e.g. 30m, 2h, 900s)" >&2
  exit 2
fi

if [ ! -f "$RUN_DIR/debug-target" ]; then
  reason="add burstgrid:debug to this job's runs-on labels, and an SSH key to your GitHub account (github.com/settings/keys)"
  [ -f "$RUN_DIR/debug-off" ] && reason="$(cat "$RUN_DIR/debug-off"): add openssh-server to it"
  echo "::warning title=SSH debugging is off::SSH debugging is off for this job: $reason."
  exit 0
fi

IFS=, read -r instance region job_id < "$RUN_DIR/debug-target"
guest_ip="$(cat "$RUN_DIR/guest-ip" 2>/dev/null)"

# SSH sessions start where the job is, with its environment.
export -p | grep -vE '^declare -x (HOME|PWD|OLDPWD|SHLVL|TERM|_|SSH_[A-Z_]*|BASH_[A-Z_]*)=' > "$RUN_DIR/job.env"
chmod 600 "$RUN_DIR/job.env"
pwd > "$RUN_DIR/job.cwd"

if [ -n "$instance" ]; then
  connect="pnpm burstgrid ssh $instance $guest_ip --region $region   (in your BurstGrid clone)"
else
  connect="ssh root@$guest_ip   (from the worker host)"
fi

echo "::notice title=SSH into this job::$connect"
cat <<MSG

  ┌ SSH into this job ───────────────────────────────────────────────
  │ $connect
  │
  │ Needs AWS access to the worker host (SSM) and one of the SSH keys
  │ on your GitHub account.
MSG
if [ "$wait" = 1 ]; then
  cat <<MSG
  │ The job waits here. Run burstgrid-continue in the VM to let it carry
  │ on; it also carries on after $timeout with nobody connected.
MSG
fi
echo "  └──────────────────────────────────────────────────────────────────"
echo

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### SSH into this job"
    echo
    echo '```'
    echo "$connect"
    echo '```'
    [ "$wait" = 1 ] && echo "The job waits until you run \`burstgrid-continue\` in the VM, or $timeout with nobody connected."
  } >> "$GITHUB_STEP_SUMMARY"
fi

[ "$wait" = 1 ] || exit 0

rm -f "$RUN_DIR/continue"
touch "$RUN_DIR/waiting"
trap 'rm -f "$RUN_DIR/waiting"' EXIT

idle=0
last_report=0
while [ ! -f "$RUN_DIR/continue" ]; do
  sleep "$POLL_SEC"
  if pgrep -f 'sshd(-session)?: root@' >/dev/null 2>&1; then
    idle=0
  else
    idle=$(( idle + POLL_SEC ))
  fi
  if [ "$idle" -ge "$idle_limit" ]; then
    echo "Nobody connected for $timeout: carrying on with the job."
    exit 0
  fi
  if [ $(( idle - last_report )) -ge 300 ] || [ "$idle" -lt "$last_report" ]; then
    last_report=$idle
    [ "$idle" -gt 0 ] && echo "Still waiting for SSH ($(( (idle_limit - idle) / 60 )) idle minutes left)..."
  fi
done
rm -f "$RUN_DIR/continue"
echo "burstgrid-continue: carrying on with the job."
