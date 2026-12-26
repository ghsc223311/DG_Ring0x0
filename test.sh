#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
npm run typecheck
exec node --import tsx --test tests/*.test.*
