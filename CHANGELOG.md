# Changelog

Significant changes to this plugin, newest first: new features, new
settings or extension points, and behavior that is removed or works
differently. Bug fixes, tests, developer tooling, refactors, and docs are
not listed here as highlights. Add entries under **Unreleased** as part
of the change itself; when a version ships they move under its heading,
followed by the full list of pull requests merged since the previous
release, which the release script generates from the commit history.

## Unreleased

### Changed

- The plugin's slug, folder, main file and text domain are
  `real-time-collaboration`, matching its repository. A site running it
  as `wp-real-time-collaboration` needs it installed again under the new
  name.

## 0.0.3 — December 2026

### Added

- An on/off switch for real-time collaboration on the Settings →
  Collaboration screen, stored in the `wp_rtc_enabled` option. Saving it
  also switches Gutenberg's real-time collaboration experiment, which
  the bundled Gutenberg still reads.
- The `wp_rtc_storage` filter, to substitute another storage backend.
- A server-side agent or a script can change a post while people edit
  it, through the core REST route for posts. It reads the post's new
  `collaboration` field (the content with unsaved edits, and the
  version it is at) and saves a changed copy with `base_seq`. The server
  works out the edits, word by word, and merges them with other
  people's. See
  [A writer that is not an editor tab](docs/protocol.md#a-writer-that-is-not-an-editor-tab).
- The single-site sync daemon supports process-local cache refresh,
  database readiness checks, bounded output, and randomized restarts.
  Enterprise hosts can supply cache and database adapters through the
  [daemon host hooks](docs/protocol.md#daemon-host-hooks). The
  [WPVIP deployment plan](docs/wpvip.md) starts with one daemon and no Redis.
- The sync daemon serves Prometheus metrics on the port given with
  `--metrics-port`. The `wp_rtc_metrics_prefix` filter sets the prefix
  of their names, and every sample has the label `server="wp-wss"`.
- This plugin was created from `gutenberg-sync-engines` at commit
  `9f5267b8914db5c8a72eff19aa9c75c7b8d63bf5`. It keeps the intent-log
  engine, the polling and WebSocket transports, the advisory channel,
  and the conflict review screens.

### Changed

- The settings screen no longer offers a sync engine, WebSocket advisory
  channel, or awareness channel choice. The built-in engine is intent-log,
  and block presence always uses the sync transport.

- Two people typing at different places in one paragraph no longer send
  each other's typing to review. Text goes to review only when the two
  edits really overlap: typing inside text someone else deletes, or two
  rewrites of the same words. Text positions are now moved by the Delta
  library (`quill-delta` in the browser, a copy of `delta-php` in
  `includes/lib/delta-php/` on the server).
- The intent-log protocol is version 4. One text edit, `edit_text`,
  replaces `insert_text`, `delete_text` and `replace_text`. A tab sends
  one group of edits and waits for the answer before it sends the next.
  A browser tab loaded before the update is refused and falls back to
  the post lock until it is reloaded. **A post that is being edited
  together during the update starts over from its last saved version:**
  what was typed since that save, and its open review items, are lost.
  Save open posts before updating.
- WebSocket connections now use the PHP daemon with WordPress login
  cookies and an exact Origin check. Connection tokens, the separate signing
  secret, external advisory relay, and separate advisory server setting are removed.
  See [authentication](docs/protocol.md#who-may-do-what).
- A tab that edits alone now sends its edits to the room, at most once
  per polling interval. It used to keep them in the browser until
  someone else arrived, a save, or the tab going hidden.
- An edit sent over a WebSocket that closes before the server answers
  is sent again, over polling or the next socket. It used to stay on the
  sender's screen only.
- The contract between an engine's session and a transport changed
  (`src/registry/types.ts`): the session keeps all unsent updates and
  the transport asks for them (`takeUpdatesToSend`, `connectionLost`,
  `receiveUpdates`, `onWorkWaiting`). `onLocalUpdate`,
  `getInitialUpdates`, and the compaction and recovery update methods
  are gone.
- The plugin now owns the server side of collaborative editing: the
  engine and transport contracts and registries, room names and
  permissions, the REST routes, and the settings printed for the
  browser. They used to come from the bundled Gutenberg.
- Four classes have new names, so they no longer clash with a released
  Gutenberg: `WP_RTC_Storage` (was `WP_Sync_Storage`),
  `WP_RTC_Post_Meta_Storage`, `WP_RTC_Config`, and
  `WP_RTC_HTTP_Polling_Sync_Server`. Code that implements the storage
  interface or registers a transport must use the new names.
- Gutenberg's `__unstable_wp_sync_storage` filter no longer changes the
  plugin's storage. Use `wp_rtc_storage`.
- WebSocket, with polling as its backup, is the default transport. A
  site that has set no sync daemon address is taken to have no daemon:
  its tabs do not try the socket and poll, as before. A site that
  defines `WP_RTC_WEBSOCKET_HOST` or `WP_RTC_WEBSOCKET_PORT`, or has
  entered a daemon address, and has never chosen a transport, now uses
  the socket. Choose "Polling" on the settings screen to keep polling.
- The intent-log protocol is version 3. Each stored edit carries the
  room's position after it (`seq`), a request must name its protocol
  version, and each row of a request gets its own answer. A browser tab
  loaded before the update is refused and falls back to the post lock
  until it is reloaded. A room that still holds edits from an older
  version is reset to the saved post when it is first opened, so edits
  in it that were never saved are lost.
- Every name the plugin owns now starts with the plugin's own prefix.
  The names from the plugin this one was created from, and the ones
  taken over from Gutenberg's sync code, are gone. **The stored
  settings reset**: choose the transport, the daemon address and the
  other options again on the settings screen. Rooms kept by the fallback
  storage start again from the saved post. What changed:
  - Options, filters, actions and functions: `gutenberg_sync_engines_*`
    and `wp_sync_*` are now `wp_rtc_*` (for example the `wp_rtc_engines`
    and `wp_rtc_transports` filters).
  - Classes and interfaces: `Gutenberg_Sync_Engines_*` and `WP_Sync_*`
    are now `WP_RTC_*` (for example `WP_RTC_Engine` and
    `WP_RTC_Transport`). The intent-log engine's `WP_Intent_Log_*` and
    the `WP_WebSocket_*` classes keep their names.
  - Constants: `WP_SYNC_WEBSOCKET_*` and `GUTENBERG_SYNC_ENGINES_*` are
    now `WP_RTC_*` (for example `WP_RTC_WEBSOCKET_HOST`).
    A `wp-config.php` that defines the old ones must be updated.
  - REST routes: `wp-sync/v1` and `gutenberg-sync-engines/v1` are now
    `wp-rtc/v1`.
  - The WebSocket subprotocol is `wp-rtc`.
  - The text domain is `wp-real-time-collaboration`.
  - `gutenberg_sync_engines_storage()` is gone. Call
    `wp_rtc_get_storage()`.
- Only a user who may publish unfiltered HTML can approve an edit held
  for that reason, and only such a user or the edit's author can dismiss
  it. The server refuses any other decision.

### Removed

- The `POST /wp-sync/v1/save` route, which only a Yjs engine used.
- The `yjs-server` and `de-rtc` engines, with their vendored libraries
  and the de-rtc commit interval setting. A site set to either engine
  now runs intent-log.
- The `sse` and `sse-daemon` transports, with the
  `WP_SYNC_SSE_REDIS_URL` setting that was removed with them. A site
  set to either transport, or to the older long-polling transport that
  was retired before them, now runs polling.

## Earlier history

Changes made before this plugin was created are in the
[changelog of `gutenberg-sync-engines`](https://github.com/WordPress/gutenberg-sync-engines/blob/9f5267b8914db5c8a72eff19aa9c75c7b8d63bf5/CHANGELOG.md).
