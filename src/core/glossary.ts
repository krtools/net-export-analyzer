/**
 * Plain-language names and explanations for Chrome's NetLog vocabulary.
 *
 * Three layers, most specific first:
 *  1. Hand-written entries below, for the steps that sit on a request's path.
 *  2. Chromium's own comment for the event (glossary.generated.json), loaded on demand.
 *  3. A readable label derived from the raw name, so nothing is ever shown as bare
 *     UPPER_CASE with no help at all.
 */

export interface GlossaryLink {
  title: string;
  url: string;
}

export interface GlossaryEntry {
  /** Raw Chrome name. */
  name: string;
  /** Short readable name. */
  label: string;
  /** What this step is, in a sentence or two. Empty when only a derived label exists. */
  what: string;
  /** Why time gets spent here; what to suspect when it is slow. */
  slow: string;
  links: GlossaryLink[];
  /** True when the entry was written by hand rather than derived from the name. */
  curated: boolean;
}

interface Curated {
  label: string;
  what?: string;
  slow?: string;
  links?: (keyof typeof LINKS)[];
}

const LINKS = {
  tls: { title: 'TLS (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/TLS' },
  tlsHandshake: { title: 'What happens in a TLS handshake (Cloudflare)', url: 'https://www.cloudflare.com/learning/ssl/what-happens-in-a-tls-handshake/' },
  cert: { title: 'Digital certificate (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/Digital_certificate' },
  ca: { title: 'Certificate authority (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/Certificate_authority' },
  tcp: { title: 'TCP handshake (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/TCP_handshake' },
  rtt: { title: 'Round trip time (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/Round_Trip_Time' },
  dns: { title: 'DNS (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/DNS' },
  ttfb: { title: 'Time to first byte (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/Time_to_first_byte' },
  h2: { title: 'HTTP/2 (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/HTTP_2' },
  h3: { title: 'HTTP/3 (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/HTTP_3' },
  quic: { title: 'QUIC (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/QUIC' },
  proxy: { title: 'Proxy server (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/Proxy_server' },
  chromeProxy: { title: 'Proxy support in Chrome (Chromium docs)', url: 'https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md' },
  cors: { title: 'CORS (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/CORS' },
  hsts: { title: 'HSTS (MDN glossary)', url: 'https://developer.mozilla.org/docs/Glossary/HSTS' },
  crashCourse: { title: 'Crash course in NetLog (Chromium docs)', url: 'https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/crash-course-in-net-internals.md' },
} satisfies Record<string, GlossaryLink>;

