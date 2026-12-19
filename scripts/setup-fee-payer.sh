#!/usr/bin/env bash
# Create (or top up) a testnet-only account that pays the app's transaction
# fees, and write its key into app/.env (git-ignored).
#
# Why: Stellar's public testnet fee relayer only accepts requests from its own
# demo site, so a locally run app must pay its own fees.
set -euo pipefail

cd "$(dirname "$0")/.."
KEY="${FEE_PAYER_KEY:-ringfence-fee-payer}"
command -v stellar >/dev/null 2>&1 || { echo "Missing 'stellar' CLI. See README, How to run." >&2; exit 1; }

if stellar keys address "$KEY" >/dev/null 2>&1; then
  # Friendbot refuses accounts it already funded; that's fine.
  stellar keys fund "$KEY" --network testnet >/dev/null 2>&1 || true
else
  stellar keys generate "$KEY" --network testnet --fund
fi
ADDRESS=$(stellar keys address "$KEY")
# Newer CLIs call it `keys secret`, older ones `keys show`.
SECRET=$(stellar keys secret "$KEY" 2>/dev/null || stellar keys show "$KEY")

node scripts/set-env.mjs app/.env app/.env.example VITE_DEPLOYER_SECRET="$SECRET" VITE_RELAYER_URL=
echo "Fee payer $ADDRESS written to app/.env (testnet only)."
echo "Restart 'npm run dev' so the app picks it up."
