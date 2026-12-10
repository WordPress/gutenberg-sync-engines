import assert from 'node:assert/strict';

import {
	canonicalJson,
	createDocument,
	getBlock,
} from '../../../../src/engines/intent-log/document.js';
import {
	IntentTypes,
	createIntent,
} from '../../../../src/engines/intent-log/intents.js';
import { applyIntent } from '../../../../src/engines/intent-log/reducer.js';
import {
	HOLD_REASONS,
	HELD_BY_TAB_REASONS,
	adjustPair,
	createServer,
	dependsOnPhantom,
	followsOwnRow,
	groupUnits,
	isValidHeldByTab,
	moveIntentPast,
	phantomOf,
	pinMerge,
	planBatch,
	serverDocAt,
	serverIngestBatch,
} from '../../../../src/engines/intent-log/rebase.js';
import { formatOps, textOps } from './simulator.js';

const baseDoc = () =>
	createDocument( [
		{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello world' },
		{
			syncId: 'g1',
			blockType: 'core/group',
			children: [
				{
					syncId: 'p2',
					blockType: 'core/paragraph',
					text: 'Nested',
				},
			],
		},
		{ syncId: 'p3', blockType: 'core/paragraph', text: 'Tail' },
	] );

const makeActor =
	( authorTabId ) =>
	( type, payload, extra = {} ) =>
		createIntent( type, payload, { authorTabId, baseSeq: 0, ...extra } );

const headDoc = ( server ) => serverDocAt( server, server.log.length );

const textOf = ( doc, syncId ) => getBlock( doc, syncId ).fields.content.text;

// A text edit of a block's content, made by `authorTabId` on the base.
const edit = ( authorTabId, syncId, ops, extra = {} ) =>
	makeActor( authorTabId )( IntentTypes.EDIT_TEXT, { syncId, ops }, extra );

test( 'disjoint concurrent edits merge cleanly with shifted offsets', () => {
	const server = createServer( baseDoc() );
	const alice = makeActor( 'alice' );
	const bob = makeActor( 'bob' );
	serverIngestBatch( server, [
		alice( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, 'A: ' ),
		} ),
	] );
	const [ verdict ] = serverIngestBatch( server, [
		bob( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 11, 0, '!' ),
		} ),
	] );
	assert.equal( verdict.status, 'applied' );
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'A: Hello world!'
	);
} );

test( 'same-offset inserts resolve by log order without interleaving', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'alice' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 5, 0, ' brave' ),
		} ),
	] );
	serverIngestBatch( server, [
		makeActor( 'bob' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 5, 0, ' cruel' ),
		} ),
	] );
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'Hello brave cruel world'
	);
} );

test( 'pending text intents retarget across a concurrent split', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'alice' )( IntentTypes.SPLIT_BLOCK, {
			syncId: 'p1',
			offset: 5,
			newSyncId: 'p1b',
		} ),
	] );
	const [ verdict ] = serverIngestBatch( server, [
		makeActor( 'bob' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 6, 0, 'big ' ),
		} ),
	] );
	assert.equal( verdict.status, 'applied' );
	const doc = headDoc( server );
	assert.equal( getBlock( doc, 'p1' ).fields.content.text, 'Hello' );
	assert.equal( getBlock( doc, 'p1b' ).fields.content.text, ' big world' );
} );

test( 'pending text intents follow an absorbed block through a merge', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'alice' )( IntentTypes.MERGE_BLOCKS, {
			survivorId: 'p1',
			absorbedId: 'p3',
			joinOffset: 11,
		} ),
	] );
	const [ verdict ] = serverIngestBatch( server, [
		makeActor( 'bob' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p3',
			ops: textOps( 2, 0, 'X' ),
		} ),
	] );
	assert.equal( verdict.status, 'applied' );
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'Hello worldTaXil'
	);
} );

test( 'the edits of one batch count on the ones before them: no double shift', () => {
	const server = createServer( baseDoc() );
	const alice = makeActor( 'alice' );
	serverIngestBatch( server, [
		alice( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, 'AA' ),
		} ),
		alice( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 2, 0, 'B' ),
		} ),
	] );
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'AABHello world'
	);
} );

test( 'a batch that counts on its own earlier edits still merges around a row it had not seen', () => {
	// bob types "AA" at the start, then "B" right after it. alice's "z"
	// after the "H" was accepted first. Each of bob's letters is placed
	// where bob put it, and nothing goes to review.
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		edit( 'alice', 'p1', textOps( 1, 0, 'z' ) ),
	] );
	const verdicts = serverIngestBatch( server, [
		edit( 'bob', 'p1', textOps( 0, 0, 'AA' ) ),
		edit( 'bob', 'p1', textOps( 2, 0, 'B' ) ),
	] );
	assert.deepEqual( verdicts, [
		{ status: 'applied' },
		{ status: 'applied' },
	] );
	assert.equal( textOf( headDoc( server ), 'p1' ), 'AABHzello world' );
	assert.equal( server.proposals.length, 0 );
} );

test( 'an edit sent before the answer to the earlier edit of the same tab is refused as stale-base', () => {
	const server = createServer( baseDoc() );
	const [ first ] = serverIngestBatch( server, [
		edit( 'alice', 'p1', textOps( 0, 0, 'a' ) ),
	] );
	assert.deepEqual( first, { status: 'applied' } );
	// The second names position 0, and alice's own row sits after it. Its
	// offset counts that row already, so adjusting would count it twice.
	const [ second ] = serverIngestBatch( server, [
		edit( 'alice', 'p1', textOps( 1, 0, 'b' ) ),
	] );
	assert.deepEqual( second, { status: 'discarded', reason: 'stale-base' } );
	assert.equal( server.log.length, 1 );
	assert.equal( server.proposals.length, 0 );
	// Sent with the position after its own row, the same edit is fine.
	const [ third ] = serverIngestBatch( server, [
		edit( 'alice', 'p1', textOps( 1, 0, 'c' ), { baseSeq: 1 } ),
	] );
	assert.deepEqual( third, { status: 'applied' } );
	assert.equal( textOf( headDoc( server ), 'p1' ), 'acHello world' );
	// Another person's edit at the old position is adjusted as always.
	const [ other ] = serverIngestBatch( server, [
		edit( 'bob', 'p1', textOps( 11, 0, '!' ) ),
	] );
	assert.deepEqual( other, { status: 'applied' } );
	assert.equal( textOf( headDoc( server ), 'p1' ), 'acHello world!' );
} );

