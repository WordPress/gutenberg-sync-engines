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
import {
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../../../src/engines/intent-log/rebase.js';
import {
	authorAt,
	authorIntent,
	authorShown,
	catchUp,
	clientReceive,
	clientSettle,
	createClient,
	flushClient,
	predictedDisposition,
	replanClient,
	setShown,
	takeAnswers,
	takeToSend,
	trimClientLog,
	withdrawIntent,
} from '../../../../src/engines/intent-log/client.js';
import { reverse } from '../../../../src/engines/intent-log/text-ops.js';
import { textOps } from './simulator.js';

const baseDoc = () =>
	createDocument( [
		{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello world' },
		{
			syncId: 'g1',
			blockType: 'core/group',
			children: [
				{ syncId: 'p2', blockType: 'core/paragraph', text: 'Nested' },
			],
		},
		{ syncId: 'p3', blockType: 'core/paragraph', text: 'Tail' },
	] );

const headDoc = ( server ) => serverDocAt( server, server.log.length );

const textOf = ( doc, syncId ) => getBlock( doc, syncId ).fields.content.text;

function makeActorClient( actorId ) {
	const client = createClient( actorId, baseDoc() );
	// An edit made at the client's position, not queued yet.
	const make = ( type, payload, extra = {} ) =>
		createIntent( type, payload, {
			actorId,
			baseSeq: client.cursor,
			intentId: `${ actorId }#${ client.nextIntent++ }`,
			...extra,
		} );
	const author = ( type, payload, extra = {} ) => {
		const intent = make( type, payload, extra );
		authorIntent( client, intent );
		return intent;
	};
	return { client, author, make };
}

function assertReportExact( report ) {
	for ( const row of report ) {
		assert.deepEqual(
			row.predicted,
			row.actual,
			`${ row.intentId }: prediction diverged from server disposition`
		);
	}
}

test( 'flush converges the optimistic replica with the server head', () => {
	const server = createServer( baseDoc() );
	const { client, author } = makeActorClient( 'alice' );
	author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 5, 0, '!' ),
	} );
	author( IntentTypes.SET_ATTR, {
		syncId: 'p3',
		key: 'align',
		value: 'wide',
		observedVersion: 0,
	} );
	const report = flushClient( server, client );
	assertReportExact( report );
	assert.equal(
		canonicalJson( client.doc ),
		canonicalJson( headDoc( server ) )
	);
	assert.equal(
		canonicalJson( client.baseDoc ),
		canonicalJson( client.doc )
	);
} );

