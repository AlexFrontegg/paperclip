#!/usr/bin/env bash
# Copies only into this job's checkout; GitHub runs workflows from pushed commits, never from these copies.
set -euo pipefail
for archived in .github/archive/workflows/*.yml; do
  destination=".github/workflows/$(basename "$archived")"
  [[ -e "$destination" ]] || cp "$archived" "$destination"
done
