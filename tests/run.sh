#!/bin/sh
# Needs: supabase start, supabase functions serve, and an S3-compatible store set in supabase/functions/.env
cd "$(dirname "$0")/.." || exit 1
set -a
eval "$(npx supabase status -o env 2>/dev/null)"
. supabase/functions/.env
set +a
NO_PROXY="$NO_PROXY,127.0.0.1,172.17.0.1" node --test --test-timeout=30000 tests/*.test.mjs
