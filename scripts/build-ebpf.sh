#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
fail_build() {
    echo 'eBPF 採集器未建成。需要 x86_64 Linux、支援 BPF 的 clang、gcc、make、libbpf 1.x 開發套件。' >&2
    echo 'Ubuntu / WSL 可用 sudo apt install clang gcc make libbpf-dev libelf-dev linux-libc-dev' >&2
    echo 'openEuler 可用 sudo dnf install clang gcc make libbpf-devel elfutils-libelf-devel kernel-headers' >&2
    exit 1
}
[[ $(uname -m) == x86_64 ]] || fail_build
for cc in "${CLANG:-clang}" clang-{22..14}; do
    if command -v "$cc" >/dev/null && "$cc" -print-targets 2>/dev/null | grep -qE '^[[:space:]]*bpf[[:space:]]'; then
        make -C ebpf CLANG="$cc" || fail_build
        [[ -x core/ebpf-collector ]] || fail_build
        exit 0
    fi
done
fail_build
