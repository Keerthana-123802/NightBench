#!/bin/sh
set -eu

if [ "$#" -ne 4 ] || [ "$1" != "--prompt" ] || [ "$3" != "--timeout" ]; then
  exit 64
fi

prompt="$2"

if printf '%s' "$prompt" | grep -Fq '"path":"README.md"' &&
   printf '%s' "$prompt" | grep -Fq '"kind":"markdown_link_case"'; then
  sed -i 's|docs/guide.md|docs/Guide.md|g' README.md
else
  exit 23
fi