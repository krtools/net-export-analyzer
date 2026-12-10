# net-export analyzer

A local viewer and analyzer for Chrome and Edge network captures (`chrome://net-export`,
`edge://net-export`). Drop a capture in and it shows what to look into, where the time
went, and everything the browser did for each request, named in plain language.

**Use it: <https://krtools.github.io/net-export-analyzer/>**

The capture is read in the browser tab. Nothing is uploaded, and the page is built so
that it cannot be: see [Privacy](#privacy).

Built from [PROPOSAL.md](PROPOSAL.md), milestones 1 to 5.

## Run it locally

```
npm install
npm run dev          # development server on http://localhost:5199
```

or, to serve the built app:

```
npm run build
npm start            # serves dist/ on http://localhost:4173
```

`PORT` sets the port for either server, e.g. `PORT=8080 npm start`
(PowerShell: `$env:PORT=8080; npm start`). A port that is already taken is an error
rather than a silent move to another one.

To get a capture: open `chrome://net-export` (or `edge://net-export`), start logging,
reproduce the slowness, stop logging. The default capture mode is enough; cookies,
credentials and raw bytes are not needed.

## What it does

**Loads** both formats the browser writes: `.jsonl` (the current default, one
self-describing record per line) and the older `.json`. Also gzip-compressed captures,
ones cut short by a crash, ones re-saved as a single line, and bare streams of one event
per line. Requests and WebSockets that were already running when logging started are
kept, timed from the start of the capture, and marked as such. A 404 MB capture
(1.26 million events) loads in about 2 seconds; the analysis on top adds well under a
second.

**Overview**

- *Things to look into*: findings from fixed rules, most costly first, each with what
  was seen, what to check, the numbers behind it, and a button to show the requests
  involved. They describe what the capture is consistent with; they do not prove a cause.
- *Where the time went*: request time split across stages (browser checks, cache, proxy
  lookup, getting a connection, DNS, TCP connect, TLS handshake, sending, waiting for
  the server, downloading).
- *By host*: a host × stage grid. A hot column is a stage that is slow for everyone; a
  hot row is one slow server.
- *By step*: every request's steps folded into one flame graph. Each millisecond is
  counted once, so widths add up to real elapsed time.

**Requests**

- The list, with a per-request stage bar or a waterfall on a shared time axis.
- The filter bar, built on [elastic-input](https://www.npmjs.com/package/elastic-input):
  `host:example.com tls:>200ms`, `is:failed`, `time:>1s -proto:h3`,
  `status:5xx OR error:RESET`, `time:[100 TO 500]`, `/api\/v\d/`. Fields: `host` `path`
  `url` `method` `status` `proto` `error` `mime` `priority` `time` `size` `start` `id`,
  one per stage (`dns`, `connect`, `tls`, `wait`, …), and `is:` (`error`, `failed`,
  `cancelled`, `unfinished`, `redirect`, `newconnection`). Durations take `ms`, `s`,
  `min`; sizes take `kb`, `mb`. A bare duration means "at least".
- The request explorer: a flame chart and a step tree of everything done for one
  request. Double-click or Enter zooms into a step, Esc backs out, the breadcrumb jumps
  to any level. "Slowest path" opens the tree to where the time went.
- Plain-language names for every step, with Chrome's own name beside them, an
  explanation, why it can be slow, links, and the raw events read from the file.
- Connections shared with other requests link to those requests.

**Connections & TLS**

Every new connection, with its setup split into TCP connect, the round trips the TLS
version needs, the certificate check, and time none of those explain. Shows the TLS
version, key exchange, whether the session was resumed, whether the certificate chains
to a publicly trusted root, the certificate chain itself, why the connection closed,
and which requests ran over it.

**Compare**

A second capture side by side: typical request and handshake times, stage shares, hosts
that got faster or slower, and findings present in only one of the two.

**Export**

- A Markdown report.
- A compact JSON digest sized for pasting into an LLM: aggregates and worst examples,
  never raw events, headers or cookies.
- Either can leave out paths and query strings, or hostnames as well.
- One request's steps as a trace file for [ui.perfetto.dev](https://ui.perfetto.dev).

## Privacy

A capture names every site visited while it was recording, so the app is built to keep
it on your machine.

- It is static files only. There is no backend, no account, no analytics.
- The capture is read in a Web Worker in the tab and never sent anywhere.
- The built page carries a content security policy that makes the browser itself
  refuse any attempt to send data out, even from a bug or a compromised dependency:

  ```
  default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src data:; connect-src 'none'; worker-src blob:; form-action 'none'; base-uri 'none'
  ```

  | Directive | What it stops |
  |---|---|
  | `connect-src 'none'` | `fetch`, XMLHttpRequest, WebSocket, EventSource, beacons: every scripted network call, including to the site the page came from |
  | `default-src 'none'`, `img-src data:` | Loading images, fonts, media, frames or plugins from any address, which closes the trick of smuggling data out in a URL |
  | `script-src 'self'` | Any script that is not one of the app's own files: no inline script, no `eval`, nothing from another site |
  | `worker-src blob:` | Workers from any URL. The capture worker is started from a blob so that it inherits this policy; a worker loaded from its own URL would only be bound by HTTP headers, which GitHub Pages does not let a site set |
  | `form-action 'none'`, `base-uri 'none'` | Posting a form anywhere, or re-pointing relative URLs at another site |

  `style-src` allows inline styles because the interface positions things with them.
  With every fetch refused, a style cannot load anything either.

What a policy cannot do, so that "cannot leave" is not overstated:

- It does not stop the page navigating to another address or a link being followed.
  The app's only links are fixed ones to documentation, and they carry no capture data.
- Chromium does not enforce the policy's WebRTC directive, and browsers do not apply
  policies to DNS-prefetch hints. Using either would take deliberately malicious code
  in the bundle; the app ships React, elastic-input and its own code, nothing else.
- Browser extensions run outside it and can read any page.
- The exports are files your browser saves. What you do with them is up to you; the
  report and digest can leave out paths or hostnames, and a trace file names the
  request's URL and server addresses as captured.
- GitHub, as the host, sees that the page was loaded, like any website. It never sees
  the capture.

To rule out the host as well, run it locally (above): once the page has loaded it needs
no network at all.

The policy is defined in `vite.config.ts` and applied to the build only; the
development server needs inline scripts and a WebSocket for live reload.

## What the findings cover

TLS handshakes slower than the network explains (and whether that is everywhere or a
few hosts); HTTPS being decrypted and re-signed on the way; slow certificate checks;
hosts needing connections again and again; TLS 1.2 and older; post-quantum key exchange
correlating with slow handshakes; failed handshakes; slow server responses; requests
queued for a connection; slow DNS; slow proxy resolution; TCP connects that look like
packet loss; waiting on HTTP/3 attempts; requests held by extensions; cache-lock
waits; retries; network changes; errors; and how far to trust the capture.

## Known gaps

- Developed against one real Edge capture plus hand-built test captures. The rules'
  thresholds are judgement calls and have not been tuned on real slow captures.
- HTTP/3 connection setup is not split into stages; it counts as "Getting a connection".
- Chrome's newer connection path (`HTTP_STREAM_POOL`) is handled by analogy and has not
  been seen in a capture.
- Chrome does not log certificate downloads as such, so a slow certificate check is
  reported without its cause.
- `.zip` captures are not read; unzip first.
- The flame chart zooms by step, not by mouse wheel.

## Layout of the window

The dividers between the list and the detail pane, under the flame chart, and between
the step list and the step detail can all be dragged, or moved with the arrow keys when
focused. Double-click one to reset it. Positions are remembered in this browser.

## Command line

```
npm run cli -- capture.json                         # summary and findings
npm run cli -- capture.json --report report.md      # Markdown report
npm run cli -- capture.json --digest digest.json    # JSON digest for an LLM
npm run cli -- capture.json --trace trace.json      # whole capture, for ui.perfetto.dev
npm run cli -- capture.json --tree 5                # step tree of request #5
```

`--redact none|paths|hosts` applies to `--report` and `--digest` (the digest defaults
to `paths`).

## Layout

| Path | What |
|---|---|
| `src/core/` | Parser, capture model, stages, connections, findings, filter, reports, glossary. No DOM; runs in a worker and in Node. |
| `src/web/` | The viewer (React). The capture lives in a Web Worker. |
| `src/cli.ts` | Command-line access to the same analysis. |
| `test/` | Vitest tests. |
| `scripts/gen-glossary.mjs` | Regenerates the baseline glossary from Chromium's event documentation. |
| `scripts/make-big.mjs` | Builds a large capture from a small one, for load testing. |
| `captures/` | Git-ignored. Put captures here; they contain every URL visited and details of your network. |

## Other commands

| | |
|---|---|
| `npm test` | Tests. |
| `npm run typecheck` | Type-check only. |
| `npm run gen:glossary` | Refresh `src/core/glossary.generated.json` from Chromium. |
| `npm run make:big -- in.json out.json 300` | Make a roughly 300 MB test capture. |

In development only, `http://localhost:5199/?load=/captures/x.json` loads a file from
`captures/` without dragging it in. The built app has no such option and never fetches
anything.

## Recording a sample capture without clicking around

```
msedge --headless=new --user-data-dir=<empty temp dir> --log-net-log=captures/sample.json --virtual-time-budget=25000 --dump-dom https://example.com
```

Chrome takes the same flags.

## Deployment

Pushing to `master` runs the tests and publishes `dist/` to GitHub Pages
(`.github/workflows/pages.yml`). The build uses relative paths, so it works from any
folder on any static host.

## Licence

[MIT](LICENSE).

## Third-party

`src/core/glossary.generated.json` is extracted from comments in Chromium's
`net/log/net_log_event_type_list.h`, © The Chromium Authors, under the licence in
[third_party/chromium/LICENSE](third_party/chromium/LICENSE).
