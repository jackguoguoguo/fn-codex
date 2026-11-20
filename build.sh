#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

mkdir -p fn-codex-ui/app/server dist
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 "${GO:-go}" build -trimpath -ldflags '-s -w' -o fn-codex-ui/app/server/workbench .
chmod 755 fn-codex-ui/app/server/workbench fn-codex-ui/cmd/*
version=$(awk -F ' *= *' '$1 == "version" {print $2}' fn-codex-ui/manifest)
(cd fn-codex-ui && "${FNPACK:-fnpack}" build --nosign)
mv -- fn-codex-ui/fn-codex-ui.fpk "dist/fn-codex-ui-${version}-x86_64.fpk"
