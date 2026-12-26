#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
source scripts/require-root.sh

check_cgroup() {
    node --env-file-if-exists=.env --import tsx scripts/check-cgroup.ts
}

case "${1:-}" in
    --help|-h) echo '用法  ./install.sh [--configure | --skip-model | --check-cgroup | --build-ebpf]'; exit ;;
    --build-ebpf) exec bash scripts/build-ebpf.sh ;;
    --check-cgroup) check_runtime_node; check_cgroup; exit ;;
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