test( 'escalation rule 1: edits inside a deleted subtree hold; delete-delete discards clean', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'alice' )( IntentTypes.REMOVE_BLOCK, { syncId: 'g1' } ),
	] );
	const bob = makeActor( 'bob' );
	const [ textEdit, redelete ] = serverIngestBatch( server, [
		bob( IntentTypes.EDIT_TEXT, {
			syncId: 'p2',
			ops: textOps( 0, 0, 'lost?' ),
		} ),
		bob( IntentTypes.REMOVE_BLOCK, { syncId: 'g1' } ),
	] );
	assert.deepEqual( textEdit, {
		status: 'held',
		reason: 'target-deleted',
	} );
	assert.deepEqual( redelete, {
		status: 'discarded',
		reason: 'already-removed',
	} );
	assert.equal( server.proposals.length, 1 );
	assert.equal( server.proposals[ 0 ].authorTabId, 'bob' );
} );

test( 'escalation rule 2: destructive range intersections hold; a format over the same text does not', () => {
	const server = createServer( baseDoc() );
	// alice deletes "lo wo".
	serverIngestBatch( server, [ edit( 'alice', 'p1', textOps( 3, 5, '' ) ) ] );
	// Each of these was made on "Hello world", by a different person.
	const [ insertInside ] = serverIngestBatch( server, [
		edit( 'bob', 'p1', textOps( 5, 0, 'X' ) ),
	] );
	const [ replaceOverlap ] = serverIngestBatch( server, [
		edit( 'carol', 'p1', textOps( 6, 4, 'WORL' ) ),
	] );
	const [ formatOverlap ] = serverIngestBatch( server, [
		makeActor( 'dave' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: formatOps( 0, 11, 'bold', true ),
		} ),
	] );
	assert.deepEqual( insertInside, {
		status: 'held',
		reason: 'position-in-deleted-range',
	} );
	assert.deepEqual( replaceOverlap, {
		status: 'held',
		reason: 'concurrent-replace-overlap',
	} );
	assert.equal( formatOverlap.status, 'applied' );
	const block = getBlock( headDoc( server ), 'p1' );
	assert.equal( block.fields.content.text, 'Helrld' );
	assert.deepEqual( block.fields.content.formats, [
		{ start: 0, end: 6, format: 'bold' },
	] );
	// Both proposals name the row that settled them.
	assert.deepEqual(
		server.proposals.map( ( proposal ) => proposal.clashSeq ),
		[ 0, 0 ]
	);

	// The other way round: alice typed inside the range bob deletes.
	const server2 = createServer( baseDoc() );
	serverIngestBatch( server2, [
		edit( 'alice', 'p1', textOps( 5, 0, 'X' ) ),
	] );
	const [ deleteAround ] = serverIngestBatch( server2, [
		edit( 'bob', 'p1', textOps( 3, 5, '' ) ),
	] );
	assert.deepEqual( deleteAround, {
		status: 'held',
		reason: 'concurrent-insert-in-range',
	} );
	assert.equal( textOf( headDoc( server2 ), 'p1' ), 'HelloX world' );
} );

test( 'an insert at the edge of a deleted range is not inside it and merges', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [ edit( 'alice', 'p1', textOps( 3, 5, '' ) ) ] );
	const [ atStart ] = serverIngestBatch( server, [
		edit( 'bob', 'p1', textOps( 3, 0, 'X' ) ),
	] );
	const [ atEnd ] = serverIngestBatch( server, [
		edit( 'carol', 'p1', textOps( 8, 0, 'Y' ) ),
	] );
	assert.deepEqual( atStart, { status: 'applied' } );
	assert.deepEqual( atEnd, { status: 'applied' } );
	assert.equal( textOf( headDoc( server ), 'p1' ), 'HelXYrld' );
	assert.equal( server.proposals.length, 0 );
} );

test( 'an edit that follows a set-aside edit of the same batch goes to review with it', () => {
	const server = createServer( baseDoc() );
	// alice deletes "lo wo".
	serverIngestBatch( server, [ edit( 'alice', 'p1', textOps( 3, 5, '' ) ) ] );
	const bob = makeActor( 'bob' );
	const verdicts = serverIngestBatch( server, [
		// A split inside the text alice removed.
		bob( IntentTypes.SPLIT_BLOCK, {
			syncId: 'p1',
			offset: 5,
			newSyncId: 'p1b',
		} ),
		// Typing in the block the split made: that block does not exist.
		bob( IntentTypes.EDIT_TEXT, {
			syncId: 'p1b',
			ops: textOps( 0, 0, 'new ' ),
		} ),
		// A setting on that block.
		bob( IntentTypes.SET_ATTR, {
			syncId: 'p1b',
			key: 'align',
			value: 'wide',
			seenVersion: 0,
		} ),
		// Typing in the field the split changed.
		bob( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, '>' ),
		} ),
		// Another block: it does not count on the split.
		bob( IntentTypes.EDIT_TEXT, {
			syncId: 'p3',
			ops: textOps( 4, 0, '.' ),
		} ),
		// A format in the field the split changed: it reads that field
		// like typing does.
		bob( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: formatOps( 0, 2, 'bold', true ),
		} ),
	] );
	const follows = { status: 'held', reason: 'dependent-on-held' };
	assert.deepEqual( verdicts, [
		{ status: 'held', reason: 'position-in-deleted-range' },
		follows,
		follows,
		follows,
		{ status: 'applied' },
		follows,
	] );
	// Every one of them names the row that settled the first.
	assert.deepEqual(
		server.proposals.map( ( proposal ) => [
			proposal.reason,
			proposal.clashSeq,
		] ),
		[
			[ 'position-in-deleted-range', 0 ],
			[ 'dependent-on-held', 0 ],
			[ 'dependent-on-held', 0 ],
			[ 'dependent-on-held', 0 ],
			[ 'dependent-on-held', 0 ],
		]
	);
	const doc = headDoc( server );
	assert.equal( textOf( doc, 'p1' ), 'Helrld' );
	assert.deepEqual( getBlock( doc, 'p1' ).fields.content.formats, [] );
	assert.equal( getBlock( doc, 'p1b' ), null );
	assert.equal( textOf( doc, 'p3' ), 'Tail.' );
} );

test( 'overlapping deletes are a clean set difference', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'alice' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 6, '' ),
		} ),
	] );
	const [ partial ] = serverIngestBatch( server, [
		makeActor( 'bob' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 3, 5, '' ),
		} ),
	] );
	assert.equal( partial.status, 'applied' );
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'rld'
	);
	const server2 = createServer( baseDoc() );
	serverIngestBatch( server2, [
		makeActor( 'alice' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 11, '' ),
		} ),
	] );
	const [ fullyGone ] = serverIngestBatch( server2, [
		makeActor( 'bob' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 3, 5, '' ),
		} ),
	] );
	assert.deepEqual( fullyGone, {
		status: 'discarded',
		reason: 'already-deleted',
	} );
} );

