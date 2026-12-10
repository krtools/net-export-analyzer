import { describe, expect, it } from 'vitest';
import { textSource } from '../src/core/lineReader';
import { loadCapture } from '../src/core/parser';
import { STAGES, type StepNode } from '../src/core/types';
import { CONN, CTRL, dep, freshRequest, JOB, netlogText, REQ, SOCK, type Ev, type Src } from './helpers';

const load = (events: Ev[]) => loadCapture(textSource(netlogText(events)));

const stagesOf = (row: { stages: number[] }) =>
  Object.fromEntries(STAGES.map((s, i) => [s.id, row.stages[i]]).filter(([, v]) => (v as number) > 0));

/** Indented outline of a tree, for readable assertions. */
function outline(node: StepNode, depth = 0): string[] {
  const label = node.kind === 'source' ? `[${node.name}]` : node.kind === 'group' ? `${node.name} x${node.count}` : node.name;
  return [`${'  '.repeat(depth)}${label} ${node.duration}`, ...node.children.flatMap((c) => outline(c, depth + 1))];
}

function find(node: StepNode, name: string): StepNode {
  const hit = findAll(node, name)[0];
  if (!hit) throw new Error(`no node ${name}`);
  return hit;
}

function findAll(node: StepNode, name: string): StepNode[] {
  return [...(node.name === name ? [node] : []), ...node.children.flatMap((c) => findAll(c, name))];
}

describe('request rows', () => {
  it('extracts what the table shows', async () => {
    const [row] = (await load(freshRequest('https://example.test/styles/site.css?v=2'))).requests();
    expect(row).toMatchObject({
      index: 0,
      sourceId: 10,
      url: 'https://example.test/styles/site.css?v=2',
      host: 'example.test',
      path: '/styles/site.css?v=2',
      method: 'GET',
      status: 200,
      protocol: 'h2',
      mime: 'text/css',
      bytes: 633,
      priority: 'HIGHEST',
      error: '',
      start: 0,
      duration: 500,
      unfinished: false,
    });
  });

  it('names the network error a request ended with', async () => {
    const events: Ev[] = [
      [0, '+', REQ, 'REQUEST_ALIVE', { url: 'https://example.test/' }],
      [40, '-', REQ, 'REQUEST_ALIVE', { net_error: -101 }],
    ];
    expect((await load(events)).requests()[0].error).toBe('ERR_CONNECTION_RESET');
  });

  it('orders requests by start time', async () => {
    const other: Src = { id: 20, type: 'URL_REQUEST' };
    const events: Ev[] = [
      [5, '+', other, 'REQUEST_ALIVE', { url: 'https://b.test/' }],
      ...freshRequest().map((e): Ev => [e[0] + 7, e[1], e[2], e[3], e[4]]),
      [900, '-', other, 'REQUEST_ALIVE'],
    ];
    const rows = (await load(events)).requests();
    expect(rows.map((r) => r.host)).toEqual(['b.test', 'example.test']);
    expect(rows.map((r) => r.index)).toEqual([0, 1]);
  });
});

