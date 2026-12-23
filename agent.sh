#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if [[ $# == 0 ]]; then
    exec npm start
fi
exec node --env-file-if-exists=.env --import tsx cmd/runtime/main.ts --task "$*"
