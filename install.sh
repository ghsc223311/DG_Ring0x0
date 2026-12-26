#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

check_cgroup() {
    node --env-file-if-exists=.env --import tsx scripts/check-cgroup.ts
}

case "${1:-}" in
    --help|-h) echo '用法  ./install.sh [--configure | --skip-model | --check-cgroup | --install-pid-helper]'; exit ;;
    --check-cgroup) check_cgroup; exit ;;
    --install-pid-helper)
        [[ $(stat -fc %T /sys/fs/cgroup) == cgroup2fs && -x /usr/bin/python3 ]] ||
            { echo '需要 cgroup v2 和 /usr/bin/python3' >&2; exit 1; }
        echo '安裝單一 PID 配額工具到 /usr/local/sbin。每次需要系統授權，不修改 sudoers。'
        exec /usr/bin/sudo -- /usr/bin/install -o root -g root -m 0755 -- scripts/cgroup-v2-pid.py /usr/local/sbin/dg-cgroup-v2-pid
        ;;
    --configure|--skip-model|"") ;;
    *) echo '請使用 ./install.sh --help' >&2; exit 2 ;;
esac

bash scripts/service.sh install
if ! check_cgroup; then
    echo '依賴已安裝。可用 ./install.sh --check-cgroup 單獨重試，不需重新安裝。' >&2
fi
if [[ ${1:-} == --configure || ( -t 0 && ${1:-} != --skip-model ) ]]; then
    ./setting.sh
fi
