import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { describeError, describeEvent, describeSource } from '../core/glossary';
import type { RequestRow, StepNode } from '../core/types';
import type { CaptureClient } from './client';
import { FlameChart } from './FlameChart';
import { bytes, download, ms, percent, stageOf } from './format';
import { Divider, SplitPane, useStoredSize } from './SplitPane';
import { StageBreakdown } from './StageBar';
import { StepDetail } from './StepDetail';
import { VirtualList } from './VirtualList';

interface FlatRow {
  node: StepNode;
  depth: number;
  expandable: boolean;
}

const ROW_HEIGHT = 26;
const FLAME_DEFAULT_MAX = 200;
const FLAME_MIN = 40;
const FLAME_MAX = 900;

/** A step is worth a row by default if it took measurable time or went wrong. */
const isNotable = (n: StepNode) => n.duration >= 1 || !!n.error || n.open;

function visibleChildren(node: StepNode, hideInstant: boolean): StepNode[] {
  return hideInstant ? node.children.filter(isNotable) : node.children;
}

function flatten(root: StepNode, expanded: Set<string>, hideInstant: boolean): FlatRow[] {
  const out: FlatRow[] = [];
  const walk = (node: StepNode, depth: number) => {
    const kids = visibleChildren(node, hideInstant);
    out.push({ node, depth, expandable: kids.length > 0 });
    if (expanded.has(node.key)) for (const ch of kids) walk(ch, depth + 1);
  };
  walk(root, 0);
  return out;
}

/**
 * Follows the largest child at each level until reaching a step that is itself where
 * the time went. Returns the keys to expand and the step to land on.
 */
function slowestPath(root: StepNode): { expand: string[]; target: StepNode } {
  const expand: string[] = [];
  let node = root;
  for (;;) {
    let best: StepNode | null = null;
    for (const ch of node.children) if (!best || ch.duration > best.duration) best = ch;
    if (!best || best.duration < 1 || node.self >= best.duration) break;
    expand.push(node.key);
    node = best;
  }
  return { expand, target: node };
}

interface Index {
  byKey: Map<string, StepNode>;
  parent: Map<string, StepNode | null>;
}

function indexTree(root: StepNode): Index {
  const byKey = new Map<string, StepNode>();
  const parent = new Map<string, StepNode | null>();
  const walk = (n: StepNode, p: StepNode | null) => {
    byKey.set(n.key, n);
    parent.set(n.key, p);
    for (const ch of n.children) walk(ch, n);
  };
  walk(root, null);
  return { byKey, parent };
}

function ancestors(index: Index, key: string): StepNode[] {
  const out: StepNode[] = [];
  for (let p = index.parent.get(key) ?? null; p; p = index.parent.get(p.key) ?? null) out.unshift(p);
  return out;
}

function shortDesc(node: StepNode): string {
  let d = node.desc;
  if (!d) return '';
  // Pool group ids look like "pmpsa/https://host <partition>"; the URL part is what matters.
  const m = /^[a-z]+\/(\S+)/.exec(d);
  if (m && d.includes('<')) d = m[1];
  return d;
}

const labelOf = (n: StepNode) => (n.kind === 'source' ? describeSource(n.name) : describeEvent(n.name)).label;

interface Props {
  request: RequestRow;
  requests: RequestRow[];
  client: CaptureClient;
  onOpenRequest: (index: number) => void;
}

