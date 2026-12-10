import { classifyEventType } from '../core/classify';
import { STAGES } from '../core/types';

export function ms(v: number): string {
  if (!Number.isFinite(v)) return '';
  if (v >= 60_000) return `${(v / 60_000).toFixed(1)} min`;
  if (v >= 10_000) return `${(v / 1000).toFixed(1)} s`;
  if (v >= 1000) return `${(v / 1000).toFixed(2)} s`;
  return `${Math.round(v)} ms`;
}

export function bytes(v: number): string {
  if (!v) return '';
  if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} kB`;
  return `${v} B`;
}

export function megabytes(v: number): string {
  return v >= 1048576 ? `${(v / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(v / 1024))} kB`;
}

export function count(v: number): string {
  return v.toLocaleString('en-US');
}

export function percent(part: number, whole: number): string {
  if (!(whole > 0)) return '';
  const p = (100 * part) / whole;
  return p >= 10 ? `${Math.round(p)}%` : p >= 1 ? `${p.toFixed(1)}%` : p > 0 ? '<1%' : '0%';
}

const stageCache = new Map<string, string>();

/** Stage id for a raw step name, or '' when the step is not attributed to a stage. */
export function stageOf(name: string): string {
  let id = stageCache.get(name);
  if (id === undefined) {
    const cls = classifyEventType(name);
    id = cls ? STAGES[cls.stage].id : '';
    stageCache.set(name, id);
  }
  return id;
}

/** Hands a generated file to the browser's download handling. Nothing leaves the machine. */
export function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
