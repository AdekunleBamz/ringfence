import type { ReactNode } from 'react';

type Props = {
  n: number;
  title: string;
  done?: boolean;
  active?: boolean;
  children?: ReactNode;
};

/** One numbered step. Only the active step shows its body. */
export function Step({ n, title, done = false, active = false, children }: Props) {
  const state = done ? 'done' : active ? 'active' : 'idle';
  return (
    <section className={`step step--${state}`} aria-current={active ? 'step' : undefined}>
      <header className="step__head">
        <span className="step__badge" aria-hidden>
          {done ? '✓' : n}
        </span>
        <h2 className="step__title">{title}</h2>
      </header>
      {(active || done) && children ? <div className="step__body">{children}</div> : null}
    </section>
  );
}