describe('requests that were already running when the capture began', () => {
  // What net-export writes first: an "alive" marker per existing request, stamped with
  // its creation time, here 10 minutes and 3 seconds before the capture starts.
  const old: Src = { id: 1, type: 'URL_REQUEST' };
  const older: Src = { id: 2, type: 'URL_REQUEST' };
  const shifted = (by: number) => freshRequest().map((e): Ev => [e[0] + by, e[1], e[2], e[3], e[4]]);
  const events = (): Ev[] => [
    [1_000, '+', older, 'REQUEST_ALIVE', { url: 'https://stream.example.test/live' }],
    [598_000, '+', old, 'REQUEST_ALIVE', { url: 'https://poll.example.test/wait' }],
    ...shifted(601_000),
    [601_200, '-', old, 'REQUEST_ALIVE'],
  ];

  it('times the capture from when logging really started', async () => {
    const capture = await load(events());
    expect(capture.summary().durationMs).toBe(500);
    expect(capture.summary().startWallClockMs).toBe(1_700_000_000_000 + 601_000);
  });

  it('keeps those requests, counted from the start of the capture, and says how long they had been running', async () => {
    const rows = (await load(events())).requests();
    expect(rows.map((r) => [r.host, r.start, r.duration, r.beforeCapture, r.unfinished])).toEqual([
      ['stream.example.test', 0, 0, 600_000, true],
      ['poll.example.test', 0, 200, 3_000, false],
      ['example.test', 0, 500, 0, false],
    ]);
  });

  it('leaves a capture taken from browser start-up alone', async () => {
    // Markers a few milliseconds apart are the browser starting, not a head start.
    const capture = await load([[0, '+', old, 'REQUEST_ALIVE', { url: 'https://a.example.test/' }], ...shifted(40), [600, '-', old, 'REQUEST_ALIVE']]);
    expect(capture.summary().durationMs).toBe(600);
    expect(capture.requests().map((r) => [r.start, r.beforeCapture])).toEqual([
      [0, 0],
      [40, 0],
    ]);
  });

  it('mentions it when judging how far to trust the capture', async () => {
    const { analyze } = await import('../src/core/findings');
    const note = analyze(await load(events())).find((f) => f.id === 'capture-quality')!;
    expect(note.detail).toMatch(/2 requests were already under way when the capture began/);
  });
});

describe('stage attribution', () => {
  it('splits a fresh-connection request across stages and accounts for every millisecond', async () => {
    const [row] = (await load(freshRequest())).requests();
    expect(stagesOf(row)).toEqual({
      other: 10, // 0-10: nothing logged
      dns: 20, // 10-30
      connect: 40, // 30-70
      tls: 80, // 70-150
      send: 2, // 150-152
      wait: 248, // 152-400
      download: 100, // 400-500
    });
    expect(row.stages.reduce((a, b) => a + b, 0)).toBe(row.duration);
  });

  it('does not charge a reused connection\'s old handshake to the request', async () => {
    const second: Src = { id: 30, type: 'URL_REQUEST' };
    const job2: Src = { id: 31, type: 'HTTP_STREAM_JOB' };
    const events: Ev[] = [
      ...freshRequest(),
      [600, '+', second, 'REQUEST_ALIVE', { url: 'https://example.test/b' }],
      [600, '+', second, 'HTTP_STREAM_REQUEST'],
      [600, '+', job2, 'HTTP_STREAM_JOB'],
      [601, '.', job2, 'SOCKET_POOL_BOUND_TO_SOCKET', dep(SOCK)],
      [601, '+', SOCK, 'SOCKET_IN_USE', dep(job2)],
      [601, '-', job2, 'HTTP_STREAM_JOB'],
      [601, '.', second, 'HTTP_STREAM_REQUEST_BOUND_TO_JOB', dep(job2)],
      [601, '-', second, 'HTTP_STREAM_REQUEST'],
      [601, '+', second, 'HTTP_TRANSACTION_READ_HEADERS'],
      [650, '-', second, 'HTTP_TRANSACTION_READ_HEADERS'],
      [650, '-', second, 'REQUEST_ALIVE'],
      [650, '-', SOCK, 'SOCKET_IN_USE'],
    ];
    const capture = await load(events);
    const row = capture.requests()[1];
    expect(stagesOf(row)).toEqual({ queue: 1, wait: 49 });

    const tree = capture.requestTree(1);
    const socket = find(tree, 'SOCKET');
    expect(socket.preexisting).toBe(true);
    expect(socket.shared).toBe(true);
    // The TCP connect and TLS handshake happened before this request existed.
    expect(socket.hiddenSteps).toBe(2);
    expect(findAll(tree, 'SSL_CONNECT')).toEqual([]);
    expect(find(tree, 'SOCKET_ALIVE').start).toBe(600);
  });

  it('keeps parallel work from being counted twice', async () => {
    // DNS and TCP connect overlap for 10 ms (two racing attempts); total must still be the duration.
    const events: Ev[] = [
      [0, '+', REQ, 'REQUEST_ALIVE', { url: 'https://example.test/' }],
      [0, '+', REQ, 'HTTP_STREAM_REQUEST'],
      [0, '.', REQ, 'HTTP_STREAM_REQUEST_BOUND_TO_JOB', dep(JOB)],
      [0, '+', JOB, 'HTTP_STREAM_JOB'],
      [0, '.', JOB, 'SOCKET_POOL_BOUND_TO_CONNECT_JOB', dep(CONN)],
      [0, '+', CONN, 'HOST_RESOLVER_MANAGER_REQUEST'],
      [20, '.', CONN, 'TRANSPORT_CONNECT_JOB_CONNECT_ATTEMPT', dep(SOCK)],
      [20, '+', SOCK, 'TCP_CONNECT'],
      [30, '-', CONN, 'HOST_RESOLVER_MANAGER_REQUEST'],
      [50, '-', SOCK, 'TCP_CONNECT'],
      [50, '-', JOB, 'HTTP_STREAM_JOB'],
      [50, '-', REQ, 'HTTP_STREAM_REQUEST'],
      [60, '-', REQ, 'REQUEST_ALIVE'],
    ];
    const [row] = (await load(events)).requests();
    expect(row.stages.reduce((a, b) => a + b, 0)).toBe(60);
    expect(stagesOf(row)).toEqual({ dns: 20, connect: 30, other: 10 });
  });
});

