import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { compileFilter } from '../core/filter';
import { STAGES, type LoadProgress, type RequestRow } from '../core/types';
import { CaptureClient } from './client';
import { Compare } from './Compare';
import { Connections } from './Connections';
import { Explorer } from './Explorer';
import { FilterBar } from './FilterBar';
import { count, download, megabytes, ms } from './format';
import { Overview } from './Overview';
import type { LoadResult, Redaction } from './protocol';
import { RequestsTable, type BarMode, type SortKey } from './RequestsTable';
import { SplitPane } from './SplitPane';
import { StageBreakdown } from './StageBar';

type Tab = 'overview' | 'requests' | 'connections' | 'compare';
type Threshold = 'all' | '100' | '500' | '1000' | 'problems';

interface Pinned {
  label: string;
  indices: Set<number>;
}

function compare(key: SortKey): (a: RequestRow, b: RequestRow) => number {
  switch (key) {
    case 'duration':
      return (a, b) => a.duration - b.duration;
    case 'host':
      return (a, b) => a.host.localeCompare(b.host) || a.start - b.start;
    case 'status':
      return (a, b) => a.status - b.status || a.error.localeCompare(b.error);
    case 'bytes':
      return (a, b) => a.bytes - b.bytes;
    default:
      return (a, b) => a.index - b.index;
  }
}

const quote = (host: string) => (/^[\w.-]+$/.test(host) ? host : `"${host}"`);

