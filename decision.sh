#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077
exec node --env-file-if-exists=.env --import tsx bench/decision.mjs "$@"
