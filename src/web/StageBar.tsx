import { useLayoutEffect, useRef, useState } from 'react';
import { STAGES } from '../core/types';
import { ms, percent } from './format';

const LABEL_FONT = '600 11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const LABEL_PADDING = 10;

let measurer: CanvasRenderingContext2D | null = null;
const widths = new Map<string, number>();

function textWidth(text: string): number {
  let w = widths.get(text);
  if (w === undefined) {
    measurer ??= document.createElement('canvas').getContext('2d');
    if (!measurer) return Infinity;
    measurer.font = LABEL_FONT;
    w = measurer.measureText(text).width;
    widths.set(text, w);
  }
  return w;
}

/** The fullest of the candidates that fits whole; a cut-off word is worse than none. */
function fitting(candidates: string[], room: number): string {
  return candidates.find((c) => textWidth(c) + LABEL_PADDING <= room) ?? '';
}

interface StageBarProps {
  stages: number[];
  /** Print each stage's name on its segment where there is room. Makes the bar taller. */
  labels?: boolean;
}

/**
 * One stacked bar showing how a duration divides across stages. Hovering a segment names
 * it, so the colours never have to be matched to a legend.
 */
export function StageBar({ stages, labels = false }: StageBarProps) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  let total = 0;
  for (const v of stages) total += v;
  const drawn = total > 0;

  useLayoutEffect(() => {
    const el = box.current;
    if (!labels || !el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [labels, drawn]);

  if (!drawn) return <div className="stagebar empty" />;

  const line = (i: number) => `${STAGES[i].label}: ${ms(stages[i])} (${percent(stages[i], total)})`;
  const present = STAGES.map((_, i) => i).filter((i) => stages[i] >= 0.5);
  return (
    <div ref={box} className={`stagebar ${labels ? 'labelled' : ''}`} role="img" aria-label={present.map(line).join(', ')}>
      {STAGES.map((s, i) => {
        if (!(stages[i] > 0)) return null;
        const others = present.filter((k) => k !== i);
        // A labelled bar has its legend next to it, so explain the stage; a small bar in a
        // table has none, so list the rest of the split.
        const tip = labels ? `${line(i)}\n${s.hint}` : [line(i), ...(others.length ? ['', ...others.map(line)] : [])].join('\n');
        const text = labels ? fitting([`${s.label} ${ms(stages[i])}`, s.label, s.short], (stages[i] / total) * width) : '';
        return (
          <span key={s.id} className={`barseg stage-${s.id}`} style={{ flexGrow: stages[i] }} title={tip}>
            {text}
          </span>
        );
      })}
    </div>
  );
}

/** The bar plus a legend listing each stage's share. */
export function StageBreakdown({ stages, compact }: { stages: number[]; compact?: boolean }) {
  let total = 0;
  for (const v of stages) total += v;
  return (
    <div className={compact ? 'breakdown compact' : 'breakdown'}>
      <StageBar stages={stages} labels />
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
