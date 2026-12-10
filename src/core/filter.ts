import { Lexer, Parser, type ASTNode } from 'elastic-input';
import { STAGES, type RequestRow } from './types';

/**
 * The request filter language. Parsing is elastic-input's (field:value, comparisons,
 * AND / OR / NOT, grouping, ranges, wildcards, /regex/); this file gives the fields
 * their meaning for a request.
 */

type Kind = 'text' | 'number' | 'duration' | 'seconds' | 'bytes' | 'status' | 'flag';

export interface FilterField {
  name: string;
  aliases?: string[];
  kind: Kind;
  description: string;
}

interface FieldImpl extends FilterField {
  text?: (r: RequestRow) => string;
  value?: (r: RequestRow) => number;
}

const FLAGS: Record<string, { description: string; test: (r: RequestRow) => boolean }> = {
  error: { description: 'HTTP 4xx/5xx or a network error', test: (r) => r.status >= 400 || (r.error !== '' && r.error !== 'ERR_ABORTED') },
  failed: { description: 'Ended with a network error', test: (r) => r.error !== '' && r.error !== 'ERR_ABORTED' },
  cancelled: { description: 'Cancelled by whoever made the request', test: (r) => r.error === 'ERR_ABORTED' },
  unfinished: { description: 'Still running when the capture ended', test: (r) => r.unfinished },
  redirect: { description: 'HTTP 3xx', test: (r) => r.status >= 300 && r.status < 400 },
  newconnection: { description: 'Had to open a connection (spent time on TCP or TLS)', test: (r) => stage(r, 'connect') + stage(r, 'tls') >= 1 },
};

const stageIndex = Object.fromEntries(STAGES.map((s, i) => [s.id, i]));
const stage = (r: RequestRow, id: string) => r.stages[stageIndex[id]] ?? 0;

const FIELDS: FieldImpl[] = [
  { name: 'host', kind: 'text', description: 'Hostname, e.g. host:example.com or host:*.cdn.net', text: (r) => r.host },
  { name: 'path', kind: 'text', description: 'Path and query string', text: (r) => r.path },
  { name: 'url', kind: 'text', description: 'Full URL', text: (r) => r.url },
  { name: 'method', kind: 'text', description: 'HTTP method', text: (r) => r.method },
  { name: 'status', kind: 'status', description: 'HTTP status: 404, >=400, or a class like 4xx', value: (r) => r.status },
  { name: 'proto', aliases: ['protocol'], kind: 'text', description: 'h2, h3 or http/1.1', text: (r) => r.protocol },
  { name: 'error', aliases: ['err'], kind: 'text', description: 'Network error name, e.g. error:RESET', text: (r) => r.error },
  { name: 'mime', aliases: ['type'], kind: 'text', description: 'Response content type', text: (r) => r.mime },
  { name: 'priority', kind: 'text', description: 'Request priority', text: (r) => r.priority },
  { name: 'time', aliases: ['dur', 'duration'], kind: 'duration', description: 'Total time. time:>500ms, time:<2s. A bare value means "at least".', value: (r) => r.duration },
  { name: 'size', aliases: ['bytes'], kind: 'bytes', description: 'Response size. size:>100kb', value: (r) => r.bytes },
  { name: 'start', kind: 'seconds', description: 'Seconds into the capture when the request started. start:>30', value: (r) => r.start },
  { name: 'id', kind: 'number', description: 'Chrome\'s id for the request', value: (r) => r.sourceId },
  ...STAGES.map(
    (s, i): FieldImpl => ({
      name: s.id,
      kind: 'duration',
      description: `Time in "${s.label}". ${s.id}:>200ms`,
      value: (r) => r.stages[i],
    }),
  ),
  { name: 'is', kind: 'flag', description: `One of: ${Object.keys(FLAGS).join(', ')}` },
];

const BY_NAME = new Map<string, FieldImpl>();
for (const f of FIELDS) {
  BY_NAME.set(f.name, f);
  for (const a of f.aliases ?? []) BY_NAME.set(a, f);
}

export const FILTER_FIELDS: FilterField[] = FIELDS.map(({ name, aliases, kind, description }) => ({ name, aliases, kind, description }));
export const FILTER_FLAGS = Object.entries(FLAGS).map(([name, f]) => ({ name, description: f.description }));

export interface CompiledFilter {
  test: (r: RequestRow) => boolean;
  /** Problems with the query, in plain words. The filter still runs with the bad parts ignored. */
  errors: string[];
  /** True when the query is blank. */
  empty: boolean;
}

type Test = (r: RequestRow) => boolean;
const ALL: Test = () => true;
const NONE: Test = () => false;

