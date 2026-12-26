#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if [[ ${1:-} == --sudo ]]; then
    [[ $# == 1 && $EUID != 0 ]] || { echo '請用普通帳號執行 ./agent.sh --sudo' >&2; exit 2; }
    [[ $(stat -fc %T /sys/fs/cgroup) == cgroup2fs ]] || { echo '此選項僅用於 cgroup v2' >&2; exit 2; }
    if ! cmp -s scripts/cgroup-v2-pid.py /usr/local/sbin/dg-cgroup-v2-pid; then
        ./install.sh --install-pid-helper
    fi
    shift
fi
if [[ $# == 0 ]]; then
    exec npm start
fi
if [[ $1 == --ebpf ]]; then
    shift
    exec node --env-file-if-exists=.env --import tsx cmd/runtime/main.ts --ebpf --task "$*"
fi
exec node --env-file-if-exists=.env --import tsx cmd/runtime/main.ts --task "$*"
