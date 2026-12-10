import { describe, expect, it } from 'vitest';
import { forEachLine, textSource } from '../src/core/lineReader';
import { loadCapture } from '../src/core/parser';
import { chunkedSource, constants, eventJson, freshRequest, netlogJsonl, netlogText, REQ, type Ev } from './helpers';

describe('forEachLine', () => {
  const collect = async (text: string, chunk: number) => {
    const lines: [string, number][] = [];
    const dec = new TextDecoder();
    await forEachLine(chunkedSource(text, chunk), (line, offset) => lines.push([dec.decode(line), offset]));
    return lines;
  };

  it('reports each line with its byte offset, whatever the chunking', async () => {
    const text = 'alpha\nbeta\n\ngamma delta\nlast';
    const expected: [string, number][] = [
      ['alpha', 0],
      ['beta', 6],
      ['', 11],
      ['gamma delta', 12],
      ['last', 24],
    ];
    for (const chunk of [1, 2, 3, 5, 7, 64]) expect(await collect(text, chunk)).toEqual(expected);
  });

  it('keeps byte offsets exact when lines contain multi-byte characters', async () => {
    const text = 'héllo\nwörld\n';
    const lines = await collect(text, 2);
    expect(lines).toEqual([
      ['héllo', 0],
      ['wörld', 7],
    ]);
  });
});