test( 'receive-only catch-up rebases pending work into the optimistic doc', () => {
	const server = createServer( baseDoc() );
	const remote = makeActorClient( 'remote' );
	const local = makeActorClient( 'local' );

	// Local authors against the base; remote's earlier insert lands first.
	local.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 11, 0, '!' ),
	} );
	remote.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'R: ' ),
	} );
	flushClient( server, remote.client );

	// Catch up WITHOUT flushing: the pending insert must shift right.
	catchUp( server, local.client );
	assert.equal(
		getBlock( local.client.doc, 'p1' ).fields.content.text,
		'R: Hello world!',
		'optimistic doc must hold the rebased pending intent'
	);
	// Acked state has only the remote edit.
	assert.equal(
		getBlock( local.client.baseDoc, 'p1' ).fields.content.text,
		'R: Hello world'
	);
	// The unsent edit itself was rewritten in place.
	assert.deepEqual(
		local.client.outbox[ 0 ].payload.ops,
		textOps( 14, 0, '!' )
	);

	const report = flushClient( server, local.client );
	assertReportExact( report );
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'R: Hello world!'
	);
	assert.equal(
		canonicalJson( local.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'REGRESSION: pipelined offline edits with an interleaved remote edit are placed where their author put them', () => {
	// bob types "AA" at 0, then "B" right after it (on his own document).
	// alice's concurrent "z" at 1 is accepted first. Moving bob's second
	// edit around alice's row as if it had been made on the first document
	// would silently interleave the text ("AAHBzello…"). alice's row is
	// moved past bob's first edit before his second edit meets it, so the
	// "B" stays right after the "AA" and nothing goes to review.
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'AA' ),
	} );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 2, 0, 'B' ),
	} );
	assert.equal(
		getBlock( bob.client.doc, 'p1' ).fields.content.text,
		'AABHello world'
	);

	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 1, 0, 'z' ),
	} );
	flushClient( server, alice.client );

	const report = flushClient( server, bob.client );
	assertReportExact( report );
	assert.deepEqual(
		report.map( ( row ) => row.actual ),
		[ { status: 'applied' }, { status: 'applied' } ]
	);

	const text = getBlock( headDoc( server ), 'p1' ).fields.content.text;
	assert.equal( text, 'AABHzello world', 'no silently misplaced insert' );
	assert.equal( server.proposals.length, 0 );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'the same pipelined edits merge the same way when they were sent before the remote edit arrived', () => {
	// As above, but bob's tab sends the two edits with the old position,
	// so the server is the one that places them.
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'AA' ),
	} );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 2, 0, 'B' ),
	} );
	const batch = takeToSend( bob.client );
	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 1, 0, 'z' ),
	} );
	flushClient( server, alice.client );

	// alice's row arrives first: the forecast is made from it.
	catchUp( server, bob.client );
	assert.equal( textOf( bob.client.doc, 'p1' ), 'AABHzello world' );
	const predicted = batch.map( ( intent ) =>
		predictedDisposition( bob.client, intent.intentId )
	);
	const actual = serverIngestBatch( server, batch );
	assert.deepEqual( predicted, actual );
	assert.deepEqual( actual, [
		{ status: 'applied' },
		{ status: 'applied' },
	] );
	takeAnswers( server, bob.client );
	assert.equal( textOf( headDoc( server ), 'p1' ), 'AABHzello world' );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'pipelined offline edits with NO remote interference apply as authored', () => {
	const server = createServer( baseDoc() );
	const bob = makeActorClient( 'bob' );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'AA' ),
	} );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 2, 0, 'B' ),
	} );
	const report = flushClient( server, bob.client );
	assertReportExact( report );
	assert.deepEqual(
		report.map( ( row ) => row.actual ),
		[ { status: 'applied' }, { status: 'applied' } ]
	);
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'AABHello world'
	);
} );

test( 'an edit the tab set aside takes later typing in the same field with it: the tab marks it and the server stores it', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );
	// bob types "X" inside "world". alice deletes "world", accepted first.
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 8, 0, 'X' ),
	} );
	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 6, 5, '' ),
	} );
	flushClient( server, alice.client );

	// alice's row reaches bob before he has sent the "X". The server will
	// never see that clash, so bob's tab sets the edit aside itself.
	catchUp( server, bob.client );
	assert.deepEqual( bob.client.outbox[ 0 ].setAside, {
		reason: 'position-in-deleted-range',
		atSeq: 0,
	} );
	assert.deepEqual( predictedDisposition( bob.client, 'bob#0' ), {
		status: 'escalated',
		reason: 'position-in-deleted-range',
	} );
	assert.equal( textOf( bob.client.doc, 'p1' ), 'Hello ' );

	// bob's editor still shows "Hello woXrld": "Y" is typed right after
	// the "X", on the document the editor shows. It sits inside the text
	// alice deleted too, so it is set aside for the same reason.
	const [ marked ] = authorShown( bob.client, [
		bob.make(
			IntentTypes.EDIT_TEXT,
			{ syncId: 'p1', ops: textOps( 9, 0, 'Y' ) },
			{ baseSeq: 0 }
		),
	] );
	assert.deepEqual( marked.setAside, {
		reason: 'position-in-deleted-range',
		atSeq: 0,
	} );
	assert.deepEqual( predictedDisposition( bob.client, 'bob#1' ), {
		status: 'escalated',
		reason: 'position-in-deleted-range',
	} );
	assert.equal( textOf( bob.client.doc, 'p1' ), 'Hello ' );

	const report = flushClient( server, bob.client );
	assertReportExact( report );
	assert.deepEqual(
		report.map( ( row ) => row.actual ),
		[
			{ status: 'escalated', reason: 'position-in-deleted-range' },
			{ status: 'escalated', reason: 'position-in-deleted-range' },
		]
	);
	assert.deepEqual(
		server.proposals.map( ( proposal ) => [
			proposal.intent.intentId,
			proposal.atSeq,
		] ),
		[
			[ 'bob#0', 0 ],
			[ 'bob#1', 0 ],
		]
	);
	assert.equal( textOf( headDoc( server ), 'p1' ), 'Hello ' );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'an intent authored AFTER observing the conflicting entry is clean (baseSeq scoping)', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	// bob's offline delete will conflict with alice's overlapping replace.
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 8, '' ),
	} );
	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 4, 4, 'XXXX' ),
	} );
	flushClient( server, alice.client );

	// bob observes the conflict (catch-up settles his delete, and his
	// editor shows the result), then keeps editing the same block: the
	// new intent is authored on a document WITHOUT the dropped delete, so
	// it must apply cleanly.
	catchUp( server, bob.client );
	setShown( bob.client, bob.client.cursor );
	assert.deepEqual( predictedDisposition( bob.client, 'bob#0' ), {
		status: 'escalated',
		reason: 'concurrent-replace-overlap',
	} );
	assert.equal(
		getBlock( bob.client.doc, 'p1' ).fields.content.text,
		'HellXXXXrld'
	);
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, '>' ),
	} );

	const report = flushClient( server, bob.client );
	assertReportExact( report );
	assert.deepEqual( report[ 1 ].actual, { status: 'applied' } );
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'>HellXXXXrld'
	);
} );

