import type { Capture } from './capture';
import type { StepNode } from './types';

/**
 * Export to Chrome's trace-event JSON, which ui.perfetto.dev and chrome://tracing open.
 * Every source becomes a track and every step a slice on it, so the capture can be
 * explored as a flame chart there.
 */

function sourcesOfTree(node: StepNode, out: Set<number>): Set<number> {
  if (node.kind === 'source') out.add(node.sourceIndex);
  for (const ch of node.children) sourcesOfTree(ch, out);
  return out;
}

/**
 * Yields the pieces of the JSON document. `sources` limits the export to those source
 * indexes (e.g. one request's tree); omit it for the whole capture.
 */
export function* traceChunks(capture: Capture, sources?: Iterable<number>): Generator<string> {
  const d = capture.d;
  const list = sources ? [...sources] : d.srcId.map((_, i) => i).filter((s) => d.srcCount[s] > 0);
  list.sort((a, b) => d.srcFirstEv[a] - d.srcFirstEv[b]);

  yield '{"displayTimeUnit":"ms","traceEvents":[\n';
  let first = true;
  let buf: string[] = [];
  const push = (obj: unknown) => {
    buf.push((first ? '' : ',\n') + JSON.stringify(obj));
    first = false;
  };
  for (let order = 0; order < list.length; order++) {
    const s = list[order];
    if (d.srcSpanStart[s] === d.srcSpanStart[s + 1]) continue;
    const type = capture.sourceTypeName(d.srcType[s]);
    const desc = d.srcDesc[s] ? ` ${d.srcDesc[s].slice(0, 80)}` : '';
    push({ ph: 'M', pid: 1, tid: s, name: 'thread_name', args: { name: `${type} ${d.srcId[s]}${desc}` } });
    push({ ph: 'M', pid: 1, tid: s, name: 'thread_sort_index', args: { sort_index: order } });
    for (let sp = d.srcSpanStart[s]; sp < d.srcSpanStart[s + 1]; sp++) {
      const args: Record<string, unknown> = { source_id: d.srcId[s] };
      if (d.sErr[sp]) args.net_error = capture.netErrorName(d.sErr[sp]);
      if (d.sEndEv[sp] === -1) args.unfinished = true;
      push({
        ph: 'X',
        pid: 1,
        tid: s,
        cat: type,
        name: capture.eventTypeName(d.sType[sp]),
        ts: Math.round(capture.rel(d.sStart[sp]) * 1000),
        dur: Math.max(1, Math.round((d.sEnd[sp] - d.sStart[sp]) * 1000)),
        args,
      });
    }
    if (buf.length >= 2000) {
      yield buf.join('');
      buf = [];
    }
  }
  if (buf.length) yield buf.join('');
  yield '\n]}\n';
}

/** Trace of just the sources involved in one request. */
export function requestTrace(capture: Capture, requestIndex: number): string {
  const sources = sourcesOfTree(capture.requestTree(requestIndex), new Set<number>());
  return [...traceChunks(capture, sources)].join('');
}