test( 'escalation rule 3: losing the per-key register race holds', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'alice' )( IntentTypes.SET_ATTR, {
			syncId: 'p1',
			key: 'align',
			value: 'wide',
			seenVersion: 0,
		} ),
	] );
	const [ conflict, otherKey ] = serverIngestBatch( server, [
		makeActor( 'bob' )( IntentTypes.SET_ATTR, {
			syncId: 'p1',
			key: 'align',
			value: 'full',
			seenVersion: 0,
		} ),
		makeActor( 'bob' )( IntentTypes.SET_ATTR, {
			syncId: 'p1',
			key: 'dropCap',
			value: true,
			seenVersion: 0,
		} ),
	] );
	assert.deepEqual( conflict, {
		status: 'held',
		reason: 'attr-conflict',
	} );
	assert.equal( otherKey.status, 'applied' );
} );

test( 'coarse set_text holds every concurrent text edit', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'agent' )( IntentTypes.SET_TEXT, {
			syncId: 'p1',
			newText: 'Rewritten by a bot',
			seenVersion: 0,
		} ),
	] );
	const [ verdict ] = serverIngestBatch( server, [
		makeActor( 'bob' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, 'x' ),
		} ),
	] );
	assert.deepEqual( verdict, {
		status: 'held',
		reason: 'content-replaced',
	} );
} );

test( 'escalation rule 4: a txn unit holds atomically', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'alice' )( IntentTypes.SET_ATTR, {
			syncId: 'p1',
			key: 'align',
			value: 'wide',
			seenVersion: 0,
		} ),
	] );
	const bob = makeActor( 'bob' );
	const results = serverIngestBatch( server, [
		bob(
			IntentTypes.EDIT_TEXT,
			{ syncId: 'p3', ops: textOps( 0, 0, 'safe ' ) },
			{ txnId: 't1' }
		),
		bob(
			IntentTypes.SET_ATTR,
			{ syncId: 'p1', key: 'align', value: 'full', seenVersion: 0 },
			{ txnId: 't1' }
		),
	] );
	assert.deepEqual(
		results.map( ( r ) => r.status ),
		[ 'held', 'held' ]
	);
	assert.equal(
		getBlock( headDoc( server ), 'p3' ).fields.content.text,
		'Tail'
	);
	assert.equal( server.proposals.length, 2 );
} );

test( 'ingest is idempotent per intentId', () => {
	const server = createServer( baseDoc() );
	const intent = makeActor( 'alice' )( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'x' ),
	} );
	const [ first ] = serverIngestBatch( server, [ intent ] );
	const [ second ] = serverIngestBatch( server, [ intent ] );
	assert.deepEqual( first, second );
	assert.equal( server.log.length, 1 );
} );

test( 'attribution is preserved through rebase transforms', () => {
	const server = createServer( baseDoc() );
	serverIngestBatch( server, [
		makeActor( 'alice' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, 'A: ' ),
		} ),
	] );
	serverIngestBatch( server, [
		makeActor( 'bob' )( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 11, 0, '!' ),
		} ),
	] );
	const shifted = server.log[ 1 ];
	assert.equal( shifted.authorTabId, 'bob' );
	assert.deepEqual( shifted.payload.ops, textOps( 14, 0, '!' ) );
} );

