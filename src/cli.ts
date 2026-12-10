/**
 * Command-line access to the analysis, without the viewer.
 *
 *   npm run cli -- capture.json                       quick summary
 *   npm run cli -- capture.json --report report.md    Markdown report
 *   npm run cli -- capture.json --digest digest.json  compact JSON for an LLM
 *   npm run cli -- capture.json --trace trace.json    open in ui.perfetto.dev
 *   npm run cli -- capture.json --tree 5              step tree of request #5
 *
 * --redact none|paths|hosts applies to --report and --digest. --report and --digest
 * print to the terminal when no file name follows.
 */
import { createWriteStream, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { analyze } from './core/findings';
import { loadCapture } from './core/parser';
import { buildDigest, markdownReport, type Redaction } from './core/report';
import { traceChunks } from './core/trace';
import { STAGES, type StepNode } from './core/types';
import { fileSource } from './node/fileSource';

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--report', '--digest', '--trace', '--tree', '--top', '--redact']);
let path: string | undefined;
const flags = new Map<string, string | true>();
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--')) {
    const next = args[i + 1];
    if (VALUE_FLAGS.has(a) && next !== undefined && !next.startsWith('--')) {
      flags.set(a, next);
      i++;
    } else {
      flags.set(a, true);
    }
  } else if (!path) {
    path = a;
  }
}

if (!path) {
  console.error('usage: npm run cli -- <capture.json> [--report [file]] [--digest [file]] [--redact none|paths|hosts] [--trace file] [--tree n] [--top n]');
  process.exit(2);
}

const redactFlag = flags.get('--redact');
if (redactFlag !== undefined && !['none', 'paths', 'hosts'].includes(String(redactFlag))) {
  console.error('--redact takes none, paths or hosts');
  process.exit(2);
}
const redact = redactFlag as Redaction | undefined;

const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${Math.round(v)}ms`);
const emit = (flag: string, text: string) => {
  const target = flags.get(flag);
  if (typeof target === 'string') {
    writeFileSync(target, text);
    console.error(`wrote ${target}`);
  } else {
    process.stdout.write(text);
  }
};

const before = performance.now();
const capture = await loadCapture(fileSource(path), { now: () => performance.now() });
const name = path.split(/[\\/]/).pop();

if (flags.has('--trace')) {
  const target = flags.get('--trace');
  if (typeof target !== 'string') {
    console.error('--trace needs a file name');
    process.exit(2);
  }
  const out = createWriteStream(target);
  for (const chunk of traceChunks(capture)) {
    if (!out.write(chunk)) await once(out, 'drain');
  }
  out.end();
  await once(out, 'finish');
  console.error(`wrote ${target}. Open it at https://ui.perfetto.dev`);
}

if (flags.has('--report')) emit('--report', markdownReport(capture, { redact: redact ?? 'none', fileName: name }));
if (flags.has('--digest')) emit('--digest', JSON.stringify(buildDigest(capture, { redact: redact ?? 'paths' }), null, 1) + '\n');

if (!flags.has('--report') && !flags.has('--digest') && !flags.has('--trace')) {
  const s = capture.summary();
  console.log(`${path}`);
  console.log(`  ${(s.fileSize / 1048576).toFixed(1)} MB, ${s.eventCount} events, ${s.sourceCount} sources, ${s.spanCount} steps`);
  console.log(`  loaded in ${ms(performance.now() - before)}, process memory ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  console.log(`  ${s.clientName ?? 'unknown browser'} ${s.clientVersion ?? ''} on ${s.osType ?? 'unknown OS'}, capture mode ${s.captureMode ?? '?'}`);
  if (s.startWallClockMs) console.log(`  started ${new Date(s.startWallClockMs).toISOString()}, lasted ${ms(s.durationMs)}`);
  if (s.truncated) console.log('  TRUNCATED: the file ends mid-capture');
  if (s.badLines) console.log(`  ${s.badLines} unreadable lines`);

  const rows = capture.requests();
  const totals = STAGES.map(() => 0);
  for (const r of rows) r.stages.forEach((v, i) => (totals[i] += v));
  const all = totals.reduce((a, b) => a + b, 0) || 1;
  console.log(`\n${rows.length} requests. Where their time went:`);
  STAGES.forEach((st, i) => {
    if (totals[i] > 0) console.log(`  ${st.label.padEnd(24)} ${ms(totals[i]).padStart(9)}  ${((100 * totals[i]) / all).toFixed(1).padStart(5)}%`);
  });

  console.log('\nThings to look into:');
  for (const f of analyze(capture)) console.log(`  [${f.severity}] ${f.title}`);

  const top = Number(flags.get('--top') ?? 10);
  console.log(`\nSlowest ${top}:`);
  for (const r of [...rows].sort((a, b) => b.duration - a.duration).slice(0, top)) {
    const parts = STAGES.map((st, i) => (r.stages[i] >= 1 ? `${st.id} ${ms(r.stages[i])}` : '')).filter(Boolean);
    console.log(`  #${r.index} ${ms(r.duration).padStart(8)} ${String(r.status || r.error || '-').padEnd(4)} ${r.protocol.padEnd(8)} ${r.url.slice(0, 80)}`);
    console.log(`      ${parts.join(', ')}`);
  }

  const treeArg = flags.get('--tree');
  if (typeof treeArg === 'string') {
    const print = (n: StepNode, depth: number) => {
      const tags = [n.shared && 'shared', n.preexisting && 'reused', n.open && 'unfinished', n.error, n.hiddenSteps && `+${n.hiddenSteps} outside`].filter(Boolean).join(', ');
      const label = n.kind === 'source' ? `[${n.name} ${n.sourceId}] ${n.desc.slice(0, 60)}` : n.kind === 'group' ? `${n.name} x${n.count}` : n.name;
      console.log(`${ms(n.duration).padStart(8)} ${ms(n.self).padStart(8)}  ${'  '.repeat(depth)}${label}${tags ? `  (${tags})` : ''}`);
      for (const ch of n.children) print(ch, depth + 1);
    };
    console.log(`\nStep tree for request #${treeArg}   (total, self)`);
    print(capture.requestTree(Number(treeArg)), 0);
  }
}
