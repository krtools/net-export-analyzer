/**
 * Makes a large capture for load testing by repeating a real one end to end, with source
 * ids and timestamps shifted so every copy is a distinct stretch of activity.
 *
 *   npm run make:big -- captures/sample.json captures/big.json 300
 *
 * The last argument is the target size in MB. The output goes under captures/, which is
 * git-ignored: it contains whatever the input capture contains.
 */
import { createWriteStream, readFileSync } from 'node:fs';
import { once } from 'node:events';

const [input, output, targetMb = '300'] = process.argv.slice(2);
if (!input || !output) {
  console.error('usage: node scripts/make-big.mjs <input.json> <output.json> [targetMB]');
  process.exit(2);
}

const data = JSON.parse(readFileSync(input, 'utf8'));
const events = data.events;
let maxId = 0;
let tMin = Infinity;
let tMax = -Infinity;
for (const e of events) {
  maxId = Math.max(maxId, Math.abs(e.source.id) < 1e9 ? Math.abs(e.source.id) : 0);
  tMin = Math.min(tMin, +e.time);
  tMax = Math.max(tMax, +e.time);
}
const idStep = maxId + 1000;
const timeStep = tMax - tMin + 1000;
// Ids near INT_MIN are browser-process sources; shift those upwards so they stay distinct.
const shiftId = (id, k) => (id < -1e9 ? id + k * idStep : id + k * idStep);

const out = createWriteStream(output);
const write = async (text) => {
  if (!out.write(text)) await once(out, 'drain');
};

await write(`{"constants":${JSON.stringify(data.constants)},\n"events": [\n`);
const target = Number(targetMb) * 1024 * 1024;
let written = 0;
let copies = 0;
let total = 0;
let pendingLine = null;
while (written < target) {
  let batch = '';
  for (const e of events) {
    const dep = e.params?.source_dependency;
    const copy = {
      ...e,
      params: dep ? { ...e.params, source_dependency: { ...dep, id: shiftId(dep.id, copies) } } : e.params,
      source: { ...e.source, id: shiftId(e.source.id, copies), start_time: String(+e.source.start_time + copies * timeStep) },
      time: String(+e.time + copies * timeStep),
    };
    if (copy.params === undefined) delete copy.params;
    if (pendingLine !== null) batch += pendingLine + ',\n';
    pendingLine = JSON.stringify(copy);
    total++;
  }
  written += Buffer.byteLength(batch);
  await write(batch);
  copies++;
}
await write(`${pendingLine}],\n"polledData": ${JSON.stringify(data.polledData ?? {})}}\n`);
out.end();
await once(out, 'finish');
console.log(`${copies} copies, ${total} events, ${(written / 1048576).toFixed(0)} MB -> ${output}`);
