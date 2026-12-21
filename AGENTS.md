# AGENTS.md

Ringfence is a Stellar smart-wallet policy that blocks large payments and account changes when the mobile operator reports a recent SIM or device swap. See README.md for the full picture.

## How to run

Live demo (testnet): https://ringfence-eta.vercel.app. Its oracle is on Render's free plan and can take a minute to wake up.

Prerequisites: Node.js >= 22.12, Rust with `wasm32v1-none`, Stellar CLI >= 25.2.0 (soroban-sdk 28 refuses to build with older ones), a browser with passkeys.

```bash
npm install
npm run deploy:testnet   # builds + deploys contracts to testnet, writes oracle/.env and app/.env
npm run dev              # oracle :8787 (+ mock CAMARA operator :8788) and app on http://localhost:5173
```

No secrets are needed beyond what the deploy script generates. `.env` files are git-ignored. Templates are `oracle/.env.example` and `app/.env.example`.

To run the oracle alone without a chain: `cd oracle && DRY_RUN=1 npm start`.
To ask the carrier about one number without the chain: `npm run carrier:check -- +99999991001`. It uses the oracle's `CARRIER_MODE` and `CAMARA_*` settings, prints the raw CAMARA answers (never the auth headers) and the signals the oracle would report.
To try the operator's One Time Password SMS API the way the oracle uses it: `npm run code:check -- +99999991234`. It sends a code, asks for it (in mock mode it reads it from the bundled operator), tries a wrong code, the right one, and the right one again straight at the operator. If the operator accepts the wrong code, as the GSMA sandbox does, it says so and skips the right one. With `LINK_CODES=twilio-verify` it goes through Twilio Verify instead.

## Live demo hosting

- Oracle on Render: `render.yaml` (New > Blueprint). One web service runs the oracle with the mock operator inside it. Render asks once for `ORACLE_SECRET` (the value in `oracle/.env`) and `FEE_PAYER_SECRET` (from `.live/render.env`), and generates `PHONE_PEPPER` and `WEBHOOK_TOKEN`. On an existing service, add `FEE_PAYER_SECRET` under Environment. Leave `PUBLIC_URL` unset so the mock operator's swap webhook goes over loopback.
- Web app on Vercel: set the project's Root Directory to `app`. `app/vercel.json` runs `npm ci` (npm installs the whole workspace from the repo root), then the app's own build, and serves `app/dist`. Don't use `--workspace` flags there: Vercel runs commands inside `app/`, where npm can't resolve them. `npm run live:env -- <oracle https URL>` makes the live oracle's fee payer (`ringfence-relay`) and writes `.live/render.env` (`FEE_PAYER_SECRET` for Render) and `.live/vercel.env` (the app's settings, no secrets). Both are git-ignored. Never reuse `ringfence-live-fee-payer`: an older build shipped that key inside the public app. Its account (GBU6WWOLMYBKASYHK45XKENTNFGSNHCEVACAACPFHY5FHS2VS7YURJTC) was merged into the relay account on 21 December 2026, so the key controls nothing.
- Optional on the oracle service: `LINK_CODES=twilio-verify` with the `TWILIO_*` values texts real numbers through Twilio while `+999` numbers stay on the bundled operator (`SplitCodes` in `oracle/src/link-codes.ts`), and `CODE_STORE_URL` set to a Render Key Value internal URL keeps waiting codes and their limits through the oracle's restarts. The live service has both. `/health` reports both, as `codes` and `codeStore`.
- The free Render plan sleeps when idle, and its disk is wiped on restart, so linked numbers in `data/links.json` can be lost. Alarms already on chain stay, and entering the same number again in the app reconnects it without a new transaction.

## How to test

```bash
npm test                 # all of the below
npm run test:contracts   # cargo test (ringfence-core, carrier-registry, ringfence-policy)
npm run test:oracle      # node:test via tsx: units + full HTTP flow against the mock operator
npm run test:app         # node:test via tsx: status preview and error mapping
```

## How to verify on chain

1. Contract IDs are in `app/.env` (`VITE_REGISTRY_ID`, `VITE_POLICY_ID`) and in the README's Testnet deployment table.
2. The app's activity log links every step to its transaction on stellar.expert (testnet).
3. `registry.status(account)` returns the stored carrier answer. `policy.params(account, 0)` returns the installed rule.
4. Refused payments never reach the ledger. The policy runs inside the account's `__check_auth`, so simulation fails with a generic `Error(Auth, InvalidAction)`. The policy's own `Error(Contract, #39xx)` is only in the simulation's diagnostic events.

## Conventions