describe( 'the set-aside mark a tab puts on its own edit', () => {
	/** A server where alice typed "A" and bob then deleted "world". */
	const clashed = () => {
		const server = createServer( baseDoc() );
		serverIngestBatch( server, [
			edit( 'alice', 'p1', textOps( 0, 0, 'A' ) ),
		] );
		serverIngestBatch( server, [
			edit( 'bob', 'p1', textOps( 7, 5, '' ), { baseSeq: 1 } ),
		] );
		return server;
	};
	const marked = ( intent, heldByTab ) => ( { ...intent, heldByTab } );

	test( 'a marked edit is stored for review as it was sent, and is not combined', () => {
		const server = clashed();
		// alice typed "X" inside "world" before bob's deletion reached her.
		const inside = marked(
			edit( 'alice', 'p1', textOps( 9, 0, 'X' ), {
				baseSeq: 1,
				intentId: 'alice#x',
			} ),
			{ reason: 'position-in-deleted-range', clashSeq: 1 }
		);
		// She typed "Y" on top of it while her editor still showed it.
		const onTop = marked(
			edit( 'alice', 'p1', textOps( 10, 0, 'Y' ), {
				baseSeq: 1,
				intentId: 'alice#y',
			} ),
			{ reason: 'dependent-on-held', clashSeq: 1 }
		);
		// She typed "B" after her editor showed the document without them.
		const after = edit( 'alice', 'p1', textOps( 0, 0, 'B' ), {
			baseSeq: 2,
			intentId: 'alice#b',
		} );
		const verdicts = serverIngestBatch( server, [ inside, onTop, after ] );
		assert.deepEqual( verdicts, [
			{ status: 'held', reason: 'position-in-deleted-range' },
			{ status: 'held', reason: 'dependent-on-held' },
			{ status: 'applied' },
		] );
		assert.deepEqual(
			server.proposals.map( ( proposal ) => ( {
				intentId: proposal.intent.intentId,
				authorTabId: proposal.authorTabId,
				reason: proposal.reason,
				clashSeq: proposal.clashSeq,
				ops: proposal.intent.payload.ops,
			} ) ),
			[
				{
					intentId: 'alice#x',
					authorTabId: 'alice',
					reason: 'position-in-deleted-range',
					clashSeq: 1,
					ops: textOps( 9, 0, 'X' ),
				},
				{
					intentId: 'alice#y',
					authorTabId: 'alice',
					reason: 'dependent-on-held',
					clashSeq: 1,
					ops: textOps( 10, 0, 'Y' ),
				},
			]
		);
		assert.equal( textOf( headDoc( server ), 'p1' ), 'BAHello ' );
	} );

	test( 'a mark that cannot be right is refused as invalid-payload', () => {
		const server = clashed();
		const proposalsBefore = server.proposals.length;
		const refused = [
			// The row it names is alice's own.
			{ reason: 'position-in-deleted-range', clashSeq: 0 },
			// The row it names does not exist.
			{ reason: 'position-in-deleted-range', clashSeq: 99 },
			// Not a reason.
			{ reason: 'because', clashSeq: 1 },
			// An extra field.
			{ reason: 'position-in-deleted-range', clashSeq: 1, extra: true },
			// No position.
			{ reason: 'position-in-deleted-range' },
			// A position that is not a whole number.
			{ reason: 'position-in-deleted-range', clashSeq: 0.5 },
			// Following a set-aside edit at a position past the last row.
			{ reason: 'dependent-on-held', clashSeq: 3 },
		].map( ( mark, index ) =>
			marked(
				edit( 'alice', 'p1', textOps( 1, 0, 'C' ), {
					intentId: `alice#refused-${ index }`,
				} ),
				mark
			)
		);
		const verdicts = serverIngestBatch( server, refused );
		for ( const verdict of verdicts ) {
			assert.deepEqual( verdict, {
				status: 'discarded',
				reason: 'invalid-payload',
			} );
		}
		assert.equal( server.log.length, 2 );
		assert.equal( server.proposals.length, proposalsBefore );
		// A mark on a row the tab had seen when it made the edit.
		const [ seen ] = serverIngestBatch( server, [
			marked(
				edit( 'alice', 'p1', textOps( 1, 0, 'C' ), {
					baseSeq: 2,
					intentId: 'alice#seen',
				} ),
				{ reason: 'position-in-deleted-range', clashSeq: 1 }
			),
		] );
		assert.deepEqual( seen, {
			status: 'discarded',
			reason: 'invalid-payload',
		} );
	} );

	test( 'isValidHeldByTab checks the shape and the row the mark names', () => {
		const { log } = clashed();
		const withMark = ( mark, baseSeq = 0 ) =>
			marked(
				edit( 'alice', 'p1', textOps( 1, 0, 'C' ), { baseSeq } ),
				mark
			);
		assert.equal(
			isValidHeldByTab(
				withMark( {
					reason: 'position-in-deleted-range',
					clashSeq: 1,
				} ),
				log
			),
			true
		);
		// Every clash reason is a reason a tab may give.
		assert.equal( HELD_BY_TAB_REASONS, HOLD_REASONS );
		for ( const reason of HELD_BY_TAB_REASONS ) {
			if ( reason === 'dependent-on-held' ) {
				continue;
			}
			assert.equal(
				isValidHeldByTab( withMark( { reason, clashSeq: 1 } ), log ),
				true,
				reason
			);
		}
		// An edit that follows a set-aside edit has no row to name: any
		// position up to the head is taken.
		for ( const clashSeq of [ 0, 1, 2 ] ) {
			assert.equal(
				isValidHeldByTab(
					withMark( { reason: 'dependent-on-held', clashSeq } ),
					log
				),
				true
			);
		}
		assert.equal(
			isValidHeldByTab(
				withMark( { reason: 'dependent-on-held', clashSeq: 3 } ),
				log
			),
			false
		);
		// No mark at all.
		assert.equal(
			isValidHeldByTab(
				edit( 'alice', 'p1', textOps( 1, 0, 'C' ) ),
				log
			),
			false
		);
		// Positions count from the first row the log holds.
		assert.equal(
			isValidHeldByTab(
				withMark(
					{ reason: 'position-in-deleted-range', clashSeq: 11 },
					10
				),
				log,
				10
			),
			true
		);
		assert.equal(
			isValidHeldByTab(
				withMark(
					{ reason: 'position-in-deleted-range', clashSeq: 1 },
					10
				),
				log,
				10
			),
			false
		);
	} );

	test( 'a marked member sets its whole unit aside', () => {
		const server = clashed();
		const verdicts = serverIngestBatch( server, [
			marked(
				edit( 'alice', 'p1', textOps( 9, 0, 'X' ), {
					baseSeq: 1,
					txnId: 't1',
				} ),
				{ reason: 'position-in-deleted-range', clashSeq: 1 }
			),
			edit( 'alice', 'p3', textOps( 0, 0, 'safe ' ), {
				baseSeq: 2,
				txnId: 't1',
			} ),
		] );
		assert.deepEqual( verdicts, [
			{ status: 'held', reason: 'position-in-deleted-range' },
			{ status: 'held', reason: 'position-in-deleted-range' },
		] );
		assert.equal( textOf( headDoc( server ), 'p3' ), 'Tail' );
	} );
} );

describe( 'followsOwnRow', () => {
	test( 'says whether a row by the same author sits at or after the position of the edit', () => {
		const server = createServer( baseDoc() );
		serverIngestBatch( server, [
			edit( 'alice', 'p1', textOps( 0, 0, 'A' ) ),
		] );
		serverIngestBatch( server, [
			edit( 'carol', 'p1', textOps( 0, 0, 'C' ), { baseSeq: 1 } ),
		] );
		const at = ( authorTabId, baseSeq ) =>
			followsOwnRow(
				edit( authorTabId, 'p1', textOps( 0, 0, 'x' ), { baseSeq } ),
				server.log
			);
		assert.equal( at( 'alice', 0 ), true );
		assert.equal( at( 'alice', 1 ), false );
		assert.equal( at( 'carol', 0 ), true );
		assert.equal( at( 'carol', 1 ), true );
		assert.equal( at( 'carol', 2 ), false );
		assert.equal( at( 'bob', 0 ), false );
		// Positions count from the first row the log holds.
		assert.equal(
			followsOwnRow(
				edit( 'carol', 'p1', textOps( 0, 0, 'x' ), { baseSeq: 11 } ),
				server.log,
				10
			),
			true
		);
		assert.equal(
			followsOwnRow(
				edit( 'alice', 'p1', textOps( 0, 0, 'x' ), { baseSeq: 11 } ),
				server.log,
				10
			),
			false
		);
	} );
} );

