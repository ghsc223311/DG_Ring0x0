# Source before opening files, loading credentials or starting any processes.
if (( EUID != 0 )); then
    entry=$0
    if [[ $entry == *scripts/service.sh ]]; then
        case "${1:-}" in start|stop|restart|status|install) entry=./$1.sh ;; esac
    fi
    printf 'DG 需要 root 權限。請執行 sudo %s\n' "$entry" >&2
    exit 1
fi

check_runtime_node() {
    node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22 || a===22 && b>=19 ? 0:1)' 2>/dev/null ||
        { echo 'DG 需要 root 可執行的 Linux Node.js >=22.19。請用 sudo node -v 檢查，普通帳號的 nvm 不會自動沿用。' >&2; exit 1; }
}
