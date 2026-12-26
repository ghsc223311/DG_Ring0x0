#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
source scripts/require-root.sh
umask 077

usage() {
    cat <<'HELP'
Usage: ./benchmark.sh
       ./benchmark.sh --all [ROUNDS]
       ./benchmark.sh --cgroup-v1 [ROUNDS]
       ./benchmark.sh --cgroup-v2 [ROUNDS]
       ./benchmark.sh --scx [ROUNDS]
       ./benchmark.sh ABSOLUTE_SCX_BINARY OPS_NAME [ROUNDS]

無參數只跑現有調度器的 cpu / wakeup / mixed。
--all 跑基線、可用的 cgroup 和 SCX，列出跳過原因。新選項預設 2 輪。
--scx 和 --all 會短暫切換全機調度器，只在隔離測試機使用。
HELP
}

baseline() {
    for scenario in cpu wakeup mixed; do node bench/workload.mjs "$scenario"; done
}
if (( $# == 0 )); then baseline; exit; fi
binary=
case "$1" in
    -h|--help) usage; exit ;;
    --all|--cgroup-v1|--cgroup-v2|--scx)
        [[ $# -le 2 && ${2-2} =~ ^([1-9]|[12][0-9]|30)$ ]] || { usage >&2; exit 2; }
        mode=$1; rounds=${2-2} ;;
    /*)
        [[ $# -ge 2 && $# -le 3 && -f $1 && -x $1 && -n $2 && ${3-4} =~ ^[1-9][0-9]*$ ]] ||
            { usage >&2; exit 2; }
        mode=--scx; binary=$1; ops=$2; rounds=${3-4} ;;
    *) usage >&2; exit 2 ;;
esac

mkdir -p .dg-runtime
out=$(mktemp -d .dg-runtime/bench-XXXXXX)
echo "Reports: $out"
{ uname -srmo; node --version; nproc; cat /etc/os-release; sha256sum bench/workload.mjs; } > "$out/environment.txt"
summary=$out/summary.md
printf '# DG Benchmark\n\n模式 `%s`，每組 %s 輪。\n\n' "$mode" "$rounds" > "$summary"
note() { printf '%s\n\n' "$*" | tee -a "$summary"; }
unavailable() {
    if [[ $mode == --all ]]; then note "SKIP $*"; else note "FAIL $*"; exit 1; fi
}

if [[ $mode == --all ]]; then
    note '## 基線（各一次）'
    echo '~~~json' >> "$summary"
    baseline | tee "$out/baseline.jsonl" | tee -a "$summary"
    echo '~~~' >> "$summary"
fi

for version in v1 v2; do
    [[ $mode == --all || $mode == "--cgroup-$version" ]] || continue
    echo "Checking cgroup $version ..."
    if node --env-file-if-exists=.env --import tsx bench/cgroup.mjs "$version" "$rounds" "$out" > "$out/$version.md"; then
        tee -a "$summary" < "$out/$version.md"
    else
        rc=$?
        if [[ $rc == 77 ]]; then unavailable "cgroup $version — $(cat "$out/$version.md")"
        else note "FAIL cgroup $version — 已中止，請檢查 $out"; exit "$rc"; fi
    fi
done
[[ $mode == --all || $mode == --scx ]] || exit 0

find_scx() {
    [[ -r /sys/kernel/sched_ext/state && -r /sys/kernel/sched_ext/enable_seq ]] ||
        { reason='缺少 sched_ext 核心介面'; return 1; }
    [[ $(cat /sys/kernel/sched_ext/state) == disabled ]] ||
        { reason='已有調度器運行，保留原狀'; return 1; }
    if [[ -n ${binary:-} ]]; then return 0; fi
    binary=${SCX_BINARY:-}
    if [[ -z $binary ]]; then
        for candidate in "$HOME/.cargo/bin/scx_rusty" /usr/local/bin/scx_rusty /usr/bin/scx_rusty "$(type -P scx_rusty || true)"; do
            if [[ $candidate == /* && -f $candidate && -x $candidate ]]; then binary=$candidate; break; fi
        done
    fi
    [[ $binary == /* && -f $binary && -x $binary ]] ||
        { reason='找不到可執行的 scx_rusty'; return 1; }
    local version target
    version=$(timeout 5 "$binary" --version 2>&1) || { reason='無法取得 Rusty 版本'; return 1; }
    [[ $version =~ ^scx_rusty:[[:space:]]+([0-9]+\.[0-9]+\.[0-9]+)[[:space:]]+([A-Za-z0-9_-]+)$ ]] ||
        { reason='無法推算 ops 名稱，請手動指定'; return 1; }
    target=${BASH_REMATCH[2]}
    ops="rusty_${BASH_REMATCH[1]}_${target//-/_}"
}
if ! find_scx; then unavailable "sched_ext — $reason"; exit 0; fi
sha256sum "$binary" >> "$out/environment.txt"
note "## sched_ext · $ops"
for scenario in cpu wakeup mixed; do
    echo "Running $scenario"
    if ! node --import tsx scripts/sched-ext-trial.ts --benchmark "$binary" "$ops" 30 "$rounds" \
        -- node bench/workload.mjs "$scenario" > "$out/$scenario.md" 2> "$out/$scenario.log"; then
        tail -n 10 "$out/$scenario.md" "$out/$scenario.log" >&2
        note "FAIL sched_ext — $scenario"
        exit 1
    fi
done
node bench/summary.mjs "$out" | tee -a "$summary"
note "sched_ext 已核對回復預設調度器。"