describe( 'adjustPair', () => {
	const getDoc = () => baseDoc();

	test( 'two inserts at different places: the later place moves', () => {
		const mine = edit( 'bob', 'p1', textOps( 11, 0, '!' ) );
		const theirs = edit( 'alice', 'p1', textOps( 0, 0, 'A: ' ) );
		const pair = adjustPair( mine, theirs, getDoc );
		assert.equal( pair.mine.outcome, 'clean' );
		assert.deepEqual( pair.mine.intent.payload.ops, textOps( 14, 0, '!' ) );
		assert.deepEqual( pair.theirs.payload.ops, textOps( 0, 0, 'A: ' ) );
		// The other way round, their edit is the one that moves.
		const swapped = adjustPair( theirs, mine, getDoc );
		assert.deepEqual(
			swapped.mine.intent.payload.ops,
			textOps( 0, 0, 'A: ' )
		);
		assert.deepEqual( swapped.theirs.payload.ops, textOps( 14, 0, '!' ) );
	} );

	test( 'two inserts at one place: theirs goes first', () => {
		const pair = adjustPair(
			edit( 'bob', 'p1', textOps( 5, 0, 'X' ) ),
			edit( 'alice', 'p1', textOps( 5, 0, 'Y' ) ),
			getDoc
		);
		assert.deepEqual( pair.mine.intent.payload.ops, textOps( 6, 0, 'X' ) );
		assert.deepEqual( pair.theirs.payload.ops, textOps( 5, 0, 'Y' ) );
	} );

	test( 'the envelope of an adjusted edit stays as it was', () => {
		const mine = edit( 'bob', 'p1', textOps( 11, 0, '!' ), {
			intentId: 'bob#kept',
			txnId: 't9',
			baseSeq: 3,
		} );
		const pair = adjustPair(
			mine,
			edit( 'alice', 'p1', textOps( 0, 0, 'A: ' ) ),
			getDoc
		);
		const { payload: _payload, ...envelope } = pair.mine.intent;
		const { payload: _original, ...expected } = mine;
		assert.deepEqual( envelope, expected );
	} );

	test( 'a clash sets my edit aside and leaves both edits as they were', () => {
		const mine = edit( 'bob', 'p1', textOps( 5, 0, 'X' ) );
		const theirs = edit( 'alice', 'p1', textOps( 3, 5, '' ) );
		const pair = adjustPair( mine, theirs, getDoc );
		assert.equal( pair.mine.outcome, 'hold' );
		assert.equal( pair.mine.reason, 'position-in-deleted-range' );
		assert.equal( pair.mine.intent, mine );
		assert.equal( pair.theirs, theirs );
	} );

	test( 'an edit with nothing left of it is dropped, and theirs gets shorter', () => {
		// They deleted everything. I deleted "lo" inside it.
		const pair = adjustPair(
			edit( 'bob', 'p1', textOps( 3, 2, '' ) ),
			edit( 'alice', 'p1', textOps( 0, 11, '' ) ),
			getDoc
		);
		assert.equal( pair.mine.outcome, 'void' );
		assert.equal( pair.mine.reason, 'already-deleted' );
		assert.deepEqual( pair.theirs.payload.ops, textOps( 0, 9, '' ) );
		// The other way round nothing is left of theirs.
		const swapped = adjustPair(
			edit( 'alice', 'p1', textOps( 0, 11, '' ) ),
			edit( 'bob', 'p1', textOps( 3, 2, '' ) ),
			getDoc
		);
		assert.deepEqual(
			swapped.mine.intent.payload.ops,
			textOps( 0, 9, '' )
		);
		assert.equal( swapped.theirs, null );
	} );

	test( 'edits of different blocks, or different fields of one block, do not touch each other', () => {
		const mine = edit( 'bob', 'p1', textOps( 0, 5, 'Howdy' ) );
		for ( const theirs of [
			edit( 'alice', 'p3', textOps( 0, 4, 'Head' ) ),
			makeActor( 'alice' )( IntentTypes.EDIT_TEXT, {
				syncId: 'p1',
				field: 'citation',
				ops: textOps( 0, 0, 'x' ),
			} ),
		] ) {
			const pair = adjustPair( mine, theirs, getDoc );
			assert.equal( pair.mine.outcome, 'clean' );
			assert.equal( pair.mine.intent, mine );
			assert.equal( pair.theirs, theirs );
		}
	} );

	test( 'a text edit and a split move around each other', () => {
		const typing = edit( 'bob', 'p1', textOps( 6, 0, 'big ' ) );
		const split = makeActor( 'alice' )( IntentTypes.SPLIT_BLOCK, {
			syncId: 'p1',
			offset: 5,
			newSyncId: 'p1b',
		} );
		// Their split first: my typing goes to the new block.
		const afterSplit = adjustPair( typing, split, getDoc );
		assert.deepEqual( afterSplit.mine.intent.payload, {
			syncId: 'p1b',
			field: 'content',
			ops: textOps( 1, 0, 'big ' ),
		} );
		assert.equal( afterSplit.theirs.payload.offset, 5 );
		// Their typing first: my split stays, and their typing is in the
		// new block once my split is there.
		const afterTyping = adjustPair( split, typing, getDoc );
		assert.equal( afterTyping.mine.intent.payload.offset, 5 );
		assert.deepEqual( afterTyping.theirs.payload, {
			syncId: 'p1b',
			field: 'content',
			ops: textOps( 1, 0, 'big ' ),
		} );
	} );

	test( 'a deletion across their split becomes one edit with a part per block', () => {
		const mine = edit( 'bob', 'p1', textOps( 3, 5, '' ) );
		const pair = adjustPair(
			mine,
			makeActor( 'alice' )( IntentTypes.SPLIT_BLOCK, {
				syncId: 'p1',
				offset: 5,
				newSyncId: 'p1b',
			} ),
			getDoc
		);
		assert.equal( pair.mine.outcome, 'clean' );
		assert.deepEqual( pair.mine.intent.payload, mine.payload );
		assert.deepEqual( pair.mine.intent.payloadParts, [
			{ syncId: 'p1', field: 'content', ops: textOps( 3, 2, '' ) },
			{ syncId: 'p1b', field: 'content', ops: textOps( 0, 3, '' ) },
		] );
		// Their split, after my deletion, is at the start of what I removed.
		assert.equal( pair.theirs.payload.offset, 3 );
	} );

	test( 'the two orders give the same document', () => {
		const split = ( offset ) =>
			makeActor( 'alice' )( IntentTypes.SPLIT_BLOCK, {
				syncId: 'p1',
				offset,
				newSyncId: 'p1b',
			} );
		const pairs = [
			[ textOps( 11, 0, '!' ), textOps( 0, 0, 'A: ' ) ],
			[ textOps( 5, 0, 'X' ), textOps( 5, 0, 'Y' ) ],
			[ textOps( 0, 6, '' ), textOps( 3, 5, '' ) ],
			[ textOps( 3, 2, '' ), textOps( 0, 11, '' ) ],
			[ textOps( 0, 5, 'Howdy' ), textOps( 6, 5, 'there' ) ],
			[ textOps( 3, 0, 'X' ), textOps( 3, 5, '' ) ],
			[ textOps( 8, 0, 'X' ), textOps( 3, 5, '' ) ],
			[ textOps( 3, 5, '' ), split( 5 ) ],
			[ textOps( 5, 0, '*' ), split( 5 ) ],
			[ textOps( 0, 5, 'Howdy' ), split( 5 ) ],
		];
		for ( const [ myOps, their ] of pairs ) {
			const mine = edit( 'bob', 'p1', myOps );
			let theirs = their;
			if ( Array.isArray( their ) ) {
				theirs = edit( 'alice', 'p1', their );
			}
			const label = JSON.stringify( [ mine.payload, theirs.payload ] );
			const pair = adjustPair( mine, theirs, getDoc );
			assert.notEqual( pair.mine.outcome, 'hold', label );
			// Theirs, then mine as adjusted.
			let theirsFirst = applyIntent( baseDoc(), theirs ).doc;
			if ( pair.mine.outcome === 'clean' ) {
				theirsFirst = applyIntent( theirsFirst, pair.mine.intent ).doc;
			}
			// Mine, then theirs as adjusted.
			let mineFirst = applyIntent( baseDoc(), mine ).doc;
			if ( pair.theirs ) {
				mineFirst = applyIntent( mineFirst, pair.theirs ).doc;
			}
			assert.equal(
				canonicalJson( mineFirst ),
				canonicalJson( theirsFirst ),
				label
			);
		}
	} );

	test( 'an edit inside a block they removed is set aside; removing it again is dropped', () => {
		const removal = makeActor( 'alice' )( IntentTypes.REMOVE_BLOCK, {
			syncId: 'g1',
		} );
		const inside = adjustPair(
			edit( 'bob', 'p2', textOps( 0, 0, 'x' ) ),
			removal,
			getDoc
		);
		assert.equal( inside.mine.outcome, 'hold' );
		assert.equal( inside.mine.reason, 'target-deleted' );
		const again = adjustPair(
			makeActor( 'bob' )( IntentTypes.REMOVE_BLOCK, { syncId: 'g1' } ),
			removal,
			getDoc
		);
		assert.equal( again.mine.outcome, 'void' );
		assert.equal( again.mine.reason, 'already-removed' );
	} );

	test( 'the document is built only when a rule needs it', () => {
		let calls = 0;
		const counting = () => {
			calls++;
			return baseDoc();
		};
		adjustPair(
			edit( 'bob', 'p1', textOps( 11, 0, '!' ) ),
			edit( 'alice', 'p1', textOps( 0, 0, 'A: ' ) ),
			counting
		);
		assert.equal( calls, 0 );
		adjustPair(
			edit( 'bob', 'p2', textOps( 0, 0, 'x' ) ),
			makeActor( 'alice' )( IntentTypes.REMOVE_BLOCK, { syncId: 'g1' } ),
			counting
		);
		assert.ok( calls > 0 );
	} );
} );