export function App() {
  const client = useMemo(() => new CaptureClient(), []);
  const [loaded, setLoaded] = useState<LoadResult | null>(null);
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const [loadingName, setLoadingName] = useState('');
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [tab, setTab] = useState<Tab>('overview');
  const [selected, setSelected] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [threshold, setThreshold] = useState<Threshold>('all');
  const [pinned, setPinned] = useState<Pinned | null>(null);
  const [sort, setSort] = useState<SortKey>('start');
  const [descending, setDescending] = useState(false);
  const [barMode, setBarMode] = useState<BarMode>('share');
  const [redact, setRedact] = useState<Redaction>('paths');
  const fileInput = useRef<HTMLInputElement>(null);

  // The second capture for the Compare tab lives in its own worker.
  const otherClient = useRef<CaptureClient | null>(null);
  const [other, setOther] = useState<LoadResult | null>(null);
  const [otherProgress, setOtherProgress] = useState<LoadProgress | null>(null);
  const [otherError, setOtherError] = useState('');

  const finish = useCallback((p: Promise<LoadResult>, name: string) => {
    setError('');
    setLoadingName(name);
    setProgress({ bytesRead: 0, totalBytes: 0, events: 0, phase: 'reading' });
    p.then(
      (result) => {
        setLoaded(result);
        setProgress(null);
        setQuery('');
        setThreshold('all');
        setPinned(null);
        setSort('start');
        setDescending(false);
        setTab('overview');
        // Open on the slowest request: that is usually what the capture was taken for.
        let slowest: RequestRow | null = null;
        for (const r of result.requests) if (!slowest || r.duration > slowest.duration) slowest = r;
        setSelected(slowest ? slowest.index : null);
      },
      (e: Error) => {
        setProgress(null);
        setError(e.message);
      },
    );
  }, []);

  const openFile = useCallback((file: File) => finish(client.load(file), file.name), [client, finish]);

  useEffect(() => {
    client.onProgress = setProgress;
    // Development aid: ?load=/captures/x.json loads a file served by the dev server. The
    // built app never fetches anything, and its content security policy would refuse to.
    if (import.meta.env.DEV) {
      const url = new URLSearchParams(location.search).get('load');
      if (url && url.startsWith('/')) finish(client.loadUrl(url), url.split('/').pop() ?? url);
    }
  }, [client, finish]);

  const pickOther = useCallback((file: File) => {
    otherClient.current?.dispose();
    const c = new CaptureClient();
    otherClient.current = c;
    c.onProgress = setOtherProgress;
    setOther(null);
    setOtherError('');
    setOtherProgress({ bytesRead: 0, totalBytes: file.size, events: 0, phase: 'reading' });
    c.load(file).then(
      (r) => {
        setOther(r);
        setOtherProgress(null);
      },
      (e: Error) => {
        setOtherError(e.message);
        setOtherProgress(null);
      },
    );
  }, []);

  // The export menu is a <details>; close it when the pointer goes anywhere else.
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (menu.current?.open && !menu.current.contains(e.target as Node)) menu.current.open = false;
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const filter = useMemo(() => compileFilter(query), [query]);

  const rows = useMemo(() => {
    if (!loaded) return [];
    const min = threshold === 'all' || threshold === 'problems' ? 0 : Number(threshold);
    const out = loaded.requests.filter(
      (r) =>
        r.duration >= min &&
        (threshold !== 'problems' || r.status >= 400 || (r.error !== '' && r.error !== 'ERR_ABORTED')) &&
        (!pinned || pinned.indices.has(r.index)) &&
        filter.test(r),
    );
    const cmp = compare(sort);
    out.sort(descending ? (a, b) => cmp(b, a) : cmp);
    return out;
  }, [loaded, filter, threshold, pinned, sort, descending]);

  const totals = useMemo(() => {
    const t = STAGES.map(() => 0);
    for (const r of rows) for (let i = 0; i < t.length; i++) t[i] += r.stages[i];
    return t;
  }, [rows]);

  const onSort = (key: SortKey) => {
    if (key === sort) setDescending((d) => !d);
    else {
      setSort(key);
      setDescending(key === 'duration' || key === 'bytes');
    }
  };

  const openRequest = useCallback((index: number) => {
    setSelected(index);
    setTab('requests');
  }, []);

  const showRequests = useCallback(
    (label: string, indices: number[]) => {
      setPinned({ label, indices: new Set(indices) });
      setQuery('');
      setThreshold('all');
      setSort('duration');
      setDescending(true);
      setSelected(indices[0] ?? null);
      setTab('requests');
    },
    [],
  );

  const filterHost = useCallback((host: string) => {
    setPinned(null);
    setQuery(`host:${quote(host)}`);
    setTab('requests');
  }, []);

  const exportText = (kind: 'report' | 'digest') => {
    if (!loaded) return;
    if (menu.current) menu.current.open = false;
    const base = loaded.name.replace(/(\.(jsonl?|ndjson|gz|log))+$/i, '');
    const job = kind === 'report' ? client.report(redact) : client.digest(redact);
    job.then(
      (text) => download(kind === 'report' ? `${base}-report.md` : `${base}-digest.json`, text, kind === 'report' ? 'text/markdown' : 'application/json'),
      (e: Error) => setError(e.message),
    );
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) openFile(file);
  };

  const picker = (
    <input
      ref={fileInput}
      type="file"
      accept=".json,.jsonl,.ndjson,.gz,.log,application/json,application/jsonl,application/x-ndjson"
      hidden
      onChange={(e) => {
        const file = e.target.files?.[0];
        if (file) openFile(file);
        e.target.value = '';
      }}
    />
  );

  const dragProps = {
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      setDragging(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (e.currentTarget === e.target) setDragging(false);
    },
    onDrop,
  };

  if (progress) {
    const pct = progress.totalBytes ? Math.round((100 * progress.bytesRead) / progress.totalBytes) : 0;
    return (
      <div className="center">
        <div className="card">
          <h1>Reading {loadingName}</h1>
          <div className="progress">
            <div style={{ width: `${progress.phase === 'indexing' ? 100 : pct}%` }} />
          </div>
          <p className="muted">
            {progress.phase === 'indexing'
              ? `Read ${count(progress.events)} events. Building the request index…`
              : `${megabytes(progress.bytesRead)} of ${megabytes(progress.totalBytes)} · ${count(progress.events)} events`}
          </p>
        </div>
      </div>
    );
  }

  if (!loaded) {
    return (
      <div className={`center ${dragging ? 'dragging' : ''}`} {...dragProps}>
        {picker}
        <div className="card drop">
          <h1>net-export analyzer</h1>
          <p>
            Drop a capture from <code>chrome://net-export</code> or <code>edge://net-export</code> here.
          </p>
          <button type="button" className="primary" onClick={() => fileInput.current?.click()}>
            Choose a file
          </button>
          <p className="muted small">
            The file is read in this browser tab and never uploaded. Both formats the browser writes (.jsonl and .json) work, as do gzip-compressed captures and ones cut short by a crash.
          </p>
          {error ? <p className="bad">Could not read that file: {error}</p> : null}
        </div>
      </div>
    );
  }

  const s = loaded.summary;
  const selectedRow = selected === null ? null : (loaded.requests[selected] ?? null);
  const serious = loaded.findings.filter((f) => f.severity === 'high' || f.severity === 'medium').length;
  const showFilter = tab === 'overview' || tab === 'requests';

  return (
    <div className={`app ${dragging ? 'dragging' : ''}`} {...dragProps}>
      {picker}
      <header className="topbar">
        <strong className="filename" title={loaded.name}>
          {loaded.name}
        </strong>
        <span className="chip">{megabytes(s.fileSize)}</span>
        <span className="chip">{count(s.eventCount)} events</span>
        <span className="chip">{ms(s.durationMs)} captured</span>
        {s.clientName ? (
          <span className="chip" title={s.commandLine ?? undefined}>
            {s.clientName} {s.clientVersion}
          </span>
        ) : null}
        {s.startWallClockMs ? <span className="chip">{new Date(s.startWallClockMs).toLocaleString()}</span> : null}
        {s.captureMode ? (
          <span className="chip" title="What the browser was told to record. Default leaves out cookies, credentials and raw bytes.">
            mode: {s.captureMode}
          </span>
        ) : null}
        {s.truncated ? (
          <span className="chip warn" title="The file stops mid-capture, usually because the browser closed or crashed before finishing it. Everything up to that point is loaded.">
            cut short
          </span>
        ) : null}
        {s.badLines ? (
          <span className="chip warn" title="Lines that could not be parsed and were skipped">
            {count(s.badLines)} unreadable lines
          </span>
        ) : null}
        {!s.hasConstants ? (
          <span className="chip warn" title="The file has no table of names, so steps are shown by number.">
            no name table
          </span>
        ) : null}
        <span className="chip muted" title="Time to read and index the file">
          loaded in {ms(s.parseMs)}
        </span>
        <span className="spacer" />
        {error ? <span className="bad small">{error}</span> : null}
        <details className="menu" ref={menu}>
          <summary>Export</summary>
          <div className="menubody">
            <label>
              Leave out
              <select value={redact} onChange={(e) => setRedact(e.target.value as Redaction)}>
                <option value="none">nothing</option>
                <option value="paths">paths and query strings</option>
                <option value="hosts">paths and hostnames</option>
              </select>
            </label>
            <button type="button" onClick={() => exportText('report')} title="Findings, stage totals, hosts, TLS handshakes and slowest requests, as Markdown">
              Report (Markdown)
            </button>
            <button type="button" onClick={() => exportText('digest')} title="Compact JSON summary sized for pasting into an LLM. Aggregates and worst examples only; no raw events, headers or cookies.">
              Digest for an LLM (JSON)
            </button>
            <p className="muted small">Files are saved by your browser. Nothing is uploaded.</p>
          </div>
        </details>
        <button type="button" onClick={() => fileInput.current?.click()}>
          Open another
        </button>
      </header>

      <nav className="tabs" role="tablist">
        {(
          [
            ['overview', 'Overview', serious ? `${serious} to look into` : ''],
            ['requests', 'Requests', count(loaded.requests.length)],
            ['connections', 'Connections & TLS', count(loaded.connections.length)],
            ['compare', 'Compare', other ? other.name : ''],
          ] as [Tab, string, string][]
        ).map(([id, label, badge]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
            {label}
            {badge ? <span className="badge">{badge}</span> : null}
          </button>
        ))}
      </nav>

      {showFilter ? (
        <div className="filterbar">
          <FilterBar value={query} onChange={setQuery} requests={loaded.requests} errors={filter.errors} />
          <select value={threshold} onChange={(e) => setThreshold(e.target.value as Threshold)} aria-label="Show">
            <option value="all">Any duration</option>
            <option value="100">Took 100 ms or more</option>
            <option value="500">Took 500 ms or more</option>
            <option value="1000">Took 1 s or more</option>
            <option value="problems">Errors and failures</option>
          </select>
        </div>
      ) : null}
      {showFilter && pinned ? (
        <div className="pinned">
          Showing only the {count(pinned.indices.size)} request{pinned.indices.size === 1 ? '' : 's'} behind: <strong>{pinned.label}</strong>
          <button type="button" onClick={() => setPinned(null)}>
            Show all requests
          </button>
        </div>
      ) : null}

      {tab === 'overview' ? (
        <Overview rows={rows} allCount={loaded.requests.length} findings={loaded.findings} client={client} onShowRequests={showRequests} onFilterHost={filterHost} />
      ) : null}

      {tab === 'requests' ? (
        <SplitPane id="requests" as="main" className="split" label="Resize the request list and the request detail">
          <section className="pane left">
            <div className="totals">
              <div className="totals-head">
                <strong>{count(rows.length)}</strong> {rows.length === 1 ? 'request' : 'requests'}
                {rows.length !== loaded.requests.length ? <span className="muted"> of {count(loaded.requests.length)}</span> : null}
                <span className="muted"> · combined time {ms(totals.reduce((a, b) => a + b, 0))}</span>
              </div>
              <StageBreakdown stages={totals} compact />
            </div>
            <RequestsTable
              rows={rows}
              selected={selected}
              onSelect={setSelected}
              sort={sort}
              descending={descending}
              onSort={onSort}
              mode={barMode}
              onMode={setBarMode}
              markers={loaded.markers}
            />
          </section>
          <section className="pane right">
            {selectedRow ? (
              <Explorer key={selectedRow.index} request={selectedRow} requests={loaded.requests} client={client} onOpenRequest={openRequest} />
            ) : (
              <div className="notice">Select a request to see what the browser did for it.</div>
            )}
          </section>
        </SplitPane>
      ) : null}

      {tab === 'connections' ? <Connections connections={loaded.connections} requests={loaded.requests} client={client} onOpenRequest={openRequest} /> : null}

      {tab === 'compare' ? (
        <Compare
          a={loaded}
          b={other}
          progress={otherProgress}
          error={otherError}
          onPick={pickOther}
          onClear={() => {
            otherClient.current?.dispose();
            otherClient.current = null;
            setOther(null);
          }}
        />
      ) : null}
    </div>
  );
}