test( 'escalated pending work leaves the optimistic doc but still reaches the proposal lane', () => {
	const server = createServer( baseDoc() );
	const agentClient = makeActorClient( 'agent' );
	const bob = makeActorClient( 'bob' );

	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p2',
		ops: textOps( 6, 0, '?' ),
	} );
	agentClient.author( IntentTypes.REPLACE_ATTR_CONTENT, {
		syncId: 'p2',
		newText: 'Rewritten.',
		observedVersion: 0,
	} );
	flushClient( server, agentClient.client );

	catchUp( server, bob.client );
	// The optimistic doc adopts the rewrite and drops the parked insert.
	assert.equal(
		getBlock( bob.client.doc, 'p2' ).fields.content.text,
		'Rewritten.'
	);
	const report = flushClient( server, bob.client );
	assertReportExact( report );
	assert.deepEqual( report[ 0 ].actual, {
		status: 'escalated',
		reason: 'content-replaced',
	} );
	assert.equal( server.proposals.length, 1 );
	assert.equal( server.proposals[ 0 ].actorId, 'bob' );
	assert.equal( server.proposals[ 0 ].intent.intentId, 'bob#0' );
} );

test( 'txn unit prediction is atomic: one conflicted member parks the pair', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	alice.author( IntentTypes.SET_ATTR, {
		syncId: 'p1',
		key: 'align',
		value: 'wide',
		observedVersion: 0,
	} );
	flushClient( server, alice.client );

	bob.author(
		IntentTypes.EDIT_TEXT,
		{ syncId: 'p3', ops: textOps( 0, 0, 'safe ' ) },
		{ txnId: 't1' }
	);
	bob.author(
		IntentTypes.SET_ATTR,
		{ syncId: 'p1', key: 'align', value: 'full', observedVersion: 0 },
		{ txnId: 't1' }
	);

	catchUp( server, bob.client );
	// Prediction knows the whole unit parks; the optimistic doc holds
	// NEITHER member.
	assert.equal(
		predictedDisposition( bob.client, 'bob#0' ).status,
		'escalated'
	);
	assert.equal(
		predictedDisposition( bob.client, 'bob#1' ).status,
		'escalated'
	);
	assert.equal(
		getBlock( bob.client.doc, 'p3' ).fields.content.text,
		'Tail'
	);

	const report = flushClient( server, bob.client );
	assertReportExact( report );
	assert.equal(
		getBlock( headDoc( server ), 'p3' ).fields.content.text,
		'Tail'
	);
	assert.equal( server.proposals.length, 2 );
} );