function parseNumber(raw: string, kind: Kind): number | null {
  const m = /^(-?\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(raw.trim());
  if (!m) return null;
  const v = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (kind === 'duration' || kind === 'seconds') {
    const def = kind === 'seconds' ? 1000 : 1;
    const mult = unit === '' ? def : unit === 'ms' ? 1 : unit === 's' || unit === 'sec' ? 1000 : unit === 'm' || unit === 'min' ? 60_000 : NaN;
    return Number.isNaN(mult) ? null : v * mult;
  }
  if (kind === 'bytes') {
    const mult = unit === '' || unit === 'b' ? 1 : unit === 'k' || unit === 'kb' ? 1024 : unit === 'm' || unit === 'mb' ? 1048576 : unit === 'g' || unit === 'gb' ? 1073741824 : NaN;
    return Number.isNaN(mult) ? null : v * mult;
  }
  return unit === '' ? v : null;
}

function textMatcher(value: string, quoted: boolean): (hay: string) => boolean {
  const needle = value.toLowerCase();
  if (quoted) return (hay) => hay.toLowerCase() === needle;
  if (/[*?]/.test(needle)) {
    const re = new RegExp('^' + needle.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
    return (hay) => re.test(hay.toLowerCase());
  }
  return (hay) => hay.toLowerCase().includes(needle);
}

const haystack = (r: RequestRow) => `${r.url} ${r.method} ${r.status} ${r.error} ${r.protocol} ${r.mime}`;

function compare(op: string, kind: Kind): (a: number, b: number) => boolean {
  switch (op) {
    case '>':
      return (a, b) => a > b;
    case '>=':
      return (a, b) => a >= b;
    case '<':
      return (a, b) => a < b;
    case '<=':
      return (a, b) => a <= b;
    default:
      // "tls:300ms" is not useful as an exact match; read it as "at least".
      return kind === 'duration' || kind === 'bytes' || kind === 'seconds' ? (a, b) => a >= b : (a, b) => a === b;
  }
}

function fieldTest(fieldName: string, op: string, value: string, quoted: boolean, errors: string[]): Test {
  const f = BY_NAME.get(fieldName.toLowerCase());
  if (!f) {
    errors.push(`Unknown field "${fieldName}"`);
    return NONE;
  }
  // Mid-typing ("tls:>") should not blank the list.
  if (value === '') return ALL;

  if (f.kind === 'flag') {
    const flag = FLAGS[value.toLowerCase()];
    if (!flag) {
      errors.push(`"is:" takes one of ${Object.keys(FLAGS).join(', ')}`);
      return NONE;
    }
    return flag.test;
  }
  if (f.kind === 'text') {
    const match = textMatcher(value, quoted);
    return (r) => match(f.text!(r));
  }
  if (f.kind === 'status') {
    const cls = /^([1-5])xx$/i.exec(value);
    if (cls) {
      const lo = Number(cls[1]) * 100;
      return (r) => r.status >= lo && r.status < lo + 100;
    }
  }
  const n = parseNumber(value, f.kind);
  if (n === null) {
    errors.push(`"${value}" is not a valid value for ${f.name}`);
    return NONE;
  }
  const cmp = compare(op, f.kind);
  return (r) => cmp(f.value!(r), n);
}

function rangeTest(fieldName: string | undefined, lower: string, upper: string, lowerInc: boolean, upperInc: boolean, errors: string[]): Test {
  const f = fieldName ? BY_NAME.get(fieldName.toLowerCase()) : undefined;
  if (!f || !f.value) {
    errors.push(fieldName ? `A range needs a numeric field; "${fieldName}" is not one` : 'A range needs a field, e.g. time:[100 TO 500]');
    return NONE;
  }
  const lo = lower === '*' || lower === '' ? -Infinity : parseNumber(lower, f.kind);
  const hi = upper === '*' || upper === '' ? Infinity : parseNumber(upper, f.kind);
  if (lo === null || hi === null) {
    errors.push(`Range bounds for ${f.name} are not valid`);
    return NONE;
  }
  return (r) => {
    const v = f.value!(r);
    return (lowerInc ? v >= lo : v > lo) && (upperInc ? v <= hi : v < hi);
  };
}

function build(node: ASTNode | null, errors: string[], groupField?: string): Test {
  if (!node) return ALL;
  switch (node.type) {
    case 'BooleanExpr': {
      const a = build(node.left, errors, groupField);
      const b = build(node.right, errors, groupField);
      return node.operator === 'OR' ? (r) => a(r) || b(r) : (r) => a(r) && b(r);
    }
    case 'Not': {
      const a = build(node.expression, errors, groupField);
      return (r) => !a(r);
    }
    case 'Group':
      return build(node.expression, errors, groupField);
    case 'FieldGroup':
      return build(node.expression, errors, node.field);
    case 'FieldValue':
      return fieldTest(node.field, node.operator, node.value, node.quoted, errors);
    case 'Range':
      return rangeTest(node.field ?? groupField, node.lower, node.upper, node.lowerInclusive, node.upperInclusive, errors);
    case 'BareTerm': {
      if (groupField) return fieldTest(groupField, ':', node.value, node.quoted, errors);
      if (node.value === '') return ALL;
      const needle = node.value.toLowerCase();
      if (!node.quoted && /[*?]/.test(needle)) {
        const match = textMatcher(`*${needle}*`, false);
        return (r) => match(r.url);
      }
      return (r) => haystack(r).toLowerCase().includes(needle);
    }
    case 'Regex':
      try {
        const re = new RegExp(node.pattern, 'i');
        return (r) => re.test(r.url);
      } catch {
        errors.push(`/${node.pattern}/ is not a valid regular expression`);
        return NONE;
      }
    case 'Error':
      errors.push(node.message);
      return ALL;
    default:
      // Saved searches and history references are not used here.
      return ALL;
  }
}

export function compileFilter(query: string): CompiledFilter {
  const trimmed = query.trim();
  if (!trimmed) return { test: ALL, errors: [], empty: true };
  const errors: string[] = [];
  let ast: ASTNode | null = null;
  try {
    const parser = new Parser(new Lexer(trimmed, { savedSearches: false, historySearch: false }).tokenize());
    ast = parser.parse();
    for (const e of parser.getErrors()) errors.push(e.message);
  } catch (e) {
    return { test: ALL, errors: [e instanceof Error ? e.message : String(e)], empty: false };
  }
  const test = build(ast, errors);
  return { test, errors: [...new Set(errors)], empty: false };
}
