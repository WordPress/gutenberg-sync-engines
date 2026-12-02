# Intent-log core spec

Status: this directory is the shipping intent-log core. It is kept
identical in JavaScript and PHP (`includes/engines/intent-log/`), checked
against shared JSON test vectors, and changed only in both at once. It began as a prototype (branch
`chriszarate/investigate-rtc-arch`, continued on
`chriszarate/try-intent-log`), and this spec keeps that vocabulary. It is
a standalone library with one dependency: the Delta library (`quill-delta`
in JavaScript, its port `delta-php` in PHP), which only `text-ops.js` and
its PHP twin import. The modules run under Node with no build step, and the
plugin bundle imports them.

## Purpose

Validate the composed architecture explored in the RTC re-architecture
discussion:

- **Per-block sync map** for the entity graph: per-key versioned registers and
  curated ordering, keyed by persistent block identity.
- **Server-sequenced intent log with client rebase** for rich text and
  structure: convergence via a single server-assigned total order and a
  deterministic reducer, not CRDT math.

The layers are deliberately separable so they can be reused by *other*
architectural approaches (including a server-materialized CRDT):

| Layer | Reusable by |
| --- | --- |
| Identity (`syncId`) | Any engine; also Notes anchoring, deep links |
| Intent vocabulary | Any server-authoritative engine; fuzzer generator spec |
| Reducer | Materialization on client and server; source for the PHP twin |
| Rebase + escalation | The intent-log engine; escalation policy reusable by review lane |
| Simulator + oracles | Validation of ANY engine (can drive a CRDT baseline on the same fixtures) |

## Decided policy

Offline: **never lose work, merge what's clean, review what isn't.** Silent
automatic prose merging after deep divergence is explicitly not a requirement.
Offline is the far end of the latency-tier spectrum: reconnect catch-up is the
same code path as poll catch-up, with a bigger batch.

## Block identity (`syncId`)

Two-regime minting:

1. **Genesis** — blocks that exist in a saved revision without IDs:
   `syncId = base64url( sha256( "postId:revisionId:path.join('.')" )[0..16) )`.
   A pure function of an immutable saved revision. Never computed against live
   editor state. Deterministic, so any number of independent minters (clients
   or server) agree with zero coordination.
2. **Creation** — blocks born during a session (insert, paste-as-new,
   split-second-half): fresh random UUID at creation time.

Invariants:

- A stamped block is never re-minted.
- The genesis minter takes a revision object; it structurally cannot see
  in-flight edits.
- IDs are opaque after minting. Nothing may parse meaning back out of them.

`tests/js/engines/intent-log/test-vectors/sync-id.json` (mirrored at
`tests/phpunit/test-vectors/`) is the frozen cross-language contract: the
PHP implementation must reproduce these bytes exactly. The JS reference
implementation lives beside the vectors
(`tests/js/engines/intent-log/genesis-sync-id.js`); the editor never mints
genesis ids itself. The server does, and the editor receives them with the
room's first document.

Lifecycle: duplication remints; 1:1 transforms carry the ID; split keeps the
ID on the first half and mints fresh for the second (stamping `syncParent`);
merge keeps the survivor's ID.

## Intent envelope

```
{ intentId,   // client-minted UUID — idempotency key, server dedupes
  authorTabId,    // server-verified at ingest; NEVER trusted from the client
  baseSeq,    // log position the client had observed when authoring
  txnId?,     // atomic group: applies or holds as a unit
  type, payload }
```

