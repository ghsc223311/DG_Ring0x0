#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077
if [[ $# == 0 ]]; then
    for scenario in cpu wakeup mixed; do node bench/workload.mjs "$scenario"; done
    exit
fi
if [[ $# -lt 2 || $# -gt 3 || $1 != /* || ! -x $1 || ! ${3:-4} =~ ^[1-9][0-9]*$ ]]; then
    echo "Usage: ./benchmark.sh [ABSOLUTE_SCX_BINARY OPS_NAME [ROUNDS]]" >&2
    exit 2
fi
[[ $(cat /sys/kernel/sched_ext/state) == disabled ]] || { echo "sched_ext must be disabled" >&2; exit 1; }
mkdir -p .dg-runtime
out=$(mktemp -d .dg-runtime/bench-XXXXXX)
echo "Reports: $out"
{ uname -srmo; node --version; nproc; cat /etc/os-release; sha256sum "$1" bench/workload.mjs; } > "$out/environment.txt"
for scenario in cpu wakeup mixed; do
    echo "Running $scenario"
    if ! node --import tsx scripts/sched-ext-trial.ts --benchmark "$1" "$2" 30 "${3:-4}" \
        -- node bench/workload.mjs "$scenario" > "$out/$scenario.md" 2> "$out/$scenario.log"; then
        tail -10 "$out/$scenario.md" "$out/$scenario.log" >&2
        exit 1
    fi
    tail -3 "$out/$scenario.md"
done
node bench/summary.mjs "$out" | tee "$out/summary.md"
