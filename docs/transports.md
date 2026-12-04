# Transports

A transport is how updates move between the editor and WordPress. The
intent-log engine runs over either transport. Both
transports carry the same request (the room envelope in
[protocol.md](protocol.md)); they differ in who holds a connection open
and what that costs the host. Run `npm run bench -- --suite=transport`
for measured latency and idle traffic on your hardware.

| Transport | Edit-to-visible | Idle cost per collaborator | Needs from the host |
| --- | --- | --- | --- |
| `http-polling` | seconds, bounded by the poll interval; under a second when the advisory channel is up | one request per interval, or none while nothing changes | nothing |
| `websocket` (default) | tens of milliseconds | a few frames per heartbeat, plus the daemon | the daemon, and a proxy that passes the WebSocket upgrade |

WebSocket is the default, with polling as its backup. A tab polls until
its socket opens and whenever the socket is down, and takes the room
back onto the socket when it opens again. A site that has not said
where its daemon is (the "WebSocket server" setting is empty,
neither `WP_RTC_WEBSOCKET_HOST` nor `WP_RTC_WEBSOCKET_PORT` is
defined, and nothing answers the `wp_rtc_websocket_url` filter) is
taken to have no daemon: its tabs never try a socket connection and
poll, with the WebRTC advisory channel. So the default needs nothing
from the host until a daemon is set up.

A post admits <!-- const:DEFAULT_CLIENT_LIMIT_PER_ROOM -->5<!-- /const --> editor
tabs by default, including the joining tab, checked on a tab's first
connection (`sync.pollingProvider.maxClientsPerRoom`). The websocket
transport falls back to polling when its connection fails, and comes
back when it can. Every setting is explained on the Settings → Collaboration screen
itself. The options are plain WordPress options, so WP-CLI and the REST
settings endpoint can set them. Every one starts with `wp_rtc_`: the
on/off switch is `wp_rtc_enabled`, the
transport `wp_rtc_transport`, and the advisory channel
`wp_rtc_advisory_channel`. The stored transport takes priority over the
`WP_COLLABORATION_TRANSPORT` constant or environment default,
and the `wp_rtc_websocket_url` filter over the daemon address.

## Polling and the advisory channel

Short polling is the transport every host can run: the editor sends
`POST /wp-rtc/v1/updates` on a timer with every open room's queued
edits and gets back the rows it has not seen. Beside it, every editor
tab opens an **advisory channel** to the other tabs on its post. The
channel carries presence (who is here) and the sentence "I landed rows,
go and poll", never content. It uses WebRTC between browsers. WordPress
Heartbeat and the polls carry the WebRTC handshake. Select plain Polling
to disable this channel.

The channel decides how often a tab polls:

1. **When you are alone, the tab polls only to send your edits**,
   except for 30 seconds after the page loads or regains focus, when it
   also polls on a timer. Edits go out at most once per polling
   interval, and at once before a save and when the tab is hidden.
   The heartbeat's answer names the room's newest row, so a script or
   WP-CLI saving the post still wakes the tab.
2. **When a peer cannot be reached, the tab polls on a timer**: the
   "Polling interval" setting, <!-- const:POLLING_INTERVAL_DEFAULT -->5<!-- /const --> seconds
   by default.
3. **When every peer can be reached, the tab polls only when needed**:
   when it has edits to send, when a peer says it stored new rows, or
   when the heartbeat reports rows it has not seen. No timer.
4. **The channel is a hint only.** It never changes what a tab shows.
   The server's presence records say who is in the post; the channel
   only shows presence faster.
5. **The channel runs only while a tab is polling.** The websocket
   transport carries everything itself while its socket is open. The
   channel starts when the socket is down and polling takes over.

If the channel fails (it never connects, a peer drops off it, or more
than <!-- const:DEFAULT_MAX_PEERS -->8<!-- /const --> tabs are on one post), the tab polls on its timer as if
there were no channel. Nothing is lost. A hidden tab polls every 25
seconds.

## WebSocket

The websocket transport moves everything over one socket per tab to the
sync daemon (`wp collaboration sync-server`). The daemon validates the
WordPress login cookie and requires an exact allowed Origin. The browser
opens the socket directly with the `wp-rtc` subprotocol. Whenever the socket is
down (authentication refused, daemon unreachable, dropped, or not open within
five seconds) polling carries on from the last row the socket
delivered, and the socket takes over again from the last row polling
delivered when it reopens. Only one of them serves a room at a time, so
no row repeats. Plain `ws://` must never leave a dev box;
the `wss://` address behind TLS goes in the "WebSocket server"
setting.

## When the last editor leaves

