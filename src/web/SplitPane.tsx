import { Children, useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

/** Sizes are remembered per divider in this browser only. */
function recall(key: string): number | null {
  try {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

function remember(key: string, value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  } catch {
    // Storage can be unavailable (private mode, blocked); the size just won't persist.
  }
}

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const update = () => setOn(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, [query]);
  return on;
}

interface DividerProps {
  /** vertical: a vertical bar dragged left and right. horizontal: a horizontal bar dragged up and down. */
  orientation: 'vertical' | 'horizontal';
  /** Called with the pointer's movement in px since the last call. */
  onDrag: (delta: number) => void;
  /** Double-click, or Home. */
  onReset?: () => void;
  label: string;
}

const KEY_STEP = 24;

/** The draggable bar between two panes. Also works from the keyboard with the arrow keys. */
export function Divider({ orientation, onDrag, onReset, label }: DividerProps) {
  const last = useRef<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const pos = (e: PointerEvent) => (orientation === 'vertical' ? e.clientX : e.clientY);

  const stop = () => {
    last.current = null;
    setDragging(false);
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const back = orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp';
    const forward = orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown';
    if (e.key === back) onDrag(-KEY_STEP);
    else if (e.key === forward) onDrag(KEY_STEP);
    else if (e.key === 'Home' && onReset) onReset();
    else return;
    e.preventDefault();
  };

  return (
    <div
      className={`divider ${orientation} ${dragging ? 'dragging' : ''}`}
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      tabIndex={0}
      title={`${label}. Drag to resize; double-click to reset.`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        last.current = pos(e);
        setDragging(true);
        // Keep text from being selected, and the resize cursor showing, wherever the pointer goes.
        document.body.style.userSelect = 'none';
        document.body.style.cursor = orientation === 'vertical' ? 'col-resize' : 'row-resize';
        e.preventDefault();
      }}
      onPointerMove={(e) => {
        if (last.current === null) return;
        const now = pos(e);
        const delta = now - last.current;
        if (delta) {
          last.current = now;
          onDrag(delta);
        }
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}

interface SplitPaneProps {
  /** Names the divider, so its position can be remembered. */
  id: string;
  /** row: panes side by side. column: one above the other. auto: side by side, stacked on narrow windows. */
  direction?: 'row' | 'column' | 'auto';
  /** Share of the space the first pane starts with, 0 to 1. */
  initial?: number;
  /** Neither pane can be dragged smaller than this many px. */
  min?: number;
  as?: 'main' | 'div';
  className?: string;
  label?: string;
  /** Exactly two children: the first and second pane. */
  children: ReactNode;
}

/** Two panes with a draggable divider between them. */
export function SplitPane({ id, direction = 'auto', initial = 0.46, min = 220, as: Tag = 'div', className = '', label = 'Resize panes', children }: SplitPaneProps) {
  const narrow = useMedia('(max-width: 1000px)');
  const dir = direction === 'auto' ? (narrow ? 'column' : 'row') : direction;
  const key = `net-export-analyzer.split.${id}.${dir}`;
  const box = useRef<HTMLElement>(null);
  const [fraction, setFraction] = useState(() => recall(key) ?? initial);

  // Side-by-side and stacked layouts each keep their own position.
  useEffect(() => {
    setFraction(recall(key) ?? initial);
  }, [key, initial]);

  const onDrag = useCallback(
    (delta: number) => {
      const el = box.current;
      if (!el) return;
      const size = dir === 'row' ? el.clientWidth : el.clientHeight;
      if (size <= 0) return;
      // In a container too small for both minimums, fall back to a proportional limit.
      const lo = Math.min(min / size, 0.3);
      setFraction((f) => {
        const next = Math.min(1 - lo, Math.max(lo, f + delta / size));
        remember(key, next);
        return next;
      });
    },
    [dir, key, min],
  );

  const onReset = useCallback(() => {
    remember(key, null);
    setFraction(initial);
  }, [key, initial]);

  const [first, second] = Children.toArray(children);
  return (
    <Tag ref={box as never} className={`splitpane sp-${dir} ${className}`}>
      <div className="sp-first" style={{ flex: `0 0 ${(fraction * 100).toFixed(3)}%` }}>
        {first}
      </div>
      <Divider orientation={dir === 'row' ? 'vertical' : 'horizontal'} onDrag={onDrag} onReset={onReset} label={label} />
      <div className="sp-second">{second}</div>
    </Tag>
  );
}

/**
 * A size in px that the user can drag, remembered between visits. `null` means "not set
 * yet": the caller uses its natural size until the divider is first moved.
 */
export function useStoredSize(id: string): [number | null, (value: number | null) => void] {
  const key = `net-export-analyzer.size.${id}`;
  const [size, setSize] = useState<number | null>(() => recall(key));
  const set = useCallback(
    (value: number | null) => {
      remember(key, value);
      setSize(value);
    },
    [key],
  );
  return [size, set];
}
