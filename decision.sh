#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
source scripts/require-root.sh
umask 077
usage() {
    cat <<'HELP'
用法
  ./decision.sh                         自動尋找 scx_rusty，預設 6 輪
  ./decision.sh 3                       自動偵測，指定輪數
  ./decision.sh ABSOLUTE_SCX_BINARY OPS_NAME [ROUNDS]
  ./decision.sh --help

輪數為 3 到 30 的 3 倍數。測試會呼叫模型並短暫切換全機調度器。
手動指定時請使用可信的執行檔絕對路徑及核心登記的 ops 名稱。
HELP
}

fail() {
    echo "decision.sh: $*" >&2
    echo "執行 ./decision.sh --help 查看用法" >&2
    exit 2
}

case $# in
    0) rounds=6 ;;
    1)
        case $1 in
            -h|--help) usage; exit 0 ;;
            *) rounds=$1 ;;
        esac ;;
    2|3)
        binary=$1
        ops=$2
        rounds=${3-6}
        [[ $binary == /* && -n $ops ]] || fail "請提供絕對路徑和 ops 名稱"
        ;;
    *) fail "參數過多" ;;
esac
[[ $rounds =~ ^(3|6|9|12|15|18|21|24|27|30)$ ]] || fail "輪數須為 3 到 30 的 3 倍數"

if (( $# < 2 )); then
    binary=
    for candidate in "${HOME}/.cargo/bin/scx_rusty" /usr/local/bin/scx_rusty /usr/bin/scx_rusty "$(type -P scx_rusty || true)"; do
        if [[ $candidate == /* && -f $candidate && -x $candidate ]]; then
            binary=$candidate
            break
        fi
    done
    [[ -n $binary ]] || fail "找不到 scx_rusty，請安裝或手動指定調度器"
    version=$("$binary" --version 2>&1) || fail "無法讀取 scx_rusty 版本，請手動指定"
    [[ $version =~ ^scx_rusty:[[:space:]]+([0-9]+\.[0-9]+\.[0-9]+)[[:space:]]+([A-Za-z0-9_-]+)$ ]] ||
        fail "無法從版本推算 ops 名稱，請手動指定"
    target=${BASH_REMATCH[2]}
    ops="rusty_${BASH_REMATCH[1]}_${target//-/_}"
fi
[[ -f $binary && -x $binary ]] || fail "無法執行 $binary"
echo "SCX=$binary  ops=$ops  rounds=$rounds"
exec node --env-file-if-exists=.env --import tsx bench/decision.mjs "$binary" "$ops" "$rounds"
