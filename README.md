# Ringfence

A Stellar smart wallet that asks the mobile network before money moves.

If someone hijacks your phone number, Ringfence locks your wallet before they can use it. It takes the SIM swap checks that banks already get from mobile operators and connects them to a Soroban policy on an OpenZeppelin smart account.

I built this for Stellar Hacks: Full Orbit (December 2026). It only runs on testnet and hasn't been audited.

---

## Live demo

**https://ringfence-eta.vercel.app**

It runs on Stellar testnet with the mock operator, so you can play the attacker yourself. Make a wallet, link the made-up number the app gives you, turn Ringfence on, then press **Swap my SIM** and try to send money. You need a browser that can make passkeys: a phone works best, or Chrome on a computer.

The oracle sits on a free Render server that sleeps when nobody is using it. If the badge at the top says "Waking the oracle…", give it a minute. The server also forgets linked numbers when it restarts. If the app asks you to link your phone again, enter the same number and it reconnects without a new transaction. The oracle's [`/health`](https://ringfence-oracle.onrender.com/health) shows which commit it's running.

## Why I built it

A SIM swap is when a thief gets your mobile operator to move your number onto a SIM card they hold. From that point every SMS code meant for you goes to them, and they use those codes to reset whatever trusts your number: your email, your exchange account, the cloud account that syncs your passkeys. Once they have those, a "seedless" wallet is theirs too.

