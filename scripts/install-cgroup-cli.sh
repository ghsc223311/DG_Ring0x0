#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
test -f package.json || { echo 'package.json not found' >&2; exit 1; }
# Only edit these npm scripts; preserve dependencies and unrelated settings.
npm pkg set 'scripts.start=node --env-file-if-exists=.env --import tsx --import ./scripts/start-agent.ts src/cli.ts' \
    'scripts.dev=node --watch --env-file-if-exists=.env --import tsx --import ./scripts/start-agent.ts src/cli.ts' \
    'scripts.cgroup:policy=node --import tsx scripts/cgroup-policy.ts'
echo 'Configured npm start, npm run dev, npm run cgroup:policy.'
