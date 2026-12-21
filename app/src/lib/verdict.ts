/**
 * What the app shows about the carrier status. A preview only: the contract
 * makes the real decision (contracts/ringfence-core). Kept free of SDK imports
 * so it can be unit-tested with plain Node.
 */

export type CarrierStatus = {
  simSwapAt: number;
  simWindowSecs: number;
  deviceSwapAt: number;
  checkedAt: number;
};

export type GuardSettings = {
  dailyAllowanceXlm: number;
  simCooldownHours: number;
  deviceCooldownHours: number;
  maxStatusAgeMinutes: number;
};

/** The rules the app installs. Shown to the user before they turn Ringfence on. */
export const DEFAULT_GUARD: GuardSettings = {
  dailyAllowanceXlm: 20,
  simCooldownHours: 72,
  deviceCooldownHours: 24,
  maxStatusAgeMinutes: 10,
};

export type Verdict =
  | { state: 'none'; title: string; detail: string }
  | { state: 'clear'; title: string; detail: string }
  | { state: 'stale'; title: string; detail: string }
  | { state: 'cannot-vouch'; title: string; detail: string }
  | { state: 'locked'; title: string; detail: string; until: number; cause: 'sim' | 'device' };

export function verdict(now: number, status: CarrierStatus | null, s: GuardSettings): Verdict {
  if (!status) {
    return { state: 'none', title: 'No carrier check yet', detail: 'Link a phone to start.' };
  }
  const simUntil = status.simSwapAt + s.simCooldownHours * 3600;
  if (status.simSwapAt > 0 && now < simUntil) {
    return {
      state: 'locked',
      cause: 'sim',
      until: simUntil,
      title: 'Locked: SIM swapped',
      detail: 'The network reported a new SIM on this number. Payments and account changes stay locked until the cooldown ends.',
    };
  }
  const deviceUntil = status.deviceSwapAt + s.deviceCooldownHours * 3600;
  if (s.deviceCooldownHours > 0 && status.deviceSwapAt > 0 && now < deviceUntil) {
    return {
      state: 'locked',
      cause: 'device',
      until: deviceUntil,
      title: 'Locked: new device',
      detail: 'The network saw this SIM move to a different phone. Payments and account changes stay locked until the cooldown ends.',
    };
  }
  if (status.simSwapAt === 0 && status.simWindowSecs < s.simCooldownHours * 3600) {
    return {
      state: 'cannot-vouch',
      title: "Carrier can't vouch",
      detail: "The operator didn't confirm enough SIM history, so only payments within the daily allowance go through.",
    };
  }
  if (now - status.checkedAt > s.maxStatusAgeMinutes * 60) {
    return {
      state: 'stale',
      title: 'Clear, check is old',
      detail: 'Small payments go through. Larger ones run a fresh carrier check first.',
    };
  }
  // A swap older than its cooldown is still a swap the carrier reported, so don't say there was none.
  const detail =
    status.simSwapAt > 0 || status.deviceSwapAt > 0
      ? 'No swap inside the cooldowns. Everything goes through.'
      : 'No SIM or device swap reported. Everything goes through.';
  return { state: 'clear', title: 'Clear', detail };
}