It isn't rare. Cifas, the UK fraud prevention service, recorded almost 3,000 unauthorised SIM swaps in 2024, up 1,055% from 2023 ([Cifas](https://www.cifas.org.uk/newsroom/huge-surge-see-sim-swaps-hit-telco-and-mobile)). The FBI's IC3 received 982 SIM swap complaints in 2024, with about $26 million lost ([IC3 2024 report](https://ic3.gov/AnnualReport/Reports/2024_IC3Report.pdf)). In Nigeria, the central bank and the telecoms regulator launched a system in April 2026 that lets banks check whether the number behind a transaction was recently swapped ([bne IntelliNews](https://www.intellinews.com/nigeria-launches-identity-risk-management-system-to-curb-sim-swap-fraud-in-banking-system-439048/)).

Banks already deal with this. Right before a payment they ask the operator whether the SIM changed recently, through standard network APIs ([CAMARA](https://camaraproject.org) SIM Swap and Device Swap, sold through GSMA Open Gateway). Crypto wallets don't ask. I wanted a wallet that does ask, and where the answer is enforced on chain instead of by an app that has to remember to say no.

## What it does

- Payments within a daily allowance (20 XLM by default) go through without a check.
- Anything bigger, approving a spender, or changing the account's signers or rules needs a fresh carrier check. The check has to be less than 10 minutes old and show no SIM swap in the last 72 hours and no device swap in the last 24. Otherwise the contract refuses.
- When the operator reports a SIM or device swap, the oracle writes the alarm on chain within seconds. From then on every outgoing action is refused until the cooldown ends. You can still receive money.
- The wallet can only move to a new phone number while the old one is clear, so a thief can't link their own number to get around an alarm.

The smart account enforces all of this itself. If the policy says no, the transaction never makes it onto the ledger.

## Screenshots

These are from my own test runs on Stellar testnet, with the mock operator. I masked my phone number in the second one.

**After a SIM swap.** I pressed **Swap my SIM** in the demo panel. The oracle wrote the alarm on chain within seconds and the wallet locked for 72 hours. Then I tried to send 10 XLM, well under the daily allowance, and the contract still refused it (error #3907). The payment never reached the ledger.

<p align="center"><img src="docs/screenshots/05-blocked.png" width="526" alt="Locked after a SIM swap: the carrier status card is red, and a 10 XLM payment is blocked with error 3907"></p>

**Setting it up**

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/01-create-wallet.png" alt="Step 1: create a passkey wallet"></td>
    <td width="50%"><img src="docs/screenshots/02-link-phone.png" alt="Step 2: confirm the one-time code to link a phone number"></td>
  </tr>
  <tr>
    <td align="center">1. Create a passkey wallet</td>
    <td align="center">2. Link your phone number</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/03-turn-on.png" alt="Step 3: turn on Ringfence"></td>
    <td><img src="docs/screenshots/04-send-money.png" alt="Step 4: payments of 5 and 25 XLM in the activity log"></td>
  </tr>
  <tr>
    <td align="center">3. Turn on Ringfence</td>
    <td align="center">4. Send money</td>
  </tr>
</table>

In step 4 the 5 XLM payment went straight through. The 25 XLM one was over the daily allowance, so the app asked the network first and then sent it.

**On a phone.** This is Chrome's iPhone 14 Pro Max view. The last carrier check here is more than 10 minutes old, so small payments still work and bigger ones get a fresh check first.

<img src="docs/screenshots/06-phone.png" width="300" alt="Ringfence on a phone: Ringfence on, carrier status clear but the last check is old">

## How it works

```mermaid
flowchart LR
  subgraph Phone owner
    P[Passkey wallet<br/>OpenZeppelin smart account]
  end
  subgraph Stellar testnet
    POL[Ringfence policy<br/>attached to the passkey rule]
    REG[Carrier registry<br/>phone hash + last carrier answer]
    TOK[Token, e.g. XLM]
  end
  subgraph Mobile network
    OP[Operator<br/>CAMARA SIM Swap / Device Swap]
  end
  O[Ringfence oracle]

  P -- "transfer / execute" --> TOK
  TOK -- "__check_auth → enforce" --> POL
  POL -- "status(account)" --> REG
  O -- "retrieve-date" --> OP
  OP -- "swap notification (CloudEvent)" --> O
  O -- "report(...)" --> REG
```

1. The wallet is a passkey smart account made with [Smart Account Kit](https://github.com/stellar/smart-account-kit) (OpenZeppelin `stellar-accounts` v0.8).
2. To link a phone, your operator texts you a one-time code (CAMARA One Time Password SMS) and you type it in. Only once the operator accepts it does the oracle give you the number's keyed hash, which you sign into `registry.link`. The number itself never goes on chain.
3. Turning Ringfence on attaches the policy to the wallet's passkey rule. From then on the account calls `enforce` on everything it authorizes.
4. Before a large action, the oracle asks the operator for the latest SIM and device change dates and writes the answer to the carrier registry.
5. Operators also push swap notifications. The oracle records the alarm right away (that's the tripwire), and the policy refuses anything outgoing until the cooldown is over.

I kept the decision rules in [`contracts/ringfence-core`](contracts/ringfence-core/src/lib.rs). It has no dependencies, so the logic that decides whether money moves fits on one screen and can be tested on its own.

## Who it's for

Mainly phone-first wallets and on/off-ramps in places where your phone number already is your identity. That covers a lot of Africa, Latin America, and South and Southeast Asia, and SIM swap fraud is common in all of them. It also fits any wallet that lets people recover their account by phone number. SMS recovery is the easiest kind for normal users, and SIM swap is exactly where it breaks.

The operator side already exists in those markets. Cell C, MTN and Telkom in South Africa joined GSMA Open Gateway in 2024 to offer SIM Swap checks ([ITWeb](https://itweb.co.za/article/sa-telcos-tap-into-global-network-to-curb-fraud/Pero3MZ3Ej6qQb6m)), and Airtel, Jio and Vodafone Idea have launched theirs in India ([GSMA](https://www.gsma.com/newsroom/press-release/indian-mobile-operators-help-online-businesses-combat-scams-and-identity-theft-through-new-federated-network-services-supported-by-gsma-open-gateway/)). Ringfence speaks the same CAMARA API, so it should work with any of them once it has that operator's credentials.

## What's real and what's mocked

| Part | Status |
| --- | --- |
| Ringfence policy contract | Real, deployed on testnet |
| Carrier registry contract | Real, deployed on testnet |
| Oracle (checks, tripwire, on-chain reports) | Real |
| Passkey wallet | Real (Smart Account Kit 0.11, OpenZeppelin smart account v0.8) |
| Other tokens (USDC and so on) | The policy meters any SEP-41 token, each with its own daily allowance in that token's units, so 20 means 20 XLM or 20 USDC. The app only sends XLM |
| Transaction fees | Paid by the oracle through a small fee relay, from a testnet-only account on the server. The browser never holds a key. Stellar's public testnet relayer only accepts requests from its own demo site, so I run my own |
| Mobile operator | Mocked by default. It's a local server that implements CAMARA SIM Swap v1, Device Swap v1 and One Time Password SMS v1 and v2, swap notifications included. Set `CARRIER_MODE=camara` to call a real provider. I've run that mode against the Telefónica and GSMA Open Gateway sandboxes (see [Using a real operator](#using-a-real-operator)) |
| Link codes by SMS | The oracle has the operator text the code through CAMARA One Time Password SMS, version 1.1 or 2.0 as set in `CAMARA_OTP_VERSION`. The bundled operator implements both, and in the demo its text shows up in the app instead of on your phone. The tests cover every answer the two specs define, plus outages, timeouts and OAuth sign-in. It has run against the GSMA Open Gateway sandbox, signed in with the oracle's own key, from the browser all the way to a link on chain, but that sandbox accepts any code, so wrong and expired codes are only tested against the bundled operator and in the tests. Telefónica's sandbox doesn't offer this API (it answers 404). The oracle can send codes through Twilio Verify instead, which checks them for real: on a Twilio trial with my own number, it refused a wrong code and a reused one, and the live demo linked my number on chain after a real text (see [Link codes through Twilio Verify](#link-codes-through-twilio-verify)). Waiting codes live in memory, or in Redis with `CODE_STORE_URL`, which keeps them through restarts (see [Waiting codes through restarts](#waiting-codes-through-restarts)) |
| Phone recovery | The contract supports it (`Mode::Recovery`), but it isn't in the app yet |
| More than one oracle | Not built. There's one trusted oracle key for now |

## Testnet deployment

I deployed the contracts to testnet on 18 December 2026.

| Part | Address |
| --- | --- |
| Carrier registry | [`CD7SZFBFM4XVOGIDK6YLBDSBJ6U7JLYW7CQZOGU7JUZ4Q7S4IEGLPH46`](https://stellar.expert/explorer/testnet/contract/CD7SZFBFM4XVOGIDK6YLBDSBJ6U7JLYW7CQZOGU7JUZ4Q7S4IEGLPH46) |
| Ringfence policy | [`CBR5GP2TNVBTTLD2M4TJNQH4DCIOHIXZNMFCJFKPNK3FUBTWCOKS7MVT`](https://stellar.expert/explorer/testnet/contract/CBR5GP2TNVBTTLD2M4TJNQH4DCIOHIXZNMFCJFKPNK3FUBTWCOKS7MVT) |
| Oracle account (the only key the registry accepts reports from) | [`GBQHCZVKMB6GZT5PCKABFKUU5NEAIAGFMGFC7VAKP6LN62O4SXDZZ4A4`](https://stellar.expert/explorer/testnet/account/GBQHCZVKMB6GZT5PCKABFKUU5NEAIAGFMGFC7VAKP6LN62O4SXDZZ4A4) |

Some transactions from my test runs on 19 December:

- [Phone linked](https://stellar.expert/explorer/testnet/tx/09aedb5b5324736fe3513d20c8e0e361369017db13b94dee4c61bd043380a933). The carrier registry now holds a keyed hash of the number for that wallet.
- [25 XLM sent](https://stellar.expert/explorer/testnet/tx/cf083c7b66091b362de6670a82404a23dfd9378b947cf407530e0425a5b8c5d3). That's over the 20 XLM allowance, so the app ran a fresh carrier check first. You can see the policy read the registry and emit `outflow_allowed` with the day's running total.
- [SIM swap alarm](https://stellar.expert/explorer/testnet/tx/c3058c8626844db5bc49b029ca05a2e3eb6a8624347842bbd1f2340c0228be93). The oracle reports the swap and the wallet locks.

A refused payment has no transaction to link, because it never reaches the ledger. The policy runs inside the wallet's `__check_auth`, and Soroban reports any failure there as a generic `Error(Auth, InvalidAction)`. The policy's own code (#3907 after a SIM swap) only shows up in the simulation's diagnostic events, so the app works out the reason from the carrier status and shows it in the activity log.

## How to run

Just want to try it? Use the [live demo](#live-demo). To run your own copy, you'll need Node.js 22.12 or later, Rust with the `wasm32v1-none` target (`rustup target add wasm32v1-none`), the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) v25.2.0 or later (older versions can't build soroban-sdk 28 contracts), and a browser that supports passkeys (Chrome, Safari or Edge).

```bash
git clone https://github.com/AdekunleBamz/ringfence && cd ringfence
npm install
npm run deploy:testnet   # builds and deploys both contracts, sets up the oracle's testnet fee payer, writes oracle/.env and app/.env
npm run dev              # oracle on :8787 (mock operator on :8788), app on http://localhost:5173
```

Then open http://localhost:5173. Use localhost, not 127.0.0.1, because passkeys don't work on IP addresses.

1. Create a wallet. Your browser asks for a passkey, and the wallet gets funded with testnet XLM.
2. Link a phone number. In demo mode the app gives each wallet a made-up `+999` number, so your swaps can't lock anyone else's wallet, and the code fills itself in.
3. Turn on Ringfence.
4. Send 5 XLM and it goes through. Send 50 XLM and the app runs a carrier check first, then sends it.
5. Click **Swap my SIM**, then send 5 XLM again. The contract refuses it, and the activity log tells you why (error #3907).

Passkeys on Linux caught me out at first. Linux has no built-in passkey store, so use Chrome and save the passkey in Google Password Manager, on your phone (scan the QR code) or on a USB security key. For a quick test without any of those, open Chrome DevTools, go to More tools > WebAuthn, enable the virtual authenticator environment and add an authenticator with transport `internal`, resident keys and user verification. Keep DevTools open for the whole run, because that passkey disappears when it closes.

Alarms can't be cleared. That's the point. To run the demo again, use **start over** to make a new wallet.

### Tests

```bash
npm test   # contract tests (cargo), oracle tests, app tests
```

### Using a real operator

Any CAMARA SIM Swap v1 provider should work: an operator's GSMA Open Gateway API, an aggregator, or a provider sandbox.

```bash
# oracle/.env
CARRIER_MODE=camara
CAMARA_BASE_URL=https://your-provider.example.com/camara
CAMARA_OTP_VERSION=v1         # One Time Password SMS 1.1.x, or v2 for 2.0.0
CAMARA_DEVICE_SWAP_PATH=off   # if your operator has no Device Swap API

# Auth: a ready token or API key...
CAMARA_HEADERS='{"Authorization":"Bearer <token>"}'
# ...or OAuth client credentials, and the oracle gets and renews tokens itself
CAMARA_TOKEN_URL=https://your-provider.example.com/oauth/token
CAMARA_CLIENT_ID=<client id>
CAMARA_CLIENT_KEY_FILE=<path from npm run setup:operator-key>   # private_key_jwt, what CAMARA asks for
CAMARA_CLIENT_KEY_ID=<key ID it prints>
CAMARA_CLIENT_KEY_ALG=<algorithm it prints>
```

The same operator texts the link codes through its One Time Password SMS API. The operator makes each code and checks it. The oracle passes along what the user typed, and once the operator accepts it, keeps a keyed hash of it until the second confirm of the two-step link. Codes are 4 to 10 letters or digits, since operators pick the format, and the oracle turns away anything else before it reaches the operator.

The oracle reads every answer the One Time Password SMS spec defines. A wrong code (`INVALID_OTP`) can be typed again, up to five times, or fewer if the operator stops sooner. A code that expired, was used, or that the operator no longer knows means asking for a new one. A number the operator won't text, or doesn't know, gets its own message. Anything else, like a 401, a 403 for a missing scope, a 404 with no CAMARA error code, a 429, a 5xx or no answer within 8 seconds, is the operator's problem and never counts as a wrong code. The app says to try again, the oracle keeps the code so the user can try the same one, and the details go to the oracle's log with the call's `x-correlator`, so the operator can find it.

The version is a setting, not a guess from the path. 1.1.x and 2.0.0 take the same requests, but a 404 from send-code means different things: 2.0.0 says `IDENTIFIER_NOT_FOUND` for a number it doesn't know, where 1.1.x used the generic `NOT_FOUND`. 2.0.0 also refuses body fields it doesn't declare, so the oracle only sends `phoneNumber` and `message`.

To try an operator's code API before you wire it in, run `npm run code:check -- <number>`. It has the operator text a code and asks you for it. Then it tries a wrong code, your code, and your code once more, and prints each request and answer. It never prints the auth headers or the token request. If the operator accepts the wrong code, it says so, because then the operator isn't really checking codes.

To see what an operator says about one number before you wire it in, run `npm run carrier:check -- <number>`. It prints the raw CAMARA answers and what the oracle would write on chain, without touching the chain. With the default mock operator, try `+99999991001` (SIM swapped two hours ago) or `+99999991002` (the operator won't vouch for it).

I ran it against Telefónica Open Gateway's sandbox on 21 December 2026. The sandbox takes a public test token and answers from Telefónica's mock operator, so anyone can repeat this:

```bash
CARRIER_MODE=camara \
CAMARA_BASE_URL=https://sandbox.opengateway.telefonica.com/apigateway \
CAMARA_HEADERS='{"Authorization":"Bearer mock_sandbox_access_token"}' \
npm run carrier:check -- +346661113334
```

```
Carrier: https://sandbox.opengateway.telefonica.com/apigateway

→ POST https://sandbox.opengateway.telefonica.com/apigateway/sim-swap/v1/retrieve-date {"phoneNumber":"+346661113334"}
← 200 {"latestSimChange":"2026-12-20T19:52:51.000Z","_sandbox":"Response generated by mock operator. Request routed to mock operator due to app configuration or msisdn configuration"}
→ POST https://sandbox.opengateway.telefonica.com/apigateway/device-swap/v1/retrieve-date {"phoneNumber":"+346661113334"}
← 404 {"statusCode":404,"error":"Not Found","message":"Not Found"}
[carrier] device swap lookup skipped: Not Found

What the oracle would write on chain:
  last SIM swap:    2026-12-20T19:52:51.000Z (0.4 days ago)
  operator vouches: not needed, the swap date speaks for itself
  last device swap: none reported
  checked at:       2026-12-21T05:58:59.000Z
```

Their sandbox has no Device Swap API, so the oracle skipped it and carried on, which is what it's built to do. A SIM swap from 0.4 days earlier means Ringfence would hold large payments until 72 hours after that swap.

I also ran both checks against the GSMA Open Gateway sandbox on 21 December 2026, this time signing in with the oracle's own key. That sandbox has no client secret. I registered my app there with the raw URL of `oracle/operator-jwks.json` as its JWK URL, and the oracle signs its token requests with the matching private key (`private_key_jwt`, PS256). These are the settings, plus the key file and key ID lines that `npm run setup:operator-key` prints:

```bash
CAMARA_BASE_URL=https://open-gateway-sandbox.gsma.com
CAMARA_OTP_VERSION=v1
CAMARA_DEVICE_SWAP_PATH=off
CAMARA_TOKEN_URL=https://open-gateway-sandbox.gsma.com/auth/realms/camara/protocol/openid-connect/token
CAMARA_CLIENT_ID=<your app's client ID>
CAMARA_SCOPE="dpv:FraudPreventionAndDetection sim-swap:check sim-swap:retrieve-date one-time-password-sms:send-validate"
CAMARA_CLIENT_KEY_ALG=PS256
```

```
$ CARRIER_MODE=camara npm run code:check -- +155500010
Operator: One Time Password SMS v1 at https://open-gateway-sandbox.gsma.com/one-time-password-sms/v1 (tokens from https://open-gateway-sandbox.gsma.com/auth/realms/camara/protocol/openid-connect/token)

1. Ask the operator to text a code
→ POST https://open-gateway-sandbox.gsma.com/one-time-password-sms/v1/send-code {"phoneNumber":"+155500010","message":"{{code}} is your Ringfence code. It links this number to your wallet."}
← 200 {"authenticationId":"ea0840f3-3663-4149-bd10-c7c6b8912105"}
   Type the code from the text: 123410

2. A wrong code first (123411), as a typo would be
→ POST https://open-gateway-sandbox.gsma.com/one-time-password-sms/v1/validate-code {"authenticationId":"ea0840f3-3663-4149-bd10-c7c6b8912105","code":"123411"}
← 204
   → right: the oracle would hand out the hash to link

3. Now the code itself (123410)
   → wrong: the app says "That code is wrong", and the code stays for another try

4. The same code once more, straight to the operator
→ POST https://open-gateway-sandbox.gsma.com/one-time-password-sms/v1/validate-code {"authenticationId":"ea0840f3-3663-4149-bd10-c7c6b8912105","code":"123410"}
← 204
   → 204 : the operator accepted it twice. The oracle's second confirm uses its own keyed hash instead.

$ CARRIER_MODE=camara npm run carrier:check -- +447661113334
Carrier: https://open-gateway-sandbox.gsma.com (tokens from https://open-gateway-sandbox.gsma.com/auth/realms/camara/protocol/openid-connect/token)

→ POST https://open-gateway-sandbox.gsma.com/sim-swap/v1/retrieve-date {"phoneNumber":"+447661113334"}
← 200 {
  "latestSimChange": null
}

What the oracle would write on chain:
  last SIM swap:    none reported
  operator vouches: none, so Ringfence treats the line as unverified and holds large payments
  last device swap: none reported
  checked at:       2026-12-21T10:27:04.000Z
```

The sign-in and every call worked with the oracle's own key. What the run doesn't prove is the handling of bad codes, because this sandbox answers from fixed examples. It gave back the authenticationId from its own docs, accepted the typo in step 2, and accepted the same code twice in step 4, where a real operator refuses both. So wrong, expired and used-up codes are still only tested against the bundled operator and the scripted answers in `oracle/test/operator.test.ts`. Step 3 says "wrong" only because the oracle had already accepted the typo, and for the second confirm it takes that same code and nothing else. `code:check` now says when an operator accepts a wrong code, and skips that step. The SIM Swap answer had no date and no `monitoredPeriod`, so the operator vouched for no history, and Ringfence would hold anything over the daily allowance on that line. That's the fail-closed path. The sandbox's sign-in server lists no Device Swap scope, so that lookup is off.

After that I ran the whole app against the same sandbox: the oracle on my machine in `camara` mode, the app in the browser, and a new passkey wallet, `CDN2…SHJ7`. The sandbox's test numbers each give a fixed answer, and no text goes to a real phone. For +447661113334, send-code answers 403 `MAX_OTP_CODES_EXCEEDED`, so the app said "Too many codes" and nothing reached the chain. +155500010 went all the way. I typed a code, the sandbox accepted it (it takes any code, as above), and then:

1. [Phone linked on chain](https://stellar.expert/explorer/testnet/tx/96c87d6dc5f2bd4a997c65d2c83b279b3aa54ba298fdfd9bf6052548d2a789b7), 10:41:01 UTC: the wallet called the registry's `link` with the number's keyed hash. The fee came from my local fee payer, not the live relay.
2. [Carrier check recorded](https://stellar.expert/explorer/testnet/tx/292d9a8c9b408d4589a8f5fd44598ce837ef1202b512e7412b1fee092129d8b4), five seconds later: the oracle's `report`, with the SIM change the sandbox gave (dated five days before the call) and no device swap. The answer had a date, so the oracle didn't need a `monitoredPeriod` to vouch for the line.

The status card said Clear, which is right, because that swap is past the 72-hour cooldown. The activity log called it "a recent swap", though. It now says how long ago the swap was and whether it's still inside a cooldown, going by the same rules as the status card. So the full path, browser to operator to chain, works against a real provider's API with real sign-in. What it still doesn't show is a real operator refusing a bad code.

Providers handle auth differently. You can put a ready token or API key in `CAMARA_HEADERS`. For OAuth, set `CAMARA_TOKEN_URL` and the client credentials instead. The oracle then gets a token for each API's scope (the ones the CAMARA specs name, or `CAMARA_SCOPE` for all of them), renews it before it runs out, and gets a new one once if an API answers 401. CAMARA's security profile signs in with `private_key_jwt`, and `npm run setup:operator-key` makes the key pair for it. The private key stays in `.live/`, which git ignores. The public key goes to `oracle/operator-jwks.json`, which you publish and give the operator as your JWK URL, and the command prints the lines for `oracle/.env`. It signs with PS256 unless you ask for RS256 (`npm run setup:operator-key -- --alg RS256`), because an operator may only accept one of the two for your app, and the GSMA sandbox's own examples sign with PS256. Your own RSA (2048 bits or more) or P-256 key works too, in `CAMARA_CLIENT_KEY_FILE` or in `CAMARA_CLIENT_KEY` on one line with `\n`. Set `CAMARA_CLIENT_KEY_ID` if the operator wants a `kid`, and `CAMARA_CLIENT_KEY_ALG` (RS256, PS256 or ES256) to pick how it signs. Sandboxes often use a client secret instead: `CAMARA_CLIENT_SECRET`, sent as Basic auth, or in the form with `CAMARA_CLIENT_AUTH=client_secret_post`. Operators that want a three-legged token for SIM Swap (CIBA) aren't supported yet. The token code is in [`oracle/src/operator-auth.ts`](oracle/src/operator-auth.ts). For the tripwire, point the operator's SIM swap notifications at `POST /webhooks/camara` with `WEBHOOK_TOKEN` as the bearer token.

### Link codes through Twilio Verify

Most operators don't sell One Time Password SMS yet, and no CAMARA sandbox I found checks codes for real: GSMA's answers from fixed examples, and neither Telefónica's nor Omantel's sandbox offers the API. So the oracle can also send link codes through Twilio Verify, which makes the code, texts it and checks what the user typed, the way an operator would. SIM Swap still comes from the operator, or the bundled one. A free Twilio trial is enough to try it: it only texts numbers verified on the account, and the number you sign up with is verified already.

1. Sign up at [twilio.com/try-twilio](https://www.twilio.com/try-twilio) with your own phone number.
2. In the Twilio Console, open Identity, then Verify, then Overview, and click Try out Verify. A trial can't create its own Verify service, but the request shown there has the trial's Service SID in it (`/Services/VA…/`). Copy that. On a paid account, create one under Verify, then Services.
3. Copy the Account SID (`AC…`) and Auth Token from the Console's home page.
4. Add them to `oracle/.env` and run `npm run code:check -- <your number>`.

```bash
# oracle/.env
LINK_CODES=twilio-verify
TWILIO_VERIFY_SERVICE_SID=VA...
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
# or an API key, which Twilio advises for servers:
# TWILIO_API_KEY_SID=SK...
# TWILIO_API_KEY_SECRET=...
```

Twilio answers a wrong code with `pending`, which the oracle reads as wrong, so the code stays for another try. It deletes a verification once it's approved, expired (after 10 minutes) or out of tries, and answers 404 from then on, which the oracle reads as an expired code. Five wrong tries get 429 with error 60202, read as used up, and five codes to one number within 10 minutes get 60203, read as `TOO_MANY_CODES`. A number Twilio won't text comes back as `NUMBER_REFUSED`, with Twilio's reason in the message. `oracle/test/twilio-verify.test.ts` covers each of these answers, and a whole link through the oracle.

I ran `code:check` against Twilio Verify on 21 December 2026, on a free trial with my own Nigerian number. The text arrived, and Twilio checked every code itself:

```
$ LINK_CODES=twilio-verify npm run code:check -- +23480…
1. Ask Twilio to text a code      ← 201 after 8.1 s    "status": "pending"
   Type the code from the text: 003318
2. A wrong code first (003319)    ← 200 after 2.3 s    "status": "pending", "valid": false   → wrong
3. Now the code itself (003318)   ← 200 after 12.1 s   "status": "approved", "valid": true   → right
4. The same code once more        ← 404 after 12.6 s   "code": 20404                         → expired
```

So a real provider refused the wrong code and the reused one, not only the oracle. Twilio took up to 12.6 seconds to answer, so the oracle gives it 20. My first try gave up at 8, a tenth of a second too soon.

The live demo sends real texts too. Its Render service has `LINK_CODES=twilio-verify` and the three `TWILIO_*` values, and `CODE_STORE_URL` pointing at a free Render Key Value, which [the oracle's `/health`](https://ringfence-oracle.onrender.com/health) shows as `"codes": "twilio-verify"` and `"codeStore": "redis"`. Made-up +999 numbers still get their code on screen from the bundled operator, and a real number gets a real text. It's a Twilio trial, so it only texts numbers verified on the account; any other real number is refused with that reason.

I linked my own number on the live demo on 21 December 2026. The text came from Twilio, the app refused a wrong code first, and then took the right one:

- [Phone linked on chain](https://stellar.expert/explorer/testnet/tx/12cf6dbe9a368bc98054ad646270356bafed1df678d9c82c8b29f5a6ff5c9757), 18:07:32 UTC: wallet `CBYKV0…ULVAF5` called the registry's `link` with the number's keyed hash, paid by the live relay.
- [Carrier check recorded](https://stellar.expert/explorer/testnet/tx/bd9991fa7a22e3967b4f1cd5438eeef8c10767fdb5fcfbb6aca8f9d02323dcd9), five seconds later: the oracle's first `report` for it. No SIM or device swap reported, so the status card said Clear.

### Waiting codes through restarts

Set `CODE_STORE_URL` and waiting codes live in Redis, and so do their limits. The oracle speaks the Redis protocol itself (`oracle/src/redis.ts`), so there's nothing extra to install, and `rediss://` URLs use TLS. `npm run test:oracle` runs the store tests against a stand-in Redis. With `REDIS_TEST_URL=redis://127.0.0.1:6379` set, it runs them against a real one too.

On Render, a free Key Value instance in the oracle's region does the job: copy its internal URL (`redis://red-…:6379`) into `CODE_STORE_URL` on the oracle's service. The free instance keeps data only in memory, so restarting the Key Value itself clears it, but the oracle's own restarts, each time the free web service sleeps, no longer do. `/health` says `"codeStore": "redis"` when it's on.

That internal URL only works on Render. For an oracle on your own machine, leave `CODE_STORE_URL` unset, run a local Redis (`redis://127.0.0.1:6379`), or turn on the Key Value's external URL (`rediss://…`, open only to the addresses you allow). The oracle pings the store when it starts and says so if it can't reach it, instead of failing at the first code:

```
  store:    can't reach redis://red-…:6379: getaddrinfo ENOTFOUND red-…. That's a Render internal URL, which only works from Render services in the same region. On your own machine, leave CODE_STORE_URL unset, or use a local Redis or the Key Value's external URL. Until then, link codes answer 503 CODE_STORE_UNAVAILABLE.
```

This is what a restart looks like with and without it. The bundled operator ran as its own process here, so only the oracle restarted (redis-server 7.0.15, `DRY_RUN=1`):

```
                     waiting codes in memory   CODE_STORE_URL=redis://127.0.0.1:6390/5
send a code          {}                        {}
(oracle restarts)
a wrong code         CODE_EXPIRED              BAD_CODE
the right code       CODE_EXPIRED              {"linked":false,"phoneHash":"fd9412c4…"}
(oracle restarts)
the second confirm   CODE_EXPIRED              {"linked":false,"phoneHash":"fd9412c4…"}
```

Without a store, the restart loses the code. With Redis, the restarted oracle still refuses the wrong code and takes the right one, and the second confirm works after yet another restart, from the keyed hash it kept. Redis held three keys for that code, each named by a 64-character keyed hash, and nothing else.

The limits on codes come through a restart the same way. Here a code went to a +999 number, the oracle restarted, and the same number asked again within 30 seconds:

```
                     limits in memory   CODE_STORE_URL=redis://127.0.0.1:6390/7
a code               200                200
(oracle restarts)
the same number      200                429 TOO_MANY_CODES: Try again in 30 seconds.
```

In Redis, each limit is a sorted set of times: `ringfence:limit:gap:<keyed hash>`, `ringfence:limit:number:<keyed hash>`, `ringfence:limit:number:all` and `ringfence:limit:wallet:<wallet address>`. A code adds itself, counts, and takes itself back out if that went over. So two oracles asking at the same moment can both be refused, but never both get through. The keys expire with their window.

## Security model

- The oracle can't move money because it isn't a signer. The worst a compromised oracle can do is raise a false alarm (the wallet locks) or hide a real one (the wallet acts like Ringfence isn't there).
- There's one oracle, so it's also a single point of failure. While it's down, large actions wait because the policy fails closed, but small payments inside the allowance still go through.
- It fails closed. No status, an old status, or an operator that won't vouch for enough SIM history all block large actions.
- Alarms only move forward. A later "no swap" report can't erase a swap the registry already recorded.
- Swap notifications are only accepted with the shared `WEBHOOK_TOKEN`. With a real operator the oracle won't start without one, and in mock mode it makes one up for the bundled operator, so nobody without the token can post a fake swap.
- The policy does its own signer check. In OpenZeppelin smart accounts, once a rule has a policy, the policy decides which signers are needed ([stellar-contracts#975](https://github.com/OpenZeppelin/stellar-contracts/issues/975)). Ringfence never authorizes anything unless at least one signer from the rule has signed. And only the account itself can install, run or remove its policy. The tests check that running it needs the account's own authorization and nothing else, and that installing, running and removing it all fail without that.
- You can't sneak around it with `execute`. Calls made through the account's `execute` are judged by what they actually call, and allowances are counted per token per UTC day, so splitting a payment into smaller ones doesn't help.
- Your passkey is the only key in the browser. Fees go through a small relay on the oracle, which only pays for deploying a Ringfence wallet and for calls the wallet itself signed, with a fee cap and a rate limit.
- An early build put a testnet fee-payer key inside the public app. I merged that account into the relay account ([transaction](https://stellar.expert/explorer/testnet/tx/823f063e8505640e7bd64949e7b0c167aea2b6ad83b628124ec8fdf8d8f4a573)), so that key no longer controls anything.
- Every route that costs the oracle money is rate-limited: fresh carrier checks per account, and link codes and demo swaps per visitor. Link codes are also limited per number and per wallet, since each one is a text someone pays for. A number gets one code every 30 seconds and 3 in 15 minutes, and a wallet gets 5 an hour. These are counted before the operator is asked, so a burst from many addresses still gets a number only one text. A try the operator failed or didn't answer doesn't count. Visitors are counted by the address Cloudflare reports in front of Render (`True-Client-IP`), not the first `X-Forwarded-For` entry, which anyone can fake. The oracle's `/whoami` shows the address you're counted as.
- Phone numbers stay off chain. The registry stores an HMAC of the number under a secret pepper, and linking a number needs a one-time code. The oracle only hands out that hash once the code checks out. With a real operator the code goes out by SMS to that number, so only someone holding the phone can read it, and nobody can use the oracle to look up which wallet a number belongs to. In the demo the code shows up in the app, so there this only shows the flow.
- Codes waiting to be typed last at most 10 minutes. By default they live in the oracle's memory, so a restart drops them and anyone in the middle of linking asks for a new code. That's fine for one oracle. With `CODE_STORE_URL` set to a Redis URL (`redis://` or `rediss://`, from Render Key Value, Upstash or your own server) they live in Redis instead, shared by every oracle that points at it and kept through restarts, and Redis expires them with the code. Each entry is the provider's id for the code under a keyed hash of the wallet and number, so the store holds no phone number, no wallet and no code. The key comes from `PHONE_PEPPER`, so oracles that share a store need the same pepper. The oracle never stores or logs a raw code: once the provider accepts one, it keeps an HMAC of it for the second confirm. With `CODE_STORE_URL`, the code limits live there too: one code per number every 30 seconds, 3 in 15 minutes and 5 per wallet an hour hold through restarts and count for every oracle on the store. The other limits, on checks per account and calls per visitor, still live in each oracle's memory and last a minute, so a restart only starts those over. Nothing on chain depends on any of this, and a linked number reconnects without a new transaction.
- Recovery is narrow. A recovery-mode rule can only add or remove signers, and only while the carrier vouches for the number.

One thing to know: with the policy installed, re-link a phone through the account's `execute` (the app already does this). A direct `registry.link` call would put the registry on the call stack while the policy reads it, and Soroban refuses that kind of re-entry.

## What it costs to run

- Payments inside the daily allowance cost nothing extra. The policy reads the registry and that's all.
- A fresh carrier check is one operator API call plus one `report` transaction that the oracle pays for. The transaction is cheap: the [SIM swap alarm](https://stellar.expert/explorer/testnet/tx/c3058c8626844db5bc49b029ca05a2e3eb6a8624347842bbd1f2340c0228be93) above cost 4,684 stroops (under 0.0005 XLM) on testnet.
- A swap notification costs one `report` per wallet linked to that number.
- Setting up a wallet costs more, because it creates storage that's paid for up front. For one new wallet on the live demo, the relay paid about 0.63 XLM: 0.07 to [deploy it](https://stellar.expert/explorer/testnet/tx/af52f76ab30cd55c1a4077e09df05f322676b5d1075e39aa8cd20fbb123cddee), 0.24 to [link the phone](https://stellar.expert/explorer/testnet/tx/806db126ea8063fbbff7c5e028677aaa05d48ac8768346ffa8191933933a4c08) and 0.32 to [turn Ringfence on](https://stellar.expert/explorer/testnet/tx/a13e983372a11a686c82cd4e3a4c65cd78014e3c807426ce2cc58cf2cd4ca162). The oracle's [first report](https://stellar.expert/explorer/testnet/tx/061844ab6393c3304662292c2377b3cfcfde4f3565b3bc44094ec33e2d81b6d2) for that wallet cost 0.16 XLM, against 4,684 stroops for later ones. Its [first payment](https://stellar.expert/explorer/testnet/tx/e42a526b7907800bb37fdbebad73b1421cabfc4c6f5425acf0d170366405d1f1) cost 0.02 XLM because it opened the spending counter for XLM, and the [next one](https://stellar.expert/explorer/testnet/tx/f668e2be486db031b52220c5f55d9b6f9754b8b11f0cc78ab664f1655ee4d1f9) cost 0.0017.
- The operator call is the real cost. Operators charge for SIM Swap lookups, prices depend on the operator and the country, and MTN Nigeria wants banks to pay telcos for these checks ([Techpoint Africa](https://techpoint.africa/insight/sim-swap-fraud-mtn-wants-payments/)). That's why checks only run before large actions and the oracle caps them at 5 per account a minute. Link codes are texts the operator charges for too, which is why they're capped per number and per wallet. In a real product the wallet provider would pay per check, the way banks do.

## Error codes

| Code | Meaning |
| --- | --- |
| 3900 | Ringfence isn't installed on this rule |
| 3901 | Already installed |
| 3902 | Invalid parameters |
| 3903 | No signer of the rule signed |
| 3904 | No carrier check on record |
| 3905 | Carrier check stamped in the future |
| 3906 | Carrier check too old |
| 3907 | SIM swapped inside the cooldown |
| 3908 | Device swapped inside the cooldown |
| 3909 | Operator didn't vouch for enough SIM history |
| 3910 | Negative amount |
| 3911 | Recovery rule tried something other than changing signers |
| 3920 | Registry: account has no linked phone |
| 3921 | Registry: report stamped in the future |
| 3922 | Registry: report older than the stored one |

The oracle answers linking calls with these codes, and the app turns each one into a plain message:

| Code | Status | Meaning |
| --- | --- | --- |
| `BAD_CODE` | 400 | Wrong code, or not 4 to 10 letters or digits. The code still works |
| `CODE_EXPIRED` | 400 | No code is waiting, or it expired or was already used |
| `CODE_USED_UP` | 400 | Too many wrong tries for this code |
| `TOO_MANY_CODES` | 429 | Too many codes for this number or wallet, or the operator's own limit |
| `NUMBER_REFUSED` | 422 | The operator, or Twilio, won't text this number. The message says why |
| `NUMBER_UNKNOWN` | 422 | The operator doesn't know this number |
| `OPERATOR_BUSY` | 503 | The operator is limiting how often the oracle calls |
| `CARRIER_UNAVAILABLE` | 502 | The operator failed or didn't answer |
| `CODE_STORE_UNAVAILABLE` | 503 | The oracle can't reach the Redis that keeps waiting codes and their limits. Nothing was counted, and the code still works |
| `SLOW_DOWN` | 429 | Too many requests from one visitor |

## Project layout

```
contracts/
  ringfence-core/     decision rules, no dependencies, unit-tested
  shared/             types and client interface shared by both contracts
  carrier-registry/   Soroban contract: phone links and carrier reports
  ringfence-policy/   Soroban contract: OpenZeppelin smart-account policy
oracle/               TypeScript service: CAMARA client, mock operator, tripwire, chain writes
app/                  Vite + React wallet
scripts/              deploy, env and dev helpers
```

## What I'd do next

- More than one independent oracle, where any of them can raise an alarm
- The check and visitor limits in the shared store too, as the code limits already are
- Phone recovery in the app (the contract side is done)
- One daily allowance across all tokens, priced with an on-chain price feed
- CAMARA Number Verification instead of one-time codes
- Time-locked large payments the owner can cancel, as an option instead of a hard block
- A mainnet pilot with an operator or an aggregator

## License

MIT © 2026 Adekunle Bamidele
