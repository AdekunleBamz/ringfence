import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { StatusCard } from './components/StatusCard.tsx';
import { Step } from './components/Step.tsx';
import { Timeline, type Entry } from './components/Timeline.tsx';
import { config, missingConfig, usesOracleRelay } from './config.ts';
import { randomTestNumber, saveTestNumber, savedTestNumber } from './lib/demo.ts';
import { saveLinkedPhone, savedLinkedPhone } from './lib/linked-phone.ts';
import { nowSecs, short } from './lib/format.ts';
import { oracle, OracleError, type Health, type StatusView } from './lib/oracle.ts';
import { guardParams, linkArgs, transferArgs, xlmToStroops } from './lib/scval.ts';
import {
  DEFAULT_GUARD,
  describeCheck,
  explainError,
  explainRefusal,
  verdict,
  type CarrierStatus,
} from './lib/verdict.ts';
import * as wallet from './lib/wallet.ts';

const protectedKey = (account: string) => `ringfence.protected.${account}`;
const logKey = (account: string) => `ringfence.log.${account}`;
const POLL_MS = 5_000;

function loadLog(account: string): Entry[] {
  try {
    return JSON.parse(localStorage.getItem(logKey(account)) ?? '[]') as Entry[];
  } catch {
    return [];
  }
}

/** The activity log's line for a carrier check, by the same cooldowns as the status card. */
const describe = (s: CarrierStatus) => describeCheck(nowSecs(), s, DEFAULT_GUARD);