On the wire a tab leaves out what the server fills in: `authorTabId` always,
`txnId` when it is null, and `baseSeq` on an edit whose `baseSeq` equals the
one of the edit before it in the same request (`docs/protocol.md`, "What a
tab leaves out"). The core and the stored rows always hold the full envelope.

Attribution model: `authorTabId` is a server-side fact about log rows (stamped
from the authenticated request), never stored in document content, and is the
only attribution usable for authorization. An optional advisory
`onBehalfOf` descriptor may be displayed but never trusted. On proposal
acceptance, applied intents preserve the original author's `authorTabId`; the
acceptance is a separately attributed event (dual attribution: suggested by X,
accepted by Y). Capability checks bind to the accepter and to exactly the
reviewed (hash-pinned) intents.

## Intent vocabulary (12 types)

Design principles: identity-addressed (never position-addressed); closed
vocabulary with explicit lifecycle ops (split/merge are first-class, never
delete+insert); invertible from the document before the edit; atomic
groups via `txnId`.

Map family:

- `set_attr { syncId, key, value, seenVersion }`
- `remove_attr { syncId, key, seenVersion }`

Entity family (document-level properties — title, excerpt, … — as per-name
registers on the document itself, the entity analog of the block attr map;
carried as `props`/`propVersions` on the document, present only once
written so pre-entity documents canonicalize unchanged):

- `set_property { name, value, seenVersion }`

Concurrent writes to the SAME property hold (`property-conflict`, the
rule-3 analog); different properties, and property-vs-block edits, always
merge clean. Whole-value registers, not text merging: entity properties are
short scalars where "review the loser" beats character interleaving.

Structure family:

- `insert_block { block(subtree with pre-minted syncIds), parentId, afterSiblingId }`
- `remove_block { syncId, removed }`
- `move_block { syncId, newParentId, afterSiblingId }`
- `split_block { syncId, field, offset, newSyncId }`
- `merge_blocks { survivorId, absorbedId, field, joinOffset }`
- `transform_block { syncId, newBlockType, attrMap }` (1:1 only)

Text family (positions count UTF-16 code units):

- `edit_text { syncId, field, ops }`: every insert, delete, rewrite and
  format change. `ops` is a list of Delta steps over the field's text:
  keep N units, insert a string, delete N units. A keep or an insert can
  carry `attributes`, the formats of that text, by format id. `true` turns
  a format on. `null`, on a keep only, turns it off.

```js
// "The quick fox": add "brown " before "fox".
{ syncId: 'p1', field: 'content', ops: [ { retain: 10 }, { insert: 'brown ' } ] }

// Select "quick" and type "fast" (a rewrite).
{ syncId: 'p1', field: 'content', ops: [ { retain: 4 }, { insert: 'fast' }, { delete: 5 } ] }

// Make "quick" bold.
{ syncId: 'p1', field: 'content', ops: [ { retain: 4 }, { retain: 5, attributes: { strong: true } } ] }

// Type a bold "X" inside "quick".
{ syncId: 'p1', field: 'content', ops: [ { retain: 6 }, { insert: 'X', attributes: { strong: true } } ] }
```

This is how the Delta library itself writes formats. There is no separate
format edit.

The steps are in the one form the library itself writes (`isValid` in
`text-ops.js`): no empty step, no two steps of one kind and the same
formats in a row, an insert before the delete it replaces, no keep at the
end unless it changes formats. An inserted string holds only whole
characters. One edit can hold several changes: an edit that was
adjusted around someone's insert in the middle of a deleted range becomes
two deletes with a kept stretch between them.

Steps that do not fit the text they meet change nothing, and the edit is
discarded: `out-of-range` when they reach past the end, `splits-character`
when a cut falls inside one character that takes two units (an emoji). The
PHP library throws for such a cut where JavaScript does not, so both sides
refuse it before the library sees it (`misfit`). The start and the end of
a format change count as cuts.

Inserted text has exactly the formats its step names. It does not take
the formats of the text around it, so the tab names them: text typed
inside a bold word is sent as a bold insert (`changeOps`). To apply an
edit, the field becomes a Delta document, the library combines it with the
steps, and the result becomes a field again (`apply`). Ranges of one
format that touch become one range. An object (`obj|…`) stays one range
per unit.

One rule is ours and not the library's. One person formats a range while
another types strictly inside it, at the same moment:

```
Start:   "The quick fox"
A:       makes "quick fox" bold
B:       types "X" inside "quick"
Result:  "The quXick fox", with all of "quXick fox" bold
```

The typed text gets the format, whichever edit the server accepted first
(`adjust`). The library alone would leave the "X" plain. Text typed
exactly at the start or the end of the range stays outside it.

Coarse family (server-agent decomposer fallback; escalation storm by design —
its measured cost enforces decomposer granularity):

- `set_text { syncId, field, newText, seenVersion }`

### The field dimension

Blocks carry NAMED rich-text fields (`fields: name → { text, formats }`),
mirroring real blocks' multiple rich-text attributes (quote value +
citation). Every text-coordinate-bearing intent names its `field`
(`createIntent` defaults an omitted field to `content`; the frozen payload
always carries it explicitly). Consequences:

- **Conflict granularity is per field.** Concurrent edits to different
  fields of the same block never conflict, and an edit follows a set-aside
  edit only within one field (the keys are `syncId::field`; a whole-block
  key covers all of a block's fields, used when a merge consumes a block).
- **Split** divides only the split field; the block's other fields stay
  whole on the head, and the tail carries only the split field (matches
  editor split semantics). Concurrent edits to other fields ride through
  untouched.
- **Merge** joins only the named field; the absorbed block's other fields
  are dropped (matches editor merge semantics — merging into a paragraph
  discards a citation). A concurrent edit to a dropped field holds
  (`merge-dropped-field`), so the drop can never silently swallow another
  actor's work.
- The capture layer derives `field` from the rich-text attribute key it is
  diffing (see INTEGRATION.md).

Proposal-lane operations (propose/accept/reject) are NOT document intents;
a proposal is a held bundle of the above plus review state.

## Combining two edits (`adjustPair`)

The server assigns one order to all edits. An edit that was made without
seeing a row the server already stored has to be adjusted around that row.
One function does that for one pair, in both directions:

```js
adjustPair( mine, theirs, getDoc )
// → { mine:   my edit as it applies after theirs, or why it does not,
//     theirs: their edit as it looks after mine }
```

Both edits were made on the same document. The server accepted `theirs`
first.

- **Two text edits in one field.** `overlaps` decides whether they go to
  review (see the rules below). If not, the Delta library moves each around
  the other (`adjust`). Two inserts at one place keep the order the server
  accepted them in.
- **A split point, a merge's join position** against a text edit: moved
  with `movePosition`.
- **A text edit against a split or a merge** of its block: cut at the split
  point (`splitAt`), or moved by the join position.
- **Blocks, settings, post fields:** the rules written out in `mineAfter`.

"Their edit after mine" is never applied to a document. It only moves the
positions of whatever the same author made after `mine`. Where their row
cannot be expressed on my document, a stand-in with the same effect on
positions takes its place (a block joined onto a block I removed counts as
removed).

A merge row is read with the join position the reducer really used and the
length of the absorbed text (`pinMerge`), so text on either side of the
join can be followed.

All text position math is in `text-ops.js`. Nothing else imports the
library.

## The batch planner (shared client/server core)

`planBatch( units, log, docAt, firstSeq )` in `rebase.js` is a pure function
that plans one tab's batch against a log. For the batch's edits (mine) and
the rows stored after the batch's position (theirs):

```
for each of my edits, in order:
    for each of their rows, in order:
        adjust the pair
        keep my adjusted edit for the next row
        keep their adjusted row for my next edit
```

Each edit of a batch was made on the document at its `baseSeq` plus the
batch's earlier edits. So their rows are moved past each of my edits before
my next edit meets them. Every row after the position is adjusted around,
whoever wrote it.

The server commits a plan at ingest. A tab runs the SAME function over its
copy of the log to forecast what the server will decide for the group it
sent. The two agree by construction, and the simulator checks the forecast
against the decision on every send. The PHP twin must mirror exactly this
function.

Settlement positions (`clashSeq`): every set-aside edit carries the log index
of the row that settled it. A unit (edits sharing a `txnId`) settles at the
EARLIEST trigger among its members, and its walk is undone: their rows stay
as they were before the unit.

A review item carries the edit as its author sent it. A reviewer is shown
what the author saw.

### The tab (`client.js`)

A tab keeps `log` (the rows it has received), `baseDoc` (the confirmed
document), and `outbox` (every edit the server has not answered).

- **One group at a time.** `takeToSend` hands over a group of edits and
  nothing more until every edit of that group is answered. Each edit is
  stamped with the tab's position when it is sent.
- **The sent group stays as sent.** The tab forecasts its outcome with
  `planBatch` each time rows arrive, until the first answer is in.
- **Unsent edits are adjusted when a row arrives** (`clientReceive`), in
  place, with `adjustPair`. When their turn comes they count only on rows
  the tab has seen and on the edits sent with them.
- **The set-aside mark.** An unsent edit can clash with a row the tab
  already has. The server will never see that clash, because the edit is
  sent with a position after that row. So the tab decides it, and says so:

  ```js
  { type: 'edit_text', payload: { … }, baseSeq: 41,
    heldByTab: { reason: 'position-in-deleted-range', clashSeq: 41 } }
  ```

  The server stores such an edit as a review item and does not combine it
  (`isValidHeldByTab` checks the mark). A tab can only use the mark to keep
  its own edit out of the document. The same mark, with the reason
  `dependent-on-held`, covers typing that continues on top of a
  set-aside edit while the editor still shows it.
- **An editor that is behind.** `unshown` holds the rows the editor has not
  shown yet, each as it applies on top of what the editor shows. An edit
  that comes from the editor is adjusted around them before it joins the
  list (`authorShown`). The caret is moved through the same rows when they
  are shown.
- **An edit worked out on an older stored document** (the reverse of an
  edit, for undo) is moved past everything since (`authorAt`). It is
  combined with the tab's own later edits without review: undo reverses the
  newest edit first, so those cancel out along the way.

The safety check for the send rule is `followsOwnRow`: a fresh edit that
names a position with a row by the same tab after it was sent too early,
and the server refuses it as `stale-base`. The tab then builds its work
again from what its editor shows. Script saves are exempt: a save is not
made on top of the script's own earlier edits.

## Escalation rules (complete list)

An intent holds to the proposal lane iff:

1. `target-deleted` — its target block (or required ancestor) was deleted by
   another actor.
2. Its text overlaps another actor's text edit in the SAME block field.
   Overlap is measured on the text both started from, and touching at an
   edge is not overlap (`overlaps` in `text-ops.js`):
   - my insert strictly inside a range they removed
     (`position-in-deleted-range`; also a split point inside removed text);
   - their insert strictly inside a range I remove
     (`concurrent-insert-in-range`);
   - two ranges that share text, when either side also inserts, a rewrite
     (`concurrent-replace-overlap`);
   - a rewrite across their split (`range-crosses-split`);
   - `content-replaced` for the coarse family, and `merge-dropped-field`
     when a concurrent merge dropped the field the intent addresses.

   | Alice | Bob | Outcome |
   |---|---|---|
   | Types at one end | Types at the other end | Merge |
   | Types at the same spot | Types at the same spot | Merge, in server order |
   | Types inside a range | Deletes that range | Review |
   | Deletes a range | Deletes an overlapping range | Merge |
   | Rewrites a word | Deletes a range that holds it | Review |
   | Rewrites a word | Rewrites the same word, or a range that holds it | Review |
   | Types inside a range | Rewrites that range | Review |

   The library could merge more of these rows. Loosening the rule is a
   change to `overlaps` and its tests, in both languages.
3. `attr-conflict` — it is a map write whose `seenVersion` lost the
   versioned-register race on the same key to another actor.
   `property-conflict` is the entity analog: a `set_property` racing another
   actor's write to the same property name.
4. It shares a `txnId` with an intent that held (settled as a unit at
   the earliest member trigger).
5. `dependent-on-held` — it follows one of its author's set-aside
   edits: it reads a field that edit wrote, or needs a block that edit
   created. It was made on text the document does not have. Decided inside
   one batch by the server, and by the author's tab for an edit it has not
   sent (the set-aside mark). Nothing is remembered between requests.

Everything else auto-merges. A format change is a text edit and follows
the text rules: a format range crossing a concurrent split follows both
halves, a format over content a concurrent whole-field rewrite replaced
is held, and a format made on top of a set-aside edit is held with it.
A format change never clashes with typing or deleting in the same text,
because it inserts and removes nothing. Moves never conflict with content edits (identity
addressing). Idempotent convergence discards rather than escalating: deleting
the same content twice (`already-deleted`), removing an already-removed
block (`already-removed`), and merging an already-merged pair
(`already-merged`) are clean discards, not conflicts. A concurrent merge of a
block into a DIFFERENT survivor, or any other identity-addressed intent on a
merge-absorbed block, holds (`target-deleted`): the absorption must
never silently swallow another actor's work. A merge onto a block whose
field someone split in the meantime joins the text onto the new block,
where the end of that text now is.

`HOLD_REASONS` in `rebase.js` is the closed set of reasons; the
escalation-soundness oracle rejects anything else.

## Server policy escalations (outside the planner)

`requires-approval` is a WordPress-side POLICY escalation, not a planner
rule: it never appears in the frozen vectors and has no JS-twin analog. At
ingest, before planning, the PHP engine parks any unit containing an intent
whose payload would materialize markup its author may not publish (per
`wp_kses_post`, when the authoring user lacks `unfiltered_html`). The
markup-bearing surfaces are: the format ids on the steps of an
`edit_text` (element formats are judged through the codec's own
serializer; `obj|{"html":…}` object formats re-emit verbatim HTML and are
judged directly; a format is judged on every step, whether it is turned
on, turned off, or named by inserted text, so typing inside protected
markup is held too), `insert_block` specs (field formats recursively, the `_wrapper`
internal attr — which materialize rebuilds as raw markup — and every other
attr's string leaves), and `set_attr` writes (`_wrapper` judged as a
wrapper; other values by their string leaves). Attr strings matter because
blocks without an html/rich-text-source attribute ride the ATTR lane, not
the codec field lane, and their save() can re-emit the attr as raw markup
client-side — core/html `content` is the canonical case. Plain text
payloads (field text) are entity-encoded by the serializer and always
safe. The soundness of attr judgment RESTS on attrs being register
writes: every `set_attr` carries the complete new value, so a protected
value cannot be composed from individually-benign edits (a benign
"[script]…" attr later bracket-swapped to "<script>…" is judged — and
held — on the swap's full bytes). If attr strings ever gain a delta
lane, each delta must be judged against the RESULTING value, not the
delta's own bytes. The held proposal
uses the ordinary proposal row shape, so replay, retention, decision, and
review UI apply unchanged — and a restore re-authors the content as new
intents under the RESTORER's capability, which is what makes restore-by-a-
privileged-reviewer an approval and restore-by-anyone-else a safe no-op
(it simply re-holds).

Relatedly (validity, not capability): block type names materialize into
comment delimiters unescaped, so `is_valid_payload` rejects names outside
the block-name grammar (`namespace/name`, lowercase alphanumeric-dash) for
every user — a crafted name could close the comment and inject markup.

Invalid rows settle PER-INTENT: an intent failing envelope or payload
validation discards with reason `invalid-payload` (rows without even a
recoverable intentId are dropped), never a request-level 400 — one bad row
(a client bug or a hostile crafted row) must not starve the batch's valid
edits or wedge the author's outbox in a permanent retry loop. Malformed
decisions and server-emitted update types from clients remain 400s.

## Validation oracles

Checked by the deterministic simulator after every seeded schedule
(`node tests/tools/sweep.js` for the long-running version):

The schedule models what production does: an answer that arrives late or
never, a group sent again, rows that arrive a few at a time, an editor that
is behind the rows its tab has received, and emoji in the text.

- **Convergence**: after all outboxes drain, every client's acked AND
  optimistic documents equal a fresh replay of the server log.
- **Prediction parity**: for every group a tab sends, the tab's forecast
  for each edit — computed by running the shared planner over its own log
  copy, once it holds the rows the server held when it decided — exactly
  equals the server's verdict (status and reason). This makes the
  convergence oracle non-tautological.
- **Intent accounting** ("never lose work", mechanical): every authored
  intent has exactly one terminal verdict — applied, held (present
  in proposal lane), or discarded (recorded reason). An edit that came to
  nothing in its own tab before it was sent (it removed text someone else
  had removed) is discarded there. No verdict = failure.
- **Effect verification**: for every applied log entry, the documented
  effect of its (transformed) payload is visible in the document at its log
  position (`verifyEffect` in `tests/js/engines/intent-log/simulator.js`) — "applied" means
  verifiably applied.
- **Escalation soundness**: every proposal's reason is in the documented
  rule set and every proposal is attributed to its author.
- **Idempotency**: randomly redelivered batches change neither the log, the
  proposals, nor any verdict.
- **Determinism**: same seed → identical final state; same log → same
  document on every replay.
- **Attribution preservation**: every applied intent retains its authoring
  `authorTabId` through rebase; held proposals are attributed to their
  author. (Blame-fold oracle across split/merge provenance: follow-up.)

Beyond the simulator, `tests/js/engines/intent-log/merge-matrix.test.js`
runs every ordered pair of vocabulary operations through real client
replicas and asserts the same invariants pairwise (plus a bounded
escalation rate), and `tests/js/engines/intent-log/scenarios.test.js` pins
exact merge semantics for the cases a human would reason about.

## Measured escalation profile

The reference sweep (60 seeds × 400 steps × 3 clients, ~20k intents) lands
at ≈62% applied / ≈37% held. With the rough parts of the schedule
left out (`calm`: answers at once, no partial deliveries, no behind editor)
it is ≈67% / ≈32%. About half the escalations are `dependent-on-held`:
the simulator keeps editing a conflicted block while offline, and each
subsequent same-block edit rides its predecessor into review. The roots are
a server agent that overwrites whole fields, removed blocks, and settings
that two people change. The schedule is adversarial (3 actors concurrently
editing 5 blocks with frequent offline windows, random positions).

Typing is another matter. Two or three people typing at different places
in ONE paragraph, with sends and answers interleaved at random: no
keystroke goes to review, and every letter lands in place.

## Known simplifications in this prototype

- Format spans are joined when a text edit is applied to their field. A
  field no text edit has touched keeps the spans it was loaded with.
- Ordering uses ordered child arrays (the log is totally ordered); the
  fractional-index representation for the map layer is deferred.
- A rewrite across a concurrent split still requires review. Formatting
  and deletion carry all affected parts in one edit.
- A few rare chains of merges and splits by several people at once still
  leave an edit that the document cannot take (`missing-target`,
  `out-of-range`): about one edit in ten thousand in the adversarial
  sweep. Such an edit is discarded, not misplaced.
- Code-unit convention: PINNED as UTF-16 code units in both languages. JS
  strings are UTF-16 natively; the PHP twin counts and slices with the
  Delta port's UTF-16 helpers, and the frozen vectors carry multibyte BMP
  content and emoji so a byte-offset implementation cannot pass. A text
  edit whose cut lands INSIDE a surrogate pair is refused on both sides
  (`splits-character`), and the vectors pin that.

## Rich-text codec

Field text is PLAIN text: `rich-text.js` (JS) and `WP_Intent_Log_Rich_Text`
(PHP twin) convert a block's inline HTML into `{ text, formats }` and back,
frozen by `tests/js/engines/intent-log/test-vectors/rich-text.json`.
Formatting elements (em, strong, a, code, …) become spans whose format id encodes the tag and its sorted
attributes (`tag` or `tag|{"attr":"value"}`); `<br>` is a newline; any
other element (or a comment) collapses to ONE object replacement character
(U+FFFC) whose span carries the raw source verbatim; unsupported or
malformed input degrades to a whole-field object — round-trip exact,
opaque to merging, never wrong. Consequences: text intents never carry
markup characters, concurrent merges cannot corrupt HTML, and the capture
bridge derives `split_block`/`merge_blocks` from identity + concatenation
signals and format steps from span diffs — the engine's split/merge and
format semantics are reachable from real typing.

## Text slices across splits

This adapts the [text instance concept described by Notion](https://www.notion.com/blog/how-notion-handles-concurrent-editing-with-crdts)
to our server-ordered, bounded-history model.

A text instance is addressed here by its block, named field, and authoring
version (`baseSeq`). The retained log supplies its movement history. A
range crossing a split becomes several slices of that same edit. Further
splits and joins transform each slice, including joins with unrelated text.
This uses versioned positions; it does not introduce permanent character IDs
or a database search index. Exact-result tests cover repeated splits, unrelated joins, and replacement.
For the supported history window, persistent instance metadata adds no needed
position information: the log already supplies it. We therefore keep the
document format unchanged. Longer offline recovery would need a new design.

Accepted `edit_text` rows may carry `payloadParts`, an array
of full payloads, one part per block and field. The outer payload stays as
it was before the edit was first divided; only the parts drive replay.
There is one envelope, ID, attribution, verdict, and cancellation.
Clients cannot submit this server-generated field. Each part touches its
own field, so the order of the parts does not change the result. When a
later merge brings two parts of a text edit into one field, they become
one part again. A conflict in any part holds back the whole edit. Parts
already deleted by a concurrent deletion can disappear; a removed block or
replaced field remains a conflict.

Formatting reaches both halves. Deletion preserves the split and retains the
existing concurrent-insertion conflict rule. Replacement across a split still
requires review. Undo expands one
accepted row into one atomic transaction of ordinary inverse edits.

Protocol 2 can replay protocol 1 documents and rows, which have no payloadParts.
Protocol 1 clients must be refused before receiving protocol 2 rows. No room
reset or document migration is needed. Slices live only in retained operations;
checkpoints contain ordinary text and formats. The existing history floor and
room generation remain authoritative: origin identity does not reconstruct
positions from discarded history.

Editor capture still requires an exact nonempty split shape. An empty added
paragraph could instead be an insertion or a duplicate, and a split captured
with simultaneous typing may not preserve the concatenation signal. Those
ambiguous snapshots keep the existing general-diff fallback. We do not infer
text movement from matching empty strings. Recognizing those actions reliably
requires explicit editor action information in a later framework change.