/** "5 days", "3 hours", "20 minutes", rounded, for sentences about when something happened. */
function span(secs: number): string {
  const [n, unit] =
    secs >= 2 * 86_400
      ? [Math.round(secs / 86_400), 'day']
      : secs >= 2 * 3600
        ? [Math.round(secs / 3600), 'hour']
        : [Math.max(1, Math.round(secs / 60)), 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/**
 * One line about a carrier check for the activity log. It goes by the same
 * cooldowns as the status card, so a swap from days ago doesn't read as a
 * recent one.
 */
export function describeCheck(now: number, status: CarrierStatus, s: GuardSettings): string {
  const v = verdict(now, status, s);
  if (v.state === 'locked') {
    const [what, at, hours] =
      v.cause === 'sim'
        ? ['reported a SIM swap', status.simSwapAt, s.simCooldownHours]
        : ['saw this SIM in a new device', status.deviceSwapAt, s.deviceCooldownHours];
    return `The carrier ${what} ${span(now - at)} ago, so large moves stay locked for ${hours} hours after it.`;
  }
  if (v.state === 'cannot-vouch') {
    return "The carrier didn't vouch for the SIM's history, so only payments within the daily allowance go through.";
  }
  const sim = status.simSwapAt > 0 ? `SIM swap was ${span(now - status.simSwapAt)} ago` : null;
  const device = status.deviceSwapAt > 0 ? `new device was ${span(now - status.deviceSwapAt)} ago` : null;
  if (sim && device) return `The last ${sim} and the last ${device}, both past their cooldowns, so nothing is held.`;
  if (sim) return `The last ${sim}, past the ${s.simCooldownHours}-hour cooldown, so nothing is held.`;
  if (device) return `The last ${device}, past the ${s.deviceCooldownHours}-hour cooldown, so nothing is held.`;
  return 'No SIM or device swap reported.';
}

/** Contract error codes (RingfenceError and RegistryError) in words the user can act on. */
const ERRORS: Record<number, [string, string]> = {
  3900: ['Ringfence is off for this rule', 'Turn Ringfence on first.'],
  3901: ['Ringfence is already on', 'Nothing to do.'],
  3902: ['Invalid settings', 'Cooldowns and the status age must be above zero.'],
  3903: ['Not signed', 'A signer of this account has to approve the action.'],
  3904: ['No carrier check yet', 'Link a phone and run a carrier check first.'],
  3905: ['Carrier check from the future', "The oracle's clock is off. Run the check again."],
  3906: ['Carrier check too old', 'Run a fresh carrier check, then try again.'],
  3907: ['Blocked: SIM swapped recently', 'The network reported a new SIM on this number, so the contract refused.'],
  3908: ['Blocked: new device on this number', 'The network saw this SIM in a different phone, so the contract refused.'],
  3909: ["Blocked: carrier can't vouch", "The operator didn't confirm enough SIM history for a payment this size."],
  3910: ['Invalid amount', 'Amounts must be positive.'],
  3911: ['Recovery key can only change signers', 'Use your passkey for payments.'],
  3920: ['Phone not linked', 'Link a phone before the oracle can report on it.'],
  3921: ['Carrier check from the future', "The oracle's clock is off."],
  3922: ['Out-of-order check', 'A newer carrier check is already on chain.'],
};

export type Explained = { code: number | null; title: string; detail: string };

function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'contractCode' in err && typeof err.contractCode === 'number') {
    return `#${err.contractCode}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Pull a contract error code out of whatever the SDK threw or returned. */
export function explainError(err: unknown): Explained {
  const raw = errorText(err);
  const match = /Error\(Contract, #(\d+)\)|#(\d{4})\b/.exec(raw);
  const code = match ? Number(match[1] ?? match[2]) : null;
  const known = code !== null ? ERRORS[code] : undefined;
  if (known) return { code, title: known[0], detail: known[1] };

  const name = err && typeof err === 'object' && 'name' in err ? String(err.name) : '';
  // The oracle's errors carry a stable code, like CODE_EXPIRED.
  const label = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '';
  for (const [test, title, detail] of PLAIN) {
    if (test.test(name) || test.test(raw) || (label && test.test(label))) {
      return { code: null, title, detail: detail ?? raw.slice(0, 240) };
    }
  }
  return { code, title: 'Something went wrong', detail: raw.slice(0, 240) };
}

/**
 * Why the wallet refused a payment. The policy runs inside the wallet's
 * __check_auth, and Soroban turns any failure there into a generic
 * Error(Auth, InvalidAction). The policy's own code (#39xx) only shows up in the
 * simulation's diagnostic events, which the wallet kit doesn't pass on. So for
 * that generic error, name the reason the carrier status gives: the contract
 * applies the same rules to the same on-chain status.
 */
export function explainRefusal(
  err: unknown,
  now: number,
  status: CarrierStatus | null,
  s: GuardSettings,
  xlm: number,
): Explained {
  const direct = explainError(err);
  if ((direct.code !== null && ERRORS[direct.code]) || !/Error\(Auth, InvalidAction\)/.test(errorText(err))) {
    return direct;
  }
  const v = verdict(now, status, s);
  const code =
    v.state === 'locked'
      ? v.cause === 'sim'
        ? 3907
        : 3908
      : v.state === 'none'
        ? 3904
        : v.state === 'cannot-vouch' && xlm > s.dailyAllowanceXlm
          ? 3909
          : null;
  if (code !== null) {
    const [title, detail] = ERRORS[code];
    return { code, title, detail };
  }
  return {
    code: null,
    title: "Refused by the wallet's rules",
    detail: "The wallet's auth check failed (Error(Auth, InvalidAction)). Run a carrier check, then try again.",
  };
}

/**
 * Errors that come from the oracle, the browser or the wallet kit rather than
 * the contracts. A null detail shows the error's own message, for errors that
 * say how long to wait.
 */
const PLAIN: Array<[RegExp, string, string | null]> = [
  // Fee relay answers come first: the kit wraps them, e.g. in "Wallet deployment failed: …".
  [
    /RELAY_OFF|no fee payer/i,
    "Fees can't be paid yet",
    'The oracle has no account to pay transaction fees. Run npm run setup:fee-payer, then restart npm run dev.',
  ],
  [
    /RATE_LIMITED|Too many transactions/i,
    'Too many transactions',
    'The demo limits how fast each visitor can send. Wait a minute and try again.',
  ],
  // Link codes. Operators choose how long a code is and how long it lasts.
  [/^BAD_CODE$|That code is wrong|A code is 4 to 10/, 'Wrong code', 'Check the code in the text and try again.'],
  [/^CODE_EXPIRED$/, 'Code expired', 'Codes only last a few minutes. Ask for a new one.'],
  [/^CODE_USED_UP$/, 'Too many wrong tries', 'That code no longer works. Ask for a new one.'],
  [/^TOO_MANY_CODES$/, 'Too many codes', null],
  // The oracle says why (a mistyped number, a blocked one, a trial account), so its words are shown.
  [/^NUMBER_REFUSED$/, "This number can't get a code", null],
  [
    /^NUMBER_UNKNOWN$/,
    "The operator doesn't know this number",
    'Check the number and its country code. Ringfence can only check numbers on an operator it talks to.',
  ],
  [/^OPERATOR_BUSY$/, 'Operator busy', 'The mobile operator asked the oracle to slow down. Try again in a minute.'],
  [/^CARRIER_UNAVAILABLE$/, "The operator didn't answer", 'Nothing changed. Try again in a minute.'],
  [/^CODE_STORE_UNAVAILABLE$/, 'Codes are paused', "The oracle can't reach the place it keeps codes. Your code still works: try it again in a minute."],
  [
    /SLOW_DOWN|Too many requests to the oracle/i,
    'Too many requests',
    'The oracle limits how often each visitor can ask for codes, checks and demo swaps. Wait a minute and try again.',
  ],
  [
    /NotAllowedError|timed out or was not allowed|not allowed by the user agent/i,
    'Passkey prompt closed or timed out',
    'Nothing was sent. Try again. On Linux, use Chrome and save the passkey in Google Password Manager, on your phone (QR code) or on a security key.',
  ],
  [
    /WalletNotConnected|Wallet not connected|must be connected/i,
    'Wallet not connected',
    'Tap reconnect in step 1 and use your passkey, then try again.',
  ],
  [/Wallet deployment failed/i, 'Wallet deployment failed', 'The wallet was not created on testnet. Try again in a minute.'],
  [
    /ORACLE_OFFLINE|reach the oracle/i,
    'Oracle offline',
    "The live demo's oracle sleeps when idle, so wait a minute and try again. Running it yourself? Start it with npm run dev.",
  ],
];