export function App() {
  const [account, setAccount] = useState<string | null>(() => wallet.savedAccount());
  /** Whether this page holds a live connection to the saved wallet. */
  const [session, setSession] = useState<'checking' | 'connected' | 'expired'>('checking');
  const [health, setHealth] = useState<Health | null>(null);
  // 'checking' until the first answer; 'slow' while a sleeping server wakes up.
  const [oracleState, setOracleState] = useState<'checking' | 'slow' | 'down' | 'up'>('checking');
  const [view, setView] = useState<StatusView | null>(null);
  const [isProtected, setProtected] = useState(false);
  const [log, setLog] = useState<Entry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(nowSecs);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [pending, setPending] = useState<{ devCode?: string } | null>(null);
  const [code, setCode] = useState('');
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('5');

  useEffect(() => {
    const t = setInterval(() => setNow(nowSecs()), 1_000);
    return () => clearInterval(t);
  }, []);

  // The live demo's oracle sleeps when idle and can take a minute to answer, so keep
  // asking until it does instead of calling it offline after the first try.
  useEffect(() => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const slow = setTimeout(() => setOracleState((s) => (s === 'checking' ? 'slow' : s)), 4_000);
    const check = () => {
      oracle.health().then(
        (h) => {
          if (stopped) return;
          setHealth(h);
          setOracleState('up');
        },
        () => {
          if (stopped) return;
          setHealth(null);
          setOracleState('down');
          retry = setTimeout(check, 10_000);
        },
      );
    };
    check();
    return () => {
      stopped = true;
      clearTimeout(slow);
      clearTimeout(retry);
    };
  }, []);

  useEffect(() => {
    if (!wallet.savedAccount()) return;
    wallet.restore().then(
      (id) => {
        if (!id) return setSession('expired');
        setAccount(id);
        setSession('connected');
      },
      () => setSession('expired'),
    );
  }, []);

  const refresh = useCallback(async () => {
    if (!account) return;
    try {
      setView(await oracle.status(account));
    } catch {
      // Oracle offline: keep the last view.
    }
  }, [account]);

  useEffect(() => {
    if (!account) {
      setView(null);
      setLog([]);
      setProtected(false);
      return;
    }
    setLog(loadLog(account));
    setProtected(localStorage.getItem(protectedKey(account)) === '1');
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [account, refresh]);

  /** Add to the activity log. Pass `forAccount` for a wallet that isn't the current one yet. */
  const add = useCallback(
    (entry: Omit<Entry, 'id' | 'at'>, forAccount?: string) => {
      const key = forAccount ?? account;
      const item = { ...entry, id: crypto.randomUUID(), at: nowSecs() };
      if (forAccount && forAccount !== account) {
        const next = [item, ...loadLog(forAccount)].slice(0, 50);
        localStorage.setItem(logKey(forAccount), JSON.stringify(next));
        return;
      }
      setLog((prev) => {
        const next = [item, ...prev].slice(0, 50);
        if (key) localStorage.setItem(logKey(key), JSON.stringify(next));
        return next;
      });
    },
    [account],
  );

  async function run(label: string, task: () => Promise<void>) {
    setBusy(label);
    try {
      await task();
    } catch (err) {
      const why = explainError(err);
      add({ tone: why.code ? 'blocked' : 'info', title: why.title, detail: why.detail });
    } finally {
      setBusy(null);
      if (wallet.savedAccount()) setSession(wallet.isConnected() ? 'connected' : 'expired');
      void refresh();
    }
  }

  const v = useMemo(() => verdict(now, view?.status ?? null, DEFAULT_GUARD), [now, view]);
  const linked = Boolean(view?.linked);
  const isMock = health?.mode === 'mock';
  // The masked number this browser linked. The oracle doesn't hand it to anyone who asks.
  const [linkedPhone, setLinkedPhone] = useState<string | null>(null);
  useEffect(() => {
    setLinkedPhone(account ? savedLinkedPhone(account) : null);
  }, [account]);

  // Demo mode: each wallet gets a made-up number of its own, so one tester's SIM
  // swap can't lock anyone else's wallet. A wallet that already linked one gets
  // the same number back, ready to reconnect if the oracle forgot it.
  useEffect(() => {
    if (!account || !isMock) return;
    setPhone((current) => current || savedTestNumber(account) || randomTestNumber());
  }, [account, isMock]);

  const createWallet = (e: FormEvent) => {
    e.preventDefault();
    void run('Creating your passkey wallet…', async () => {
      const created = await wallet.createWallet(name.trim() || 'Ringfence user');
      const id = created.contractId;
      add({ tone: 'ok', title: created.funded ? 'Passkey wallet created and funded' : 'Passkey wallet created', detail: short(id, 6) }, id);
      if (!created.funded) {
        add({ tone: 'info', title: "Testnet funding didn't go through", detail: `${created.fundError ?? ''} Use "add testnet XLM" to try again.`.trim() }, id);
      }
      setAccount(id);
      setSession('connected');
    });
  };

  const sendCode = (e: FormEvent) => {
    e.preventDefault();
    if (!account) return;
    void run('Requesting a code…', async () => {
      const res = await oracle.startLink(account, phone);
      setPending(res);
      setCode(res.devCode ?? '');
    });
  };

  const startLinkAgain = () => {
    setPending(null);
    setCode('');
  };

  const confirmLink = (e: FormEvent) => {
    e.preventDefault();
    if (!account || !pending) return;
    void run('Linking your phone…', async () => {
      const verify = async () => {
        try {
          return await oracle.verifyLink(account, phone, code);
        } catch (err) {
          // This code can't work anymore, so go back to the number, ready to send a new one.
          if (err instanceof OracleError && (err.code === 'CODE_EXPIRED' || err.code === 'CODE_USED_UP')) startLinkAgain();
          throw err;
        }
      };
      // The oracle only hands over the number's keyed hash once the code is right.
      let res = await verify();
      if (res.linked) {
        add({
          tone: 'ok',
          title: 'Phone link restored',
          detail: 'This number was already linked on chain, so no new transaction was needed.',
        });
      } else {
        const linkTx = await wallet.execute(config.registryId, 'link', linkArgs(account, res.phoneHash));
        add({ tone: 'ok', title: 'Phone linked on chain', detail: 'Only a keyed hash of the number is stored.', txHash: linkTx });
        // Give the oracle's view of the chain a moment to catch up with the new link.
        for (let tries = 0; ; tries++) {
          res = await verify();
          if (res.linked || tries === 3) break;
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        if (!res.linked) {
          throw new Error("The oracle can't see the new link on chain yet. Wait a few seconds, then press Confirm and link again.");
        }
      }
      add({ tone: 'ok', title: 'Carrier check recorded', detail: describe(res.signals), txHash: res.txHash });
      saveLinkedPhone(account, res.phone);
      setLinkedPhone(res.phone);
      if (isMock) saveTestNumber(account, phone);
      setPending(null);
    });
  };

  const turnOn = () => {
    if (!account) return;
    void run('Turning on Ringfence…', async () => {
      const tx = await wallet.addPolicy(0, config.policyId, guardParams(config.registryId, DEFAULT_GUARD));
      localStorage.setItem(protectedKey(account), '1');
      setProtected(true);
      add({ tone: 'ok', title: 'Ringfence is on', detail: 'Your passkey rule now asks the network before big moves.', txHash: tx });
    });
  };

  const checkNow = () => {
    if (!account) return;
    void run('Asking the network…', async () => {
      const r = await oracle.check(account);
      add({ tone: 'ok', title: 'Carrier check recorded', detail: describe(r.signals), txHash: r.txHash });
    });
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    if (!account) return;
    const xlm = Number(amount);
    const recipient = to.trim() || health?.oracle || '';
    void run(`Sending ${xlm} XLM…`, async () => {
      if (!(xlm > 0)) throw new Error('Enter an amount above 0');
      if (!recipient) throw new Error('Enter a recipient address');
      if (xlm > DEFAULT_GUARD.dailyAllowanceXlm) {
        // Big payments need a fresh check: get one on chain first.
        const r = await oracle.check(account);
        add({ tone: 'info', title: 'Fresh carrier check for a large payment', detail: describe(r.signals), txHash: r.txHash });
      }
      try {
        const tx = await wallet.execute(config.nativeToken, 'transfer', transferArgs(account, recipient, xlmToStroops(xlm)));
        add({ tone: 'ok', title: `Sent ${xlm} XLM`, detail: `to ${short(recipient, 5)}`, txHash: tx });
      } catch (err) {
        const why = explainRefusal(err, Math.floor(Date.now() / 1000), view?.status ?? null, DEFAULT_GUARD, xlm);
        const lead = why.code ? `${xlm} XLM not sent (error #${why.code}).` : `${xlm} XLM not sent.`;
        add({
          tone: why.code ? 'blocked' : 'info',
          title: why.title,
          detail: /^Nothing was sent/.test(why.detail) ? why.detail : `${lead} ${why.detail}`,
          txHash: err instanceof wallet.TxFailed ? err.hash : undefined,
        });
      }
    });
  };

  const simulateSwap = (kind: 'sim' | 'device') => {
    if (!account) return;
    void run(kind === 'sim' ? 'Swapping the SIM…' : 'Moving the SIM to a new phone…', async () => {
      const res = await oracle.demoSwap(account, kind);
      const report = res.webhook?.body.reports?.[0];
      add({
        tone: 'alarm',
        title: kind === 'sim' ? 'Network reported a SIM swap' : 'Network reported a device swap',
        detail: 'The oracle wrote the alarm on chain. The wallet is now locked.',
        txHash: report?.txHash,
      });
    });
  };

  const reconnect = () => {
    void run('Reconnecting with your passkey…', async () => {
      const id = await wallet.connect();
      setAccount(id);
      setSession('connected');
      add({ tone: 'ok', title: 'Wallet reconnected', detail: short(id, 6) }, id);
    });
  };

  const topUp = () => {
    if (!account) return;
    void run('Adding testnet XLM…', async () => {
      const tx = await wallet.fund();
      add({ tone: 'ok', title: 'Wallet funded with testnet XLM', txHash: tx });
    });
  };

  const startOver = () => {
    wallet.forgetAccount().catch(() => {
      // Nothing to disconnect.
    });
    setAccount(null);
    setSession('checking');
    setPending(null);
    setCode('');
    setPhone('');
  };

  return (
    <div className="shell">
      <header className="top">
        <div className="brand">
          <Logo />
          <div>
            <h1>Ringfence</h1>
            <p>A Stellar wallet that asks the mobile network before money moves.</p>
          </div>
        </div>
        <span className={`chip ${health ? 'chip--on' : 'chip--off'}`}>
          {health
            ? `${isMock ? 'Mock operator' : 'Live CAMARA operator'} · testnet`
            : oracleState === 'checking'
              ? 'Connecting…'
              : oracleState === 'slow'
                ? 'Waking the oracle…'
                : 'Oracle offline'}
        </span>
      </header>

      {missingConfig.length > 0 ? (
        <p className="notice">
          Missing {missingConfig.join(', ')} in app/.env. Run <code>npm run deploy:testnet</code> first.
        </p>
      ) : usesOracleRelay && health && !health.feeRelay ? (
        <p className="notice">
          The oracle has no account to pay transaction fees yet. Run <code>npm run setup:fee-payer</code>, then
          restart <code>npm run dev</code>.
        </p>
      ) : null}

      <main className="grid">
        <div className="steps">
          <Step n={1} title="Create a passkey wallet" done={Boolean(account)} active={!account}>
            {account ? (
              <div className="stack">
                <p className="muted">
                  Wallet <span className="mono">{short(account, 6)}</span>
                  {session === 'expired' ? (
                    <button type="button" className="link" onClick={reconnect} disabled={Boolean(busy)}>
                      reconnect
                    </button>
                  ) : null}
                  <button type="button" className="link" onClick={topUp} disabled={Boolean(busy)}>
                    add testnet XLM
                  </button>
                  <button type="button" className="link" onClick={startOver}>
                    start over
                  </button>
                </p>
                {session === 'expired' ? (
                  <p className="hint">This browser's session for the wallet ended. Tap reconnect and use your passkey.</p>
                ) : null}
              </div>
            ) : (
              <form onSubmit={createWallet} className="row">
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name (for the passkey)" />
                <button disabled={Boolean(busy)}>Create wallet</button>
              </form>
            )}
          </Step>

          <Step n={2} title="Link your phone number" done={linked} active={Boolean(account) && !linked}>
            {linked ? (
              <p className="muted">
                {linkedPhone ? `Linked to ${linkedPhone}.` : 'A number is linked.'} The chain only sees a keyed hash.
              </p>
            ) : pending ? (
              <form onSubmit={confirmLink} className="stack">
                <label>
                  Code sent to {phone}
                  {/* Operators choose the code's length and may use letters, so take 4 to 10 of them. */}
                  <input
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/[^A-Za-z0-9]/g, ''))}
                    inputMode={pending.devCode ? 'numeric' : 'text'}
                    autoComplete="one-time-code"
                    maxLength={10}
                  />
                </label>
                {pending.devCode ? (
                  <p className="hint">Demo mode: the operator's text shows up here instead of on your phone.</p>
                ) : null}
                <button disabled={Boolean(busy) || code.length < 4}>Confirm and link</button>
                <p className="muted">
                  Wrong number, or the code ran out?
                  <button type="button" className="link" onClick={startLinkAgain} disabled={Boolean(busy)}>
                    start again
                  </button>
                </p>
              </form>
            ) : (
              <form onSubmit={sendCode} className="stack">
                <div className="row">
                  <input
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="+234 803 123 4567"
                    inputMode="tel"
                    autoComplete="tel"
                  />
                  <button disabled={Boolean(busy) || phone.trim().length < 8}>Send code</button>
                </div>
                {view?.status ? (
                  <p className="hint">
                    This wallet already has a number on chain, but the oracle has lost track of it (it may have
                    restarted). Enter the same number again to reconnect it. No new transaction needed.
                  </p>
                ) : isMock ? (
                  <p className="hint">
                    Demo mode: this is a made-up number (+999 isn't any country's code), so your swaps can't lock
                    anyone else's wallet.
                    {health?.codes === 'twilio-verify'
                      ? " Type a real number instead and the code comes by text, through Twilio Verify. This demo's Twilio trial only texts numbers verified on its account."
                      : null}
                  </p>
                ) : null}
              </form>
            )}
          </Step>

          <Step n={3} title="Turn on Ringfence" done={isProtected} active={linked && !isProtected}>
            <ul className="rules">
              <li>
                Up to <b>{DEFAULT_GUARD.dailyAllowanceXlm} XLM a day</b> moves without a check.
              </li>
              <li>Bigger payments, approvals and account changes need a fresh, clean carrier check.</li>
              <li>
                A SIM swap locks the wallet for <b>{DEFAULT_GUARD.simCooldownHours} h</b>, a device swap for{' '}
                <b>{DEFAULT_GUARD.deviceCooldownHours} h</b>. Receiving still works.
              </li>
            </ul>
            {!isProtected ? (
              <button onClick={turnOn} disabled={Boolean(busy)}>
                Turn on
              </button>
            ) : null}
          </Step>

          <Step n={4} title="Send money" active={isProtected}>
            <form onSubmit={send} className="stack">
              <div className="row">
                <label className="grow">
                  To
                  <input
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                    placeholder={health?.oracle ? `${short(health.oracle, 6)} (demo recipient)` : 'G… or C… address'}
                  />
                </label>
                <label className="amount">
                  XLM
                  <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
                </label>
              </div>
              <div className="row">
                <button disabled={Boolean(busy)}>Send</button>
                <button type="button" className="ghost" onClick={() => setAmount('5')}>
                  5 XLM
                </button>
                <button type="button" className="ghost" onClick={() => setAmount('50')}>
                  50 XLM
                </button>
                <button type="button" className="ghost" onClick={checkNow} disabled={Boolean(busy)}>
                  Run carrier check
                </button>
              </div>
            </form>
          </Step>

          {isMock && isProtected ? (
            <section className="card attack">
              <p className="eyebrow">Demo: play the attacker</p>
              <p className="muted">
                A thief who talks your operator into a new SIM can reset accounts that trust your number. Simulate it,
                then try to send money.
              </p>
              <div className="row">
                <button className="danger" onClick={() => simulateSwap('sim')} disabled={Boolean(busy)}>
                  Swap my SIM
                </button>
                <button className="ghost" onClick={() => simulateSwap('device')} disabled={Boolean(busy)}>
                  Move SIM to a new phone
                </button>
              </div>
            </section>
          ) : null}
        </div>

        <aside className="side">
          <StatusCard
            now={now}
            account={account}
            view={view}
            phone={linkedPhone}
            verdict={v}
            isProtected={isProtected}
          />
          <Timeline entries={log} now={now} />
        </aside>
      </main>

      {busy ? (
        <div className="toast" role="status">
          <span className="spinner" aria-hidden />
          {busy}
        </div>
      ) : null}

      <footer className="foot">
        Testnet only. Policy{' '}
        <a href={`${config.explorer}/contract/${config.policyId}`} target="_blank" rel="noreferrer" className="mono">
          {config.policyId ? short(config.policyId, 5) : '—'}
        </a>
      </footer>
    </div>
  );
}

function Logo() {
  return (
    <svg className="logo" viewBox="0 0 32 32" aria-hidden>
      <circle cx="16" cy="16" r="11" fill="none" stroke="currentColor" strokeWidth="3.5" strokeDasharray="52 17" />
      <circle cx="16" cy="16" r="3.5" fill="currentColor" />
    </svg>
  );
}