describe( 'pinMerge', () => {
	const merge = ( absorbedId, joinOffset ) =>
		makeActor( 'alice' )( IntentTypes.MERGE_BLOCKS, {
			survivorId: 'p1',
			absorbedId,
			joinOffset,
		} );

	test( 'reads the join position and the absorbed length from the document', () => {
		// The row says 99. The reducer joins at the real end, 11.
		const pinned = pinMerge( merge( 'p3', 99 ), () => baseDoc() );
		assert.equal( pinned.payload.joinOffset, 11 );
		assert.equal( pinned.absorbedLength, 4 );
		assert.equal( pinned.payload.survivorId, 'p1' );
	} );

	test( 'returns any other row as it is, without building the document', () => {
		const row = edit( 'alice', 'p1', textOps( 0, 0, 'x' ) );
		assert.equal(
			pinMerge( row, () => {
				throw new Error( 'not needed' );
			} ),
			row
		);
	} );

	test( 'gives null for a merge that changed nothing', () => {
		assert.equal(
			pinMerge( merge( 'ghost', 11 ), () => baseDoc() ),
			null
		);
	} );

	test( 'my typing in the absorbed block follows it across the join', () => {
		const pinned = pinMerge( merge( 'p3', 11 ), () => baseDoc() );
		const pair = adjustPair(
			edit( 'bob', 'p3', textOps( 2, 0, 'X' ) ),
			pinned,
			() => baseDoc()
		);
		assert.deepEqual( pair.mine.intent.payload, {
			syncId: 'p1',
			field: 'content',
			ops: textOps( 13, 0, 'X' ),
		} );
		// On my document the absorbed text is one unit longer.
		assert.equal( pair.theirs.absorbedLength, 5 );
	} );
} );

