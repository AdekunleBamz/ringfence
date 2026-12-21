import { config } from '../config.ts';
import { clock, contractUrl, relative, short } from '../lib/format.ts';
import type { StatusView } from '../lib/oracle.ts';
import { DEFAULT_GUARD, type Verdict } from '../lib/verdict.ts';

type Props = {
  now: number;
  account: string | null;
  view: StatusView | null;
  /** The masked number this browser linked, when it remembers one. */
  phone: string | null;
  verdict: Verdict;
  isProtected: boolean;
};

const TONE: Record<Verdict['state'], string> = {
  none: 'muted',
  clear: 'good',
  stale: 'good',
  'cannot-vouch': 'warn',
  locked: 'bad',
};

export function StatusCard({ now, account, view, phone, verdict, isProtected }: Props) {
  const status = view?.status ?? null;
  return (
    <section className={`card status status--${TONE[verdict.state]}`} aria-live="polite">
      <div className="status__top">
        <span className="status__signal" aria-hidden>
          <span />
          <span />
          <span />
          <span />
        </span>
        <div>
          <p className="eyebrow">Carrier status</p>
          <h2 className="status__title">{verdict.title}</h2>
        </div>
        <span className={`chip chip--${isProtected ? 'on' : 'off'}`}>{isProtected ? 'Ringfence on' : 'Ringfence off'}</span>
      </div>
      <p className="status__detail">{verdict.detail}</p>
      {verdict.state === 'locked' ? (
        <p className="status__lock">
          Unlocks {relative(now, verdict.until)} · {clock(verdict.until)}
        </p>
      ) : null}

      <dl className="facts">
        <div>
          <dt>Phone</dt>
          <dd>{phone ?? (view?.linked ? 'linked' : '—')}</dd>
        </div>
        <div>
          <dt>Last check</dt>
          <dd>{status ? relative(now, status.checkedAt) : '—'}</dd>
        </div>
        <div>
          <dt>SIM change</dt>
          <dd>{status?.simSwapAt ? relative(now, status.simSwapAt) : status ? 'none reported' : '—'}</dd>
        </div>
        <div>
          <dt>Device change</dt>
          <dd>{status?.deviceSwapAt ? relative(now, status.deviceSwapAt) : status ? 'none reported' : '—'}</dd>
        </div>
        <div>
          <dt>Daily allowance</dt>
          <dd>{DEFAULT_GUARD.dailyAllowanceXlm} XLM without a check</dd>
        </div>
        <div>
          <dt>Wallet</dt>
          <dd>
            {account ? (
              <a href={contractUrl(account)} target="_blank" rel="noreferrer" className="mono">
                {short(account, 5)}
              </a>
            ) : (
              '—'
            )}
          </dd>
        </div>
      </dl>
      {config.registryId ? (
        <p className="status__foot">
          Read from the carrier registry{' '}
          <a href={contractUrl(config.registryId)} target="_blank" rel="noreferrer" className="mono">
            {short(config.registryId, 5)}
          </a>
        </p>
      ) : null}
    </section>
  );
}