/** Steps (event types). */
const EVENTS: Record<string, Curated> = {
  // ---- the request itself
  REQUEST_ALIVE: {
    label: 'Whole request',
    what: 'The full life of the request inside Chrome\'s network stack, from the moment it was created until the last byte arrived or it failed.',
    links: ['crashCourse'],
  },
  CORS_REQUEST: {
    label: 'Request from a web page',
    what: 'Wraps a request made by a page, covering the cross-origin (CORS) rules Chrome applies around it.',
    links: ['cors'],
  },
  URL_REQUEST_START_JOB: {
    label: 'Fetch attempt',
    what: 'One attempt to fetch one URL, up to the point the response headers have arrived. A redirect starts a new attempt for the new URL.',
    slow: 'Time here that no step underneath accounts for is Chrome\'s own bookkeeping between steps, commonly loading cookies for the site.',
  },
  URL_REQUEST_REDIRECTED: { label: 'Redirected to another URL' },
  URL_REQUEST_REDIRECT_JOB: { label: 'Internal redirect', what: 'Chrome redirected the request itself, for example upgrading http to https because of HSTS.', links: ['hsts'] },
  URL_REQUEST_SET_PRIORITY: { label: 'Priority changed' },
  URL_REQUEST_FILTERS_SET: { label: 'Response is compressed', what: 'Lists the decoders (gzip, Brotli, zstd) that will be applied to the response body.' },
  URL_REQUEST_JOB_BYTES_READ: { label: 'Body bytes received', what: 'Response body bytes as they came off the network, before decompression.' },
  URL_REQUEST_JOB_FILTERED_BYTES_READ: { label: 'Body bytes after decompression' },
  CANCELLED: { label: 'Cancelled', what: 'Whoever asked for this gave up on it: the page navigated away, the request was aborted by script, or a competing attempt won.' },
  FAILED: { label: 'Failed' },

  // ---- held by the browser side
  NETWORK_DELEGATE_BEFORE_URL_REQUEST: {
    label: 'Checks by browser and extensions before starting',
    what: 'Before touching the network, Chrome gives the browser side a chance to block, redirect or modify the request. Extensions that intercept requests, content blockers and enterprise policy all run here.',
    slow: 'An extension that inspects every request, or security software hooked into the browser.',
  },
  NETWORK_DELEGATE_BEFORE_START_TRANSACTION: {
    label: 'Extensions may edit request headers',
    what: 'Last chance for the browser side and extensions to change the request headers before they are sent.',
    slow: 'An extension that rewrites headers on every request.',
  },
  NETWORK_DELEGATE_HEADERS_RECEIVED: {
    label: 'Extensions may inspect response headers',
    what: 'The response headers are shown to the browser side and extensions, which may modify them or redirect.',
    slow: 'An extension that inspects every response.',
  },
  URL_REQUEST_DELEGATE_CONNECTED: {
    label: 'Reporting the server address to the requester',
    what: 'Chrome tells whoever made the request which address it connected to, so rules about reaching private or local networks can be applied.',
  },
  URL_REQUEST_DELEGATE_RESPONSE_STARTED: {
    label: 'Handing the response to the requester',
    what: 'The response headers are passed to whoever made the request (usually the page). The network stack waits until they are accepted.',
    slow: 'The page or browser process was busy and slow to pick the response up.',
  },
  URL_REQUEST_DELEGATE_RECEIVED_REDIRECT: { label: 'Handing a redirect to the requester' },
  DELEGATE_INFO: { label: 'Waiting on the browser side', what: 'The request is paused while something outside the network stack decides what to do. The parameters say what.' },
  COOKIE_INCLUSION_STATUS: { label: 'Cookie sent, stored or blocked', what: 'Records for one cookie whether it was attached to the request or saved from the response, and if not, why.' },
  COOKIE_GET_BLOCKED_BY_NETWORK_DELEGATE: { label: 'Cookies withheld from this request' },
  COOKIE_SET_BLOCKED_BY_NETWORK_DELEGATE: { label: 'Cookie from response not stored' },
  TRANSPORT_SECURITY_STATE_SHOULD_UPGRADE_TO_SSL: { label: 'HSTS check', what: 'Checks whether this host has asked always to be reached over HTTPS.', links: ['hsts'] },
  COMPUTED_PRIVACY_MODE: { label: 'Decided whether credentials may be sent' },
  FIRST_PARTY_SETS_METADATA: { label: 'Related-sites lookup', what: 'Looks up whether the sites involved belong to the same declared group, which affects cookie handling.' },
  CHECK_CORS_PREFLIGHT_REQUIRED: { label: 'Checked whether a CORS preflight is needed', links: ['cors'] },
  LOCAL_NETWORK_ACCESS_CHECK: { label: 'Local network access check', what: 'Checks whether a public page is trying to reach a private or local address.' },

  // ---- cache
  HTTP_CACHE_GET_BACKEND: { label: 'Opening the disk cache' },
  HTTP_CACHE_OPEN_OR_CREATE_ENTRY: { label: 'Looking up the cache entry', what: 'Finds this URL\'s entry in the disk cache, or creates one if it is not cached yet.', slow: 'A slow or very busy disk.' },
  HTTP_CACHE_OPEN_ENTRY: { label: 'Opening the cache entry' },
  HTTP_CACHE_CREATE_ENTRY: { label: 'Creating a cache entry' },
  HTTP_CACHE_ADD_TO_ENTRY: {
    label: 'Waiting for its turn on the cache entry',
    what: 'Only one request at a time may write a given cache entry. Other requests for the same URL queue here until the first has its headers.',
    slow: 'An earlier request for the same URL is slow or stuck. Chrome gives up waiting after 20 seconds and proceeds without the cache.',
  },
  HTTP_CACHE_READ_INFO: { label: 'Reading cached headers' },
  HTTP_CACHE_WRITE_INFO: { label: 'Saving headers to the cache' },
  HTTP_CACHE_READ_DATA: { label: 'Reading cached body' },
  HTTP_CACHE_WRITE_DATA: { label: 'Saving body to the cache' },

  // ---- getting a connection
  HTTP_STREAM_REQUEST: {
    label: 'Getting a connection',
    what: 'The request asks for a connection it can send on and waits here until one is ready. Whatever it takes to produce one happens underneath: choosing a proxy, DNS, TCP connect, TLS handshake, or just picking up an idle connection.',
    slow: 'Open the steps underneath to see which part took the time. If none did, the request was waiting in a queue for a connection.',
    links: ['crashCourse'],
  },
  HTTP_STREAM_JOB_CONTROLLER: {
    label: 'Working out how to reach the server',
    what: 'Decides the route for this request: which proxy, and whether to try HTTP/3 alongside HTTP/2 or HTTP/1.1. It starts one or more connection attempts and uses whichever succeeds first.',
  },
  PROXY_RESOLUTION_SERVICE: {
    label: 'Choosing a proxy',
    what: 'Works out whether this URL goes direct or through a proxy, running the proxy auto-config (PAC) script if one is set.',
    slow: 'A PAC script that is slow to download or that does DNS lookups itself; proxy auto-detection (WPAD) timing out.',
    links: ['proxy', 'chromeProxy'],
  },
  PROXY_RESOLUTION_SERVICE_RESOLVED_PROXY_LIST: { label: 'Proxy decision', what: 'The result: DIRECT, or the list of proxies to try in order.', links: ['chromeProxy'] },
  PROXY_RESOLUTION_SERVICE_WAITING_FOR_INIT_PAC: {
    label: 'Waiting for the proxy script to load',
    what: 'Requests cannot be routed until the proxy auto-config script has been fetched and started.',
    slow: 'The PAC file is slow or unreachable. Every request waits on it.',
    links: ['chromeProxy'],
  },
  WAITING_FOR_PROXY_RESOLVER_THREAD: { label: 'Waiting for a free proxy-script worker', slow: 'The PAC script is slow, so requests queue for it.', links: ['chromeProxy'] },
  PROXY_LIST_FALLBACK: { label: 'Proxy failed, trying the next one', links: ['chromeProxy'] },
  HTTP_STREAM_JOB_CONTROLLER_PROXY_SERVER_RESOLVED: { label: 'Route chosen' },
  HTTP_STREAM_JOB_CONTROLLER_ALT_SVC_FOUND: { label: 'Server is known to offer HTTP/3', what: 'The server previously advertised an alternative service (usually HTTP/3), so Chrome will try that too.', links: ['h3'] },
  HTTP_STREAM_REQUEST_STARTED_JOB: { label: 'Started a connection attempt' },
  HTTP_STREAM_JOB: {
    label: 'Connection attempt',
    what: 'One attempt to obtain a usable connection, over one protocol. When HTTP/3 is possible Chrome runs two of these side by side and keeps the winner.',
  },
  HTTP_STREAM_JOB_WAITING: {
    label: 'Attempt held back',
    what: 'Chrome deliberately pauses this attempt while another one gets a head start, typically giving HTTP/3 a moment before falling back to HTTP/2.',
    slow: 'If this is long, the HTTP/3 attempt it was waiting for was slow to fail. UDP being blocked or dropped on the network is the usual reason.',
    links: ['h3'],
  },
  HTTP_STREAM_JOB_DELAYED: { label: 'Fallback attempt delayed to let HTTP/3 go first', links: ['h3'] },
  HTTP_STREAM_JOB_RESUMED: { label: 'Fallback attempt resumed' },
  HTTP_STREAM_JOB_ORPHANED: { label: 'Attempt no longer needed', what: 'Another attempt won. This one may still finish and leave its connection in the pool for later.' },
  HTTP_STREAM_JOB_THROTTLED: { label: 'Attempt throttled', what: 'Chrome is limiting how many new connections it opens to this server at once.' },
  HTTP_STREAM_JOB_INIT_CONNECTION: { label: 'Obtaining a connection for this attempt' },
  HTTP_STREAM_JOB_BOUND_TO_REQUEST: { label: 'This attempt won and was given to the request' },
  HTTP_STREAM_REQUEST_BOUND_TO_JOB: { label: 'Connection ready', what: 'The request has been given the connection produced by the winning attempt.' },
  HTTP_STREAM_JOB_CONTROLLER_BOUND: { label: 'Linked request and connection search' },
  HTTP_STREAM_REQUEST_PROTO: { label: 'Protocol negotiated', what: 'Which HTTP version the connection will speak.' },
  SOCKET_POOL: {
    label: 'Asking the connection pool',
    what: 'Asks the pool for a connection to this server. It hands back an idle one if it has one, opens a new one if allowed, and otherwise makes the request wait its turn. Chrome allows 6 connections per host for HTTP/1.1 and 256 in total.',
    slow: 'Waiting for a new connection to be opened (see the steps underneath), or queued behind the per-host limit.',
  },
  SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP: {
    label: 'Queued: all 6 connections to this host are busy',
    what: 'Chrome opens at most 6 connections to one host over HTTP/1.1. This request has to wait until one of them is free.',
    slow: 'Many requests to a server that only speaks HTTP/1.1, or connections held up by slow responses. HTTP/2 and HTTP/3 do not have this limit.',
    links: ['h2'],
  },
  SOCKET_POOL_STALLED_MAX_SOCKETS: { label: 'Queued: browser-wide connection limit reached', what: 'Chrome has its maximum number of connections open across all hosts and must close or free one first.' },
  SOCKET_POOL_BOUND_TO_CONNECT_JOB: { label: 'Waiting on a new connection being opened' },
  SOCKET_POOL_BOUND_TO_SOCKET: { label: 'Given a connection' },
  SOCKET_POOL_REUSED_AN_EXISTING_SOCKET: { label: 'Reusing an idle connection', what: 'An already-open connection to this server was free, so no DNS, TCP or TLS work was needed.' },
  SOCKET_POOL_CONNECT_JOB_CREATED: { label: 'Started opening a new connection' },
  SOCKET_POOL_CONNECTING_N_SOCKETS: { label: 'Opening connections ahead of need' },
  SOCKET_POOL_CLOSING_SOCKET: { label: 'Pool closed the connection' },
  TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKET: { label: 'Asked the pool for one connection' },
  TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKETS: { label: 'Asked the pool to pre-open connections' },
  HTTP2_SESSION_POOL_FOUND_EXISTING_SESSION: { label: 'Reusing an open HTTP/2 connection', links: ['h2'] },
  HTTP2_SESSION_POOL_IMPORTED_SESSION_FROM_SOCKET: { label: 'New connection will speak HTTP/2', links: ['h2'] },
  HTTP_STREAM_JOB_HTTP2_SESSION_AVAILABLE: { label: 'An HTTP/2 connection became available', links: ['h2'] },
  BOUND_TO_QUIC_SESSION_POOL_JOB: { label: 'Waiting on an HTTP/3 connection attempt', links: ['h3'] },

  // ---- opening a connection
  CONNECT_JOB: { label: 'Opening a new connection', what: 'Everything needed to produce a brand-new connection: DNS lookup, TCP connect and, for HTTPS, the TLS handshake.' },
  CONNECT_JOB_SET_SOCKET: { label: 'Connection attached to this attempt' },
  CONNECT_JOB_TIMED_OUT: { label: 'Gave up opening the connection', what: 'The attempt hit Chrome\'s connection timeout.', slow: 'The server or something on the path is not answering at all.' },
  SSL_CONNECT_JOB_CONNECT: { label: 'Opening a secure connection', what: 'All the steps for a new HTTPS connection, start to finish.' },
  SSL_CONNECT_JOB_SSL_CONNECT: { label: 'Starting the TLS handshake', links: ['tls'] },
  SSL_CONNECT_JOB_RESTART_WITH_ECH_CONFIG_LIST: {
    label: 'TLS handshake redone with new privacy settings',
    what: 'The server rejected the Encrypted Client Hello settings Chrome had and supplied fresh ones, so the whole handshake runs again.',
    slow: 'Costs one full extra handshake. Stale DNS records for the site are the usual cause.',
  },
  TRANSPORT_CONNECT_JOB_CONNECT: { label: 'DNS lookup and TCP connect', what: 'Finds the server\'s address, then opens a TCP connection to it.' },
  TRANSPORT_CONNECT_JOB_CONNECT_ATTEMPT: { label: 'Trying one server address' },
  TRANSPORT_CONNECT_JOB_IPV6_FALLBACK: {
    label: 'IPv6 was slow, trying IPv4 too',
    what: 'The IPv6 address did not answer quickly, so Chrome started an IPv4 attempt alongside it.',
    slow: 'Broken IPv6 connectivity. Each new connection pays a short delay before falling back.',
  },
  HOST_RESOLVER_MANAGER_REQUEST: {
    label: 'DNS lookup',
    what: 'Asks for the IP addresses behind the hostname. Finishes instantly when the answer is already cached.',
    slow: 'A slow or unreachable DNS server, a VPN\'s DNS, or secure DNS (DNS-over-HTTPS) timing out before falling back.',
    links: ['dns'],
  },
  HOST_RESOLVER_MANAGER_JOB: { label: 'DNS lookup (the actual work)', what: 'The lookup itself. Several requests for the same hostname share one of these.', links: ['dns'] },
  HOST_RESOLVER_MANAGER_CACHE_HIT: { label: 'DNS answer was cached' },
  HOST_RESOLVER_MANAGER_CREATE_JOB: { label: 'Started a DNS lookup' },
  HOST_RESOLVER_MANAGER_JOB_ATTACH: { label: 'Joined a DNS lookup' },
  HOST_RESOLVER_MANAGER_JOB_REQUEST_ATTACH: { label: 'A request joined this DNS lookup' },
  HOST_RESOLVER_MANAGER_JOB_STARTED: { label: 'DNS lookup started running' },
  HOST_RESOLVER_MANAGER_IPV6_REACHABILITY_CHECK: { label: 'Checked whether IPv6 works here' },
  HOST_RESOLVER_MANAGER_TASK_SEQUENCE_CREATED: { label: 'Planned how to resolve the name' },
  HOST_RESOLVER_MANAGER_ATTEMPT_STARTED: { label: 'DNS attempt started' },
  HOST_RESOLVER_MANAGER_ATTEMPT_FINISHED: { label: 'DNS attempt finished' },
  HOST_RESOLVER_SYSTEM_TASK: {
    label: 'Asking the operating system to resolve the name',
    what: 'Chrome hands the lookup to the operating system\'s resolver, which consults its own cache, the hosts file and the configured DNS servers.',
    slow: 'The DNS server configured on this machine is slow, or VPN or security software sits in the lookup path.',
    links: ['dns'],
  },
  HOST_RESOLVER_DNS_TASK: { label: 'Chrome\'s own DNS query', what: 'Chrome queries the DNS server directly rather than going through the operating system.', links: ['dns'] },
  HOST_RESOLVER_DNS_TASK_TIMEOUT: { label: 'DNS query timed out', links: ['dns'] },
  TCP_CONNECT: {
    label: 'TCP connect',
    what: 'Opens the network connection to the server. It takes one round trip, so its duration is a good estimate of the network latency to that server.',
    slow: 'A distant server or a slow link; lost packets (retries come after about 1 s, then 3 s); a firewall silently dropping the connection attempt.',
    links: ['tcp', 'rtt'],
  },
  TCP_CONNECT_ATTEMPT: { label: 'TCP connect to one address', what: 'A hostname can have several addresses. Each one tried is one attempt.', links: ['tcp'] },
  SSL_CONNECT: {
    label: 'TLS handshake',
    what: 'Agrees encryption keys with the server and checks its certificate. Normally one extra round trip with TLS 1.3 and two with TLS 1.2, plus the time to check the certificate.',
    slow: 'If this is much longer than the TCP connect just before it, the delay is not network latency. Suspects: a slow server, security software or a proxy decrypting and re-encrypting traffic, slow certificate checking, or a client-certificate prompt.',
    links: ['tlsHandshake', 'tls'],
  },
  SSL_HANDSHAKE_MESSAGE_SENT: { label: 'TLS handshake message sent', links: ['tlsHandshake'] },
  SSL_HANDSHAKE_MESSAGE_RECEIVED: { label: 'TLS handshake message received', links: ['tlsHandshake'] },
  SSL_ENCRYPTED_CLIENT_HELLO: { label: 'TLS hello sent encrypted' },
  SSL_CERTIFICATES_RECEIVED: { label: 'Server sent its certificates', links: ['cert'] },
  SSL_CLIENT_CERT_REQUESTED: { label: 'Server asked for a client certificate', slow: 'May wait on a certificate picker, a smart card or a key store.' },
  SSL_CLIENT_CERT_PROVIDED: { label: 'Client certificate supplied (or declined)' },
  SSL_PRIVATE_KEY_OP: { label: 'Signing with the client certificate key', slow: 'Smart cards and hardware key stores can take a long time to sign.' },
  SSL_HANDSHAKE_ERROR: { label: 'TLS handshake failed' },
  SSL_ALERT_RECEIVED: { label: 'TLS alert from the server' },
  SSL_ALERT_SENT: { label: 'TLS alert sent to the server' },
  CERT_VERIFIER_REQUEST: { label: 'Waiting for the certificate check', links: ['cert'] },
  CERT_VERIFIER_REQUEST_BOUND_TO_JOB: { label: 'Joined a certificate check' },
  CERT_VERIFIER_JOB: {
    label: 'Checking the server\'s certificate',
    what: 'Builds a chain from the server\'s certificate up to a root this machine trusts, and validates every link.',
    slow: 'The server left out an intermediate certificate and it has to be downloaded; the machine is busy; a locally installed root (security software, corporate proxy) is involved.',
    links: ['cert', 'ca'],
  },
  CERT_VERIFIER_TASK: { label: 'Certificate check (worker)' },
  CERT_VERIFIER_TASK_BOUND: { label: 'Certificate check handed to a worker' },
  CERT_VERIFY_PROC: { label: 'Certificate verification run', links: ['cert'] },
  CERT_VERIFY_PROC_PATH_BUILD_ATTEMPT: { label: 'Trying to build a certificate chain' },
  CERT_VERIFY_PROC_PATH_BUILT: { label: 'Certificate chain built' },
  CERT_VERIFY_PROC_TARGET_CERT: { label: 'Certificate being checked' },
  CERT_VERIFY_PROC_INPUT_CERT: { label: 'Extra certificate supplied by the server' },
  CERT_VERIFY_PROC_CHROME_ROOT_STORE_VERSION: { label: 'Root store version used' },
  CERT_CT_COMPLIANCE_CHECKED: { label: 'Certificate Transparency check' },
  SIGNED_CERTIFICATE_TIMESTAMPS_RECEIVED: { label: 'Certificate Transparency proofs received' },
  SIGNED_CERTIFICATE_TIMESTAMPS_CHECKED: { label: 'Certificate Transparency proofs checked' },

  // ---- the connection
  SOCKET_ALIVE: { label: 'Connection open', what: 'The life of the connection, from creation until it is closed. Connections are kept open and reused.' },
  SOCKET_IN_USE: { label: 'Connection in use', what: 'The connection is assigned to a request or an HTTP/2 session for this period.' },
  SOCKET_CLOSED: { label: 'Connection closed' },
  SOCKET_BYTES_SENT: { label: 'Bytes sent on the wire' },
  SOCKET_BYTES_RECEIVED: { label: 'Bytes received from the wire' },
  SSL_SOCKET_BYTES_SENT: { label: 'Bytes sent (before encryption)' },
  SSL_SOCKET_BYTES_RECEIVED: { label: 'Bytes received (after decryption)' },
  HTTP2_SESSION: { label: 'HTTP/2 connection open', what: 'An HTTP/2 session over one connection. Many requests run on it at once, each as its own stream.', links: ['h2'] },
  HTTP2_SESSION_INITIALIZED: { label: 'HTTP/2 connection set up', links: ['h2'] },
  HTTP2_SESSION_SEND_HEADERS: { label: 'Request headers sent (HTTP/2)' },
  HTTP2_SESSION_RECV_HEADERS: { label: 'Response headers received (HTTP/2)' },
  HTTP2_SESSION_SEND_DATA: { label: 'Request body data sent (HTTP/2)' },
  HTTP2_SESSION_RECV_DATA: { label: 'Response body data received (HTTP/2)' },
  HTTP2_SESSION_SEND_SETTINGS: { label: 'HTTP/2 settings sent' },
  HTTP2_SESSION_RECV_SETTINGS: { label: 'HTTP/2 settings received' },
  HTTP2_SESSION_RECV_SETTING: { label: 'HTTP/2 setting from the server' },
  HTTP2_SESSION_SEND_SETTINGS_ACK: { label: 'HTTP/2 settings acknowledged' },
  HTTP2_SESSION_RECV_SETTINGS_ACK: { label: 'Server acknowledged HTTP/2 settings' },
  HTTP2_SESSION_UPDATE_RECV_WINDOW: { label: 'Receive allowance updated (flow control)' },
  HTTP2_SESSION_UPDATE_SEND_WINDOW: { label: 'Send allowance updated (flow control)' },
  HTTP2_SESSION_SEND_WINDOW_UPDATE: { label: 'Told the server it may send more' },
  HTTP2_SESSION_RECV_WINDOW_UPDATE: { label: 'Server said we may send more' },
  HTTP2_SESSION_UPDATE_STREAMS_SEND_WINDOW_SIZE: { label: 'Per-stream send allowance changed' },
  HTTP2_STREAM_UPDATE_RECV_WINDOW: { label: 'Stream receive allowance updated' },
  HTTP2_STREAM_UPDATE_SEND_WINDOW: { label: 'Stream send allowance updated' },
  HTTP2_SESSION_PING: { label: 'HTTP/2 keep-alive ping', what: 'Chrome checks the connection is still alive. The time between a ping and its reply is the round trip time.', links: ['rtt'] },
  HTTP2_SESSION_RECV_GOAWAY: { label: 'Server is retiring this HTTP/2 connection', what: 'The server will accept no new requests on this connection. Requests it had not started are retried on a new one.' },
  HTTP2_SESSION_SEND_RST_STREAM: { label: 'Chrome cancelled one HTTP/2 stream' },
  HTTP2_SESSION_RECV_RST_STREAM: { label: 'Server cancelled one HTTP/2 stream' },
  HTTP2_SESSION_STALLED_MAX_STREAMS: { label: 'Queued: server\'s limit on parallel requests reached', what: 'The server caps how many requests may run at once on one HTTP/2 connection. This one waits for a slot.', links: ['h2'] },
  HTTP2_SESSION_STREAM_STALLED_BY_SESSION_SEND_WINDOW: { label: 'Upload paused: connection send allowance used up' },
  HTTP2_SESSION_STREAM_STALLED_BY_STREAM_SEND_WINDOW: { label: 'Upload paused: stream send allowance used up' },
  HTTP2_SESSION_CLOSE: { label: 'HTTP/2 connection closed' },
  HTTP2_SESSION_POOL_REMOVE_SESSION: { label: 'HTTP/2 connection removed from the pool' },
  QUIC_SESSION_POOL_JOB: { label: 'Setting up an HTTP/3 connection', what: 'Resolves the host and opens a QUIC connection, which carries HTTP/3 over UDP with encryption built in.', links: ['h3', 'quic'] },
  QUIC_SESSION_POOL_JOB_CONNECT: { label: 'Connecting over HTTP/3 (QUIC)', what: 'Opens the QUIC connection. Unlike TCP plus TLS, connecting and agreeing encryption happen together in one exchange.', slow: 'UDP blocked or dropped on the network; Chrome then falls back to HTTP/2.', links: ['quic', 'h3'] },
  UDP_CONNECT: { label: 'Opening a UDP socket' },
  QUIC_SESSION: { label: 'HTTP/3 (QUIC) connection open', links: ['quic', 'h3'] },
  QUIC_SESSION_CLOSED: { label: 'HTTP/3 connection closed', what: 'The parameters say which side closed it and why.' },
  QUIC_SESSION_PACKET_LOST: { label: 'Packet lost (HTTP/3)', slow: 'A few are normal. Many point to a lossy network, which slows everything on the connection.' },
  QUIC_SESSION_CERTIFICATE_VERIFIED: { label: 'Server certificate checked (HTTP/3)' },

  // ---- request and response
  HTTP_TRANSACTION_SEND_REQUEST: { label: 'Sending the request', what: 'Writes the request headers, and any body, to the connection.', slow: 'A large upload, or the connection is not accepting data quickly.' },
  HTTP_TRANSACTION_SEND_REQUEST_HEADERS: { label: 'Request headers (HTTP/1.1)' },
  HTTP_TRANSACTION_HTTP2_SEND_REQUEST_HEADERS: { label: 'Request headers (HTTP/2)' },
  HTTP_TRANSACTION_QUIC_SEND_REQUEST_HEADERS: { label: 'Request headers (HTTP/3)' },
  HTTP_TRANSACTION_SEND_REQUEST_BODY: { label: 'Request body sent' },
  UPLOAD_DATA_STREAM_INIT: { label: 'Preparing upload data' },
  UPLOAD_DATA_STREAM_READ: { label: 'Reading upload data' },
  HTTP_TRANSACTION_READ_HEADERS: {
    label: 'Waiting for the server to respond',
    what: 'The request is sent and Chrome is waiting for the response headers. This is the server\'s thinking time plus one network round trip.',
    slow: 'A slow backend or an overloaded server. On a shared HTTP/2 connection it can also mean the connection itself has stalled.',
    links: ['ttfb'],
  },
  HTTP_TRANSACTION_READ_RESPONSE_HEADERS: { label: 'Response headers received' },
  HTTP_STREAM_PARSER_READ_HEADERS: { label: 'Reading response headers off the connection' },
  HTTP_TRANSACTION_READ_BODY: { label: 'Reading the response body' },
  HTTP_TRANSACTION_RESTART_AFTER_ERROR: {
    label: 'Retrying on a fresh connection',
    what: 'The connection failed before any response arrived, so Chrome quietly retries.',
    slow: 'Usually a reused connection that the server or a middlebox had already closed. Costs the failed attempt plus a new connection.',
  },
  HTTP_TRANSACTION_RESTART_MISDIRECTED_REQUEST: { label: 'Retrying: server said wrong connection (421)' },

  // ---- capture-wide
  NETWORK_CHANGED: { label: 'Network changed', what: 'The machine\'s network changed (Wi-Fi, VPN, cable). Chrome drops connections and in-flight requests may fail.' },
  NETWORK_IP_ADDRESSES_CHANGED: { label: 'IP address changed' },
  NETWORK_CONNECTIVITY_CHANGED: { label: 'Connectivity changed' },
  DNS_CONFIG_CHANGED: { label: 'DNS settings changed' },
};