- Contracts: Rust 2021, `soroban-sdk` 28.0.0, `stellar-accounts` =0.8.0. The pin matters: the policy decodes the `ContextRule` passed by deployed v0.8.0 accounts (WASM `c514d35e…`).
- Decision rules live only in `contracts/ringfence-core`. Change and test them there. The policy contract only maps Soroban contexts onto them.
- Policy state is keyed by (smart account, context rule ID). Errors use 3900-3922.
- The oracle is TypeScript ESM run by `tsx` (no build step), with erasable syntax only. External input is validated at the HTTP edge in `oracle/src/server.ts`.
- `app/src/lib/wallet.ts` is the only file that touches Smart Account Kit.

## Gotchas

- Open the app on `localhost`, not `127.0.0.1`: WebAuthn passkeys refuse IP addresses.
- No key goes to the browser except the passkey. Fees go through the oracle's `POST /relay`, which speaks Smart Account Kit's relayer protocol (`{ func, auth }` in, `{ success, hash }` out) and pays from `FEE_PAYER_SECRET` in `oracle/.env` (written by `npm run setup:fee-payer`). It only pays for smart-account deploys and the wallet's own execute and admin calls; the checks are in `oracle/src/relay-rules.ts`. Stellar's public testnet relayer refuses other origins with "Origin is not allowed".
- `app/vite.config.ts` refuses to build while a `VITE_` variable named like a secret (SECRET, PRIVATE, SEED, MNEMONIC) is set: Vite inlines `import.meta.env` as a whole object, so any such value would ship in the public app.
- On Linux, create passkeys in Chrome (Google Password Manager, phone QR code or security key), or use the DevTools WebAuthn virtual authenticator for testing.
- `smart-account-kit` connects only after a wallet deploys. On page load the app restores the session with `connectWallet()` (no prompt); signing falls back to a passkey prompt.
- Smart Account Kit drops simulation diagnostic events, so a refused payment reaches the app as `[5001] Re-simulation failed: HostError: Error(Auth, InvalidAction)`. `explainRefusal` in `app/src/lib/verdict.ts` names the reason from the carrier status, using the same rules as the contract.
- The activity log's line for a carrier check comes from `describeCheck` in the same file, which goes by the cooldowns too. A swap the carrier reports isn't news by itself: one from five days ago is past the 72-hour lock, so the log says how long ago it was instead of calling it recent.
- Alarms can't be cleared by design. Use "start over" in the app to rerun the demo with a new wallet.
- In mock mode the app fills in a random `+999` number for each wallet (`app/src/lib/demo.ts`) and remembers it per wallet. The mock operator keeps one history per number and a swap alarms every wallet on it, so a shared number would let testers lock each other's wallets.
- With the policy installed, re-link a phone through the account's `execute`, not a direct `registry.link` (Soroban re-entry rule).
- Linking is two calls. `POST /link/start` has a provider text a code: the operator through CAMARA One Time Password SMS (`CamaraOtp`, also used against the bundled mock, which hands the code back as `devCode` in mock mode), or Twilio Verify with `LINK_CODES=twilio-verify` (`oracle/src/twilio-verify.ts`). `ProviderCodes` in `oracle/src/link-codes.ts` keeps the waiting codes for either; `OperatorCodes` is it with `CamaraOtp`. A provider validates a code only once, so `ProviderCodes` keeps an HMAC of the accepted code for the second confirm. `check` answers `right`, `wrong`, `expired` or `used-up`; a number the provider won't text throws `CodeRefused`; anything else at the provider throws `CarrierError`, never counts as a wrong code, and keeps the pending code. The server turns these into `BAD_CODE`, `CODE_EXPIRED`, `CODE_USED_UP`, `NUMBER_REFUSED`, `NUMBER_UNKNOWN`, `TOO_MANY_CODES`, `OPERATOR_BUSY` (429 from the provider) and `CARRIER_UNAVAILABLE`, and logs the operator's details with the call's `x-correlator`. Operator-answer tests use the scripted operator in `oracle/test/scripted-operator.ts`. Tests that don't care use `LocalCodes`, the server's default. `POST /link/verify` with the right code answers `{ linked: false, phoneHash }` until the chain holds that hash for the account; the app signs `registry.link` and calls it again with the same code, which stores the link and runs the first check. A number already linked on chain reconnects on the first call. The hash is never returned before the code checks out. `GET /status` never returns the number, masked or not, since anyone can ask about any wallet; the app keeps the masked number from `/link/verify` per wallet in localStorage (`app/src/lib/linked-phone.ts`) and otherwise just says a number is linked.
- `CAMARA_OTP_VERSION` (`v1` for 1.1.x, `v2` for 2.0.0) decides how answers read, never the path: a send-code 404 `NOT_FOUND` is an unknown number in v1 and an outage in v2, and v2 rejects undeclared body fields. A 404 with no CAMARA `code` (a gateway's error page) is always an outage.
- OAuth: with `CAMARA_TOKEN_URL`, `TokenSource` (`oracle/src/operator-auth.ts`) does the client credentials grant per scope, with `private_key_jwt` (CAMARA's method; RS256, PS256 or ES256 as `CAMARA_CLIENT_KEY_ALG` says; assertions live 60 s, inside CAMARA's 300 s cap and Keycloak's freshness check) or a client secret (Basic or form). Tokens renew 30 s early, and `operatorPost` in `oracle/src/carrier.ts` gets a new one once after a 401. Never log the token request: it carries the credentials. `npm run setup:operator-key` writes a key to `.live/operator-key.pem` and its public JWKS to `oracle/operator-jwks.json`, the file an operator fetches from the app's JWK URL. It signs with PS256 unless given `--alg RS256`; run again without `--force`, it keeps the key (and kid) and only rewrites the JWKS. The bundled mock takes tokens too when started with `auth` (tests do this). The GSMA Open Gateway sandbox only takes `private_key_jwt`: its app's JWK URL is the raw GitHub URL of `oracle/operator-jwks.json`, and the settings that worked are in `docs/real-providers.md`, with every provider run (GSMA, Twilio, Redis). Its test numbers answer from fixed examples: +155500010 works for OTP and SIM Swap (a SIM change dated five days before the call), +447661113334 gets 403 `MAX_OTP_CODES_EXCEEDED` from send-code, and validate-code accepts any code.
- The registry rejects oracle reports stamped more than 300 s ahead of ledger time.
- `POST /webhooks/camara` refuses everything unless `WEBHOOK_TOKEN` matches (constant-time compare). `loadConfig` throws in camara mode without it; in mock mode `index.ts` makes one up per run and hands it to the bundled operator.
- Rate limits key visitors by `oracle/src/client-address.ts`: the `CLIENT_IP_HEADER` header if set, then the `TRUSTED_PROXIES`-th `X-Forwarded-For` entry from the right, then the socket. On Render (`RENDER=true`) these default to `true-client-ip` and 2. Never key on the first `X-Forwarded-For` entry: Render only appends to it, so callers control it. `GET /whoami` returns the address a caller is counted as, and `/health` shows the deployed commit (`RENDER_GIT_COMMIT`).
- `POST /check`, `/link/*` and `/demo/swap` are rate-limited (`defaultLimits()` in `oracle/src/server.ts`): 5 checks per account and 10 link or demo calls per visitor a minute, answered with 429 `SLOW_DOWN`. Link codes also count per number (by its keyed hash: one per 30 s, 3 per 15 min) and per wallet (5 an hour), answered with 429 `TOO_MANY_CODES` and `Retry-After`. They're counted before the operator is asked and refunded when no text went out, through `CodeLimits` (`oracle/src/code-limits.ts`): `MemoryCodeLimits` over the RateLimiters by default, `RedisCodeLimits` with `CODE_STORE_URL` (a sorted set of times per number hash, per wallet and overall; a code adds itself, counts, and takes itself back out if it went over). Tests pass their own limits (`roomy()` in `oracle/test/flow.test.ts`).
- Twilio Verify answers a check with 200 and `pending` for a wrong code or `approved` for the right one. It deletes a verification once it's approved, expired or out of tries (404 after that), says 60202 (429) after five wrong tries and 60203 after five codes to one number. A 60200 is any invalid parameter, so it only counts as a refused number when Twilio's message names `To`, and as a wrong code only when it names `Code`. On a trial, the only Verify service is the one on the Console's Try out Verify page, and Twilio takes up to about 13 seconds to answer, so the oracle waits 20. Twilio-answer tests use the same scripted operator, which reads form bodies too.
- Waiting codes live in a `CodeStore` (`oracle/src/code-store.ts`): memory by default, Redis with `CODE_STORE_URL`. `oracle/src/redis.ts` speaks the Redis protocol itself, so there's no Redis library. Store keys and accepted-code hashes are HMACs under `codeHashKey(PHONE_PEPPER)`, so oracles sharing a store need the same pepper, and the store never sees a number, wallet or code. A store outage throws `StoreError`, which the server answers with 503 `CODE_STORE_UNAVAILABLE` and never counts as a wrong code. Tests use `oracle/test/fake-redis.ts`; set `REDIS_TEST_URL` to run the store suite against a real Redis as well. At startup the oracle pings the store and warns, without stopping, when it can't reach it; `storeHint` adds that a Render internal URL (`redis://red-…`) only works on Render. With `CODE_STORE_URL` the code limits live in Redis too, over the same connection; the check and visitor limits still live in each oracle's memory.
