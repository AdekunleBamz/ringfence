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
| Mobile operator | Mocked by default. It's a local server that implements CAMARA SIM Swap v1, Device Swap v1 and One Time Password SMS v1, swap notifications included. Set `CARRIER_MODE=camara` to call a real provider. I've run that mode against Telefónica Open Gateway's sandbox (see [Using a real operator](#using-a-real-operator)) |
| Link codes by SMS | The oracle has the operator text the code through CAMARA One Time Password SMS v1. The bundled operator implements that API, and in the demo its text shows up in the app instead of on your phone. Telefónica's sandbox doesn't offer this API yet (it answers 404), so this part hasn't run against a real operator |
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
CAMARA_HEADERS='{"Authorization":"Bearer <token>"}'
CAMARA_OTP_PATH=/one-time-password-sms/v1   # the default: the operator texts the link codes
CAMARA_DEVICE_SWAP_PATH=off   # if your operator has no Device Swap API
```

The same operator texts the link codes through its One Time Password SMS API. The operator makes each code and checks it. The oracle passes along what the user typed, and once the operator accepts it, keeps a hash of it until the second confirm of the two-step link. Codes are 4 to 10 letters or digits, since operators pick the format, and the oracle turns away anything else before it reaches the operator.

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

Providers handle auth differently (API keys, OAuth client credentials, CIBA). You can put a ready token in `CAMARA_HEADERS`, or add an auth step in [`oracle/src/carrier.ts`](oracle/src/carrier.ts). For the tripwire, point the operator's SIM swap notifications at `POST /webhooks/camara` with `WEBHOOK_TOKEN` as the bearer token.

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
- Every route that costs the oracle money is rate-limited: fresh carrier checks per account, and link codes and demo swaps per visitor. Visitors are counted by the address Cloudflare reports in front of Render (`True-Client-IP`), not the first `X-Forwarded-For` entry, which anyone can fake. The oracle's `/whoami` shows the address you're counted as.
- Phone numbers stay off chain. The registry stores an HMAC of the number under a secret pepper, and linking a number needs a one-time code. The oracle only hands out that hash once the code checks out. With a real operator the code goes out by SMS to that number, so only someone holding the phone can read it, and nobody can use the oracle to look up which wallet a number belongs to. In the demo the code shows up in the app, so there this only shows the flow.
- Recovery is narrow. A recovery-mode rule can only add or remove signers, and only while the carrier vouches for the number.

One thing to know: with the policy installed, re-link a phone through the account's `execute` (the app already does this). A direct `registry.link` call would put the registry on the call stack while the policy reads it, and Soroban refuses that kind of re-entry.

## What it costs to run

- Payments inside the daily allowance cost nothing extra. The policy reads the registry and that's all.
- A fresh carrier check is one operator API call plus one `report` transaction that the oracle pays for. The transaction is cheap: the [SIM swap alarm](https://stellar.expert/explorer/testnet/tx/c3058c8626844db5bc49b029ca05a2e3eb6a8624347842bbd1f2340c0228be93) above cost 4,684 stroops (under 0.0005 XLM) on testnet.
- A swap notification costs one `report` per wallet linked to that number.
- Setting up a wallet costs more, because it creates storage that's paid for up front. For one new wallet on the live demo, the relay paid about 0.63 XLM: 0.07 to [deploy it](https://stellar.expert/explorer/testnet/tx/af52f76ab30cd55c1a4077e09df05f322676b5d1075e39aa8cd20fbb123cddee), 0.24 to [link the phone](https://stellar.expert/explorer/testnet/tx/806db126ea8063fbbff7c5e028677aaa05d48ac8768346ffa8191933933a4c08) and 0.32 to [turn Ringfence on](https://stellar.expert/explorer/testnet/tx/a13e983372a11a686c82cd4e3a4c65cd78014e3c807426ce2cc58cf2cd4ca162). The oracle's [first report](https://stellar.expert/explorer/testnet/tx/061844ab6393c3304662292c2377b3cfcfde4f3565b3bc44094ec33e2d81b6d2) for that wallet cost 0.16 XLM, against 4,684 stroops for later ones. Its [first payment](https://stellar.expert/explorer/testnet/tx/e42a526b7907800bb37fdbebad73b1421cabfc4c6f5425acf0d170366405d1f1) cost 0.02 XLM because it opened the spending counter for XLM, and the [next one](https://stellar.expert/explorer/testnet/tx/f668e2be486db031b52220c5f55d9b6f9754b8b11f0cc78ab664f1655ee4d1f9) cost 0.0017.
- The operator call is the real cost. Operators charge for SIM Swap lookups, prices depend on the operator and the country, and MTN Nigeria wants banks to pay telcos for these checks ([Techpoint Africa](https://techpoint.africa/insight/sim-swap-fraud-mtn-wants-payments/)). That's why checks only run before large actions and the oracle caps them at 5 per account a minute. In a real product the wallet provider would pay per check, the way banks do.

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
- Phone recovery in the app (the contract side is done)
- One daily allowance across all tokens, priced with an on-chain price feed
- CAMARA Number Verification instead of one-time codes
- Time-locked large payments the owner can cancel, as an option instead of a hard block
- A mainnet pilot with an operator or an aggregator

## License

MIT © 2026 Adekunle Bamidele
