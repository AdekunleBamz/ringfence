#!/usr/bin/env bash
# Create (or top up) a testnet-only account that pays the web app's
# transaction fees, and give its key to the oracle (oracle/.env, git-ignored).
# The oracle pays fees through POST /relay, so the browser never holds a key.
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

node scripts/set-env.mjs oracle/.env oracle/.env.example FEE_PAYER_SECRET="$SECRET"

# Older setups kept the key in app/.env, where it ended up in the browser. Remove it.
if [ -f app/.env ]; then
  node -e '
    const fs = require("node:fs");
    const lines = fs.readFileSync("app/.env", "utf8").split("\n");
    const kept = lines.filter((line) => !line.startsWith("VITE_DEPLOYER_SECRET="));
    if (kept.length !== lines.length) {
      fs.writeFileSync("app/.env", kept.join("\n"));
      console.log("Removed the old fee payer key from app/.env.");
    }
  '
fi

echo "Fee payer $ADDRESS written to oracle/.env (testnet only)."
echo "Restart 'npm run dev' so the oracle picks it up."
