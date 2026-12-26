#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
case "${1:-}" in
    --help|-h) echo '用法  ./install.sh [--configure | --skip-model]'; exit ;;
    --configure|--skip-model|"") ;;
    *) echo '請使用 ./install.sh --help' >&2; exit 2 ;;
esac
bash scripts/service.sh install
if [[ ${1:-} == --configure || ( -t 0 && ${1:-} != --skip-model ) ]]; then
    ./setting.sh
fi
