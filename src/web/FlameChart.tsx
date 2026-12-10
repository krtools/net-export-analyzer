import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { describeEvent, describeSource } from '../core/glossary';
import type { StepNode } from '../core/types';
import { ms, stageOf } from './format';

interface Props {
  /** The step currently zoomed into; its time span is the full width. */
  root: StepNode;
  selectedKey: string;
  hideInstant: boolean;
  onSelect: (node: StepNode) => void;
  onZoom: (node: StepNode) => void;
}

interface Item {
  node: StepNode;
  row: number;
  /** ms, clipped to the root's span */
  a: number;
  b: number;
}

const ROW = 18;
const RULER = 18;

const labelOf = (n: StepNode) => (n.kind === 'source' ? describeSource(n.name) : describeEvent(n.name)).label + (n.kind === 'group' ? ` × ${n.count}` : '');

/**
 * Lays the tree out as a flame chart: a step sits on the row below its parent, at its
 * place in time. Steps that overlap in time (parallel attempts) are stacked on separate
 * rows so neither hides the other.
 */
function layout(root: StepNode, hideInstant: boolean): { items: Item[]; rows: number } {
  const lo = root.start;
  const hi = root.end;
  interface Sub {
    items: Item[];
    height: number;
    a: number;
    b: number;
  }
  const place = (node: StepNode): Sub | null => {
    const a = Math.max(node.start, lo);
    const b = Math.min(node.end, hi);
    if (b < a) return null;
    // A source that has steps of its own is not drawn: its first step covers the same
    // stretch of time and says more, and leaving the source out halves the chart's depth.
    const kids = node.children.filter((ch) => !(hideInstant && ch.duration < 1 && !ch.error && !ch.open));
    const drawn = node === root || node.kind !== 'source' || kids.length === 0;
    const first = drawn ? 1 : 0;
    const items: Item[] = drawn ? [{ node, row: 0, a, b }] : [];
    let height = first;
    let extA = a;
    let extB = b;
    const boxes: { a: number; b: number; r0: number; r1: number }[] = [];
    for (const ch of kids) {
      const sub = place(ch);
      if (!sub || sub.height === 0) continue;
      let off = first;
      for (let moved = true; moved; ) {
        moved = false;
        for (const box of boxes) {
          if (sub.a < box.b && box.a < sub.b && off < box.r1 && box.r0 < off + sub.height) {
            off = box.r1;
            moved = true;
          }
        }
      }
      for (const it of sub.items) {
        it.row += off;
        items.push(it);
      }
      boxes.push({ a: sub.a, b: sub.b, r0: off, r1: off + sub.height });
      height = Math.max(height, off + sub.height);
      extA = Math.min(extA, sub.a);
      extB = Math.max(extB, sub.b);
    }
    return { items, height, a: extA, b: extB };
  };
  const out = place(root);
  return { items: out?.items ?? [], rows: out?.height ?? 0 };
}

function niceStep(span: number, target: number): number {
  const raw = span / target;
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-6))));
  for (const m of [1, 2, 5, 10]) if (m * pow >= raw) return m * pow;
  return 10 * pow;
}

/** Stage colours come from the stylesheet so the chart follows the light and dark themes. */
function readTheme(el: Element) {
  const css = getComputedStyle(el);
  const get = (name: string) => css.getPropertyValue(name).trim();
  const stage = (id: string) => get(`--st-${id}`);
  return { get, stage, text: get('--text'), muted: get('--muted'), line: get('--line'), panel: get('--panel'), accent: get('--accent') };
}

/** Stage colours light enough to need dark text; the neutral ones follow the theme's text colour. */
const DARK_TEXT_ON = new Set(['send', 'queue', 'cache', 'proxy']);
const THEME_TEXT_ON = new Set(['other', 'none', '']);