/** Sources (the actors that log steps). */
const SOURCES: Record<string, Curated> = {
  URL_REQUEST: { label: 'Request', what: 'One network request as Chrome\'s network stack sees it: one fetch of one URL, including any redirects.', links: ['crashCourse'] },
  HTTP_STREAM_JOB_CONTROLLER: { label: 'Connection search', what: 'Works out how to reach the server for one request and runs the connection attempts.' },
  HTTP_STREAM_JOB: { label: 'Connection attempt', what: 'One attempt to get a usable connection for a request. Several can race.' },
  SSL_CONNECT_JOB: { label: 'New secure connection', what: 'Opens a brand-new HTTPS connection: DNS lookup, TCP connect, TLS handshake.' },
  TRANSPORT_CONNECT_JOB: { label: 'New plain connection', what: 'Opens a new unencrypted TCP connection: DNS lookup, then TCP connect.' },
  HTTP_PROXY_CONNECT_JOB: { label: 'New connection through a proxy', links: ['proxy'] },
  SOCKS_CONNECT_JOB: { label: 'New connection through a SOCKS proxy', links: ['proxy'] },
  TCP_STREAM_ATTEMPT: { label: 'TCP connection attempt', links: ['tcp'] },
  TLS_STREAM_ATTEMPT: { label: 'Secure connection attempt', links: ['tls'] },
  SOCKET: { label: 'Connection', what: 'One TCP connection to a server. Once open it is kept and reused by later requests.' },
  UDP_SOCKET: { label: 'UDP socket' },
  UDP_CLIENT_SOCKET: { label: 'UDP socket' },
  HTTP2_SESSION: { label: 'HTTP/2 connection', what: 'An HTTP/2 session running over one connection, shared by many requests at once.', links: ['h2'] },
  QUIC_SESSION: { label: 'HTTP/3 (QUIC) connection', what: 'A QUIC connection, which carries HTTP/3 over UDP.', links: ['quic', 'h3'] },
  HTTP3_SESSION: { label: 'HTTP/3 session', links: ['h3'] },
  QUIC_SESSION_POOL_DIRECT_JOB: { label: 'HTTP/3 connection attempt', links: ['h3'] },
  QUIC_SESSION_POOL_PROXY_JOB: { label: 'HTTP/3 connection attempt via proxy', links: ['h3'] },
  HOST_RESOLVER_IMPL_JOB: { label: 'DNS lookup', what: 'The lookup of one hostname. Requests needing the same name share it.', links: ['dns'] },
  NETWORK_SERVICE_HOST_RESOLVER: { label: 'DNS lookup requested by the browser' },
  DNS_TRANSACTION: { label: 'DNS query', links: ['dns'] },
  DNS_OVER_HTTPS: { label: 'Secure DNS (DNS-over-HTTPS) query', links: ['dns'] },
  CERT_VERIFIER_JOB: { label: 'Certificate check', what: 'Validates a server\'s certificate chain. Connections to the same server share the result.', links: ['cert'] },
  CERT_VERIFIER_TASK: { label: 'Certificate check (worker)', links: ['cert'] },
  PAC_FILE_DECIDER: { label: 'Proxy auto-config discovery', what: 'Finds and downloads the proxy auto-config (PAC) script.', links: ['chromeProxy'] },
  DISK_CACHE_ENTRY: { label: 'Disk cache entry' },
  MEMORY_CACHE_ENTRY: { label: 'Memory cache entry' },
  WEBSOCKET_CHANNEL: { label: 'WebSocket' },
  HTTP_STREAM_POOL_JOB: { label: 'Connection attempt' },
  HTTP_STREAM_POOL_GROUP: { label: 'Connections to one server' },
  HTTP_STREAM_POOL_ATTEMPT_MANAGER: { label: 'Connection attempts to one server' },
  HTTP_STREAM_POOL_QUIC_ATTEMPT: { label: 'HTTP/3 connection attempt', links: ['h3'] },
};

