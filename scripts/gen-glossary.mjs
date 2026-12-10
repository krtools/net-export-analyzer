/**
 * Builds the baseline glossary from Chromium's own documentation of NetLog events.
 *
 * Chromium's net/log/net_log_event_type_list.h carries a comment above every event type
 * describing what it means and which parameters it logs. This script downloads that
 * header, extracts the comments, and writes them to src/core/glossary.generated.json so
 * that every event in a capture has at least Chromium's own description behind it. The
 * hand-written, plain-language entries in src/core/glossary.ts sit on top.
 *
 * Run by hand when Chromium adds events:   npm run gen:glossary
 * The output is committed; nothing is fetched at build time or at run time.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://raw.githubusercontent.com/chromium/chromium/main/';
const HEADER = 'net/log/net_log_event_type_list.h';

async function get(path) {
  const res = await fetch(BASE + path);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.text();
}

function parse(header) {
  const out = {};
  const lines = header.split('\n').map((l) => l.trim());
  const isRule = (l) => l !== undefined && /^\/\/ ?-{10,}$/.test(l);
  let buf = [];
  let consumed = false; // the buffered comment has been attached to at least one event
  let detached = false; // a blank line separated the comment from what follows
  let section = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Section banner: a rule, one title line, a rule. A rule on its own is just a divider.
    if (isRule(line)) {
      if (lines[i + 1]?.startsWith('//') && isRule(lines[i + 2])) {
        section = lines[i + 1].replace(/^\/\/ ?/, '').trim();
        i += 2;
      }
      buf = [];
      consumed = false;
      detached = false;
      continue;
    }
    if (line.startsWith('//')) {
      if (consumed || detached) buf = [];
      consumed = false;
      detached = false;
      buf.push(line.replace(/^\/\/ ?/, ''));
      continue;
    }
    const m = /^EVENT_TYPE\((\w+)\)/.exec(line);
    if (m) {
      const doc = detached ? '' : buf.join('\n').trim();
      out[m[1]] = { summary: summarize(doc), doc, section };
      consumed = true;
      continue;
    }
    if (line === '') {
      // Blank after an event: the next event needs its own comment.
      // Blank after a comment: the comment was not about an event.
      detached = true;
      continue;
    }
    buf = [];
  }
  return out;
}

/** First paragraph of the comment, as one line. */
function summarize(doc) {
  const lines = [];
  for (const l of doc.split('\n')) {
    const t = l.trim();
    if (!t) break;
    if (/^\{/.test(t)) break;
    if (/(following )?param(eter)?s?( are| is)?:?$/i.test(t) && /param/i.test(t)) break;
    lines.push(t);
  }
  return lines.join(' ').replace(/\s+/g, ' ').trim();
}

const header = await get(HEADER);
const events = parse(header);
const names = Object.keys(events);
if (names.length < 300) throw new Error(`Only ${names.length} events parsed; header layout may have changed.`);

const target = resolve(ROOT, 'src/core/glossary.generated.json');
writeFileSync(
  target,
  JSON.stringify(
    {
      _source: `Extracted from ${HEADER} in the Chromium repository. Copyright The Chromium Authors, BSD-style licence: see third_party/chromium/LICENSE.`,
      _generated: new Date().toISOString().slice(0, 10),
      events,
    },
    null,
    1,
  ) + '\n',
);

const licence = await get('LICENSE');
mkdirSync(resolve(ROOT, 'third_party/chromium'), { recursive: true });
writeFileSync(resolve(ROOT, 'third_party/chromium/LICENSE'), licence);

const withDoc = names.filter((n) => events[n].doc).length;
console.log(`${names.length} events, ${withDoc} with documentation -> ${target}`);