A room keeps changes received by the server when tabs close, reload, or
lose their connection. A new editor continues from that shared working
copy. Presence tracks who is connected; it never deletes stored content.
The old discard setting and empty-room reset filter no longer apply.

Changes still waiting in a browser cannot survive that browser closing.
Save or publish to update the post itself. Room responses still carry a
generation token so clients can detect an explicit storage reset or an
engine change.

## Presence on a slow connection

Live cursors only work when every editor holds the same document and
updates arrive before the other person moves on. Over polling every few
seconds they always show a spot someone has left. Intent-log
has no shared document to place them in at all. The "Awareness
interval" setting replaces cursors with block presence: once per
interval each editor names the block its selection is in (`wpRtcBlock`),
sent only when it changes, and other editors see Gutenberg's block
outline and an avatar badge on that block. The name travels with
the sync transport's awareness state. A name for a block the receiver
does not hold yet shows nothing until the block arrives.

## What a host must provide

- **Polling:** nothing. The WebRTC link needs the browsers to reach a
  STUN server (a public Google one by default;
  `wp_rtc_advisory_ice_servers` replaces the list) and
  falls back to the timer when they cannot.
- **The sync daemon** (the `websocket` transport): one PHP CLI
  process per site. Run it separately from web and cron workers, behind
  TLS with WordPress cookies, Origin, and WebSocket upgrade headers passed. The proxy read timeout must
  exceed the <!-- const:IDLE_TIMEOUT_S -->45<!-- /const -->-second idle timeout.
  `GET /health` checks the loop. `GET /ready` returns 503 until the
  database check succeeds, when that check is stale, or after shutdown
  starts. Editing connection limits leave reserved slots for probes.
  The daemon checks the database every five seconds. Clients use polling
  when storage or the socket fails.

  `--max-lifetime=<seconds>` restarts the process after a random 90–100%
  of that interval. Zero disables the limit. A process manager must restart
  it. The daemon closes sockets without deleting stored work. With `pcntl`
  and PHP running under an init or supervisor, a five-second work deadline
  terminates a stuck process, including while waiting on storage. PHP
  shutdown hooks do not run. Production hosts must provide this setup and
  configure their database timeouts. Without `pcntl`, or when PHP is PID 1,
  the daemon logs a warning and the host must enforce timeouts externally.

  The daemon refreshes only its process-local cache before authentication
  and every ten seconds. It reloads users and roles, rechecks room
  permissions, and closes expired token connections. Browsers request a
  fresh token when reconnecting. A cache that cannot refresh local state
  must supply the host hook described in [protocol.md](protocol.md#daemon-host-hooks).
  A failed cache refresh stops the daemon.

  Limits: <!-- const:DEFAULT_MAX_CONNECTIONS -->512<!-- /const --> editing
  connections, <!-- const:DEFAULT_MAX_CONNECTIONS_PER_IP -->20<!-- /const -->
  per IP, <!-- const:MESSAGE_RATE_LIMIT -->200<!-- /const --> messages per
  socket per five seconds, and 8 MiB of queued output per connection.
  Slow readers are disconnected and recover through polling. Room locks
  use one immediate attempt; a busy room returns an error and the browser
  retries through polling. Browser reconnect delays vary randomly.

  Only one daemon per site is supported. Its room scan also finds edits
  from HTTP requests. Several daemons and cross-daemon notifications are
  deferred until deployment and load testing. No Redis service is required.
  Behind a proxy, set per-client limits at the proxy and adjust
  `wp_rtc_websocket_max_connections_per_ip` for the proxy address.
  The deployment plan is in [wpvip.md](wpvip.md).

## The sync daemon's metrics

Start the daemon with `--metrics-port=<port>`, and it answers
`GET /metrics` on that port in the Prometheus text format. The port is
separate from the WebSocket port. It asks for no login and serves
nothing else, so do not route it to the public. Without the option the
daemon opens no metrics port.

Every name starts with `wp_rtc_`. The `wp_rtc_metrics_prefix` filter
replaces that prefix. The WPVIP adapter sets `wpvip_rtc`, the prefix of
WPVIP's Node.js collaboration server. Where the two servers do the same
thing, the names, labels and histogram buckets below are that server's,
so one dashboard reads both. Every sample has the label
`server="wp-wss"`. The Node.js server's samples have no `server`
label, so a Prometheus query selects this daemon with
`server="wp-wss"` and the Node.js server with `server=""`. The numbers
start at zero when the process starts. The daemon reports nothing about its own process (CPU, memory,
start time); the host measures those.

| Metric | Type | What it counts |
| --- | --- | --- |
| `active_connections` | gauge | Open WebSockets. A tab holds one. |
| `active_collaborators` | gauge | Different users with an open WebSocket. |
| `active_room_connections` | gauge | Rooms being synced, counted once for each WebSocket that syncs them. |
| `peak_rooms_per_connection` | histogram | The most rooms one WebSocket synced at one time, recorded when it closes. |
| `connections_opened_total` | counter | WebSockets opened. |
| `connections_closed_total` | counter | WebSockets closed, by `code`. |
| `connection_duration_seconds` | histogram | How long each closed WebSocket was open. |
| `connection_failures_total` | counter | WebSockets the daemon refused to open, by `reason`. |
| `room_connections_closed_total` | counter | Rooms a WebSocket left or was refused, by `reason`. |
| `messages_total`, `message_bytes_total` | counter | Messages received from browsers, and their size. Messages sent are not counted. |
| `message_duration_seconds` | histogram | Time to handle one room's part of a received message, by `type`, `room_kind` and `is_collection`. |
| `loop_busy_seconds_total` | counter | Seconds the daemon spent working instead of waiting for a socket. |
| `loop_tick_duration_seconds` | histogram | Seconds of work in one pass of the daemon's loop. |
| `work_seconds_total` | counter | The busy seconds, by `task`. |
| `db_queries_total` | counter | Database queries the process has run, including those WordPress ran while it loaded. |

The label values come from fixed lists. Text that a browser sends never
becomes a label value.

- `code` is the WebSocket close code the daemon sent or the browser
  sent. 1005 is a close without a code. 1006 is a socket that ended
  without a close: a lost connection, a slow reader, or one silent for
  <!-- const:IDLE_TIMEOUT_S -->45<!-- /const --> seconds. 1008 is an
  ended session, a lost permission, or too many messages. 1013 is a
  database that stopped answering. A code that is not a standard one is
  `other`. The sockets closed when the daemon stops are not counted,
  because nothing reads the numbers after that.
- `reason` of a refused WebSocket: `missing_cookie` (often a proxy that
  does not pass cookies on), `invalid_cookie`, `origin_not_allowed`,
  `cannot_edit`, `connection_limit_exceeded`, `ip_limit_exceeded`,
  `not_ready`, `cache_refresh_failed` and `handshake_timeout`. Health
  checks and scrapes are not counted. Neither is a socket the daemon
  closes before it reads the request, which it does when it already
  holds its limit of WebSockets and
  <!-- const:HANDSHAKE_RESERVE -->16<!-- /const --> more sockets:
  the request can be a health check.
- `reason` of a room: `authorization_rejected` (the user may not sync
  the room), `client_unsubscribe` (the tab left the room) and
  `physical_connection_close` (the WebSocket closed with the room
  still synced).
- `type` is what one room's part of a message asked for: `subscribe`
  (the WebSocket's first request for the room, which reads the room
  from its first row), `update` (it carries edits), `awareness` (it
  carries only presence), `unsubscribe` (the tab leaves the room) and
  `other` (the daemon could not read it). The time includes sending
  the result to the room's other WebSockets.
- `room_kind` is `postType/post`, `postType/other`, `taxonomy/category`,
  `taxonomy/post_tag`, `taxonomy/other`, `root/comment`, `root/other`
  or `other`. `is_collection` is `true` for a room that is a list (no
  `:id` in its name). A room the user may not sync is `other`.
- `task` says where the daemon's time goes. Time inside two tasks at
  once counts for the inner one: sending a message's result to the
  other WebSockets is `broadcast`, not `message`.
  - `handshake`: answering a new socket, a health check or a scrape.
  - `message`: handling a received message.
  - `broadcast`: sending a room's new rows and presence to its
    WebSockets. It reads the room once for each WebSocket it sends to.
  - `room_scan`: the check, once a second, of every synced room for
    rows a web request stored.
  - `sweep`: every ten seconds, the cache refresh and the session,
    permission and presence check of every WebSocket.
  - `disconnect`: taking a closed WebSocket's presence out of its rooms.
  - `other`: the rest, such as accepting sockets, reading messages off
    the wire, keepalive pings and the database check.

The daemon does all its work on one loop, so the share of time it is
busy is its load: the growth of `loop_busy_seconds_total` in a second.
Near 1, the daemon has no time left and every WebSocket waits.
`loop_tick_duration_seconds` is how long they wait: no WebSocket is
served until a pass ends. `work_seconds_total` shows which load grew.
`room_scan` grows with the rooms open, `broadcast` with the editors in
a room, and `sweep` with the WebSockets open.

Three things these numbers cannot show. A daemon ended by its
five-second work deadline counts nothing: every number starts at zero
again. A tab the daemon served too slowly moves to polling, which
lowers the daemon's numbers and raises the web requests to
`/wp-rtc/v1/updates`. And the time from one editor's keystroke to
another editor's screen is measured in the browsers (`npm run bench`).