/** A few of the network errors people actually meet. */
const ERRORS: Record<string, string> = {
  ERR_ABORTED: 'Cancelled by whoever made the request, not a network failure.',
  ERR_CONNECTION_RESET: 'The connection was cut off abruptly by the server or by something in between.',
  ERR_CONNECTION_CLOSED: 'The server closed the connection without sending a response.',
  ERR_CONNECTION_REFUSED: 'Nothing is accepting connections at that address and port.',
  ERR_CONNECTION_TIMED_OUT: 'The server did not answer the connection attempt at all.',
  ERR_TIMED_OUT: 'The operation took too long and Chrome gave up.',
  ERR_NAME_NOT_RESOLVED: 'DNS could not find an address for the hostname.',
  ERR_INTERNET_DISCONNECTED: 'The machine had no network connection.',
  ERR_NETWORK_CHANGED: 'The network changed mid-request (Wi-Fi, VPN), so Chrome dropped the connection.',
  ERR_ADDRESS_UNREACHABLE: 'There is no route to the server\'s address.',
  ERR_CERT_AUTHORITY_INVALID: 'The server\'s certificate does not chain to a root this machine trusts.',
  ERR_CERT_DATE_INVALID: 'The server\'s certificate is expired or not yet valid. Also happens when this machine\'s clock is wrong.',
  ERR_CERT_COMMON_NAME_INVALID: 'The certificate is for a different hostname.',
  ERR_SSL_PROTOCOL_ERROR: 'The TLS handshake broke down. Often interference from something between the browser and the server.',
  ERR_SSL_VERSION_OR_CIPHER_MISMATCH: 'Browser and server share no TLS version or cipher.',
  ERR_HTTP2_PROTOCOL_ERROR: 'The HTTP/2 conversation was broken off by the server or a middlebox.',
  ERR_QUIC_PROTOCOL_ERROR: 'The HTTP/3 connection failed. Chrome normally falls back to HTTP/2.',
  ERR_PROXY_CONNECTION_FAILED: 'Could not connect to the configured proxy.',
  ERR_TUNNEL_CONNECTION_FAILED: 'The proxy refused or failed to open a tunnel to the server.',
  ERR_BLOCKED_BY_CLIENT: 'Blocked on this machine, usually by an extension such as a content blocker.',
  ERR_CACHE_MISS: 'The response was required to come from cache and was not there.',
  ERR_EMPTY_RESPONSE: 'The server closed the connection without sending anything.',
  ERR_HTTP_1_1_REQUIRED: 'The server asked for this request to be retried over HTTP/1.1.',
};