test( 'prediction covers rebase voids exactly', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	// bob deletes "lo wo" and removes p3, and sends both.
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 3, 5, '' ),
	} );
	bob.author( IntentTypes.REMOVE_BLOCK, { syncId: 'p3' } );
	const batch = takeToSend( bob.client );

	// alice deleted everything bob's delete covers, and removed the same
	// block. Her rows are accepted first.
	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 11, '' ),
	} );
	alice.author( IntentTypes.REMOVE_BLOCK, { syncId: 'p3' } );
	flushClient( server, alice.client );

	// Her rows reach bob before his answer does: nothing is left for
	// either of his edits to do, and his tab knows.
	catchUp( server, bob.client );
	const predicted = batch.map( ( intent ) =>
		predictedDisposition( bob.client, intent.intentId )
	);
	assert.deepEqual( predicted, [
		{ status: 'voided', reason: 'already-deleted' },
		{ status: 'voided', reason: 'already-removed' },
	] );
	assert.deepEqual( serverIngestBatch( server, batch ), predicted );
	takeAnswers( server, bob.client );
	assert.equal( bob.client.outbox.length, 0 );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'an unsent edit with nothing left to do is dropped by the tab, with the reason, and is never sent', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 11, '' ),
	} );
	alice.author( IntentTypes.REMOVE_BLOCK, { syncId: 'p3' } );
	flushClient( server, alice.client );

	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 3, 5, '' ),
	} );
	bob.author( IntentTypes.REMOVE_BLOCK, { syncId: 'p3' } );

	// alice's rows arrive before bob sends anything.
	const report = flushClient( server, bob.client );
	assert.deepEqual( report, [] );
	assert.deepEqual(
		bob.client.dropped.map( ( { intent, reason } ) => [
			intent.intentId,
			reason,
		] ),
		[
			[ 'bob#0', 'already-deleted' ],
			[ 'bob#1', 'already-removed' ],
		]
	);
	assert.equal( bob.client.outbox.length, 0 );
	assert.equal( server.dispositions.has( 'bob#0' ), false );
	assert.equal( server.dispositions.has( 'bob#1' ), false );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'many receive-only catch-ups between authoring steps stay exact', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	for ( let i = 0; i < 5; i++ ) {
		alice.author( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, `a${ i } ` ),
		} );
		flushClient( server, alice.client );
		bob.author( IntentTypes.EDIT_TEXT, {
			syncId: 'p3',
			ops: textOps(
				getBlock( bob.client.doc, 'p3' ).fields.content.text.length,
				0,
				` b${ i }`
			),
		} );
		catchUp( server, bob.client );
	}
	const report = flushClient( server, bob.client );
	assertReportExact( report );
	assert.equal(
		getBlock( headDoc( server ), 'p3' ).fields.content.text,
		'Tail b0 b1 b2 b3 b4'
	);
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'a4 a3 a2 a1 a0 Hello world'
	);
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'redelivering a flushed batch is idempotent, including proposals', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	alice.author( IntentTypes.REPLACE_ATTR_CONTENT, {
		syncId: 'p1',
		newText: 'Rewritten.',
		observedVersion: 0,
	} );
	flushClient( server, alice.client );

	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'x' ),
	} );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p3',
		ops: textOps( 0, 0, 'y' ),
	} );
	// Keep every request as the server received it.
	server.recorder = [];
	const report = flushClient( server, bob.client );
	const batch = server.recorder.at( -1 );
	assert.equal( batch.length, 2 );

	const logLength = server.log.length;
	const proposalCount = server.proposals.length;
	assert.equal( proposalCount, 1 );
	const redelivered = serverIngestBatch( server, batch );
	assert.equal( server.log.length, logLength );
	assert.equal( server.proposals.length, proposalCount );
	assert.deepEqual(
		redelivered,
		report.map( ( row ) => row.actual )
	);
} );

test( 'trimClientLog bounds the replica: history the tab no longer needs drops, predictions stay exact', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	// Bob accumulates a long observed log with nothing unanswered, and
	// his editor shows every row: everything below the cursor is
	// trimmable.
	for ( let i = 0; i < 20; i++ ) {
		alice.author( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, 'a' ),
		} );
		flushClient( server, alice.client );
		catchUp( server, bob.client );
		setShown( bob.client, bob.client.cursor );
	}
	trimClientLog( bob.client );
	assert.equal( bob.client.log.length, 0 );
	assert.equal( bob.client.firstSeq, bob.client.cursor );

	// A sent group pins the floor at its position: the rows the forecast
	// still needs survive the trim, and prediction parity holds through
	// it.
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p3',
		ops: textOps( 0, 0, 'z' ),
	} );
	const batch = takeToSend( bob.client );
	for ( let i = 0; i < 3; i++ ) {
		alice.author( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, 'b' ),
		} );
		flushClient( server, alice.client );
		catchUp( server, bob.client );
		setShown( bob.client, bob.client.cursor );
	}
	assert.equal( bob.client.firstSeq, batch[ 0 ].baseSeq );
	assert.equal( bob.client.log.length, 3 );
	const predicted = batch.map( ( intent ) =>
		predictedDisposition( bob.client, intent.intentId )
	);
	assert.deepEqual( serverIngestBatch( server, batch ), predicted );
	takeAnswers( server, bob.client );
	setShown( bob.client, bob.client.cursor );
	trimClientLog( bob.client );
	assert.equal( bob.client.log.length, 0 );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'trimClientLog keeps the rows an editor that is behind has not shown', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );
	for ( let i = 0; i < 5; i++ ) {
		alice.author( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, 'a' ),
		} );
		flushClient( server, alice.client );
		catchUp( server, bob.client );
	}
	// The editor still shows the first document: an edit made there is
	// adjusted around all five rows, so all five are kept.
	assert.equal( bob.client.shownSeq, 0 );
	assert.equal( bob.client.firstSeq, 0 );
	assert.equal( bob.client.log.length, 5 );
	assert.equal( bob.client.unshown.length, 5 );

	// The editor shows the document after three rows.
	setShown( bob.client, 3 );
	trimClientLog( bob.client );
	assert.equal( bob.client.firstSeq, 3 );
	assert.equal( bob.client.log.length, 2 );
	assert.equal( bob.client.unshown.length, 2 );

	// The editor is caught up.
	setShown( bob.client, bob.client.cursor );
	trimClientLog( bob.client );
	assert.equal( bob.client.firstSeq, 5 );
	assert.equal( bob.client.log.length, 0 );
	assert.equal( bob.client.unshown.length, 0 );
} );

