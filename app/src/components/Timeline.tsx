import { relative, short, txUrl } from '../lib/format.ts';

export type Entry = {
  id: string;
  at: number;
  tone: 'ok' | 'blocked' | 'alarm' | 'info';
  title: string;
  detail?: string;
  txHash?: string;
};

const ICON: Record<Entry['tone'], string> = { ok: '✓', blocked: '⛔', alarm: '!', info: '·' };

/** Everything that happened, newest first, each with its transaction. */
export function Timeline({ entries, now }: { entries: Entry[]; now: number }) {
  return (
    <section className="card timeline">
      <p className="eyebrow">Activity</p>
      {entries.length === 0 ? (
        <p className="muted">Nothing yet. Every on-chain step shows up here with its transaction.</p>
      ) : (
        <ol>
          {entries.map((e) => (
            <li key={e.id} className={`tl tl--${e.tone}`}>
              <span className="tl__icon" aria-hidden>
                {ICON[e.tone]}
              </span>
              <div className="tl__body">
                <p className="tl__title">{e.title}</p>
                {e.detail ? <p className="tl__detail">{e.detail}</p> : null}
                <p className="tl__meta">
                  {relative(now, e.at)}
                  {e.txHash ? (
                    <>
                      {' · '}
                      <a href={txUrl(e.txHash)} target="_blank" rel="noreferrer" className="mono">
                        tx {short(e.txHash, 6)}
                      </a>
                    </>
                  ) : null}
                </p>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
