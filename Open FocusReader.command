#!/bin/zsh
set -e
cd -- "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if [[ ! -f site/vendor/build/pdf.min.mjs ]]; then
  npm ci
  npm run build
fi
exec node serve.mjs --open