describe( 'phantomOf and dependsOnPhantom', () => {
	const bob = makeActor( 'bob' );

	test( 'a set-aside edit leaves behind the fields it wrote and the blocks it created', () => {
		const typing = edit( 'bob', 'p1', textOps( 0, 0, 'x' ), {
			intentId: 'bob#typing',
		} );
		assert.deepEqual( phantomOf( typing, 4 ), {
			intentId: 'bob#typing',
			writes: [ 'p1::content' ],
			created: [],
			clashSeq: 4,
		} );
		const split = bob( IntentTypes.SPLIT_BLOCK, {
			syncId: 'p1',
			offset: 5,
			newSyncId: 'p1b',
		} );
		assert.deepEqual( phantomOf( split, 2 ).writes, [
			'p1::content',
			'p1b::content',
		] );
		assert.deepEqual( phantomOf( split, 2 ).created, [ 'p1b' ] );
		const inserted = bob( IntentTypes.INSERT_BLOCK, {
			block: {
				syncId: 'n1',
				blockType: 'core/group',
				children: [ { syncId: 'n2', blockType: 'core/paragraph' } ],
			},
			parentId: null,
			afterSiblingId: null,
		} );
		assert.deepEqual( phantomOf( inserted, 2 ).writes, [] );
		assert.deepEqual( phantomOf( inserted, 2 ).created, [ 'n1', 'n2' ] );
		// A merge writes the survivor's field and the whole absorbed block.
		const merged = bob( IntentTypes.MERGE_BLOCKS, {
			survivorId: 'p1',
			absorbedId: 'p3',
			joinOffset: 11,
		} );
		assert.deepEqual( phantomOf( merged, 2 ).writes, [
			'p1::content',
			'p3',
		] );
	} );

	test( 'an edit counts on a set-aside edit when it reads a field that one wrote', () => {
		const phantom = phantomOf(
			edit( 'bob', 'p1', textOps( 0, 0, 'x' ) ),
			4
		);
		assert.equal(
			dependsOnPhantom(
				[ phantom ],
				edit( 'bob', 'p1', textOps( 1, 0, 'y' ) )
			),
			phantom
		);
		assert.equal(
			dependsOnPhantom(
				[ phantom ],
				bob( IntentTypes.SPLIT_BLOCK, {
					syncId: 'p1',
					offset: 3,
					newSyncId: 'p1b',
				} )
			),
			phantom
		);
		// A format in that field reads it too.
		assert.equal(
			dependsOnPhantom(
				[ phantom ],
				edit( 'bob', 'p1', formatOps( 0, 2, 'bold', true ) )
			),
			phantom
		);
		// Another field of the block, another block, and a setting do not
		// count on it.
		assert.equal(
			dependsOnPhantom(
				[ phantom ],
				bob( IntentTypes.EDIT_TEXT, {
					syncId: 'p1',
					field: 'citation',
					ops: formatOps( 0, 2, 'bold', true ),
				} )
			),
			null
		);
		for ( const later of [
			bob( IntentTypes.EDIT_TEXT, {
				syncId: 'p1',
				field: 'citation',
				ops: textOps( 0, 0, 'y' ),
			} ),
			edit( 'bob', 'p3', textOps( 0, 0, 'y' ) ),
			bob( IntentTypes.SET_ATTR, {
				syncId: 'p1',
				key: 'align',
				value: 'wide',
				seenVersion: 0,
			} ),
		] ) {
			assert.equal( dependsOnPhantom( [ phantom ], later ), null );
		}
		assert.equal(
			dependsOnPhantom( [], edit( 'bob', 'p1', textOps( 1, 0, 'y' ) ) ),
			null
		);
	} );

	test( 'an edit counts on a set-aside edit when it needs a block that one created', () => {
		const phantom = phantomOf(
			bob( IntentTypes.INSERT_BLOCK, {
				block: {
					syncId: 'n1',
					blockType: 'core/group',
					children: [ { syncId: 'n2', blockType: 'core/paragraph' } ],
				},
				parentId: null,
				afterSiblingId: null,
			} ),
			3
		);
		for ( const later of [
			edit( 'bob', 'n2', textOps( 0, 0, 'y' ) ),
			bob( IntentTypes.SET_ATTR, {
				syncId: 'n1',
				key: 'align',
				value: 'wide',
				seenVersion: 0,
			} ),
			bob( IntentTypes.MOVE_BLOCK, {
				syncId: 'p3',
				newParentId: 'n1',
				afterSiblingId: null,
			} ),
			bob( IntentTypes.INSERT_BLOCK, {
				block: { syncId: 'n3', blockType: 'core/paragraph' },
				parentId: 'n1',
				afterSiblingId: null,
			} ),
		] ) {
			assert.equal( dependsOnPhantom( [ phantom ], later ), phantom );
		}
		// A block put beside it, at the top level, does not need it.
		assert.equal(
			dependsOnPhantom(
				[ phantom ],
				bob( IntentTypes.INSERT_BLOCK, {
					block: { syncId: 'n3', blockType: 'core/paragraph' },
					parentId: null,
					afterSiblingId: 'n1',
				} )
			),
			null
		);
	} );

	test( 'a merge counts on a set-aside edit of any field of the block it absorbs', () => {
		const phantom = phantomOf(
			bob( IntentTypes.EDIT_TEXT, {
				syncId: 'p3',
				field: 'citation',
				ops: textOps( 0, 0, 'x' ),
			} ),
			1
		);
		assert.equal(
			dependsOnPhantom(
				[ phantom ],
				bob( IntentTypes.MERGE_BLOCKS, {
					survivorId: 'p1',
					absorbedId: 'p3',
					joinOffset: 11,
				} )
			),
			phantom
		);
	} );

	test( 'of several, the one settled latest is named', () => {
		const early = phantomOf( edit( 'bob', 'p1', textOps( 0, 0, 'x' ) ), 2 );
		const late = phantomOf( edit( 'bob', 'p1', textOps( 0, 0, 'y' ) ), 5 );
		const later = edit( 'bob', 'p1', textOps( 1, 0, 'z' ) );
		assert.equal( dependsOnPhantom( [ early, late ], later ), late );
		assert.equal( dependsOnPhantom( [ late, early ], later ), late );
	} );
} );

describe( 'moveIntentPast', () => {
	/** alice typed "A: ", then carol deleted "Hello". */
	const history = () => {
		const server = createServer( baseDoc() );
		serverIngestBatch( server, [
			edit( 'alice', 'p1', textOps( 0, 0, 'A: ' ) ),
		] );
		serverIngestBatch( server, [
			edit( 'carol', 'p1', textOps( 3, 5, '' ), { baseSeq: 1 } ),
		] );
		const rows = server.log.map( ( intent, seq ) => ( { seq, intent } ) );
		return { rows, docAt: ( seq ) => serverDocAt( server, seq ) };
	};

	test( 'moves an edit past every row, in order', () => {
		const { rows, docAt } = history();
		const moved = moveIntentPast(
			edit( 'bob', 'p1', textOps( 11, 0, '!' ) ),
			rows,
			docAt
		);
		assert.equal( moved.outcome, 'clean' );
		assert.deepEqual( moved.intent.payload.ops, textOps( 9, 0, '!' ) );
		// The rows themselves are not changed.
		assert.deepEqual(
			rows[ 0 ].intent.payload.ops,
			textOps( 0, 0, 'A: ' )
		);
		assert.deepEqual( rows[ 1 ].intent.payload.ops, textOps( 3, 5, '' ) );
	} );

	test( 'names the row that settled the edit', () => {
		const { rows, docAt } = history();
		// "!" inside "Hello": fine after alice's row, inside what carol
		// removed.
		const moved = moveIntentPast(
			edit( 'bob', 'p1', textOps( 2, 0, '!' ) ),
			rows,
			docAt
		);
		assert.equal( moved.outcome, 'hold' );
		assert.equal( moved.reason, 'position-in-deleted-range' );
		assert.equal( moved.clashSeq, 1 );
		assert.deepEqual( moved.intent.payload.ops, textOps( 5, 0, '!' ) );
	} );

	test( 'skips a row with nothing left of it', () => {
		const { rows, docAt } = history();
		const moved = moveIntentPast(
			edit( 'bob', 'p1', textOps( 2, 0, '!' ) ),
			[ rows[ 0 ], { seq: 1, intent: null } ],
			docAt
		);
		assert.equal( moved.outcome, 'clean' );
		assert.deepEqual( moved.intent.payload.ops, textOps( 5, 0, '!' ) );
	} );
} );

