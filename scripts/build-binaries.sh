#!/bin/sh
# Standalone gitnext binaries for macOS and Linux (no Node or Bun needed to run them), plus checksums.
# On macOS the darwin binaries are ad-hoc signed; cross-compiled ones otherwise carry an invalid signature.
set -eu
cd "$(dirname "$0")/.."
TARGETS="${TARGETS:-darwin-arm64 darwin-x64 linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl}"
rm -rf release && mkdir release
for target in $TARGETS; do
  bun build src/cli.ts --compile --bytecode --minify --target="bun-$target" --outfile="release/gitnext-$target"
  case $target in darwin-*) command -v codesign >/dev/null && codesign --force --sign - "release/gitnext-$target" ;; esac
done
(cd release && shasum -a 256 gitnext-* > SHA256SUMS)
ls -lh release