describe('step tree', () => {
  it('nests connection work under the step that was waiting for it', async () => {
    const tree = (await load(freshRequest())).requestTree(0);
    expect(outline(tree)).toEqual([
      '[URL_REQUEST] 500',
      '  REQUEST_ALIVE 500',
      '    URL_REQUEST_START_JOB 400',
      '      HTTP_STREAM_REQUEST 140',
      '        [HTTP_STREAM_JOB_CONTROLLER] 140',
      '          HTTP_STREAM_JOB_CONTROLLER 140',
      '            [HTTP_STREAM_JOB] 140',
      '              HTTP_STREAM_JOB 140',
      '                [SSL_CONNECT_JOB] 140',
      '                  CONNECT_JOB 140',
      '                    TRANSPORT_CONNECT_JOB_CONNECT 60',
      '                      HOST_RESOLVER_MANAGER_REQUEST 20',
      '                      [SOCKET] 120',
      '                        SOCKET_ALIVE 120',
      '                          TCP_CONNECT 40',
      '                          SSL_CONNECT 80',
      '      HTTP_TRANSACTION_SEND_REQUEST 2',
      '      HTTP_TRANSACTION_READ_HEADERS 248',
      '    HTTP_TRANSACTION_READ_BODY 100',
    ]);
  });

  it('describes sources and flags the ones that outlive the request', async () => {
    const tree = (await load(freshRequest())).requestTree(0);
    expect(tree.desc).toBe('https://example.test/a');
    const socket = find(tree, 'SOCKET');
    expect(socket.desc).toBe('192.0.2.1:443');
    expect(socket.preexisting).toBe(false);
    expect(socket.shared).toBe(false);
    expect(find(tree, 'HTTP_STREAM_JOB_CONTROLLER').desc).toBe('https://example.test/a');
  });

  it('computes self time, counting work a nested source does after its parent step ended', async () => {
    const tree = (await load(freshRequest())).requestTree(0);
    // 0-10 before anything else starts.
    expect(find(tree, 'URL_REQUEST_START_JOB').self).toBe(10);
    // The TLS handshake (70-150) runs on the socket, which hangs under the TCP-connect
    // step that ended at 70. CONNECT_JOB must not report those 80 ms as unexplained.
    expect(findAll(tree, 'CONNECT_JOB')[0].self).toBe(0);
    expect(find(tree, 'TCP_CONNECT').self).toBe(40);
    expect(find(tree, 'HTTP_TRANSACTION_READ_HEADERS').self).toBe(248);
  });

  it('closes steps that end out of nesting order', async () => {
    const events: Ev[] = [
      [0, '+', REQ, 'CORS_REQUEST'],
      [0, '+', REQ, 'REQUEST_ALIVE', { url: 'https://example.test/' }],
      [90, '-', REQ, 'CORS_REQUEST'],
      [100, '-', REQ, 'REQUEST_ALIVE'],
    ];
    const tree = (await load(events)).requestTree(0);
    expect(outline(tree)).toEqual(['[URL_REQUEST] 100', '  CORS_REQUEST 90', '    REQUEST_ALIVE 100']);
    expect(find(tree, 'REQUEST_ALIVE').open).toBe(false);
  });

  it('marks steps that never ended and runs them to the source\'s last event', async () => {
    const events: Ev[] = [
      [0, '+', REQ, 'REQUEST_ALIVE', { url: 'https://example.test/' }],
      [10, '+', REQ, 'HTTP_TRANSACTION_READ_HEADERS'],
      [70, '.', REQ, 'URL_REQUEST_JOB_BYTES_READ', { byte_count: 1 }],
    ];
    const capture = await load(events);
    const tree = capture.requestTree(0);
    const headers = find(tree, 'HTTP_TRANSACTION_READ_HEADERS');
    expect(headers.open).toBe(true);
    expect(headers.duration).toBe(60);
    expect(capture.requests()[0].unfinished).toBe(true);
  });

  it('folds long runs of identical steps into one row', async () => {
    const reads: Ev[] = [];
    for (let i = 0; i < 40; i++) {
      reads.push([100 + i * 2, '+', REQ, 'HTTP_TRANSACTION_READ_BODY'], [101 + i * 2, '-', REQ, 'HTTP_TRANSACTION_READ_BODY']);
    }
    const events: Ev[] = [
      [0, '+', REQ, 'REQUEST_ALIVE', { url: 'https://example.test/' }],
      ...reads,
      [200, '-', REQ, 'REQUEST_ALIVE'],
    ];
    const tree = (await load(events)).requestTree(0);
    expect(outline(tree)).toEqual(['[URL_REQUEST] 200', '  REQUEST_ALIVE 200', '    HTTP_TRANSACTION_READ_BODY x40 40']);
    expect(find(tree, 'REQUEST_ALIVE').self).toBe(160);
  });

  it('keeps process-wide singletons out of request trees', async () => {
    const nqe: Src = { id: 2, type: 'NETWORK_QUALITY_ESTIMATOR' };
    const events: Ev[] = [
      [0, '+', REQ, 'REQUEST_ALIVE', { url: 'https://example.test/', ...dep(nqe) }],
      [1, '+', nqe, 'SOCKET_ALIVE', dep(REQ)],
      [9, '-', nqe, 'SOCKET_ALIVE'],
      [10, '-', REQ, 'REQUEST_ALIVE'],
    ];
    const tree = (await load(events)).requestTree(0);
    expect(findAll(tree, 'NETWORK_QUALITY_ESTIMATOR')).toEqual([]);
  });

  it('shows a job once, under its controller, when both link to the request', async () => {
    const tree = (await load(freshRequest())).requestTree(0);
    expect(findAll(tree, 'HTTP_STREAM_JOB').filter((n) => n.kind === 'source')).toHaveLength(1);
    expect(findAll(tree, 'SOCKET').filter((n) => n.kind === 'source')).toHaveLength(1);
    expect(find(tree, 'HTTP_STREAM_JOB_CONTROLLER').children[0].children.map((c) => c.name)).toEqual(['HTTP_STREAM_JOB']);
    void CTRL;
  });
});