export function Explorer({ request, requests, client, onOpenRequest }: Props) {
  const [tree, setTree] = useState<StepNode | null>(null);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedKey, setSelectedKey] = useState('');
  const [zoomKey, setZoomKey] = useState('');
  const [hideInstant, setHideInstant] = useState(true);
  const [showFlame, setShowFlame] = useState(true);
  // Until the divider under the flame chart is dragged, the chart takes what it needs up to a limit.
  const [flameHeight, setFlameHeight] = useStoredSize('flame');
  const flameBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    setTree(null);
    setError('');
    setZoomKey('');
    client.tree(request.index).then(
      (t) => {
        if (!live) return;
        const path = slowestPath(t);
        setTree(t);
        setExpanded(new Set(path.expand));
        setSelectedKey(path.target.key);
      },
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [client, request.index]);

  const index = useMemo(() => (tree ? indexTree(tree) : null), [tree]);
  const view = (zoomKey && index?.byKey.get(zoomKey)) || tree;
  const rows = useMemo(() => (view ? flatten(view, expanded, hideInstant) : []), [view, expanded, hideInstant]);
  const selectedPos = rows.findIndex((r) => r.node.key === selectedKey);
  const selectedNode = index?.byKey.get(selectedKey) ?? null;
  const crumbs = useMemo(() => (index && view ? [...ancestors(index, view.key), view] : []), [index, view]);

  const hiddenCount = useMemo(() => {
    if (!view || !hideInstant) return 0;
    let n = 0;
    const walk = (node: StepNode) => {
      for (const ch of node.children) {
        if (!isNotable(ch)) n++;
        else walk(ch);
      }
    };
    walk(view);
    return n;
  }, [view, hideInstant]);

  const toggle = (key: string, open?: boolean) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open ?? !next.has(key)) next.add(key);
      else next.delete(key);
      return next;
    });

  /** Select a step and open the tree down to it. */
  const reveal = (node: StepNode) => {
    if (!index) return;
    setExpanded((prev) => new Set([...prev, ...ancestors(index, node.key).map((a) => a.key)]));
    setSelectedKey(node.key);
  };

  const zoomTo = (node: StepNode | null) => {
    if (!tree) return;
    const key = !node || node === tree ? '' : node.key;
    setZoomKey(key);
    if (node) {
      setExpanded((prev) => new Set([...prev, node.key]));
      // Keep the selection inside what is now on screen.
      if (index && node !== tree && selectedKey !== node.key && !ancestors(index, selectedKey).includes(node)) setSelectedKey(node.key);
    }
  };

  const zoomOut = () => {
    if (!index || !view || view === tree) return;
    zoomTo(index.parent.get(view.key) ?? null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!rows.length) return;
    const row = selectedPos >= 0 ? rows[selectedPos] : null;
    const move = (pos: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, pos))];
      if (r) setSelectedKey(r.node.key);
    };
    switch (e.key) {
      case 'ArrowDown':
        move(selectedPos + 1);
        break;
      case 'ArrowUp':
        move(selectedPos - 1);
        break;
      case 'ArrowRight':
        if (row?.expandable && !expanded.has(row.node.key)) toggle(row.node.key, true);
        else if (row?.expandable) move(selectedPos + 1);
        break;
      case 'ArrowLeft': {
        const parent = row && index ? index.parent.get(row.node.key) : null;
        if (row && expanded.has(row.node.key) && row.expandable) toggle(row.node.key, false);
        else if (parent && row!.node !== view) setSelectedKey(parent.key);
        break;
      }
      case 'Enter':
        if (row && row.node.duration >= 1) zoomTo(row.node);
        break;
      case 'Escape':
      case 'Backspace':
        zoomOut();
        break;
      case 'Home':
        move(0);
        break;
      case 'End':
        move(rows.length - 1);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const goSlowest = () => {
    if (!view) return;
    const path = slowestPath(view);
    setExpanded((prev) => new Set([...prev, ...path.expand]));
    setSelectedKey(path.target.key);
  };

  const expandAll = () => {
    if (!view) return;
    const keys: string[] = [];
    const walk = (n: StepNode) => {
      if (n.children.length) keys.push(n.key);
      n.children.forEach(walk);
    };
    walk(view);
    setExpanded((prev) => new Set([...prev, ...keys]));
  };

  const exportTrace = () => {
    client.trace(request.index).then(
      (text) => download(`request-${request.sourceId}-trace.json`, text, 'application/json'),
      (e: Error) => setError(e.message),
    );
  };

  const viewStart = view?.start ?? 0;
  const viewDur = Math.max(1, view?.duration ?? 1);

  return (
    <div className="explorer">
      <div className="reqsummary">
        <div className="requrl">
          <span className="method">{request.method || 'GET'}</span> {request.url}
        </div>
        <div className="chips">
          <span className="chip strong">{ms(request.duration)}</span>
          {request.status ? <span className={`chip ${request.status >= 400 ? 'bad' : ''}`}>HTTP {request.status}</span> : null}
          {request.error ? (
            <span className="chip bad" title={describeError(request.error)}>
              {request.error}
            </span>
          ) : null}
          {request.beforeCapture ? (
            <span className="chip warn" title="The browser lists requests that already exist when logging starts. Everything this one did before then, including setting up its connection, is not in the capture; times here cover only the part inside it.">
              already running for {ms(request.beforeCapture)} when the capture began
            </span>
          ) : null}
          {request.unfinished ? <span className="chip warn">unfinished when capture ended</span> : null}
          {request.protocol ? <span className="chip">{request.protocol}</span> : null}
          {request.bytes ? <span className="chip">{bytes(request.bytes)}</span> : null}
          {request.mime ? <span className="chip">{request.mime}</span> : null}
          {request.priority ? <span className="chip">priority {request.priority.toLowerCase()}</span> : null}
          <span className="chip muted">started at {(request.start / 1000).toFixed(3)} s</span>
          <span className="chip muted" title="Chrome's id for this request, as shown in other NetLog tools">
            id {request.sourceId}
          </span>
        </div>
        <StageBreakdown stages={request.stages} />
      </div>

      <div className="treebar">
        <button type="button" onClick={goSlowest} title="Open the tree down to the step that took the most time">
          Slowest path
        </button>
        <button type="button" onClick={expandAll}>
          Expand all
        </button>
        <button type="button" onClick={() => view && setExpanded(new Set([view.key]))}>
          Collapse
        </button>
        <button
          type="button"
          disabled={!selectedNode || selectedNode === view || selectedNode.duration < 1}
          onClick={() => selectedNode && zoomTo(selectedNode)}
          title="Make the selected step fill the time axis (Enter)"
        >
          Zoom in
        </button>
        <button type="button" disabled={!view || view === tree} onClick={zoomOut} title="Back out one level (Esc)">
          Zoom out
        </button>
        <label className="check" title="Steps that took less than a millisecond and did not fail">
          <input type="checkbox" checked={hideInstant} onChange={(e) => setHideInstant(e.target.checked)} />
          Hide instant steps{hiddenCount ? ` (${hiddenCount})` : ''}
        </label>
        <label className="check">
          <input type="checkbox" checked={showFlame} onChange={(e) => setShowFlame(e.target.checked)} />
          Flame chart
        </label>
        <span className="spacer" />
        <button type="button" onClick={exportTrace} title="Download this request's steps as a trace file that ui.perfetto.dev can open. The file names this request's URL and server addresses as captured.">
          Export trace
        </button>
      </div>

      {crumbs.length > 1 ? (
        <nav className="crumbs" aria-label="Zoomed into">
          {crumbs.map((c, i) => (
            <span key={c.key}>
              {i ? <span className="sep">›</span> : null}
              {i < crumbs.length - 1 ? (
                <button type="button" className="crumb" onClick={() => zoomTo(c)} title={c.name}>
                  {labelOf(c)}
                </button>
              ) : (
                <strong title={c.name}>
                  {labelOf(c)} <span className="muted">({ms(c.duration)})</span>
                </strong>
              )}
            </span>
          ))}
        </nav>
      ) : null}

      {error ? <div className="notice bad">{error}</div> : null}
      {!tree && !error ? <div className="notice">Loading steps…</div> : null}

      {view && showFlame ? (
        <>
          <div ref={flameBox} className="flamebox" style={flameHeight === null ? { maxHeight: FLAME_DEFAULT_MAX } : { height: flameHeight }}>
            <FlameChart root={view} selectedKey={selectedKey} hideInstant={hideInstant} onSelect={reveal} onZoom={(n) => zoomTo(n)} />
          </div>
          <Divider
            orientation="horizontal"
            label="Resize the flame chart"
            onDrag={(delta) => setFlameHeight(Math.round(Math.min(FLAME_MAX, Math.max(FLAME_MIN, (flameHeight ?? flameBox.current?.offsetHeight ?? FLAME_DEFAULT_MAX) + delta))))}
            onReset={() => setFlameHeight(null)}
          />
        </>
      ) : null}

      <SplitPane id="steps" direction="column" className="explorer-body" initial={0.45} min={90} label="Resize the step list and the step detail">
        <div className="treepart">
      <div className="steprow stephead">
        <span>
          Step <span className="faint">· ↑ ↓ move · → open · ← close · Enter zoom in · Esc zoom out</span>
        </span>
        <span className="num">Total</span>
        <span className="num" title="Time in this step not accounted for by any step underneath it">
          Self
        </span>
        <span>When{view && view !== tree ? ', within the zoomed step' : ', within the request'}</span>
      </div>

      <VirtualList
        className="stepbody"
        label="Steps of this request"
        count={rows.length}
        rowHeight={ROW_HEIGHT}
        focusIndex={selectedPos}
        onKeyDown={onKeyDown}
        render={(i) => {
          const { node, depth, expandable } = rows[i];
          const isOpen = expanded.has(node.key);
          const isSource = node.kind === 'source';
          const info = isSource ? describeSource(node.name) : describeEvent(node.name);
          const stage = isSource ? '' : stageOf(node.name);
          const a = Math.max(node.start, viewStart);
          const b = Math.min(node.end, viewStart + viewDur);
          const left = ((a - viewStart) / viewDur) * 100;
          const width = (Math.max(0, b - a) / viewDur) * 100;
          const desc = isSource ? shortDesc(node) : '';
          return (
            <div
              key={node.key}
              role="option"
              aria-selected={node.key === selectedKey}
              className={`steprow ${node.key === selectedKey ? 'selected' : ''} ${isSource ? 'is-source' : ''}`}
              onClick={() => setSelectedKey(node.key)}
              onDoubleClick={() => node.duration >= 1 && zoomTo(node)}
              title={info.what || undefined}
            >
              <span className="steplabel" style={{ paddingLeft: depth * 14 }}>
                <button
                  type="button"
                  className="caret"
                  tabIndex={-1}
                  aria-label={isOpen ? 'Collapse' : 'Expand'}
                  style={{ visibility: expandable ? 'visible' : 'hidden' }}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggle(node.key);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  {isOpen ? '▾' : '▸'}
                </button>
                {isSource ? <span className="srcmark" /> : <span className={`dot ${stage ? `stage-${stage}` : 'stage-none'}`} />}
                <span className="plain">
                  {info.label}
                  {node.kind === 'group' ? ` × ${node.count}` : ''}
                </span>
                {desc ? <span className="desc">{desc}</span> : null}
                {node.error ? <span className="tag bad">{node.error}</span> : null}
                {node.open ? <span className="tag warn">never finished</span> : null}
                {node.preexisting ? (
                  <span className="tag" title="Already existed when this request started, so the request did not pay to set it up">
                    reused
                  </span>
                ) : null}
                {node.shared && !node.preexisting ? (
                  <span className="tag" title="Other requests in this capture use it too">
                    shared
                  </span>
                ) : null}
                <span className="raw">{node.name}</span>
              </span>
              <span className={`num ${node.duration < 1 ? 'muted' : 'strong'}`}>{ms(node.duration)}</span>
              <span className={`num ${node.self < 1 ? 'faint' : ''}`}>{node.self >= 1 ? ms(node.self) : '·'}</span>
              <span className="track" title={`${ms(node.start - viewStart)} in, lasting ${ms(node.duration)} (${percent(node.duration, viewDur)})`}>
                <span
                  className={`bar ${isSource ? 'bar-source' : stage ? `stage-${stage}` : 'stage-none'}`}
                  style={{ left: `${Math.min(99.5, Math.max(0, left))}%`, width: `max(2px, ${Math.min(100, width)}%)` }}
                />
              </span>
            </div>
          );
        }}
      />

        </div>
        <div className="detailpart">
      {selectedNode && tree && index ? (
        <StepDetail
          node={selectedNode}
          parent={index.parent.get(selectedNode.key) ?? null}
          root={tree}
          client={client}
          requests={requests}
          currentRequest={request.index}
          onOpenRequest={onOpenRequest}
        />
      ) : null}
        </div>
      </SplitPane>
    </div>
  );
}
