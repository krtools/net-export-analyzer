import { DARK_COLORS, DARK_STYLES, ElasticInput, type FieldConfig, type SuggestionItem } from 'elastic-input';
import { useEffect, useMemo, useState } from 'react';
import { FILTER_FIELDS, FILTER_FLAGS } from '../core/filter';
import type { RequestRow } from '../core/types';

interface Props {
  value: string;
  onChange: (query: string) => void;
  requests: RequestRow[];
  errors: string[];
}

const FIELDS: FieldConfig[] = FILTER_FIELDS.map((f) => ({
  name: f.name,
  aliases: f.aliases,
  label: f.name,
  // Durations and sizes take units ("300ms", "2mb"), so only plain numbers are typed as numbers.
  type: f.kind === 'number' ? 'number' : 'string',
  description: f.description,
}));

const DURATION_HINTS: SuggestionItem[] = ['>100ms', '>500ms', '>1s', '>5s', '<50ms'].map((text) => ({ text }));
const SIZE_HINTS: SuggestionItem[] = ['>10kb', '>100kb', '>1mb'].map((text) => ({ text }));
const KINDS = new Map(FILTER_FIELDS.flatMap((f) => [f.name, ...(f.aliases ?? [])].map((n) => [n, f] as const)));

function useDarkMode(): boolean {
  const [dark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const on = () => setDark(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return dark;
}

/** Distinct values of a column, most common first. */
function tally(rows: RequestRow[], pick: (r: RequestRow) => string): SuggestionItem[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const v = pick(r);
    if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([text, n]) => ({ text, description: `${n} request${n === 1 ? '' : 's'}` }));
}

/** The request filter: elastic-input, with fields and value suggestions drawn from the loaded capture. */
export function FilterBar({ value, onChange, requests, errors }: Props) {
  const dark = useDarkMode();
  const values = useMemo(
    () => ({
      host: tally(requests, (r) => r.host),
      method: tally(requests, (r) => r.method),
      status: tally(requests, (r) => (r.status ? String(r.status) : '')),
      proto: tally(requests, (r) => r.protocol),
      error: tally(requests, (r) => r.error),
      mime: tally(requests, (r) => r.mime),
      priority: tally(requests, (r) => r.priority),
      is: FILTER_FLAGS.map((f) => ({ text: f.name, description: f.description })),
    }),
    [requests],
  );

  const fetchSuggestions = async (fieldName: string, partial: string): Promise<SuggestionItem[]> => {
    const field = KINDS.get(fieldName.toLowerCase());
    if (!field) return [];
    const needle = partial.replace(/^[<>=]+/, '').toLowerCase();
    const list = (values as Record<string, SuggestionItem[]>)[field.name];
    if (list) return list.filter((s) => s.text.toLowerCase().includes(needle)).slice(0, 30);
    if (field.kind === 'duration') return DURATION_HINTS;
    if (field.kind === 'bytes') return SIZE_HINTS;
    if (field.kind === 'status') return [...values.status, { text: '4xx' }, { text: '5xx' }, { text: '>=400' }];
    return [];
  };

  return (
    <div className="filterwrap">
      <ElasticInput
        fields={FIELDS}
        value={value}
        onChange={(query) => onChange(query)}
        fetchSuggestions={fetchSuggestions}
        placeholder="Filter requests…  e.g.  host:example.com tls:>200ms   or   is:failed   or   time:>1s -proto:h3"
        colors={dark ? DARK_COLORS : undefined}
        styles={{ ...(dark ? DARK_STYLES : {}), fontSize: '13px', inputMinHeight: '30px', inputPadding: '5px 8px' }}
        features={{ savedSearches: false, historySearch: false }}
        // Units make "300ms" a valid value for a duration, which the generic type check cannot know.
        validateValue={() => null}
      />
      {errors.length ? <div className="filtererror">{errors.join(' · ')}</div> : null}
    </div>
  );
}
