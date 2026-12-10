# net-export-analyzer — proposal

A local-only viewer for Chrome/Edge `chrome://net-export` captures. You drop a file in,
see where the time went across all requests and domains, and step in and out of the
chain of steps behind any request — with every step named in plain language and the
TLS handshake broken down in detail.

Status: milestones 1 to 5 built 2026-12-10. README.md describes what exists and how to
run it; this document is kept as the design record. Where the build differs from the
text below:

- One package with `src/core`, `src/web`, `src/cli.ts` rather than three packages.
- The filter bar uses elastic-input for parsing, highlighting and autocomplete, with
  the field meanings defined in `src/core/filter.ts`.
- The flame chart zooms by step (double-click, Enter, Esc, breadcrumb), not by wheel.
- HTTP/3 connection setup is not split into stages yet.
- A slow certificate check is reported without the inferred link to certificate
  downloads described in §5.
- Compare is summary-level: totals, stages, hosts and findings, not request by request.
- The fixtures in §8 are hand-built test captures plus one real capture; captures
  recorded under induced faults are still to do, and the rule thresholds are untuned.

## 1. Decisions so far

| Question | Answer | Consequence |
|---|---|---|
| What is it for? | Slowness, usually across many domains. TLS is the main suspect. | Time attribution and cross-domain comparison come before error diagnosis. TLS gets its own analysis and panel (§5). |
| Capture size? | A few hundred MB. | Fits in a browser tab with a streaming parser and an on-demand event store (§7). No server or database needed. |
| Audience? | Coders, not network specialists. | Every UPPER_CASE step gets a plain-language name, a short explanation and links (§4). |
| Viewer or CLI? | Viewer. Navigating the step hierarchy is the point. | The viewer is built first. The CLI shrinks to a test harness and a later report export. |

## 2. Why build it — what exists today

Nothing found covers the combination wanted here. Assessed from READMEs and repo
metadata; none were run against a capture.