export function FlameChart({ root, selectedKey, hideInstant, onSelect, onZoom }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(600);
  const [themeTick, setThemeTick] = useState(0);
  const { items, rows } = useMemo(() => layout(root, hideInstant), [root, hideInstant]);
  const span = Math.max(1, root.end - root.start);
  const height = RULER + rows * ROW + 2;

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const bump = () => setThemeTick((t) => t + 1);
    mq.addEventListener('change', bump);
    return () => mq.removeEventListener('change', bump);
  }, []);

  const xOf = (t: number) => ((t - root.start) / span) * width;

  useEffect(() => {
    const cv = canvas.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.max(1, Math.round(width * dpr));
    cv.height = Math.max(1, Math.round(height * dpr));
    const g = cv.getContext('2d');
    if (!g) return;
    const theme = readTheme(cv);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, height);
    g.font = '11px system-ui, "Segoe UI", sans-serif';
    g.textBaseline = 'middle';

    // Ruler: time since the zoomed step began.
    const step = niceStep(span, Math.max(2, Math.floor(width / 90)));
    g.fillStyle = theme.muted;
    g.strokeStyle = theme.line;
    g.lineWidth = 1;
    for (let t = 0; t <= span + 0.001; t += step) {
      const x = Math.round((t / span) * width) + 0.5;
      g.beginPath();
      g.moveTo(x, RULER - 4);
      g.lineTo(x, height);
      g.stroke();
      const text = t === 0 ? '0' : ms(t);
      const w = g.measureText(text).width;
      g.fillText(text, Math.min(Math.max(2, x + 3), width - w - 2), RULER / 2 - 1);
    }

    for (const it of items) {
      const x0 = ((it.a - root.start) / span) * width;
      const x1 = ((it.b - root.start) / span) * width;
      const w = Math.max(x1 - x0, 1.5);
      const y = RULER + it.row * ROW;
      const selected = it.node.key === selectedKey;
      if (w < 0.4 && !selected) continue;
      const isSource = it.node.kind === 'source';
      const stage = isSource ? '' : stageOf(it.node.name);
      if (isSource) {
        g.fillStyle = theme.panel;
        g.fillRect(x0, y + 1, w, ROW - 2);
        g.strokeStyle = theme.muted;
        g.strokeRect(x0 + 0.5, y + 1.5, Math.max(0.5, w - 1), ROW - 3);
      } else {
        g.fillStyle = theme.stage(stage || 'none');
        g.fillRect(x0, y + 1, w, ROW - 2);
      }
      if (it.node.error) {
        g.fillStyle = theme.get('--bad');
        g.fillRect(x0, y + ROW - 4, w, 3);
      }
      if (selected) {
        g.strokeStyle = theme.accent;
        g.lineWidth = 2;
        g.strokeRect(x0 + 1, y + 2, Math.max(1, w - 2), ROW - 4);
        g.lineWidth = 1;
      }
      if (w > 34) {
        const text = labelOf(it.node);
        g.fillStyle = isSource || THEME_TEXT_ON.has(stage) ? theme.text : DARK_TEXT_ON.has(stage) ? '#1c2026' : '#ffffff';
        g.save();
        g.beginPath();
        g.rect(x0 + 2, y, w - 4, ROW);
        g.clip();
        g.fillText(text, Math.max(x0, 0) + 4, y + ROW / 2);
        g.restore();
      }
    }
    // xOf is derived from the same inputs listed here.
  }, [items, width, height, span, root.start, selectedKey, themeTick]);

  const hit = (e: React.MouseEvent<HTMLCanvasElement>): Item | null => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const row = Math.floor((e.clientY - rect.top - RULER) / ROW);
    if (row < 0) return null;
    let best: Item | null = null;
    for (const it of items) {
      if (it.row !== row) continue;
      const x0 = xOf(it.a);
      const x1 = Math.max(xOf(it.b), x0 + 1.5);
      // Later items are drawn on top, so the last match is the visible one.
      if (x >= x0 - 1 && x <= x1 + 1) best = it;
    }
    return best;
  };

  return (
    <div ref={wrap} className="flame">
      <canvas
        ref={canvas}
        style={{ width, height, display: 'block' }}
        role="img"
        aria-label="Flame chart of the steps of this request"
        onMouseMove={(e) => {
          const it = hit(e);
          e.currentTarget.style.cursor = it ? 'pointer' : 'default';
          e.currentTarget.title = it ? `${labelOf(it.node)}\n${it.node.name}\n${ms(it.node.duration)}, starting ${ms(it.node.start - root.start)} in\nDouble-click to zoom in` : '';
        }}
        onClick={(e) => {
          const it = hit(e);
          if (it) onSelect(it.node);
        }}
        onDoubleClick={(e) => {
          const it = hit(e);
          if (it && it.node.duration >= 1) onZoom(it.node);
        }}
      />
    </div>
  );
}
