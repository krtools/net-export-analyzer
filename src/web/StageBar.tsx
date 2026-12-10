import { STAGES } from '../core/types';
import { ms, percent } from './format';

/** One stacked bar showing how a duration divides across stages. */
export function StageBar({ stages, title }: { stages: number[]; title?: boolean }) {
  let total = 0;
  for (const v of stages) total += v;
  if (!(total > 0)) return <div className="stagebar empty" />;
  const tip = title
    ? STAGES.map((s, i) => (stages[i] >= 0.5 ? `${s.label}: ${ms(stages[i])}` : ''))
        .filter(Boolean)
        .join('\n')
    : undefined;
  return (
    <div className="stagebar" title={tip}>
      {STAGES.map((s, i) =>
        stages[i] > 0 ? <span key={s.id} className={`seg stage-${s.id}`} style={{ flexGrow: stages[i] }} /> : null,
      )}
    </div>
  );
}

/** The bar plus a legend listing each stage's share. */
export function StageBreakdown({ stages, compact }: { stages: number[]; compact?: boolean }) {
  let total = 0;
  for (const v of stages) total += v;
  return (
    <div className={compact ? 'breakdown compact' : 'breakdown'}>
      <StageBar stages={stages} />
      <ul className="legend">
        {STAGES.map((s, i) =>
          stages[i] >= 0.5 ? (
            <li key={s.id} title={s.hint}>
              <span className={`swatch stage-${s.id}`} />
              <span className="legend-label">{s.label}</span>
              <span className="legend-value">{ms(stages[i])}</span>
              <span className="legend-pct">{percent(stages[i], total)}</span>
            </li>
          ) : null,
        )}
      </ul>
    </div>
  );
}