test( 'retainFrom keeps history an owner may still need', () => {
	// An owner can ask for more history than the tab itself needs: the
	// sent group and the editor are both caught up here, and the rows
	// from `retainFrom` on are still kept.
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );
	bob.client.retainFrom = bob.client.cursor; // Bob's owner needs seq 0.

	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'REMOTE ' ),
	} );
	flushClient( server, alice.client );
	catchUp( server, bob.client );
	setShown( bob.client, bob.client.cursor );
	trimClientLog( bob.client );
	assert.equal( bob.client.outbox.length, 0 );
	assert.equal( bob.client.firstSeq, 0, 'history is retained for seq 0' );
	assert.equal( bob.client.log.length, 1 );

	// Without it the row is dropped.
	bob.client.retainFrom = null;
	trimClientLog( bob.client );
	assert.equal( bob.client.firstSeq, 1 );
	assert.equal( bob.client.log.length, 0 );
} );

test( 'an edit made on the document a behind editor shows is adjusted around the rows it has not shown', () => {
	// The editor captures an edit against the document it last showed.
	// The tab has received a row since then, so the edit's offset counts
	// the ORIGINAL text.
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );

	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'REMOTE ' ),
	} );
	flushClient( server, alice.client );
	catchUp( server, bob.client );
	assert.equal( bob.client.shownSeq, 0 );

	const [ queued ] = authorShown( bob.client, [
		bob.make(
			IntentTypes.EDIT_TEXT,
			{ syncId: 'p1', ops: textOps( 'Hello world'.length, 0, '!' ) },
			{ baseSeq: 0, intentId: 'bob#observed' }
		),
	] );

	// It joins the list as it holds on the newest document, the same
	// result the server reaches from the edit as it was made.
	assert.deepEqual( queued.payload.ops, textOps( 18, 0, '!' ) );
	assert.equal( queued.baseSeq, 1 );
	assert.equal(
		getBlock( bob.client.doc, 'p1' ).fields.content.text,
		'REMOTE Hello world!'
	);
	const report = flushClient( server, bob.client );
	assertReportExact( report );
	assert.deepEqual( report[ 0 ].actual, { status: 'applied' } );
	assert.equal(
		getBlock( headDoc( server ), 'p1' ).fields.content.text,
		'REMOTE Hello world!'
	);
} );

