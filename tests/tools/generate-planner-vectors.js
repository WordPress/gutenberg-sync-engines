/**
 * Generates frozen cross-language planner vectors: complete server-side
 * ingest transcripts the PHP twin must reproduce exactly.
 *
 * From the repo root (write BOTH copies — the vector-parity Jest suite
 * fails if they diverge):
 *
 *   node tests/tools/generate-planner-vectors.js \
 *     > tests/js/engines/intent-log/test-vectors/planner.json
 *   cp tests/js/engines/intent-log/test-vectors/planner.json \
 *     tests/phpunit/test-vectors/planner.json
 *
 * Each case records the genesis revision descriptor, every
 * serverIngestBatch call in order, the expected verdict for every
 * intent, the expected proposal list (in order), the final log
 * (transformed accepted intents), and the canonical final document. A twin
 * that replays the batches and matches all of it implements planBatch, the
 * reducer, and the document model correctly — the transcripts exercise the
 * full vocabulary, frame rules, txn units, and idempotent redelivery at
 * the sweep's measured escalation mix.
 *
 * Determinism: everything derives from fixed seeds; regenerating on any
 * machine yields identical output.
 */

import { canonicalJson } from '../../src/engines/intent-log/document.js';
import {
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../src/engines/intent-log/rebase.js';
import {
	makeGenesisDoc,
	runSimulation,
	textOps,
} from '../js/engines/intent-log/simulator.js';
import {
	createIntent,
	IntentTypes,
} from '../../src/engines/intent-log/intents.js';
import { genesisSyncId } from '../js/engines/intent-log/genesis-sync-id.js';

const CASES = [];

// Simulator transcripts across client counts and agent rates. The
// property-op seeds (propertyOps: true) were added with the entity family;
// the earlier seeds MUST keep propertyOps off — enabling it changes their
// RNG draws and would silently rewrite the pre-entity transcripts.
for ( const [ seed, steps, clientCount, agentChance, propertyOps ] of [
	[ 1, 120, 3, 0.02, false ],
	[ 7, 150, 2, 0, false ],
	[ 9, 150, 3, 0.05, false ],
	[ 23, 200, 4, 0.03, false ],
	[ 42, 100, 3, 0.1, false ],
	[ 65, 180, 5, 0.02, false ],
	[ 101, 150, 3, 0.02, true ],
	[ 137, 200, 4, 0, true ],
	[ 151, 120, 2, 0.05, true ],
] ) {
	const recorder = [];
	const { server, violations } = runSimulation( {
		seed,
		steps,
		clientCount,
		agentChance,
		propertyOps,
		recorder,
	} );
	if ( violations.length > 0 ) {
		throw new Error(
			`seed ${ seed } violated oracles; refusing to freeze: ${ violations[ 0 ] }`
		);
	}
	CASES.push( {
		name: `simulation seed=${ seed } steps=${ steps } clients=${ clientCount } agents=${ agentChance }${
			propertyOps ? ' props=on' : ''
		}`,
		genesis: { postId: 10, revisionId: 100 },
		batches: recorder,
		expected: {
			verdicts: Object.fromEntries( server.verdicts ),
			proposals: server.proposals.map( ( proposal ) => ( {
				intentId: proposal.intent.intentId,
				authorTabId: proposal.authorTabId,
				reason: proposal.reason,
			} ) ),
			log: server.log,
			finalDoc: JSON.parse(
				canonicalJson( serverDocAt( server, server.log.length ) )
			),
		},
	} );
}

/*
 * Hand-authored geometry case: rule-2 range escalations at exact
 * boundaries, apply-time void reasons, the merge-absorption escalation,
 * and intra-batch duplicate idempotency — all over MULTIBYTE (UTF-16
 * code unit) content, so a byte-offset twin cannot pass. The random
 * simulations above reach these paths rarely or never; this case pins
 * each one deterministically.
 */
{
	const revision = { postId: 10, revisionId: 100 };
	const recorder = [];
	const server = createServer( makeGenesisDoc( revision ) );
	server.recorder = recorder;
	const p1 = genesisSyncId( revision, [ 0 ] );
	let counters = 0;
	const ingest = ( authorTabId, type, payload, options = {} ) => {
		const intent = createIntent( type, payload, {
			authorTabId,
			baseSeq: options.baseSeq ?? server.log.length,
			intentId: `${ authorTabId }#${ counters++ }`,
			txnId: options.txnId,
		} );
		if ( options.duplicate ) {
			return serverIngestBatch( server, [ intent, intent ] );
		}
		return serverIngestBatch( server, [ intent ] );
	};

	// Multibyte field: 'café你好niño' = 10 UTF-16 code units (all BMP).
	ingest( 'setup', IntentTypes.REPLACE_ATTR_CONTENT, {
		syncId: p1,
		field: 'content',
		newText: 'café你好niño',
		seenVersion: 0,
	} );

	// Boundary insert at the exact END of multibyte text (offset 10).
	ingest( 'alice', IntentTypes.EDIT_TEXT, {
		syncId: p1,
		field: 'content',
		ops: textOps( 10, 0, ' 结束' ),
	} );

	// Stale delete ending exactly where the concurrent end-insert landed:
	// clean pass-through, multibyte arithmetic must agree.
	const staleBase = server.log.length - 1;
	ingest(
		'bob',
		IntentTypes.EDIT_TEXT,
		{
			syncId: p1,
			field: 'content',
			ops: textOps( 8, 2, '' ),
		},
		{ baseSeq: staleBase }
	);

	// Split after 'café' (offset 4, a 2-byte-UTF-8 boundary).
	const preSplitBase = server.log.length;
	ingest( 'carol', IntentTypes.SPLIT_BLOCK, {
		syncId: p1,
		field: 'content',
		offset: 4,
		newSyncId: 'carol-tail',
	} );

	// Stale replace CROSSING the split point → range-crosses-split.
	ingest(
		'dan',
		IntentTypes.EDIT_TEXT,
		{
			syncId: p1,
			field: 'content',
			ops: textOps( 2, 4, 'X' ),
		},
		{ baseSeq: preSplitBase }
	);

	// Stale point-intent past the split → remaps into the tail with
	// multibyte offset arithmetic.
	ingest(
		'erin',
		IntentTypes.EDIT_TEXT,
		{
			syncId: p1,
			field: 'content',
			ops: textOps( 6, 0, ' 插入' ),
		},
		{ baseSeq: preSplitBase }
	);

	// position-in-deleted-range: henry deletes head [1,3); stale ivy
	// inserts at 2 (strictly inside).
	const preHeadDelete = server.log.length;
	ingest( 'henry', IntentTypes.EDIT_TEXT, {
		syncId: p1,
		field: 'content',
		ops: textOps( 1, 2, '' ),
	} );
	ingest(
		'ivy',
		IntentTypes.EDIT_TEXT,
		{
			syncId: p1,
			field: 'content',
			ops: textOps( 2, 0, 'x' ),
		},
		{ baseSeq: preHeadDelete }
	);

	// already-deleted void: stale delete fully inside henry's deletion.
	ingest(
		'grace',
		IntentTypes.EDIT_TEXT,
		{
			syncId: p1,
			field: 'content',
			ops: textOps( 1, 1, '' ),
		},
		{ baseSeq: preHeadDelete }
	);

	// concurrent-replace-overlap on the multibyte tail.
	const preTailReplace = server.log.length;
	ingest( 'jack', IntentTypes.EDIT_TEXT, {
		syncId: 'carol-tail',
		field: 'content',
		ops: textOps( 0, 2, 'HI' ),
	} );
	ingest(
		'kate',
		IntentTypes.EDIT_TEXT,
		{
			syncId: 'carol-tail',
			field: 'content',
			ops: textOps( 1, 2, 'Y' ),
		},
		{ baseSeq: preTailReplace }
	);

	// concurrent-insert-in-range: liam inserts inside the range mia
	// (stale) deletes.
	const preTailInsert = server.log.length;
	ingest( 'liam', IntentTypes.EDIT_TEXT, {
		syncId: 'carol-tail',
		field: 'content',
		ops: textOps( 1, 0, 'Z' ),
	} );
	ingest(
		'mia',
		IntentTypes.EDIT_TEXT,
		{
			syncId: 'carol-tail',
			field: 'content',
			ops: textOps( 0, 2, '' ),
		},
		{ baseSeq: preTailInsert }
	);

	// Apply-time discards: duplicate root id, NESTED duplicate id (the
	// subtree check), missing parent, and a move cycle.
	ingest( 'noah', IntentTypes.INSERT_BLOCK, {
		block: { syncId: p1, blockType: 'core/paragraph' },
		parentId: null,
		afterSiblingId: null,
	} );
	ingest( 'noah', IntentTypes.INSERT_BLOCK, {
		block: {
			syncId: 'fresh-root',
			blockType: 'core/group',
			children: [ { syncId: 'carol-tail', blockType: 'core/paragraph' } ],
		},
		parentId: null,
		afterSiblingId: null,
	} );
	ingest( 'olivia', IntentTypes.MOVE_BLOCK, {
		syncId: p1,
		newParentId: 'ghost-parent',
		afterSiblingId: null,
	} );
	ingest( 'peter', IntentTypes.MOVE_BLOCK, {
		syncId: p1,
		newParentId: p1,
		afterSiblingId: null,
	} );

	// Merge-absorption policy: quinn merges carol-tail into p1; STALE
	// ruth writes an attr on the absorbed block → target-deleted
	// escalation, never a silent void.
	const preMerge = server.log.length;
	ingest( 'quinn', IntentTypes.MERGE_BLOCKS, {
		survivorId: p1,
		absorbedId: 'carol-tail',
		field: 'content',
		joinOffset: 0,
	} );
	ingest(
		'ruth',
		IntentTypes.SET_ATTR,
		{
			syncId: 'carol-tail',
			key: 'align',
			value: 'wide',
			seenVersion: 0,
		},
		{ baseSeq: preMerge }
	);

	// Intra-batch duplicate intentId: settles ONCE; the log grows by one.
	ingest(
		'sam',
		IntentTypes.EDIT_TEXT,
		{
			syncId: p1,
			field: 'content',
			ops: textOps( 0, 0, 'S' ),
		},
		{ duplicate: true }
	);

	CASES.push( {
		name: 'scripted multibyte boundary geometry, void reasons, merge absorption, intra-batch idempotency',
		genesis: { postId: revision.postId, revisionId: revision.revisionId },
		batches: recorder,
		expected: {
			verdicts: Object.fromEntries( server.verdicts ),
			proposals: server.proposals.map( ( proposal ) => ( {
				intentId: proposal.intent.intentId,
				authorTabId: proposal.authorTabId,
				reason: proposal.reason,
			} ) ),
			log: server.log,
			finalDoc: JSON.parse(
				canonicalJson( serverDocAt( server, server.log.length ) )
			),
		},
	} );
}

// Exact text-slice geometry, including prior compound deletions and joins.
for ( const mode of [ 'format', 'delete', 'join', 'conflict', 'unicode' ] ) {
	const revision = { postId: 99, revisionId: 3 };
	const server = createServer( makeGenesisDoc( revision ) );
	const recorder = [];
	server.recorder = recorder;
	const id = genesisSyncId( revision, [ 0 ] );
	let counter = 0;
	const send = (
		type,
		payload,
		authorTabId = 'alice',
		baseSeq = server.log.length
	) => {
		const edit = createIntent( type, payload, {
			authorTabId,
			baseSeq,
			intentId: `slice-${ mode }-${ counter++ }`,
		} );
		serverIngestBatch( server, [ edit ] );
		return edit;
	};
	if ( mode === 'unicode' ) {
		send( 'replace_attr_content', {
			syncId: id,
			newText: 'A😀éBC',
			seenVersion: 0,
		} );
	}
	const base = server.log.length;
	send( 'split_block', { syncId: id, offset: 3, newSyncId: 'slice-tail' } );
	send( 'split_block', {
		syncId: 'slice-tail',
		offset: 2,
		newSyncId: 'slice-tail-2',
	} );
	if ( mode === 'join' ) {
		send( 'merge_blocks', {
			survivorId: id,
			absorbedId: 'slice-tail',
			joinOffset: 3,
		} );
	}
	if ( mode === 'conflict' ) {
		send(
			'edit_text',
			{ syncId: 'slice-tail', ops: textOps( 1, 0, 'PEER' ) },
			'carol'
		);
	}
	const deleting = [ 'delete', 'join', 'conflict' ].includes( mode );
	const edit = send(
		deleting ? 'edit_text' : 'format_text',
		{
			syncId: id,
			...( deleting
				? { ops: textOps( 1, 5, '' ) }
				: { start: 1, end: 6, format: 'bold', on: true } ),
		},
		'bob',
		base
	);
	serverIngestBatch( server, [ edit ] );
	// A later edit based before the compound deletion must see every slice.
	if ( mode === 'delete' ) {
		send(
			'edit_text',
			{ syncId: 'slice-tail-2', ops: textOps( 3, 0, '!' ) },
			'carol',
			base + 2
		);
	}
	CASES.push( {
		name: `text slices ${ mode }`,
		genesis: revision,
		batches: recorder,
		expected: {
			verdicts: Object.fromEntries( server.verdicts ),
			proposals: server.proposals.map( ( p ) => ( {
				intentId: p.intent.intentId,
				authorTabId: p.authorTabId,
				reason: p.reason,
			} ) ),
			log: server.log,
			finalDoc: JSON.parse(
				canonicalJson( serverDocAt( server, server.log.length ) )
			),
		},
	} );
}

/**
 * @param {string} name     Case name.
 * @param {Object} genesis  The genesis revision descriptor.
 * @param {Array}  recorder The recorded batches.
 * @param {Object} server   The server after them.
 */
function pushCase( name, genesis, recorder, server ) {
	CASES.push( {
		name,
		genesis,
		batches: recorder,
		expected: {
			verdicts: Object.fromEntries( server.verdicts ),
			proposals: server.proposals.map( ( proposal ) => ( {
				intentId: proposal.intent.intentId,
				authorTabId: proposal.authorTabId,
				reason: proposal.reason,
			} ) ),
			log: server.log,
			finalDoc: JSON.parse(
				canonicalJson( serverDocAt( server, server.log.length ) )
			),
		},
	} );
}

/*
 * Hand-authored: typing at two ends of one paragraph. A peer adds a word
 * in the middle while a typist types at the end, and the typist's letters
 * were all made before the peer's edit arrived. The letters arrive in one
 * request, and again one per request: both ways every letter is placed
 * after the peer's word and none goes to review.
 */
for ( const perRequest of [ false, true ] ) {
	const revision = { postId: 10, revisionId: 100 };
	const recorder = [];
	const server = createServer( makeGenesisDoc( revision ) );
	server.recorder = recorder;
	const p1 = genesisSyncId( revision, [ 0 ] );
	const key = ( authorTabId, index, text, offset, baseSeq ) =>
		createIntent(
			IntentTypes.EDIT_TEXT,
			{ syncId: p1, field: 'content', ops: textOps( offset, 0, text ) },
			{ authorTabId, baseSeq, intentId: `${ authorTabId }#${ index }` }
		);
	// "It was a dark and stormy night." The peer adds "very " before
	// "dark": log 0.
	serverIngestBatch( server, [ key( 'peer', 0, 'very ', 9, 0 ) ] );
	const letters = [ ...' Rain' ];
	if ( perRequest ) {
		/*
		 * One letter per request, as the WebSocket transport sends them.
		 * The tab sends one group and waits for the answer, so each
		 * letter is stamped with the position after the one before.
		 * The first has not seen the peer's edit.
		 */
		letters.forEach( ( ch, i ) => {
			const baseSeq = i === 0 ? 0 : server.log.length;
			const offset = i === 0 ? 31 : 36 + i;
			serverIngestBatch( server, [
				key( 'typist', i, ch, offset, baseSeq ),
			] );
		} );
	} else {
		// One request: every letter counts on the ones before it.
		serverIngestBatch(
			server,
			letters.map( ( ch, i ) => key( 'typist', i, ch, 31 + i, 0 ) )
		);
	}
	pushCase(
		`typing at two ends of one paragraph, ${
			perRequest ? 'one letter per request' : 'one request'
		}`,
		revision,
		recorder,
		server
	);
}

/*
 * Hand-authored: the set-aside mark. A tab had typed "X" inside a word
 * and had not sent it when a peer's deletion of that word arrived. The
 * server will never see that clash, so the tab marks the edit. The server
 * stores it as a review item without combining it. A letter typed on top
 * of it, while the editor still showed it, carries the mark of an edit
 * that follows a set-aside one. A mark that names the tab's own row, a row
 * that does not exist, or an unknown reason is refused.
 */
{
	const revision = { postId: 10, revisionId: 100 };
	const recorder = [];
	const server = createServer( makeGenesisDoc( revision ) );
	server.recorder = recorder;
	const p1 = genesisSyncId( revision, [ 0 ] );
	const edit = ( authorTabId, index, ops, baseSeq, heldByTab ) => {
		const intent = createIntent(
			IntentTypes.EDIT_TEXT,
			{ syncId: p1, field: 'content', ops },
			{ authorTabId, baseSeq, intentId: `${ authorTabId }#${ index }` }
		);
		return heldByTab ? { ...intent, heldByTab } : intent;
	};
	// The typist's first letter is accepted: log 0.
	serverIngestBatch( server, [
		edit( 'typist', 0, textOps( 0, 0, 'A' ), 0 ),
	] );
	// The peer deletes "dark" (now at 10..14): log 1.
	serverIngestBatch( server, [ edit( 'peer', 0, textOps( 10, 4, '' ), 1 ) ] );
	serverIngestBatch( server, [
		// Typed inside "dark" before the deletion arrived: marked.
		edit( 'typist', 1, textOps( 12, 0, 'X' ), 1, {
			reason: 'position-in-deleted-range',
			clashSeq: 1,
		} ),
		// Typed on top of it while the editor still showed it.
		edit( 'typist', 2, textOps( 13, 0, 'Y' ), 1, {
			reason: 'dependent-on-held',
			clashSeq: 1,
		} ),
		// Typed after the editor showed the document without them.
		edit( 'typist', 3, textOps( 0, 0, 'B' ), 2 ),
	] );
	// Refused marks: the tab's own row, a row that is not there, a
	// reason that is not one, and a mark with an extra field.
	serverIngestBatch( server, [
		edit( 'typist', 4, textOps( 1, 0, 'C' ), 0, {
			reason: 'position-in-deleted-range',
			clashSeq: 0,
		} ),
		edit( 'typist', 5, textOps( 1, 0, 'D' ), 0, {
			reason: 'position-in-deleted-range',
			clashSeq: 99,
		} ),
		edit( 'typist', 6, textOps( 1, 0, 'E' ), 0, {
			reason: 'because',
			clashSeq: 1,
		} ),
		edit( 'typist', 7, textOps( 1, 0, 'F' ), 0, {
			reason: 'position-in-deleted-range',
			clashSeq: 1,
			extra: true,
		} ),
	] );
	pushCase(
		'set-aside marks: taken, and refused when malformed',
		revision,
		recorder,
		server
	);
}

/*
 * Hand-authored: a tab that sends an edit before the answer to its
 * earlier one is in. Its second edit names a position with its own row
 * after it, so the edit would count that row twice. It is refused as
 * `stale-base`.
 */
{
	const revision = { postId: 10, revisionId: 100 };
	const recorder = [];
	const server = createServer( makeGenesisDoc( revision ) );
	server.recorder = recorder;
	const p1 = genesisSyncId( revision, [ 0 ] );
	const key = ( index, text, offset, baseSeq ) =>
		createIntent(
			IntentTypes.EDIT_TEXT,
			{ syncId: p1, field: 'content', ops: textOps( offset, 0, text ) },
			{ authorTabId: 'hasty', baseSeq, intentId: `hasty#${ index }` }
		);
	serverIngestBatch( server, [ key( 0, 'a', 0, 0 ) ] );
	serverIngestBatch( server, [ key( 1, 'b', 1, 0 ) ] );
	serverIngestBatch( server, [ key( 2, 'c', 1, 1 ) ] );
	pushCase(
		'an edit sent before the answer to the one before is refused',
		revision,
		recorder,
		server
	);
}

/*
 * Hand-authored: two merges and a split around the same blocks, the block
 * cases whose join positions the planner carries along.
 */
{
	const revision = { postId: 10, revisionId: 100 };
	const recorder = [];
	const server = createServer( makeGenesisDoc( revision ) );
	server.recorder = recorder;
	const p1 = genesisSyncId( revision, [ 0 ] );
	const p4 = genesisSyncId( revision, [ 3 ] );
	let counters = 0;
	const make = ( authorTabId, type, payload, baseSeq ) =>
		createIntent( type, payload, {
			authorTabId,
			baseSeq,
			intentId: `${ authorTabId }#${ counters++ }`,
		} );
	// Two fresh blocks after the first paragraph, with text: log 0..3.
	serverIngestBatch( server, [
		make(
			'setup',
			IntentTypes.INSERT_BLOCK,
			{
				block: { syncId: 'block-b', blockType: 'core/paragraph' },
				parentId: null,
				afterSiblingId: p1,
			},
			0
		),
		make(
			'setup',
			IntentTypes.EDIT_TEXT,
			{
				syncId: 'block-b',
				field: 'content',
				ops: textOps( 0, 0, 'Second 🎉.' ),
			},
			0
		),
		make(
			'setup',
			IntentTypes.INSERT_BLOCK,
			{
				block: { syncId: 'block-c', blockType: 'core/paragraph' },
				parentId: null,
				afterSiblingId: 'block-b',
			},
			0
		),
		make(
			'setup',
			IntentTypes.EDIT_TEXT,
			{
				syncId: 'block-c',
				field: 'content',
				ops: textOps( 0, 0, 'Third.' ),
			},
			0
		),
	] );
	const base = server.log.length;
	// The peer splits the first paragraph after "It was", then joins
	// block-b onto what was left of it: log 4, 5.
	serverIngestBatch( server, [
		make(
			'peer',
			IntentTypes.SPLIT_BLOCK,
			{
				syncId: p1,
				field: 'content',
				offset: 6,
				newSyncId: 'peer-tail',
			},
			base
		),
		make(
			'peer',
			IntentTypes.MERGE_BLOCKS,
			{
				survivorId: 'peer-tail',
				absorbedId: 'block-b',
				field: 'content',
				joinOffset: 25,
			},
			base
		),
	] );
	// Made before any of that: a word at the end of the first paragraph,
	// a word inside block-b, a merge of block-c onto the first paragraph,
	// and a word typed into the text that merge joined on.
	serverIngestBatch( server, [
		make(
			'author',
			IntentTypes.EDIT_TEXT,
			{
				syncId: p1,
				field: 'content',
				ops: textOps( 31, 0, ' Indeed.' ),
			},
			base
		),
		make(
			'author',
			IntentTypes.EDIT_TEXT,
			{
				syncId: 'block-b',
				field: 'content',
				ops: textOps( 7, 0, 'big ' ),
			},
			base
		),
		make(
			'author',
			IntentTypes.MERGE_BLOCKS,
			{
				survivorId: p1,
				absorbedId: 'block-c',
				field: 'content',
				joinOffset: 39,
			},
			base
		),
		make(
			'author',
			IntentTypes.EDIT_TEXT,
			{
				syncId: p1,
				field: 'content',
				ops: textOps( 44, 0, '!' ),
			},
			base
		),
		make(
			'author',
			IntentTypes.EDIT_TEXT,
			{
				syncId: p4,
				field: 'content',
				ops: textOps( 0, 5, 'That' ),
			},
			base
		),
	] );
	pushCase(
		'a split and two merges around text typed at the same time',
		revision,
		recorder,
		server
	);
}

process.stdout.write(
	JSON.stringify(
		{
			description:
				'Frozen intent-log planner transcripts. The PHP twin replays every batch through its ingest path and must reproduce all verdicts, proposals, the accepted log, and the canonical final document. Regenerate with tools/generate-planner-vectors.js only alongside a deliberate, versioned engine change.',
			cases: CASES,
		},
		null,
		2
	) + '\n'
);