const WORDS: Record<string, string> = {
  HTTP: 'HTTP',
  HTTP2: 'HTTP/2',
  HTTP3: 'HTTP/3',
  HTTPS: 'HTTPS',
  URL: 'URL',
  TCP: 'TCP',
  UDP: 'UDP',
  SSL: 'TLS',
  TLS: 'TLS',
  DNS: 'DNS',
  DOH: 'DNS-over-HTTPS',
  QUIC: 'QUIC',
  PAC: 'PAC',
  WPAD: 'WPAD',
  DHCP: 'DHCP',
  CORS: 'CORS',
  IPV6: 'IPv6',
  IPV4: 'IPv4',
  IP: 'IP',
  ID: 'ID',
  IDS: 'IDs',
  CERT: 'certificate',
  CERTS: 'certificates',
  ECH: 'ECH',
  CT: 'CT',
  SCT: 'SCT',
  RST: 'reset',
  RECV: 'received',
  PROC: 'process',
  CONFIG: 'config',
  SPDY: 'HTTP/2',
  QPACK: 'QPACK',
  MTC: 'MTC',
  NEL: 'NEL',
  SOCKS: 'SOCKS',
  SOCKS5: 'SOCKS5',
  ACK: 'ACK',
  IO: 'I/O',
  OS: 'OS',
  CRX: 'CRX',
  QWAC: 'QWAC',
  '2QWAC': '2-QWAC',
};

