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
