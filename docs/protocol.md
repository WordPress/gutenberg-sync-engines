# The wire protocol

Every transport sends the same request, the room envelope. The client
names a room (one post's shared editing session), the last row it saw,
and any updates to store. The server answers with the newer rows, a
verdict on each update, and who is present. The transport moves
`{ type, data }` updates without reading them; the active engine gives
them meaning. The intent-log vocabulary itself is in
[`src/engines/intent-log/SPEC.md`](../src/engines/intent-log/SPEC.md).

## Routes

| Route | Purpose |
| --- | --- |
| `POST /wp-rtc/v1/updates` | Polling: one request carries every open room. |
| `POST /wp-rtc/v1/advisory/leave` | The leave beacon a tab sends on `pagehide`, so its presence goes at once. |
| `rtc-test/v1/*` | The per-request benchmark log, dev-only (`WP_RTC_DIAGNOSTICS`). |

The sync daemon (`wp collaboration sync-server`, port 8787 by default)
serves the WebSocket (the browser offers `Sec-WebSocket-Protocol:
wp-rtc`; the daemon echoes `wp-rtc`) and
`GET /health`. It answers 400 to any other request that does not ask
to upgrade to a WebSocket. With `--metrics-port` it answers
`GET /metrics` on that second port
([the metrics](transports.md#the-sync-daemons-metrics)).

## The room envelope

One request carries up to 50 rooms in at most 16 MB (the client packs
to 15 MB and shrinks to a 2 MB floor on "too large"); one encoded update
is at most 1 MB. Shapes: `src/transports/http-polling/types.ts`.

```json
{ "rooms": [ { "room": "postType/post:123", "client_id": 12345, "afterRowId": 987654,
               "engine": "intent-log", "engine_protocol": 5, "awareness": {},
               "updates": [ { "type": "intent", "data": "…" } ],
               "presence_token": "…", "debug": false } ],
  "advisory": { "seq": 7 } }
```

```json
{ "rooms": [ { "room": "postType/post:123", "lastRowId": 987660, "roomResetId": "987001",
               "awareness": { "12345": {} },
               "verdicts": [ { "intentId": "…", "status": "discarded", "reason": "stale-base" } ],
               "updates": [ { "type": "intent", "data": "…" } ] } ],
  "advisory": {} }
```

| Field | Meaning |
| --- | --- |
| `afterRowId` / `lastRowId` | The id of the last row the tab saw. The server answers it as `lastRowId`, and the tab sends it back as `afterRowId` next time (the cursor). A row id is the storage's own number: every row has one, review rows too. |
| `client_id` | A number the tab picks; bound to the user who first used it. |
| `engine` / `engine_protocol` | The engine the tab speaks. `engine_protocol` is required. If it is missing or not the server's version, or the room was written by another engine, the request is refused with **409 `rest_sync_engine_mismatch`** before anything is stored, and the editor falls back to the post lock. |
| | Shared rooms not tied to one post (a taxonomy's list) are reset instead when a tab speaking the newly chosen engine arrives. |
| `awareness` | This tab's presence state in; every live tab's state out. Entries expire 30 seconds after their last write. |
| `updates` | Engine-owned rows in; stored rows after the cursor out. |
| `verdicts` | The results of the sent updates that no row of this request tells, `{ intentId, status, reason? }`, in the order sent: `applied`, `held` (waiting for a person to decide), `discarded` (thrown away) or `unknown`. An edit the server stored a row for has no entry: the sender receives that row in `updates`, and the row is the answer (an `intent` row means applied, a `held` row held for review, a `discarded` row thrown away). An entry is sent for an edit refused without a row (`stale-base`), for an edit that was sent again and stored by an earlier request, for an edit that was stored and thrown away at once, and for every cancellation and review decision. The field is left out when no entry remains. |
| | An update the server could read no id from is named by its place in the request, counted from 0: `{ row, status, reason }`. |
| | An update the engine cannot use is refused by itself (`discarded`). The other updates in the request are still handled, and the request gets a 200. |
| | A review decision (`decided` row) is answered with `decided`, or with `refused` and the reason `not-allowed` when the user may not decide that item. |
| | An update sent again gets the answer it got the first time. The engine stores each verdict, also the refusal of a malformed update that has an id. |
| | Reasons are engine-defined, for example `position-in-deleted-range`, `stale-base`, `invalid-payload` (a malformed update), `invalid-type` (a row type only the server writes). |
| `headSeq` | The room's newest position: how many edits it holds, sent when the request stored edits. A tab whose own count is lower after applying the answer has missed a row, and reads the room again from its first row. It does the same when an `intent` row arrives whose `seq` skips a number. |
| `roomResetId` | A token that changes on every reset of the room. A tab that sees a new value starts again from the beginning. The plugin's storage uses the id of the row the room started with, sent as text. It stays the same when old rows are deleted, so it is not always the id of a row that still exists. |
| `presence_token` | The tab's per-tab token, sent on the post's own room; the first request carrying it is the tab's join. |
| `advisory` | The advisory channel's discovery probe, answered beside the rooms. |
| `debug` / `_debug` | Asks for the engine's diagnostics, served when the `wp_rtc_debug_enabled` filter allows (default `SCRIPT_DEBUG`). |

Other statuses: 403 `rest_cannot_edit`, 413 when a body or a room is
too large, 503
when the intent-log room lock could not be
taken in time, which the client retries.

Over the socket the same envelope travels as `{ "type": "sync", "rooms": [ … ] }`
frames both ways, plus `type: "error"` frames when the daemon refuses something.

## Row types

Every stored row is `{ type, data }`. A client may send only the types
marked "client".

| Engine | Type | Sent by | Holds |
| --- | --- | --- | --- |
| intent-log (protocol 5) | `intent` | client | One typed edit, stored after the server adjusted it around newer rows. The server adds `seq` to the stored row: the room's position after this edit, 1 for the room's first. |
| | `snapshot` | server | A full copy of the document: the first version and later checkpoints. |
| | `held` | server | An edit held for review. |
| | `discarded` | server | A marker that an edit was thrown away. |
| | `decided` | client | A reviewer's decision on a held edit: `accepted` or `dismissed`. |
| | `cancel` | client, never stored | Cancels edits the server has not accepted yet; all or nothing. |

Protocol 3 added `seq` and made `engine_protocol` required.

Protocol 5 gave row types, fields and results the names on this page
(`held`, `discarded`, `decided`, `authorTabId`, `seenVersion`,
`set_text`), made a format change a step of a text edit, and stopped
sending what the other side already has. A room written with a lower
number is started again from the saved post, and a tab that speaks a
lower number is refused with the 409 above.

Protocol 4 changed how text edits are sent and combined. The list
describes them as protocol 5 sends them:

- **One text edit.** `edit_text { syncId, field, ops }` replaces
  `insert_text`, `delete_text` and `replace_text`. `ops` is a list of
  steps over the field's text, in UTF-16 units: keep N, insert a string,
  delete N.

  ```json
  { "type": "edit_text",
    "payload": { "syncId": "p1", "field": "content",
                 "ops": [ { "retain": 5 }, { "insert": "x" } ] } }
  ```

- **Formats are steps of a text edit.** There is no `format_text`. A keep
  or an insert step can carry `attributes`, the way the Delta library
  writes formats: a format id with `true` (on), or with `null` on a keep
  (off). Inserted text has exactly the formats its step names.

  ```json
  { "type": "edit_text",
    "payload": { "syncId": "p1", "field": "content",
                 "ops": [ { "retain": 4 },
                          { "retain": 5, "attributes": { "strong": true } } ] } }
  ```

  When one person formats a range while another types inside it, the
  typed text gets the format, whichever edit arrives first.

- **One group at a time.** A tab sends a group of edits and waits for the
  answer before it sends the next. Each edit names the tab's position
  (`baseSeq`) when it was sent, and counts only on the rows up to there
  and on the edits before it in the same request. An edit that names a
  position with a row by the same tab after it was sent too early. It is
  refused as `stale-base`, and the tab builds its work again.
- **What a tab leaves out.** A tab does not send what the server can
  fill in itself. It sends no `authorTabId`: the server writes its own from
  the login and the tab. It sends no `txnId` when there is none. And it
  states `baseSeq` on the first edit of a request, and again only where
  it changes: an edit with no `baseSeq` has the one of the edit before
  it in the request. A first edit with no `baseSeq` is refused as
  `invalid-payload`. A stored row always holds all three fields.

  ```json
  [ { "type": "intent", "data": "{\"intentId\":\"a\",\"baseSeq\":41,\"type\":\"edit_text\",\"payload\":{}}" },
    { "type": "intent", "data": "{\"intentId\":\"b\",\"type\":\"edit_text\",\"payload\":{}}" } ]
  ```

  The second edit was made at position 41 too.
- **The set-aside mark.** A tab adjusts its unsent edits around the rows
  it receives. When one clashes with such a row, the server would never
  see the clash, so the tab marks the edit:

  ```json
  { "type": "edit_text", "payload": { "…": "…" }, "baseSeq": 41,
    "heldByTab": { "reason": "position-in-deleted-range", "clashSeq": 41 } }
  ```

  The server stores a marked edit as a review item (`held` row) and
  does not combine it. It checks the reason, and that the row at `clashSeq`
  exists and was written by someone else. An edit that follows one of the
  tab's own set-aside edits carries the reason `dependent-on-held`.
  A mark the server cannot use makes the edit `invalid-payload`.

- **An edit in parts.** When someone else split the block, an unsent
  text edit that reaches across the split point gets one part
  per block. The tab sends the parts as `payloadParts`, a list of payloads
  of the edit's own type, beside the payload as it was made. The server
  stores rows it adjusts itself the same way.

A tab that speaks an older version is refused (409) and falls back to
the post lock until it is reloaded. There is no conversion of stored
edits: a room written under an older protocol is reset to the saved
post the first time it is opened, and what was typed since the last
save, and its open review items, are lost.

## A writer that is not an editor tab

A server-side agent, a script or a plugin can change a post while
people have it open. There are two ways. In both, the open editors show
the change and the writer's edits are combined with theirs.

**Save a whole document.** The writer does not need the engine's
vocabulary. It uses the core REST route for the post
(`WP_Intent_Log_Base_Seq_Preflight`).

1. `GET /wp/v2/posts/123?context=edit&_fields=collaboration` answers
   with the post as it is in the room now, unsaved edits included, and
   the position that content is at. The field is worked out only when
   `_fields` names it.

   ```json
   { "collaboration": { "seq": 41,
       "content": "<!-- wp:paragraph {\"metadata\":{\"syncId\":\"p1\"}} -->…" } }
   ```

2. The writer changes the content and saves it with that position as
   `base_seq`:

   ```json
   { "base_seq": 41, "content": "…the changed content…", "_fields": "collaboration" }
   ```

3. The server compares the content with the document at `base_seq` and
   turns the difference into ordinary edits
   (`WP_Intent_Log_Document_Diff`). A changed text becomes one
   `edit_text` that keeps the words the writer left alone, so a person
   who typed in the same paragraph meanwhile keeps their words. The
   edits are combined with every row stored after `base_seq`, and what
   clashes is held for review, as for a tab. The answer's
   `collaboration` field is the document as it is afterwards (`seq`,
   `content`), and `edits`: each edit the server worked out, with its
   `status` and `reason`.

This is a save. The post is stored with the combined result, which
includes other people's unsaved edits, and WordPress makes a revision
and runs its save hooks. The content names every block
(`metadata.syncId` in the block comment). The writer must leave those
names in place: a block without one is taken as a new block. A
`base_seq` the room no longer keeps is refused with **409
`intent_log_base_seq_stale`**; read again and make the change on what
comes back. A save without `base_seq` is an ordinary save: it does not
reach the open editors. PHP on the same site passes
`intent_log_base_seq` to `wp_update_post()` for the same merge.

**Send edits.** The writer uses `POST /wp-rtc/v1/updates` exactly as a
tab does: it reads the room from `"afterRowId": 0`, keeps its own copy of
the document, and sends `intent` updates. Nothing is saved to the post.
The plugin's core (`src/engines/intent-log/`) is plain JavaScript that
runs under Node, so a Node writer can use it for the copy and for the
one-group-at-a-time rule.

The [MCP example](../examples/block-edit-abilities/README.md) shows how a
client can read the working copy and send one edit to a nested paragraph
while someone has the page open.

**Presence.** A writer shows itself to the people in the room by
sending a presence state (`awareness`) to `POST /wp-rtc/v1/updates`, of
the same shape a tab sends and with no updates if it has none. People
see its name, and the block it is in (`wpRtcBlock`) when the "Awareness
interval" setting is on. The answer lists everyone present. An
application password is enough to sign all of these requests.

## Who may do what

Every route needs a logged-in user with `edit_posts`, and for each room
the plugin checks that the user may edit that entity (403 and the
list of refused rooms otherwise). A tab's `client_id` and presence token
are bound to the user who first used them. The engine checks each
edit on the server before anyone else sees it. Markup the author may
not publish (what `wp_kses_post` would change, for a user without
`unfiltered_html`) is held for review. Only a user with
`unfiltered_html` may approve a held edit, and only such a user or the
edit's author may dismiss it.

| Credential | Used for | Lives |
| --- | --- | --- |
| Cookie + REST nonce | the REST routes | the WordPress session |
| WordPress login cookie | the daemon socket; an exact allowed `Origin` is also required | the WordPress session |
| Presence token | finding the other tabs on a post | five minutes after the last heartbeat |

The daemon runs WordPress code and writes the room tables, so it is
trusted like a web worker and must sit behind TLS. The proxy must forward
WordPress login cookies and the Origin and Sec-WebSocket-Protocol headers.
Use a socket URL on the editor's site domain so the browser sends its cookie.
No separate transport secret is needed. The daemon checks sessions and room
permissions every ten seconds; a revoked session closes the socket.
The browser opens the socket directly without a token request. The Origin
must match an allowed scheme, host, and port; a missing Origin is refused.
The socket carries edits and their awareness state.

## Adding an engine or a transport

The built-in engine is intent-log. There is no stored engine choice. Code can
override a room through `wp_rtc_engine_for_room`; the protocol and room-lineage
checks still apply. An extension engine has two pieces:

- A PHP class implementing `WP_RTC_Engine`
  (`includes/server/interface-wp-rtc-engine.php`):
  `get_slug`, `get_protocol_version`, `get_update_types`,
  `handle_updates`, `get_updates_since`. Register it on the
  `wp_rtc_engines` filter.
- A JavaScript engine registration (`src/registry/engines.ts`): a
  slug, a protocol version, and `createProvider`, which returns the
  object core-data calls for loads, edits, saves and undo (its shape is
  in `src/editor/gutenberg-contract.ts`). Register it with
  `registerSyncEngine`, as `src/index.ts` does, or through the
  `sync.engines` filter.
- Give a new room its starting field values from
  `WP_RTC_Post_Genesis_Props`, and register a benchmark profile on
  `wp_rtc_bench_authoring_profiles` (`tests/benchmarks/README.md`).

A transport is a `WP_RTC_Transport` (`get_slug`,
`get_protocol_version`, `register_routes`) on the `wp_rtc_transports`
filter, plus a provider factory registered with
`registerSyncTransport`. The websocket transport
(`includes/transports/websocket/class-wp-websocket-sync-transport.php`
and `src/transports/websocket/websocket-provider.ts`) is the model.
Every filter and action the plugin offers:
`grep -rn "apply_filters\|do_action" includes`.

## Daemon host hooks

These hooks keep host-specific cache and database code outside the
WebSocket transport. They run only in the daemon, except the lock filter.

- `wp_rtc_daemon_refresh_runtime_cache`: return `null` for the default
  `wp_cache_flush_runtime()` call. A host can refresh its own process-local
  cache and return `true`, or return `false` on failure. Never flush the
  shared cache. The daemon refuses authentication and stops if refresh
  fails. WordPress user and role objects are reloaded after success.
- `wp_rtc_daemon_starting`: configure the host's database routing and
  connection timeouts before the daemon's first readiness check. A
  database drop-in can route reads to the same primary used for edits.
- `wp_rtc_daemon_database_ready`: return `null` for the default `SELECT 1`
  check, or a boolean from a host-specific check of the connection used
  for sync writes. Readiness probes use this cached result; they never
  start database work. The default checks connectivity, not write access.
- `wp_rtc_room_lock_wait_seconds`: receives the wait in seconds and lock
  name. The daemon overrides the wait to zero while running. HTTP requests
  retain their normal wait. Substitute lock backends receive the same
  limit.
- `wp_rtc_metrics_prefix`: the prefix of the daemon's metric names,
  `wp_rtc` by default, without the joining underscore. The daemon reads
  it once. A value that is not a valid Prometheus metric name is
  replaced with the default.

The WPVIP adapter is in `examples/wpvip/wp-rtc-wpvip.php`. Other enterprise
hosts can use the same hooks. The transport has no WPVIP dependency.

The leave route retains its `reset` response field for existing clients,
but it always returns `false`. Leaving or joining never resets stored
content. The former unsaved-changes option is no longer registered.