| Tool | What it gives you | What's missing |
|---|---|---|
| [Catapult NetLog Viewer](https://netlog-viewer.appspot.com/#import) (official) | Raw event list per source; DNS, sockets, proxy, HTTP/2, QUIC tabs. | No waterfall, no hierarchy view, no diagnosis, all jargon. |
| [pmeenan/waterfall-tools](https://github.com/pmeenan/waterfall-tools) | WebPageTest-style waterfall from a NetLog, HAR export. Maintained, Apache-2.0. | Converts to HAR, so the step hierarchy under each request is gone. No diagnosis. |
| [hinadome/netlog](https://github.com/hinadome/netlog) | Rule-based findings for HTTP/2, QUIC and TLS errors. | Hobby project, no licence. Error-oriented, not time-oriented. |
| [WLWadmin/netlog-analyzer-react](https://github.com/WLWadmin/netlog-analyzer-react) | Broadest automated diagnosis found. | Chinese-language UI, no licence, accuracy unproven by its own account. |
| [Fiddler NetLog importer](https://github.com/ericlaw1979/FiddlerImportNetlog) | NetLog as Fiddler sessions. | Windows Fiddler only, HTTP-level only. |

## 3. The viewer

Three levels, each one click from the next. One filter bar applies to all of them.

### Level 1 — Where the time went (whole capture)

The landing page after a file loads. It answers "is everything slow, or just some
things, and in which stage?"

- **Stage totals.** Total and median time per stage across all requests: waiting for a
  connection slot, proxy lookup, DNS, TCP connect, TLS handshake, sending, waiting for
  the server, downloading.
- **Domain × stage grid.** Rows are domains, columns are stages, cells show typical and
  worst-case time, coloured by how far they sit from the rest. A hot column means a
  stage is slow everywhere (local machine, network, proxy, security software). A hot
  row means one origin is slow. A few hot cells sharing an IP address or certificate
  issuer points at a shared CDN or middlebox.
- **Merged flame graph.** All request step trees folded together by step type, width =
  total time. Like a CPU profiler's flame graph, but for network steps. Click a block to
  filter the capture to the requests that passed through it.
- **Findings.** Ranked list of things to look into (§6), each linking to evidence.

### Level 2 — Requests

- **Table** of requests: URL, status, protocol, total time, and a stage bar. Sortable,
  filterable, virtualised.
- **Waterfall** of the same rows on a shared time axis, with capture-wide events
  (network changed, connection closed by server) drawn as vertical markers.

### Level 3 — Request explorer (the main event)

Everything Chrome did for one request, as a hierarchy you move through.

- **Left: step tree.** An outline of the steps: the request, the stream job that found
  it a connection, the connect job, the socket, the DNS lookup, the TLS handshake, the
  certificate check, and so on. Each row shows the plain-language name, duration, time
  spent in the step itself versus in its children, and share of the parent.
- **Right: timeline.** The same tree as nested bars on a time axis (an icicle/flame
  chart), kept in sync with the outline.
- **Moving around.** Click a step to zoom into it; breadcrumb or Esc to go back out;
  arrow keys walk the tree. "Slowest path" expands straight down to the deepest step
  that accounts for most of the time, the way a profiler highlights a hot path.
- **Shared steps.** A socket or HTTP/2 session often serves many requests. It appears
  in each request's tree, marked as shared, with a jump to its other users. If this
  request waited on work started by another, the tree says so.
- **Step detail.** For the selected step: the explanation (§4), its raw events with
  time gaps between them, and the raw parameters for anyone who wants them.

Also: a **Connections** view (sockets and HTTP/2 / QUIC sessions: how often reused, how
long they lived, why they closed) and a **TLS** view (§5).

**Filter bar.** e.g. `host:*.example.com tls:>300ms proto:h2 err:*`. A natural
consumer of `elastic-input`, with field names and values offered from the loaded
capture.

## 4. Plain-language names

Chrome's log is written in names like `HTTP_STREAM_JOB_WAITING` and
`SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP`. The viewer shows a readable name first
and keeps the original beside it in small type, so it stays searchable and can be
looked up.

| Raw name | Shown as | One-line explanation |
|---|---|---|
| `SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP` | Waiting for a free connection to this host | Chrome allows 6 connections per host on HTTP/1.1; this request queued behind others. |
| `HOST_RESOLVER_MANAGER_JOB` | DNS lookup | Turning the hostname into an IP address. |
| `TRANSPORT_CONNECT_JOB_IPV6_FALLBACK` | IPv6 was slow, trying IPv4 | The first address family didn't answer in time. |
| `SSL_CONNECT` | TLS handshake | Agreeing encryption keys and checking the server's identity. |
| `CERT_VERIFIER_JOB` | Checking the server's certificate | Building and validating the chain up to a trusted root. |
| `HTTP_TRANSACTION_READ_HEADERS` | Waiting for the server to respond | Request sent; nothing back yet. |

Each entry in the glossary carries: a short label, a one-sentence explanation, a
paragraph on what the step does and **why it can be slow**, what a normal duration
looks like, and links out (Chromium source for the event, plus a general reference
such as MDN or the relevant RFC). It surfaces as a tooltip on hover and as a panel in
step detail.

How it gets built:

1. **Generated base.** Chromium's `net_log_event_type_list.h` has a comment on every
   event describing it and its parameters. A build script turns those into a baseline
   entry for all event types, so nothing is ever shown without some explanation.
   (Chromium is BSD-licensed; the generated file carries the attribution.)
2. **Hand-written overlay** for the roughly 100 events that appear on request paths.
   This is where the plain language and the "why slow" notes live.
3. **Fallback** for names newer than the glossary: title-cased name plus a link to
   Chromium code search.

The same treatment applies to the other code tables: network error codes
(`ERR_CONNECTION_RESET`), certificate status flags, TLS handshake message types, and
protocol names.

## 5. TLS analysis

Chrome logs enough to take a handshake apart. All event and parameter names below
were confirmed against current Chromium source.

**Per handshake, the time is split into:**

| Part | From | Tells you |
|---|---|---|
| Network round trip | TCP connect time on the same socket | Baseline latency to that server |
| Server's first reply | `SSL_HANDSHAKE_MESSAGE_SENT` (ClientHello) → first `..._RECEIVED` | Beyond one round trip, this is the server or a box in the middle thinking |
| Rest of the exchange | Remaining handshake messages | Extra round trips, large certificate chains |
| Certificate check | `CERT_VERIFIER_JOB` span and its path-building attempts | Time spent locally validating the chain |
| Client certificate | `SSL_CLIENT_CERT_REQUESTED`, `SSL_PRIVATE_KEY_OP` | Waiting on a smart card, key store or prompt |
| Restarts | `SSL_CONNECT_JOB_RESTART_WITH_ECH_CONFIG_LIST` | A whole second handshake |

**Per handshake, the outcome** (from the end of `SSL_CONNECT`): TLS version, cipher,
whether the session was resumed, negotiated protocol, key-exchange group, and whether
Encrypted Client Hello was used.

**Checks built on that:**

- **Handshake much longer than the network explains.** Handshake time compared with
  TCP connect time to the same server. TLS 1.3 needs about one extra round trip, TLS
  1.2 two. Well beyond that is not latency.
- **Slow everywhere versus slow somewhere.** If the excess is uniform across unrelated
  domains, the cause is on your side of the connection. If it clusters, the tool shows
  what the cluster shares: IP range, certificate issuer, TLS version, key-exchange group.
- **Traffic inspection.** Certificates that chain to a locally installed root rather
  than a public one (`is_issued_by_known_root` false, `is_issued_by_additional_trust_
  anchor` true) across many unrelated public sites mean something on the machine or
  network is decrypting and re-signing traffic: antivirus, a corporate proxy, a
  filtering product. A common cause of TLS slowness everywhere.
- **Slow certificate checking.** Long `CERT_VERIFIER_JOB`, repeated path-building
  attempts, or `exceeded_deadline`. Chrome does not log certificate fetches as their
  own events, so the tool looks for plain-HTTP requests to certificate-authority URLs
  overlapping the check. That link is an inference and is labelled as one.
- **No session reuse.** Repeated full handshakes to the same host (`is_resumed`
  false every time), or many short-lived connections to one host, mean you pay the
  handshake over and over.
- **Old protocol.** TLS 1.2 hosts cost an extra round trip per connection; shown with
  the total time that added up to.
- **Key-exchange group correlation.** Handshakes using the larger post-quantum hybrid
  key share compared with those that don't. Some network equipment handles the bigger
  first message badly; if slow or failed handshakes line up with the group, that's
  flagged.
- **Failures and alerts.** `SSL_HANDSHAKE_ERROR`, `SSL_ALERT_RECEIVED`, decoded.

**TLS view.** One row per handshake with the split above as a stacked bar, sortable by
any part, plus the certificate chain (subject, issuer, expiry, chain length) parsed
from `SSL_CERTIFICATES_RECEIVED`.

Caveats: Chromium's newer connection path logs TLS under `TLS_STREAM_ATTEMPT_*`
instead of the classic connect job, and QUIC does its handshake inside the QUIC
session. Both need handling for the split to be complete. In the default capture mode
handshake message bodies may be omitted; message types and timings are still there.

## 6. Findings

Deterministic rules, each producing: what was seen, how much time and how many requests
it affected, the evidence, and what to look into. Ranked by time cost. Wording is
"consistent with", not "the cause is".

Rules read event names from the capture's own constants table, so they survive Chrome
version changes; a rule whose events are absent reports "not applicable", not "fine".

Priority order, following the slowness focus:

1. **TLS** — everything in §5.
2. **Cross-domain time attribution** — which stage dominates overall, and whether it's
   uniform or concentrated.
3. **Server wait** — time between request sent and first response byte, by domain.
4. **Connection limits** — requests queued for a connection slot
   (`SOCKET_POOL_STALLED_*`), HTTP/2 stream limits.
5. **Connection reuse** — connections opened versus reused, retries after a pooled
   connection turned out dead (`HTTP_TRANSACTION_RESTART_AFTER_ERROR`).
6. **DNS** — slow lookups, timeouts, encrypted-DNS fallback.
7. **Proxy** — slow auto-configuration (`PAC_FILE_DECIDER*`), proxy fallback.
8. **TCP connect** — slow or timed-out connects, IPv6 fallback.
9. **HTTP/3 attempts** — time lost trying QUIC before falling back.
10. **Blocked before sending** — extensions or policy holding requests
    (`NETWORK_DELEGATE_BEFORE_URL_REQUEST`), cache lock waits.
11. **Network changes** and **error summary**.
12. **Capture quality** — truncated, started mid-flow, capture mode.

The HTTP/2 and QUIC event names behind items 4 and 9 came from a partial read of the
source and need checking against a real capture.

## 7. Files and size

- **Format.** A net-export file is one JSON object, but Chrome writes it with one
  event per line. The parser reads it line by line, which gives the benefits you'd
  expect from ndjson without a separate format or a conversion step. True
  line-delimited input, truncated captures (no closing bracket after a crash), and
  `.gz` / `.zip` go through the same path.
- **A few hundred MB.** Parsed as a stream in a Web Worker, never as one giant object.
  Timestamps, event types and source ids go into compact typed arrays. Event
  parameters stay in the file and are read back by byte offset when a step is opened,
  so memory tracks the size of the index, not the capture.
- **Unmeasured.** Load time and memory for a 300–500 MB capture are design targets
  until tested on a real file; that test is the first milestone's exit check.

## 8. Architecture

TypeScript, one repo:

- **`core`** — no DOM. Streaming parser, event store, model (spans from BEGIN/END
  pairs, source graph from `source_dependency`, per-request stage attribution), TLS
  analysis, rules, glossary. Runs in a Web Worker and in Node.
- **`web`** — Vite + React static app. Canvas for waterfall and timelines, virtualised
  tables. Hosted as static files; the capture never leaves the browser.
- **`cli`** — thin Node wrapper over `core`, used by tests now and for a Markdown
  report later.

Tests: vitest for parser, model and rules against fixture captures; Playwright for the
viewer.

**Sharing with other coders.** The app is a static page anyone can open; they load
their own copy of the capture. A finding or a step can be copied as Markdown (plain
name, raw name, timings, explanation) for pasting into a ticket or chat.

**Fixtures.** Rules are only as good as the captures behind them. Record captures
under induced conditions — TLS inspection proxy in the path, TLS 1.2-only server,
added latency, blackholed DNS, bad proxy config, blocked UDP, many parallel requests
to an HTTP/1.1 host — and keep each with its expected finding. Your own real captures
of the slowness go in first.

## 9. Milestones

1. **Load and browse.** Streaming parser and model in a worker. Drop a file; requests
   table with stage bars; request explorer with the step tree, using generated
   glossary names. Exit check: a real capture of a few hundred MB loads and stays
   responsive.
2. **Navigate.** Timeline beside the tree, zoom in/out, breadcrumb, slowest path,
   shared-step links, filter bar. Hand-written glossary overlay with tooltips and the
   explanation panel.
3. **Where the time went.** Stage totals, domain × stage grid, merged flame graph.
   TLS split, TLS view and TLS checks.
4. **Findings.** The remaining rules in §6, connections view, waterfall.
5. **Later.** Compare two captures; Markdown report from the CLI; a compact digest
   for handing to an LLM, with URLs optionally reduced to hostnames; export to Chrome
   trace format for Perfetto.

## 10. Still open

1. A real capture showing the slowness, to develop against. Everything in §5 and §6
   is designed from Chromium's source, not yet from your data.
2. Decided: captures will use the default mode. Raw bytes will not be recorded, and
   cookies and credentials only when they are themselves under suspicion. The analysis
   therefore relies only on what the default mode logs.
