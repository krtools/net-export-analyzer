import type { Capture } from './capture';
import type { StepNode } from './types';

/**
 * Many request trees folded into one: steps with the same name in the same position are
 * merged and their times added. The result reads like a profiler's flame graph, showing
 * which kinds of step the time went into across all the requests.
 *
 * Every millisecond of a request is given to exactly one step, the most specific one
 * running at that moment, so the widths add up to real elapsed time and work done in
 * parallel is not counted twice.
 */
export interface AggregateNode {
  name: string;
  kind: 'source' | 'span';
  /** Time attributed to this step itself, summed across requests, ms. */
  self: number;
  /** self plus everything underneath, ms. This is the width in the graph. */
  total: number;
  /** How many times the step occurred. */
  count: number;
  /** How many requests it occurred in. */
  requests: number;
  children: AggregateNode[];
}

export interface AggregateResult {
  root: AggregateNode;
  /** Requests folded in. */
  included: number;
  /** Requests asked for. When larger than `included`, only the slowest were used. */
  requested: number;
}

/** Steps that only mark something as existing. They are never "where the time went". */
const PASSIVE = new Set(['SOCKET_ALIVE', 'SOCKET_IN_USE', 'HTTP2_SESSION', 'QUIC_SESSION', 'HTTP3_SESSION']);

/**
 * Splits a request's lifetime among its steps. Returns ms per node; time no step claims
 * goes to the root.
 */
export function ownTimes(tree: StepNode): Map<StepNode, number> {
  interface Item {
    node: StepNode;
    a: number;
    b: number;
    depth: number;
  }
  const items: Item[] = [];
  const windows: [number, number][] = [];
  const pending: { node: StepNode; depth: number }[] = [];

  const walk = (node: StepNode, depth: number, inRoot: boolean) => {
    const here = node.kind === 'source' ? node === tree : inRoot;
    if (node.kind !== 'source' && !PASSIVE.has(node.name) && node.end > node.start) {
      if (here) {
        items.push({ node, a: node.start, b: node.end, depth });
        if (node.name === 'HTTP_STREAM_REQUEST') windows.push([node.start, node.end]);
      } else {
        pending.push({ node, depth });
      }
    }
    for (const ch of node.children) walk(ch, depth + 1, here);
  };
  walk(tree, 0, true);

  // Connection work only counts while the request was waiting for a connection; the
  // rest of the time a shared connection is busy on other requests' behalf.
  for (const { node, depth } of pending) {
    for (const [wa, wb] of windows) {
      const a = Math.max(node.start, wa);
      const b = Math.min(node.end, wb);
      if (b > a) items.push({ node, a, b, depth });
    }
  }

  const own = new Map<StepNode, number>();
  const bounds: { t: number; open: boolean; item: Item }[] = [];
  for (const item of items) {
    bounds.push({ t: item.a, open: true, item }, { t: item.b, open: false, item });
  }
  bounds.sort((x, y) => x.t - y.t || Number(x.open) - Number(y.open));
  const active = new Set<Item>();
  let prev = tree.start;
  const give = (to: number) => {
    if (to <= prev) return;
    let best: Item | null = null;
    for (const it of active) {
      if (!best || it.depth > best.depth || (it.depth === best.depth && it.a > best.a)) best = it;
    }
    const node = best ? best.node : tree;
    own.set(node, (own.get(node) ?? 0) + (to - prev));
    prev = to;
  };
  for (const b of bounds) {
    give(Math.min(b.t, tree.end));
    if (b.open) active.add(b.item);
    else active.delete(b.item);
  }
  give(tree.end);
  return own;
}

interface Building extends AggregateNode {
  byKey: Map<string, Building>;
  lastRequest: number;
}

function make(name: string, kind: 'source' | 'span'): Building {
  return { name, kind, self: 0, total: 0, count: 0, requests: 0, children: [], byKey: new Map(), lastRequest: -1 };
}

export function buildAggregate(capture: Capture, requestIndices: number[], maxRequests = 2000): AggregateResult {
  const rows = capture.requests();
  let picked = requestIndices;
  if (picked.length > maxRequests) {
    // The slowest requests are where the time is; the long tail of quick ones adds little.
    picked = [...picked].sort((a, b) => rows[b].duration - rows[a].duration).slice(0, maxRequests);
  }

  const root = make('All requests', 'source');
  const add = (into: Building, node: StepNode, req: number, own: Map<StepNode, number>) => {
    const kind = node.kind === 'source' ? 'source' : 'span';
    const key = `${kind}:${node.name}`;
    let b = into.byKey.get(key);
    if (!b) {
      b = make(node.name, kind);
      into.byKey.set(key, b);
      into.children.push(b);
    }
    b.self += own.get(node) ?? 0;
    b.count += node.kind === 'group' ? node.count : 1;
    if (b.lastRequest !== req) {
      b.lastRequest = req;
      b.requests++;
    }
    for (const ch of node.children) add(b, ch, req, own);
  };
  for (const index of picked) {
    const tree = capture.requestTree(index);
    add(root, tree, index, ownTimes(tree));
    root.count++;
    root.requests++;
  }

  const finish = (b: Building): AggregateNode | null => {
    const children = b.children
      .map((c) => finish(c as Building))
      .filter((c): c is AggregateNode => c !== null)
      .sort((x, y) => y.total - x.total);
    let total = b.self;
    for (const c of children) total += c.total;
    // Branches that received no time would only be clutter.
    if (total <= 0 && b !== root) return null;
    return { name: b.name, kind: b.kind, self: b.self, total, count: b.count, requests: b.requests, children };
  };
  return { root: finish(root)!, included: picked.length, requested: requestIndices.length };
}
