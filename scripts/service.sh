#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
umask 077
dir=.dg-runtime
state=$dir/service.pid
log=$dir/runtime.log
die() { echo "DG: $*" >&2; exit 1; }
action=${1:-help}
shift || true
usage="Usage: ./{install,start,stop,restart,status}.sh  (start/restart: [--port 8788])"
if [[ ${1:-} == --help || $action == help ]]; then echo "$usage"; exit 0; fi
port=
if [[ $# != 0 ]]; then
    [[ ($action == start || $action == restart) && $# == 2 && $1 == --port ]] || die "$usage"
    port=$2
    [[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || die "Invalid port"
fi
command -v flock >/dev/null || die "Install util-linux (flock)"
mkdir -p "$dir"
exec 9>"$dir/lock"
flock -w 10 9 || die "Another lifecycle command is running"

check_node() {
    command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22 || a===22 && b>=19 ? 0:1)' ||
        die "Node.js >=22.19 required. With nvm: nvm install 22 && nvm use 22"
    command -v npm >/dev/null || die "npm required"
    command -v curl >/dev/null || die "curl required"
}

# Match boot, PID start time, project directory and entry point before signalling.
boot=$(cat /proc/sys/kernel/random/boot_id)
ticks() { awk '{print $22}' "/proc/$1/stat" 2>/dev/null; }
ours() {
    [[ $pid =~ ^[1-9][0-9]*$ && $savedBoot == "$boot" && $(ticks "$pid") == "$birth" &&
        $(readlink "/proc/$pid/cwd") == "$(pwd -P)" ]] &&
        grep -Fzxq 'cmd/runtime/main.ts' "/proc/$pid/cmdline" 2>/dev/null
}
active() {
    [[ -f $state ]] && read -r pid birth savedBoot current < "$state" && ours
}
healthy() {
    curl --noproxy '*' -fsS --max-time 1 "http://127.0.0.1:$current/api/health" 2>/dev/null |
        grep -q '"healthy":true'
}
status() {
    active || { echo "DG stopped"; return 3; }
    echo "DG PID $pid  http://127.0.0.1:$current/api/status  log: $log"
    healthy && { echo "healthy"; return 0; }
    echo "unhealthy"; return 1
}
stop() {
    if ! active; then echo "DG already stopped"; return; fi
    kill -TERM "$pid" || die "Cannot stop PID $pid"
    for ((i=0;i<120;i++)); do
        if ! ours; then rm -f -- "$state"; echo "DG stopped"; return; fi
        sleep 0.1
    done
    die "Timed out stopping PID $pid"
}
start() {
    if active; then
        [[ -z $port || $port == "$current" ]] || die "Already running on $current. Use restart.sh --port $port"
        status; return
    fi
    current=${port:-8788}
    [[ -x node_modules/.bin/tsx ]] || die "Run ./install.sh first"
    runlog=$(mktemp "$dir/start.XXXXXX")
    nohup node --env-file-if-exists=.env --import tsx cmd/runtime/main.ts --auto --port "$current" \
        9>&- </dev/null >"$runlog" 2>&1 &
    pid=$!
    birth=$(ticks "$pid") || die "Cannot read PID $pid"
    savedBoot=$boot
    printf '%s %s %s %s\n' "$pid" "$birth" "$boot" "$current" >"$state"
    mv -f -- "$runlog" "$log"
    for ((i=0;i<200;i++)); do
        kill -0 "$pid" 2>/dev/null || break
        if grep -q '"event":"listening"' "$log" && ours && healthy; then status; return; fi
        sleep 0.1
    done
    if ours; then stop; fi
    rm -f -- "$state"
    tail -12 "$log" >&2
    die "Startup failed. See $log"
}
case "$action" in
    install)
        check_node
        if active; then die "Stop this instance before installing dependencies"; fi
        npm ci --prefer-offline --no-audit --no-fund --include=dev 9>&-
        npm run typecheck
        if [[ ! -e .env ]]; then
            printf 'DEEPSEEK_API_KEY=\nAGENT_NAME=DG_Ring0x0\nLOG_LEVEL=info\n' > .env
        fi
        echo "Ready: ./start.sh  |  Model: edit .env, then npm run pi and select /model"
        ;;
    start) check_node; start ;;
    stop) stop ;;
    restart)
        check_node
        if active; then port=${port:-$current}; fi
        stop; start ;;
    status) status ;;
    *) die "$usage" ;;
esac