test( 'a replica bootstrapped from a checkpoint (firstSeq > 0) plans identically to a genesis replica', () => {
	// Build history on a genesis server.
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	for ( let i = 0; i < 5; i++ ) {
		alice.author( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 0, 'a' ),
		} );
	}
	flushClient( server, alice.client );

	// A late replica bootstraps from the head as a checkpoint.
	const checkpointDoc = serverDocAt( server, server.log.length );
	const late = createClient( 'late', checkpointDoc, server.log.length );
	assert.equal( late.cursor, 5 );

	// It authors against the checkpoint ("L" at the end), sends, and
	// forecasts the server's decision over a later entry.
	const pending = createIntent(
		IntentTypes.EDIT_TEXT,
		{ syncId: 'p1', ops: textOps( 16, 0, 'L' ) },
		{ actorId: 'late', baseSeq: late.cursor, intentId: 'late#0' }
	);
	authorIntent( late, pending );
	const batch = takeToSend( late );
	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 1, 0, 'c' ),
	} );
	flushClient( server, alice.client );
	clientReceive( late, server.log.slice( 5 ), 5 );
	assert.equal( late.firstSeq, 5 );
	assert.equal( textOf( late.doc, 'p1' ), 'acaaaaHello worldL' );
	const predicted = predictedDisposition( late, 'late#0' );
	const [ actual ] = serverIngestBatch( server, batch );
	assert.deepEqual( predicted, actual );
	assert.deepEqual( server.log.at( -1 ).payload.ops, textOps( 17, 0, 'L' ) );
	takeAnswers( server, late );
	assert.equal(
		canonicalJson( late.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'a tab sends one group at a time and waits for its answer', () => {
	const server = createServer( baseDoc() );
	const bob = makeActorClient( 'bob' );
	for ( const [ offset, letter ] of [ ...'abc' ].entries() ) {
		bob.author( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( offset, 0, letter ),
		} );
	}
	assert.deepEqual( takeToSend( bob.client, 0 ), [] );

	// The first letter goes out alone.
	const first = takeToSend( bob.client, 1 );
	assert.deepEqual(
		first.map( ( intent ) => intent.intentId ),
		[ 'bob#0' ]
	);
	assert.deepEqual( [ ...bob.client.sent.pending ], [ 'bob#0' ] );
	// Nothing more is handed over while it has no answer.
	assert.deepEqual( takeToSend( bob.client ), [] );
	// All three stay in the list of what the server has not answered,
	// and the person still sees them.
	assert.equal( bob.client.outbox.length, 3 );
	assert.equal( textOf( bob.client.doc, 'p1' ), 'abcHello world' );

	serverIngestBatch( server, first );
	takeAnswers( server, bob.client );
	assert.equal( bob.client.sent, null );
	assert.equal( bob.client.outbox.length, 2 );

	// The rest goes out as the next group, stamped with the position
	// after the tab's own row. The payloads are as they were made.
	const second = takeToSend( bob.client );
	assert.deepEqual(
		second.map( ( intent ) => [ intent.baseSeq, intent.payload.ops ] ),
		[
			[ 1, textOps( 1, 0, 'b' ) ],
			[ 1, textOps( 2, 0, 'c' ) ],
		]
	);
	assert.deepEqual( serverIngestBatch( server, second ), [
		{ status: 'applied' },
		{ status: 'applied' },
	] );
	takeAnswers( server, bob.client );
	assert.equal( bob.client.outbox.length, 0 );
	assert.equal( textOf( headDoc( server ), 'p1' ), 'abcHello world' );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'a group whose answer was lost is sent again unchanged by the next flush', () => {
	const server = createServer( baseDoc() );
	const bob = makeActorClient( 'bob' );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'a' ),
	} );
	const sent = takeToSend( bob.client );
	// The request reached the server, and the answer never came back.
	serverIngestBatch( server, sent );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 1, 0, 'b' ),
	} );

	server.recorder = [];
	const report = flushClient( server, bob.client );
	// First the same group again, then the edit typed since.
	assert.equal( server.recorder[ 0 ][ 0 ], sent[ 0 ] );
	assert.deepEqual(
		report.map( ( row ) => [ row.intentId, row.actual ] ),
		[ [ 'bob#1', { status: 'applied' } ] ]
	);
	assert.equal( server.log.length, 2 );
	assert.equal( textOf( headDoc( server ), 'p1' ), 'abHello world' );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'withdrawIntent takes an unanswered edit back, sent or not', () => {
	const bob = makeActorClient( 'bob' );
	const first = bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'a' ),
	} );
	const second = bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p3',
		ops: textOps( 0, 0, 'b' ),
	} );
	assert.equal( withdrawIntent( bob.client, second.intentId ), true );
	assert.equal( withdrawIntent( bob.client, second.intentId ), false );
	assert.equal( textOf( bob.client.doc, 'p3' ), 'Tail' );
	assert.equal( predictedDisposition( bob.client, second.intentId ), null );
	assert.deepEqual(
		bob.client.outbox.map( ( intent ) => intent.intentId ),
		[ first.intentId ]
	);

	// A sent edit: the group has nothing left to wait for.
	takeToSend( bob.client );
	assert.equal( withdrawIntent( bob.client, first.intentId ), true );
	assert.equal( bob.client.sent, null );
	assert.equal( bob.client.outbox.length, 0 );
	assert.equal( textOf( bob.client.doc, 'p1' ), 'Hello world' );
} );