describe('loadCapture', () => {
  it('reads a capture laid out the way Chrome writes it', async () => {
    const capture = await loadCapture(textSource(netlogText(freshRequest(), { polled: { hello: 1 } })));
    const s = capture.summary();
    expect(s.eventCount).toBe(freshRequest().length);
    expect(s.truncated).toBe(false);
    expect(s.badLines).toBe(0);
    expect(s.requestCount).toBe(1);
    expect(s.clientName).toBe('Test Browser');
    expect(s.captureMode).toBe('Default');
    expect(s.startWallClockMs).toBe(1_700_000_000_000);
    expect(s.durationMs).toBe(500);
    expect(capture.polledData).toEqual({ hello: 1 });
  });

  it('gives the same result when the file arrives in tiny chunks', async () => {
    const text = netlogText(freshRequest());
    const a = await loadCapture(textSource(text));
    const b = await loadCapture(chunkedSource(text, 17));
    expect(b.requests()).toEqual(a.requests());
    expect(b.requestTree(0)).toEqual(a.requestTree(0));
  });

  it('loads a capture cut short mid-event and says so', async () => {
    const full = netlogText(freshRequest(), { truncated: true });
    const cut = full.slice(0, full.length - 25); // chop into the last event
    const capture = await loadCapture(textSource(cut));
    const s = capture.summary();
    expect(s.truncated).toBe(true);
    expect(s.eventCount).toBe(freshRequest().length - 1);
    expect(s.badLines).toBe(0);
    expect(capture.requests()[0].unfinished).toBe(true);
  });

  it('loads a capture cut short on a line boundary', async () => {
    const capture = await loadCapture(textSource(netlogText(freshRequest().slice(0, 20), { truncated: true })));
    expect(capture.summary().truncated).toBe(true);
    expect(capture.summary().eventCount).toBe(20);
  });

  it('loads a capture saved as a single line', async () => {
    const events = freshRequest().map((e) => JSON.parse(eventJson(e)));
    const single = JSON.stringify({ constants, events, polledData: { x: 1 } });
    const capture = await loadCapture(textSource(single));
    const reference = await loadCapture(textSource(netlogText(freshRequest())));
    expect(capture.summary().eventCount).toBe(events.length);
    expect(capture.summary().truncated).toBe(false);
    expect(capture.requests()).toEqual(reference.requests());
    // Parameters must still be readable by position after the re-layout.
    const page = await capture.events(capture.requestTree(0).sourceIndex, 0, 500);
    expect(page.events[0].params).toEqual({ url: 'https://example.test/a', priority: 'HIGHEST' });
  });

  it('loads the .jsonl layout and gets the same result as the classic one', async () => {
    const classic = await loadCapture(textSource(netlogText(freshRequest(), { polled: { hello: 1 } })));
    for (const chunk of [1 << 20, 13]) {
      const capture = await loadCapture(chunkedSource(netlogJsonl(freshRequest(), { polled: { hello: 1 } }), chunk));
      const s = capture.summary();
      expect(s).toMatchObject({ eventCount: freshRequest().length, badLines: 0, truncated: false, hasConstants: true, clientName: 'Test Browser', requestCount: 1 });
      expect(capture.polledData).toEqual({ hello: 1 });
      expect(capture.requests()).toEqual(classic.requests());
      expect(capture.requestTree(0)).toEqual(classic.requestTree(0));
    }
  });

  it('reads event parameters back from a .jsonl file', async () => {
    const url = 'https://example.test/caf\u00e9';
    const events: Ev[] = [
      [0, '+', REQ, 'REQUEST_ALIVE', { url }],
      [9, '-', REQ, 'REQUEST_ALIVE', { net_error: -101 }],
    ];
    const capture = await loadCapture(chunkedSource(netlogJsonl(events), 11));
    const page = await capture.events(capture.requestTree(0).sourceIndex, 0, 9);
    expect(page.events.map((e) => [e.phase, e.name, e.params])).toEqual([
      ['begin', 'REQUEST_ALIVE', { url }],
      ['end', 'REQUEST_ALIVE', { net_error: -101 }],
    ]);
  });

  it('says a .jsonl capture was cut short when its end record is missing', async () => {
    const full = netlogJsonl(freshRequest(), { truncated: true });
    const whole = await loadCapture(textSource(full));
    expect(whole.summary()).toMatchObject({ truncated: true, eventCount: freshRequest().length, badLines: 0 });
    const cut = await loadCapture(textSource(full.slice(0, full.length - 20))); // chop into the last record
    expect(cut.summary()).toMatchObject({ truncated: true, eventCount: freshRequest().length - 1, badLines: 0 });
  });

  it('accepts .jsonl records written with other key order or spacing', async () => {
    const lines = [
      JSON.stringify({ constants, type: 'constants' }),
      ...freshRequest().map((ev, i) => (i % 2 ? JSON.stringify({ event: JSON.parse(eventJson(ev)), type: 'event' }) : `{ "type": "event", "event": ${eventJson(ev)} }`)),
      '{"type":"somethingNew","payload":1}',
      '{"type":"end"}',
    ];
    const capture = await loadCapture(textSource(lines.join('\n') + '\n'));
    const reference = await loadCapture(textSource(netlogText(freshRequest())));
    expect(capture.summary()).toMatchObject({ eventCount: freshRequest().length, badLines: 0, truncated: false });
    expect(capture.requests()).toEqual(reference.requests());
    // These records are stored whole, so reading parameters has to unwrap them.
    const page = await capture.events(capture.requestTree(0).sourceIndex, 0, 500);
    expect(page.events[0].params).toEqual({ url: 'https://example.test/a', priority: 'HIGHEST' });
    expect(page.events[1].params).toEqual({ url: 'https://example.test/a', method: 'GET' });
  });

  it('loads a bare line-delimited event stream, without names', async () => {
    const text = freshRequest().map(eventJson).join('\n') + '\n';
    const capture = await loadCapture(textSource(text));
    const s = capture.summary();
    expect(s.eventCount).toBe(freshRequest().length);
    expect(s.hasConstants).toBe(false);
    expect(s.truncated).toBe(false);
  });

  it('tolerates Windows line endings', async () => {
    const capture = await loadCapture(textSource(netlogText(freshRequest()).replace(/\n/g, '\r\n')));
    expect(capture.summary().eventCount).toBe(freshRequest().length);
    expect(capture.summary().badLines).toBe(0);
    expect(capture.requests()[0].status).toBe(200);
  });

  it('counts unreadable lines without giving up', async () => {
    const lines = netlogText(freshRequest()).split('\n');
    lines.splice(5, 0, '{"params":{"broken": ,},');
    const capture = await loadCapture(textSource(lines.join('\n')));
    expect(capture.summary().badLines).toBe(1);
    expect(capture.summary().eventCount).toBe(freshRequest().length);
  });

  it('reads event parameters back from the file by position', async () => {
    const url = 'https://example.test/café?q=日本';
    const events: Ev[] = [
      [0, '+', REQ, 'REQUEST_ALIVE', { url }],
      [5, '.', REQ, 'URL_REQUEST_JOB_BYTES_READ', { byte_count: 7 }],
      [9, '-', REQ, 'REQUEST_ALIVE', { net_error: -101 }],
    ];
    const capture = await loadCapture(chunkedSource(netlogText(events), 11));
    const page = await capture.events(capture.requestTree(0).sourceIndex, 0, 9);
    expect(page.total).toBe(3);
    expect(page.events.map((e) => [e.time, e.phase, e.name, e.params])).toEqual([
      [0, 'begin', 'REQUEST_ALIVE', { url }],
      [5, 'none', 'URL_REQUEST_JOB_BYTES_READ', { byte_count: 7 }],
      [9, 'end', 'REQUEST_ALIVE', { net_error: -101 }],
    ]);
    const windowed = await capture.events(capture.requestTree(0).sourceIndex, 4, 6);
    expect(windowed.events.map((e) => e.name)).toEqual(['URL_REQUEST_JOB_BYTES_READ']);
  });
});
