#!/usr/bin/env bash
# Build both contracts, deploy them to Stellar testnet, and write the contract
# IDs and secrets the oracle and app need into oracle/.env and app/.env.
# Safe to re-run: keys are reused, and the phone pepper is never replaced.
set -euo pipefail

cd "$(dirname "$0")/.."
NETWORK=testnet
ADMIN_KEY="${ADMIN_KEY:-ringfence-admin}"
ORACLE_KEY="${ORACLE_KEY:-ringfence-oracle}"

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "Missing '$1'. See README, How to run." >&2; exit 1; }
}
need stellar
need cargo
need node

# soroban-sdk 28 contracts only build with Stellar CLI 25.2.0 or later.
at_least() {
  awk -v have="$1" -v need="$2" 'BEGIN {
    split(have, h, "."); split(need, n, ".")
    for (i = 1; i <= 3; i++) { if (h[i] + 0 > n[i] + 0) exit 0; if (h[i] + 0 < n[i] + 0) exit 1 }
    exit 0
  }'
}
CLI_VERSION=$(stellar --version | head -n 1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
if ! at_least "${CLI_VERSION:-0.0.0}" 25.2.0; then
  echo "Stellar CLI ${CLI_VERSION:-version unknown}: Ringfence needs 25.2.0 or later. https://developers.stellar.org/docs/tools/cli" >&2
  exit 1
fi

echo "-> Keys (funded by Friendbot)"
for key in "$ADMIN_KEY" "$ORACLE_KEY"; do
  if ! stellar keys address "$key" >/dev/null 2>&1; then
    stellar keys generate "$key" --network "$NETWORK" --fund
  fi
done
ADMIN=$(stellar keys address "$ADMIN_KEY")
ORACLE=$(stellar keys address "$ORACLE_KEY")
# Newer CLIs call it `keys secret`, older ones `keys show`.
ORACLE_SECRET=$(stellar keys secret "$ORACLE_KEY" 2>/dev/null || stellar keys show "$ORACLE_KEY")

echo "-> Build"
(cd contracts && stellar contract build)
wasm() { find contracts/target -path "*release*" -name "$1.wasm" -not -path "*/deps/*" | head -n 1; }
REGISTRY_WASM=$(wasm carrier_registry)
POLICY_WASM=$(wasm ringfence_policy)
if [ -z "$REGISTRY_WASM" ] || [ -z "$POLICY_WASM" ]; then
  echo "Build output not found under contracts/target" >&2
  exit 1
fi

echo "-> Deploy"
REGISTRY_ID=$(stellar contract deploy --wasm "$REGISTRY_WASM" --source "$ADMIN_KEY" --network "$NETWORK" \
  -- --admin "$ADMIN" --oracle "$ORACLE")
POLICY_ID=$(stellar contract deploy --wasm "$POLICY_WASM" --source "$ADMIN_KEY" --network "$NETWORK")

echo "-> Write oracle/.env and app/.env"
PEPPER=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
WEBHOOK_TOKEN=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
node scripts/set-env.mjs oracle/.env oracle/.env.example \
  REGISTRY_ID="$REGISTRY_ID" ORACLE_SECRET="$ORACLE_SECRET" \
  PHONE_PEPPER="keep:$PEPPER" WEBHOOK_TOKEN="keep:$WEBHOOK_TOKEN"
node scripts/set-env.mjs app/.env app/.env.example \
  VITE_REGISTRY_ID="$REGISTRY_ID" VITE_POLICY_ID="$POLICY_ID"

echo "-> Fee payer for the app"
bash scripts/setup-fee-payer.sh

cat <<EOF

Done.
  Carrier registry  $REGISTRY_ID
  Ringfence policy  $POLICY_ID
  Oracle account    $ORACLE
  Explorer          https://stellar.expert/explorer/testnet/contract/$REGISTRY_ID

Next: npm run dev
EOF
