# Ringfence

**A Stellar smart wallet that asks the mobile network before money moves.**

If someone takes over your phone number, Ringfence locks your wallet before they can use it. It connects the SIM-swap checks that banks already get from mobile operators to a Soroban policy on an OpenZeppelin smart account.

Built for Stellar Hacks: Full Orbit (December 2026). Testnet only, unaudited.

---

## The problem

In a SIM swap, a thief gets your mobile operator to move your number onto a SIM card they hold. From then on, every SMS code meant for you goes to them. They use those codes to reset the accounts that trust your number: your email, your exchange account, and the cloud account that syncs your passkeys. Once they have those, a "seedless" wallet is theirs too.

Banks fight this by asking the operator, just before a payment, whether the SIM changed recently. Operators answer through standard network APIs ([CAMARA](https://camaraproject.org) SIM Swap and Device Swap, sold through GSMA Open Gateway). Crypto wallets don't ask. Ringfence makes the wallet ask, and makes the answer binding on chain.

## What it does

| You do | Ringfence |
| --- | --- |
| Pay within your daily allowance (default 20 XLM) | Lets it through, no check needed |
| Pay more, approve a spender, or change the account's signers or rules | Requires a fresh carrier check (under 10 minutes old) showing no SIM swap in 72 h and no device swap in 24 h. Otherwise the contract refuses |
| Your operator reports a SIM or device swap | The oracle writes the alarm on chain within seconds. Every outgoing action is refused until the cooldown ends. Receiving still works |
| Move the wallet to a new phone number | Only while the old number is clear, so a thief can't link their own number to get around the alarm |

The checks are not run by an app or a server you have to trust to say no. They are enforced by the smart account itself: a transaction the policy refuses never makes it onto the ledger.

## Screenshots

These were rendered from the app's code with a stand-in wallet and oracle, so the addresses and transaction hashes in them are placeholders. Running the app against testnet (see [How to run](#how-to-run)) shows the same screens with live values.

**After a SIM swap.** The operator reports a new SIM, the wallet locks, and the contract refuses a 5 XLM payment (error #3907).

![Ringfence after a simulated SIM swap: the status card is locked and a payment is refused](docs/screenshots/06-locked.png)

**Setting up**

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/01-create-wallet.png" alt="Step 1: create a passkey wallet"></td>
    <td width="50%"><img src="docs/screenshots/03-enter-code.png" alt="Step 2: link a phone number with a one-time code"></td>
  </tr>
  <tr>
    <td align="center">1. Create a passkey wallet</td>
    <td align="center">2. Link a phone number</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/04-turn-on.png" alt="Step 3: turn on Ringfence"></td>
    <td><img src="docs/screenshots/05-ready.png" alt="Step 4: send money, with every step in the activity log"></td>
  </tr>
  <tr>
    <td align="center">3. Turn on Ringfence</td>
    <td align="center">4. Send money</td>
  </tr>
</table>

**On a phone:** before setup, clear, and locked after a SIM swap.

![Ringfence on a phone: before setup, clear, and locked](docs/screenshots/07-phone.png)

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

1. **Wallet.** A passkey smart account made with [Smart Account Kit](https://github.com/stellar/smart-account-kit) (OpenZeppelin `stellar-accounts` v0.8).
2. **Link a phone.** The owner proves they hold the number with a one-time code and signs `registry.link`. Only a keyed hash of the number goes on chain.
3. **Turn it on.** The Ringfence policy is attached to the wallet's passkey rule. From then on the account calls `enforce` on every action it authorizes.
4. **Ask the network.** Before a large action, the oracle asks the operator for the latest SIM and device change dates and writes the answer to the carrier registry.
5. **Tripwire.** Operators push swap notifications. The oracle records the alarm right away, and the policy refuses everything outgoing until the cooldown ends.

The decision rules live in [`contracts/ringfence-core`](contracts/ringfence-core/src/lib.rs). It has no dependencies, so the logic that decides whether money moves fits on one screen and is tested on its own.

## Who it's for

- **Phone-first wallets and on/off-ramps** in markets where the phone number already is the customer's identity, across Africa, Latin America and South and Southeast Asia, where SIM-swap fraud is common.
- **Any wallet that offers phone-number recovery.** SMS recovery is the easiest recovery for normal users, and SIM swap is its weak point. Ringfence covers that weak point.

## What's real and what's mocked

| Part | Status |
| --- | --- |
| Ringfence policy contract | Real, deployed on testnet |
| Carrier registry contract | Real, deployed on testnet |
| Oracle: checks, tripwire, on-chain reports | Real |
| Passkey wallet | Real (Smart Account Kit 0.11, OpenZeppelin smart account v0.8) |
| Transaction fees | Paid by a testnet-only fee-payer account the deploy script creates. Stellar's public testnet relayer only serves its own demo site |
| Mobile operator | **Mocked by default.** A local server that implements CAMARA SIM Swap v1 and Device Swap v1, including swap notifications. Set `CARRIER_MODE=camara` to call a real provider |
| SMS delivery of link codes | **Not built.** In demo mode the code appears in the app |
| Phone-recovery rule | Contract supports it (`Mode::Recovery`). Not wired into the app yet |
| Several independent oracles | Not built. One trusted oracle key for now |

## Testnet deployment

Deployed to Stellar testnet on 18 December 2026.

| Part | Address |
| --- | --- |
| Carrier registry | [`CD7SZFBFM4XVOGIDK6YLBDSBJ6U7JLYW7CQZOGU7JUZ4Q7S4IEGLPH46`](https://stellar.expert/explorer/testnet/contract/CD7SZFBFM4XVOGIDK6YLBDSBJ6U7JLYW7CQZOGU7JUZ4Q7S4IEGLPH46) |
| Ringfence policy | [`CBR5GP2TNVBTTLD2M4TJNQH4DCIOHIXZNMFCJFKPNK3FUBTWCOKS7MVT`](https://stellar.expert/explorer/testnet/contract/CBR5GP2TNVBTTLD2M4TJNQH4DCIOHIXZNMFCJFKPNK3FUBTWCOKS7MVT) |
| Oracle account (the only key the registry accepts reports from) | [`GBQHCZVKMB6GZT5PCKABFKUU5NEAIAGFMGFC7VAKP6LN62O4SXDZZ4A4`](https://stellar.expert/explorer/testnet/account/GBQHCZVKMB6GZT5PCKABFKUU5NEAIAGFMGFC7VAKP6LN62O4SXDZZ4A4) |

<!-- Example transactions: fill in after the first live demo run, then remove this comment.

- Phone linked: `...`
- Carrier check recorded: `...`
- SIM swap alarm recorded: `...`
- Payment allowed under the policy: `...`
-->

A refused payment never reaches the ledger. Transaction simulation fails with `Error(Contract, #3907)`, and the app's activity log shows it.

## How to run

You need Node.js 22.12 or later, Rust with the `wasm32v1-none` target (`rustup target add wasm32v1-none`), the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) (v23 or later), and a browser with passkeys (Chrome, Safari or Edge).

```bash
git clone https://github.com/AdekunleBamz/ringfence && cd ringfence
npm install
npm run deploy:testnet   # builds and deploys both contracts, sets up a testnet fee payer, writes oracle/.env and app/.env
npm run dev              # oracle on :8787 (mock operator on :8788), app on http://localhost:5173
```

Then open http://localhost:5173 (not 127.0.0.1: passkeys don't work on IP addresses) and:

1. Create a wallet. Your browser asks for a passkey, and the wallet is funded with testnet XLM.
2. Link any number in international format, e.g. `+2348031234567`. In demo mode the code fills itself in.
3. Turn on Ringfence.
4. Send 5 XLM: it goes through. Send 50 XLM: the app runs a carrier check first, then it goes through.
5. Click **Swap my SIM**, then send 5 XLM again. The contract refuses it with error #3907.

**Already deployed before December 19?** Run `npm run setup:fee-payer` once, then restart `npm run dev`. It creates the testnet account that pays the app's fees.

**Passkeys on Linux.** Linux has no built-in passkey store, so use Chrome and save the passkey in Google Password Manager, on your phone (scan the QR code) or on a USB security key. For a quick test without any of those, open Chrome DevTools, go to More tools, then WebAuthn, enable the virtual authenticator environment, and add an authenticator with transport `internal`, resident keys and user verification. Keep DevTools open for the whole run, because that passkey disappears when it closes.

Alarms can't be cleared; that is the point. To run the demo again, use **start over** to make a new wallet.

### Tests

```bash
npm test   # contract tests (cargo), oracle tests, app tests
```

### Using a real operator

Any CAMARA SIM Swap v1 provider works: an operator's GSMA Open Gateway API, an aggregator, or a provider sandbox.

```bash
# oracle/.env
CARRIER_MODE=camara
CAMARA_BASE_URL=https://your-provider.example.com/camara
CAMARA_HEADERS='{"Authorization":"Bearer <token>"}'
CAMARA_DEVICE_SWAP_PATH=off   # if your operator has no Device Swap API
```

Providers authenticate in different ways (API keys, OAuth client credentials, CIBA). Put a ready token in `CAMARA_HEADERS`, or add an auth step in [`oracle/src/carrier.ts`](oracle/src/carrier.ts). For the tripwire, subscribe the operator's SIM-swap notifications to `POST /webhooks/camara` with `WEBHOOK_TOKEN` as the bearer token.

## Security model

- **The oracle can't move money.** It isn't a signer. The worst a compromised oracle can do is raise a false alarm (the wallet locks) or hide a real one (the wallet behaves as it would without Ringfence).
- **Fails closed.** No status, an old status, or an operator that won't vouch for enough SIM history all block large actions.
- **Alarms only move forward.** A later "no swap" report can't erase a swap the registry already recorded.
- **The policy does its own signer check.** In OpenZeppelin smart accounts, once a rule has a policy, the policy decides which signers are needed ([stellar-contracts#975](https://github.com/OpenZeppelin/stellar-contracts/issues/975)). Ringfence never authorizes anything without at least one signature from the rule.
- **Can't be dodged through `execute`.** Calls made through the account's `execute` are judged by what they call, and allowances are counted per token per UTC day, so splitting a payment doesn't help.
- **Phone numbers stay off chain.** The registry stores an HMAC of the number under a secret pepper, and linking a number requires a one-time code.
- **Recovery is narrow.** A recovery-mode rule can only add or remove signers, and only while the carrier vouches for the number.

Note: with the policy installed, re-link a phone through the account's `execute` (the app does this). A direct `registry.link` call would put the registry on the call stack when the policy reads it, and Soroban refuses that re-entry.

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

## Roadmap

- Phone recovery in the app (the contract side is done)
- Several independent oracles, with any one able to raise an alarm
- CAMARA Number Verification instead of one-time codes
- Time-locked large payments that the owner can cancel, as an option instead of a hard block
- A pilot with an operator or aggregator on mainnet

## License

MIT © 2026 Adekunle Bamidele