/** UPPER_SNAKE_CASE -> "Sentence case", with the acronyms kept right and SSL called TLS. */
export function humanize(name: string): string {
  const words = name.split('_').filter(Boolean).map((w) => WORDS[w] ?? w.toLowerCase());
  if (!words.length) return name;
  const first = words[0];
  words[0] = first.charAt(0) === first.charAt(0).toLowerCase() ? first.charAt(0).toUpperCase() + first.slice(1) : first;
  return words.join(' ');
}

function entry(name: string, table: Record<string, Curated>): GlossaryEntry {
  const c = table[name];
  return {
    name,
    label: c?.label ?? humanize(name),
    what: c?.what ?? '',
    slow: c?.slow ?? '',
    links: (c?.links ?? []).map((k) => LINKS[k]),
    curated: !!c,
  };
}

export function describeEvent(name: string): GlossaryEntry {
  return entry(name, EVENTS);
}

export function describeSource(name: string): GlossaryEntry {
  return entry(name, SOURCES);
}

export function describeError(name: string): string {
  return ERRORS[name] ?? '';
}

/** Where to look a raw name up in Chromium's source. */
export function chromiumSearchUrl(name: string): string {
  return `https://source.chromium.org/search?q=${encodeURIComponent(name)}%20f:net%2Flog&ss=chromium`;
}

export interface ChromiumDoc {
  summary: string;
  doc: string;
  section: string;
}

let chromiumDocs: Promise<Record<string, ChromiumDoc>> | null = null;

/** Chromium's own description of an event, from its source comments. Loaded on first use. */
export function loadChromiumDocs(): Promise<Record<string, ChromiumDoc>> {
  chromiumDocs ??= import('./glossary.generated.json').then((m) => (m.default as { events: Record<string, ChromiumDoc> }).events);
  return chromiumDocs;
}

export function curatedCounts(): { events: number; sources: number } {
  return { events: Object.keys(EVENTS).length, sources: Object.keys(SOURCES).length };
}