describe( 'planBatch', () => {
	/** alice typed "A: " in p1 (row 0), then carol typed "?" in p3 (row 1). */
	const history = () => {
		const server = createServer( baseDoc() );
		serverIngestBatch( server, [
			edit( 'alice', 'p1', textOps( 0, 0, 'A: ' ) ),
		] );
		serverIngestBatch( server, [
			edit( 'carol', 'p3', textOps( 0, 0, '?' ), { baseSeq: 1 } ),
		] );
		return server;
	};
	const plan = ( server, intents ) =>
		planBatch( groupUnits( intents ), server.log, ( seq ) =>
			serverDocAt( server, seq )
		);

	test( 'returns a row per edit and the document after them, and stores nothing', () => {
		const server = history();
		const first = edit( 'bob', 'p1', textOps( 11, 0, '!' ) );
		const second = edit( 'bob', 'p1', textOps( 12, 0, '?' ) );
		const { rows, headDoc: planned } = plan( server, [ first, second ] );
		assert.deepEqual(
			rows.map( ( row ) => row.verdict ),
			[ { status: 'applied' }, { status: 'applied' } ]
		);
		assert.equal( rows[ 0 ].intent, first );
		assert.equal( rows[ 1 ].intent, second );
		assert.deepEqual(
			rows[ 0 ].accepted.payload.ops,
			textOps( 14, 0, '!' )
		);
		assert.deepEqual(
			rows[ 1 ].accepted.payload.ops,
			textOps( 15, 0, '?' )
		);
		assert.equal( rows[ 0 ].proposal, null );
		assert.equal( textOf( planned, 'p1' ), 'A: Hello world!?' );
		// A plan is a forecast: the server is as it was.
		assert.equal( server.log.length, 2 );
		assert.equal( server.verdicts.size, 2 );
		assert.equal( textOf( headDoc( server ), 'p1' ), 'A: Hello world' );
	} );

	test( 'adjusts around every row after the position of the batch, whoever wrote it', () => {
		const server = history();
		// An edit by alice at position 0 goes around alice's own row too.
		// (Ingest refuses such an edit before it gets here.)
		const { rows } = plan( server, [
			edit( 'alice', 'p1', textOps( 11, 0, '!' ) ),
		] );
		assert.deepEqual(
			rows[ 0 ].accepted.payload.ops,
			textOps( 14, 0, '!' )
		);
	} );

	test( 'does not adjust an edit around rows its author had seen', () => {
		const server = history();
		const { rows, headDoc: planned } = plan( server, [
			// Made on the first document: goes around both rows.
			edit( 'bob', 'p1', textOps( 11, 0, '!' ) ),
			// Made after alice's row had arrived: only carol's row is new.
			edit( 'bob', 'p1', textOps( 15, 0, '+' ), { baseSeq: 1 } ),
			edit( 'bob', 'p3', textOps( 4, 0, '.' ), { baseSeq: 1 } ),
			// Made after both rows had arrived.
			edit( 'bob', 'p3', textOps( 0, 0, '>' ), { baseSeq: 2 } ),
		] );
		assert.deepEqual(
			rows.map( ( row ) => row.accepted.payload.ops ),
			[
				textOps( 14, 0, '!' ),
				textOps( 15, 0, '+' ),
				textOps( 5, 0, '.' ),
				textOps( 0, 0, '>' ),
			]
		);
		assert.equal( textOf( planned, 'p1' ), 'A: Hello world!+' );
		assert.equal( textOf( planned, 'p3' ), '>?Tail.' );
	} );

	test( 'gives back the rows after the position of the batch as they look after the batch', () => {
		// alice deleted "Hello".
		const server = createServer( baseDoc() );
		serverIngestBatch( server, [
			edit( 'alice', 'p1', textOps( 0, 5, '' ) ),
		] );
		// bob deleted "lo wo" at the same time. Each of them finds part of
		// the range gone already.
		const merged = plan( server, [
			edit( 'bob', 'p1', textOps( 3, 5, '' ) ),
		] );
		assert.deepEqual(
			merged.rows[ 0 ].accepted.payload.ops,
			textOps( 0, 3, '' )
		);
		assert.deepEqual(
			merged.moved.map( ( row ) => [ row.seq, row.intent.payload.ops ] ),
			[ [ 0, textOps( 0, 3, '' ) ] ]
		);
		assert.equal( textOf( merged.headDoc, 'p1' ), 'rld' );
		// A set-aside edit is not in the document, so the rows stay as
		// they were.
		const clash = plan( server, [
			edit( 'bob', 'p1', textOps( 2, 0, 'X' ) ),
		] );
		assert.equal( clash.rows[ 0 ].verdict.status, 'held' );
		assert.deepEqual(
			clash.moved.map( ( row ) => [ row.seq, row.intent.payload.ops ] ),
			[ [ 0, textOps( 0, 5, '' ) ] ]
		);
	} );

	test( 'a proposal names the row that settled it and holds the edit as its author sent it', () => {
		const server = history();
		serverIngestBatch( server, [
			edit( 'carol', 'p1', textOps( 3, 5, '' ), { baseSeq: 2 } ),
		] );
		// "!" inside "Hello": fine after row 0, inside what row 2 removed.
		const first = edit( 'bob', 'p1', textOps( 2, 0, '!' ) );
		const second = edit( 'bob', 'p1', textOps( 3, 0, '?' ) );
		const { rows, headDoc: planned } = plan( server, [ first, second ] );
		assert.deepEqual( rows[ 0 ].verdict, {
			status: 'held',
			reason: 'position-in-deleted-range',
		} );
		assert.equal( rows[ 0 ].accepted, null );
		assert.equal( rows[ 0 ].proposal.clashSeq, 2 );
		assert.equal( rows[ 0 ].proposal.authorTabId, 'bob' );
		assert.equal( rows[ 0 ].proposal.intent, first );
		assert.deepEqual( rows[ 1 ].verdict, {
			status: 'held',
			reason: 'dependent-on-held',
		} );
		assert.equal( rows[ 1 ].proposal.clashSeq, 2 );
		assert.equal( rows[ 1 ].proposal.intent, second );
		assert.equal( textOf( planned, 'p1' ), 'A:  world' );
	} );

	test( 'plans the same from a log that starts at a later position', () => {
		const server = history();
		const batch = [
			edit( 'bob', 'p1', textOps( 14, 0, '!' ), { baseSeq: 1 } ),
			edit( 'bob', 'p3', textOps( 4, 0, '.' ), { baseSeq: 1 } ),
		];
		const whole = plan( server, batch );
		// The same history, kept from row 1 on.
		const trimmed = createServer( serverDocAt( server, 1 ), 1 );
		trimmed.log = server.log.slice( 1 );
		const fromLater = planBatch(
			groupUnits( batch ),
			trimmed.log,
			( seq ) => serverDocAt( trimmed, seq ),
			1
		);
		assert.deepEqual(
			fromLater.rows.map( ( row ) => [ row.verdict, row.accepted ] ),
			whole.rows.map( ( row ) => [ row.verdict, row.accepted ] )
		);
		assert.equal(
			canonicalJson( fromLater.headDoc ),
			canonicalJson( whole.headDoc )
		);
	} );
} );
