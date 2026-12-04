# Running the sync daemon on WPVIP

The transport runs in `vip-k8s-local` with the WPVIP PHP batch image,
Memcached, HyperDB, and the site's HTTPS WebSocket route. Two-browser
tests pass. It has not run in production or been load tested. Keep one
daemon per site until those checks are complete.

The daemon is the PHP CLI process behind the `websocket` transport:
`wp collaboration sync-server`. WordPress checks and stores every edit.
The target is low edit-delivery latency; capacity and latency on WPVIP
are not measured yet.

## Deployment

Use a dedicated workload with exactly one replica. Reuse the PHP image,
WordPress code, site configuration, and network permissions used by batch
pods. Keep the daemon's resources and replica count separate from cron.
The pod needs access to the site's database and object cache. Run the
command with CLI PHP, never PHP-FPM:

```sh
wp collaboration sync-server --host=0.0.0.0 --port=8787 --max-lifetime=3600 --metrics-port=9090
```

`--metrics-port` opens a second port that answers `GET /metrics` for
Prometheus ([the metrics](transports.md#the-sync-daemons-metrics)). It
asks for no login. Keep it inside the cluster.

For multisite, select one site with WP-CLI's `--url` argument. The daemon
does not serve an entire network. Routing several sites to their own
daemons remains deployment work.

WPVIP already runs a separate Node.js WebSocket workload with nginx,
a WebSocket ingress, and token authentication. Reuse that route
and TLS setup for the PHP workload, but forward WordPress login cookies.
The existing Node.js server speaks a
different protocol and cannot serve this plugin's sync messages.

Use a replacement deployment strategy that stops the old daemon before
starting the new one. Do not run overlapping replicas during rollout.
Tabs use HTTP polling during the interruption and reconnect afterward.
The process manager must restart both normal exits and failed processes.
The daemon handles `SIGINT`, `SIGTERM`, and `SIGQUIT` for shutdown,
including the batch PHP image's `SIGQUIT` stop signal.
Require `pcntl` in the production PHP image. Run PHP under an init or
supervisor, not as PID 1: Linux ignores the deadline signal's default
action for PID 1. Configure database connection and query timeouts as well.

The local site runs `vip-php8.4-batch:8.4.28-a8c-0`. It provides `pcntl`.
The pod shares its process namespace, so the pause process is PID 1 and
PHP is not. A test using the daemon's signal handlers terminated a blocked
HyperDB query in about five seconds. The `8.4.28-a8c-1` image also passed
isolated `pcntl` and shutdown checks.

## What the plugin does

- Keeps stored edits when a socket closes or the last tab leaves. A new
  tab resumes the shared working copy. Work that never reached the server
  remains the browser's responsibility.
- Uses `GET /health` for liveness and `GET /ready` for readiness. Readiness
  requires a recent successful database check and a running daemon.
  Connection limits leave spare sockets for HTTP probes.
- Checks the database every five seconds. If the check fails, existing
  sockets close and clients use polling. A recovered database can make
  the daemon ready again. A host can replace the default connectivity check
  with a check of its write connection.
- Refreshes only the process-local cache before authentication and every
  ten seconds. It reloads users and roles and checks subscribed-room
  permissions. A failed refresh stops the daemon.
- Authenticates sockets with the WordPress login cookie and requires an
  exact allowed Origin. No connection-token request is needed. It checks
  sessions and room permissions every ten seconds. A revoked session
  closes the socket.
- Attempts room locks without waiting. A busy-room error makes the browser
  use polling and retry the same unanswered edits.
- Limits queued socket output to 8 MiB per connection. A slow reader closes
  and recovers from its last received cursor.
- With `pcntl` and PHP below PID 1, the operating system terminates the
  process when uninterrupted work exceeds five seconds. PHP shutdown
  hooks do not run. The process manager must restart it after `SIGALRM`.
  Test this against the host's database driver and failure modes.
- Stops after a random 90–100% of `--max-lifetime`. The command above runs
  for 54–60 minutes. Browser reconnect delays also vary randomly.

The daemon still scans subscribed rooms for edits made by HTTP requests.
This is necessary for polling fallback, script saves, and normal WordPress
requests. It is not a claim of support for several daemons.

## Host adapters

The transport contains no WPVIP-specific cache or database code. Its
[host hooks](protocol.md#daemon-host-hooks) let any enterprise host provide
process-local cache refresh, database setup, and readiness checks.

Copy `examples/wpvip/wp-rtc-wpvip.php` into the site's `client-mu-plugins`
for a trial. The example:

- uses `VIP_RTC_WS_URL`, provided by WPVIP's collaboration integration;
- needs no transport signing secret; authentication uses WordPress's own
  cookies, salts, and session records;
- adds the trailing slash required by the edge's `/_ws/` route and accepts
  HTTPS origins for the configured site hosts that WP-CLI sees as HTTP;
- lifts the daemon's per-IP limit because its peer is nginx; enforce
  real-client limits at the proxy;
- uses `wp_rtc_daemon_refresh_runtime_cache` to clear the runtime value
  cache and WPVIP's remembered key prefixes, without clearing Memcached;
- uses `wp_rtc_daemon_starting` to route HyperDB reads to the primary and
  configure its connection timeout through HyperDB's public methods;
- uses `wp_rtc_metrics_prefix` to name the daemon's metrics `wpvip_rtc_*`,
  as the Node.js server's are. Every sample from the PHP daemon has the
  label `server="wp-wss"`, and the Node.js server's samples have no
  `server` label, so a query can select one server. The PHP daemon has
  no metric for reconnect time, sync reply size or unique tabs, and its
  `reason` and `type` label values are its own.

The cache adapter checks the public fields it uses and fails if that
contract changes. WPVIP should own this adapter or provide a native cache
refresh method. Test it against the actual deployed cache version.
The startup and readiness hooks also let the platform provide stricter
query deadlines and a check that the primary accepts writes.

The local trial loads this plugin's bundled Gutenberg and leaves WPVIP's
Node-protocol plugin inactive. The endpoint alone does not make
the two protocols compatible.

## Local platform changes and results

The operator patch adds an opt-in WordPress runtime to the existing RTC
workload. It reuses the batch image and site mounts, runs one PHP daemon,
allows database and cache access, and uses `Recreate` deployments. A code
commit change replaces the pod. The PHP workload has no token-secret
environment variable or secret-based startup check. The default Node runtime
is unchanged.

Local GOOP needed permission to write integration ConfigMaps outside its
production environment. The local ingress also needed a separate `/_ws`
path on its shared ingress controller. Its RTC nginx forwards cookies for
the PHP runtime; the existing Node runtime still strips them. GOOP stops
generating a signing secret for PHP and removes an old Node secret when
the site is reconfigured. Production uses a separate WebSocket ingress
controller, so the shared-controller path change does not apply there.

Tests on `https://wp-test.vip.test` confirmed:

- two editors exchange changes through `wss://wp-test.vip.test/_ws/`;
- HTTP polling delivers changes while WebSocket reconnects are blocked;
- editors reconnect and exchange new changes after daemon termination;
- unsaved changes remain after every editor leaves and a new editor opens;
- the host cache refresh sees a value changed by another PHP process;
- the watchdog terminates a blocked HyperDB query.

The local repository contains the installer (bin/rtc-php), platform
patches, and repeatable browser and host checks. Its docs/rtc-php.md
records the commands. Production still needs an authorized runtime setting
and a mapping for the existing integration's connection and collaborator
limits. The local meta switch is only for this trial.

## Deferred until deployment and load testing

No Redis service or cross-daemon messaging is added. Several daemons may
be considered later, but would need a design for content and presence
notifications, routing, cache freshness, and safe deployment overlap.
Do not increase the replica count to scale this version.

The default connection cap is
<!-- const:DEFAULT_MAX_CONNECTIONS -->512<!-- /const -->. This is an
admission limit, not a tested editor capacity. PHP processes edits and
database work on one loop. A busy room cannot process concurrent writes,
and every subscribed room adds a periodic database read. Load tests must
measure active editing separately from idle open tabs.

## Production checks still required

1. Verify the PHP image provides `pcntl`, uses CLI PHP, and runs PHP under
   an init or supervisor.
2. Configure the dedicated workload, route, restart policy, timeouts,
   probes, and non-overlapping deployments.
3. Confirm the selected site's code, permissions, WordPress salts, and
   endpoint match in web requests and the daemon. Confirm the proxy forwards
   login cookies on the editor's site domain.
4. Test cache invalidation, permission revocation, session expiry, a
   database failover, and a blocked query against the real WPVIP services.
5. Restart while editors type. Confirm stored edits survive and unanswered
   edits retry through polling without duplication.
6. Load test many posts, large documents, slow readers, and reconnects.
   Record delivery latency, loop delays, database load, and memory.
   The daemon's metrics give the loop delays, the share of time it is
   busy, and its query count.

The local tests cover the route, restart recovery, runtime cache refresh,
and one blocked-query case. Database failover and sustained load still
need platform tests.
Cookie authentication and session revocation also need verification on the
production route.