test( 'an edit that did not come from the editor waits in the list of what the editor has not shown', () => {
	const bob = makeActorClient( 'bob' );
	const typed = bob.make( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'a' ),
	} );
	authorIntent( bob.client, typed );
	assert.deepEqual( bob.client.unshown, [] );

	// A review decision or an undo: made by other code, on the document
	// the person should see.
	const decided = bob.make( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 1, 0, 'b' ),
	} );
	const disposition = authorIntent( bob.client, decided, false );
	assert.deepEqual( disposition, { status: 'applied' } );
	assert.equal( textOf( bob.client.doc, 'p1' ), 'abHello world' );
	assert.deepEqual( bob.client.unshown, [ { seq: null, intent: decided } ] );

	// Once the editor shows the document, nothing is left to show.
	setShown( bob.client, bob.client.cursor );
	assert.deepEqual( bob.client.unshown, [] );

	// Taking the edit back takes it off that list too.
	const undone = bob.make( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 2, 0, 'c' ),
	} );
	authorIntent( bob.client, undone, false );
	withdrawIntent( bob.client, undone.intentId );
	assert.deepEqual( bob.client.unshown, [] );
} );

test( 'clientSettle: when the server keeps a sent edit out, unsent typing on top of it goes to review', () => {
	const bob = makeActorClient( 'bob' );
	const first = bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'a' ),
	} );
	takeToSend( bob.client );
	// Typed while the answer is on its way: one on top of the sent
	// letter, one in another block.
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 1, 0, 'b' ),
	} );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p3',
		ops: textOps( 0, 0, 'c' ),
	} );
	assert.deepEqual( predictedDisposition( bob.client, first.intentId ), {
		status: 'applied',
	} );

	// The forecast had the letter in the document. The server refused it.
	assert.equal(
		clientSettle( bob.client, first.intentId, {
			status: 'voided',
			reason: 'invalid-payload',
		} ),
		true
	);
	assert.equal(
		clientSettle( bob.client, 'unknown', { status: 'applied' } ),
		false
	);
	assert.equal( bob.client.sent, null );
	assert.deepEqual(
		bob.client.outbox.map( ( intent ) => [
			intent.intentId,
			intent.setAside ?? null,
		] ),
		[
			[ 'bob#1', { reason: 'dependent-on-escalated', atSeq: 0 } ],
			[ 'bob#2', null ],
		]
	);
	assert.equal( textOf( bob.client.doc, 'p1' ), 'Hello world' );
	assert.equal( textOf( bob.client.doc, 'p3' ), 'cTail' );
} );

test( 'a sent edit the server did not store leaves the document when a later row arrives', () => {
	const server = createServer( baseDoc() );
	const bob = makeActorClient( 'bob' );
	const carol = makeActorClient( 'carol' );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'a' ),
	} );
	const second = bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p3',
		ops: textOps( 0, 0, 'b' ),
	} );
	const [ stored ] = takeToSend( bob.client );
	// The server stores a group's rows together. Here it stored the
	// first edit only, and then a row by carol.
	serverIngestBatch( server, [ stored ] );
	carol.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p3',
		ops: textOps( 4, 0, '!' ),
	} );
	flushClient( server, carol.client );

	// bob's own row arrives, then carol's. His second edit has no row
	// between them, so it is not in the document.
	catchUp( server, bob.client );
	assert.deepEqual( predictedDisposition( bob.client, second.intentId ), {
		status: 'voided',
		reason: 'not-stored',
	} );
	assert.equal( textOf( bob.client.doc, 'p1' ), 'aHello world' );
	assert.equal( textOf( bob.client.doc, 'p3' ), 'Tail!' );
	assert.equal(
		canonicalJson( bob.client.doc ),
		canonicalJson( headDoc( server ) )
	);
} );

test( 'clientReceive refuses rows that do not start at the cursor', () => {
	const bob = makeActorClient( 'bob' );
	assert.throws(
		() => clientReceive( bob.client, [], 3 ),
		/entries start at 3, cursor is 0/
	);
} );

