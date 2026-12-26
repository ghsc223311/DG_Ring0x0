#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
source scripts/require-root.sh
check_runtime_node
if [[ ${1:-} == --sudo ]]; then shift; fi
if [[ ! -x core/ebpf-collector ]]; then
    echo 'DG 缺少 eBPF 採集器。請執行 sudo ./install.sh --build-ebpf' >&2
    if [[ ${1:-} == --ebpf ]]; then exit 1; fi
fi
if [[ $# == 0 ]]; then
    exec node --env-file-if-exists=.env --import tsx --import ./scripts/start-agent.ts src/cli.ts
fi
if [[ $1 == --ebpf ]]; then
    shift
    exec node --env-file-if-exists=.env --import tsx cmd/runtime/main.ts --ebpf --task "$*"
fi
exec node --env-file-if-exists=.env --import tsx cmd/runtime/main.ts --task "$*"