test( 'replanClient builds the document again after an owner changed the list by hand', () => {
	const bob = makeActorClient( 'bob' );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'a' ),
	} );
	const kept = bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p3',
		ops: textOps( 0, 0, 'b' ),
	} );
	bob.client.outbox.splice( 0, 1 );
	replanClient( bob.client );
	assert.equal( textOf( bob.client.doc, 'p1' ), 'Hello world' );
	assert.equal( textOf( bob.client.doc, 'p3' ), 'bTail' );
	assert.deepEqual(
		[ ...bob.client.predictions ],
		[ [ kept.intentId, { status: 'applied' } ] ]
	);
} );

test( 'authorAt: an edit worked out on an older stored document is moved past everything since', () => {
	// The reverse of an edit, for undo, is worked out on the document
	// just after that edit was stored.
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );
	alice.client.retainFrom = 0;

	// alice types "!" at the end: row 0.
	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 11, 0, '!' ),
	} );
	flushClient( server, alice.client );
	// bob types "Oh. " at the start: row 1.
	catchUp( server, bob.client );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 0, 'Oh. ' ),
	} );
	flushClient( server, bob.client );
	catchUp( server, alice.client );
	setShown( alice.client, alice.client.cursor );
	// alice types "?" after her "!", and has not sent it.
	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 16, 0, '?' ),
	} );
	assert.equal( textOf( alice.client.doc, 'p1' ), 'Oh. Hello world!?' );

	// She undoes the "!": its reverse, on the document after row 0.
	const [ queued ] = authorAt(
		alice.client,
		[
			alice.make(
				IntentTypes.EDIT_TEXT,
				{
					syncId: 'p1',
					ops: reverse( textOps( 11, 0, '!' ), 'Hello world' ),
				},
				{ baseSeq: 1, intentId: 'alice#undo' }
			),
		],
		1
	);
	// It went around bob's row and around her own unsent "?".
	assert.deepEqual( queued.payload.ops, textOps( 15, 1, '' ) );
	assert.equal( queued.baseSeq, 2 );
	assert.equal( queued.setAside, undefined );
	assert.equal( textOf( alice.client.doc, 'p1' ), 'Oh. Hello world?' );
	// The editor has not shown it yet.
	assert.deepEqual( alice.client.unshown, [ { seq: null, intent: queued } ] );

	const report = flushClient( server, alice.client );
	assertReportExact( report );
	assert.deepEqual(
		report.map( ( row ) => row.actual ),
		[ { status: 'applied' }, { status: 'applied' } ]
	);
	assert.equal( textOf( headDoc( server ), 'p1' ), 'Oh. Hello world?' );
} );

test( 'authorAt: an edit that clashes with a later row by someone else is set aside by the tab', () => {
	const server = createServer( baseDoc() );
	const alice = makeActorClient( 'alice' );
	const bob = makeActorClient( 'bob' );
	alice.client.retainFrom = 0;

	// alice deletes "world": row 0. bob then makes "Hello " into "Bye":
	// row 1.
	alice.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 6, 5, '' ),
	} );
	flushClient( server, alice.client );
	catchUp( server, bob.client );
	bob.author( IntentTypes.EDIT_TEXT, {
		syncId: 'p1',
		ops: textOps( 0, 6, 'Bye' ),
	} );
	flushClient( server, bob.client );
	catchUp( server, alice.client );
	setShown( alice.client, alice.client.cursor );
	assert.equal( textOf( alice.client.doc, 'p1' ), 'Bye' );

	// An edit worked out on "Hello " (the document after row 0): "X"
	// inside "Hello", which bob has rewritten since.
	const [ marked ] = authorAt(
		alice.client,
		[
			alice.make(
				IntentTypes.EDIT_TEXT,
				{ syncId: 'p1', ops: textOps( 3, 0, 'X' ) },
				{ baseSeq: 1, intentId: 'alice#old' }
			),
		],
		1
	);
	assert.deepEqual( marked.setAside, {
		reason: 'position-in-deleted-range',
		atSeq: 1,
	} );
	assert.equal( textOf( alice.client.doc, 'p1' ), 'Bye' );

	const report = flushClient( server, alice.client );
	assertReportExact( report );
	assert.deepEqual( report[ 0 ].actual, {
		status: 'escalated',
		reason: 'position-in-deleted-range',
	} );
	assert.equal( server.proposals.length, 1 );
	assert.equal( textOf( headDoc( server ), 'p1' ), 'Bye' );
} );
