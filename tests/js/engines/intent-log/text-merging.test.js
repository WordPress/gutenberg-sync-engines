/**
 * What happens when two people change the same text at the same time.
 *
 * Each row of the table below is run three ways, and all three must agree:
 *
 * - on the server alone: both edits were made on the same document, and
 *   Bob's is accepted first;
 * - through two tabs, where Alice's tab sends her edit before Bob's row
 *   reaches it, so the server decides and her tab forecasts the decision;
 * - through two tabs, where Bob's row reaches Alice's tab before it sends,
 *   so her tab decides: it adjusts the edit, sets it aside with a mark, or
 *   drops it.
 *
 * | Alice                  | Bob                                 | Alice's edit                        |
 * | ---------------------- | ----------------------------------- | ----------------------------------- |
 * | Types at one end       | Types at the other end              | Merge                               |
 * | Types at the same spot | Types at the same spot              | Merge, in server order              |
 * | Types inside a range   | Deletes that range                  | Review, position-in-deleted-range   |
 * | Deletes a range        | Deletes an overlapping range        | Merge                               |
 * | Rewrites a word        | Deletes a range that holds it       | Review, concurrent-replace-overlap  |
 * | Rewrites a word        | Rewrites the same word, or a range  | Review, concurrent-replace-overlap  |
 * |                        | that holds it                       |                                     |
 * | Types inside a range   | Rewrites that range                 | Review, position-in-deleted-range   |
 */

import assert from 'node:assert/strict';

import {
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
	authorIntent,
	authorShown,
	catchUp,
	clientReceive,
	createClient,
	flushClient,
	predictedDisposition,
	setShown,
	takeAnswers,
	takeToSend,
} from '../../../../src/engines/intent-log/client.js';
import { textOps } from './simulator.js';

// "quick" is at 4..9, "brown" at 10..15, "fox" at 16..19.
const START = 'The quick brown fox';

// One quote block: the text under test, and a second field beside it.
const docWith = ( text ) =>
	createDocument( [
		{
			syncId: 'q1',
			blockType: 'core/quote',
			fields: {
				content: { text },
				citation: { text: 'Anon' },
			},
		},
	] );

const contentOf = ( doc ) => getBlock( doc, 'q1' ).fields.content.text;
const citationOf = ( doc ) => getBlock( doc, 'q1' ).fields.citation.text;
const headDoc = ( server ) => serverDocAt( server, server.log.length );

// A text edit of the block, made by `actorId`.
const edit = ( actorId, ops, { field = 'content', ...envelope } = {} ) =>
	createIntent(
		IntentTypes.EDIT_TEXT,
		{ syncId: 'q1', field, ops },
		{ actorId, baseSeq: 0, ...envelope }
	);

// A tab, and a way to type in it.
function makeTab( actorId, text = START ) {
	const client = createClient( actorId, docWith( text ) );
	// An edit at the tab's position, not queued yet.
	const make = ( ops, options = {} ) =>
		edit( actorId, ops, {
			baseSeq: client.cursor,
			intentId: `${ actorId }#${ client.nextIntent++ }`,
			...options,
		} );
	// An edit typed in the editor, on the document the person sees.
	const type = ( ops, options ) => {
		const intent = make( ops, options );
		authorIntent( client, intent );
		return intent;
	};
	return { client, make, type };
}

/**
 * The server alone: both edits made on the same document, Bob's first.
 *
 * @param {Array} aliceOps Alice's steps.
 * @param {Array} bobOps   Bob's steps.
 * @return {Object} Alice's outcome, the text, and the review items.
 */
function runOnServer( aliceOps, bobOps ) {
	const server = createServer( docWith( START ) );
	const [ bobs ] = serverIngestBatch( server, [
		edit( 'bob', bobOps, { intentId: 'bob#0' } ),
	] );
	assert.deepEqual( bobs, { status: 'applied' } );
	const [ outcome ] = serverIngestBatch( server, [
		edit( 'alice', aliceOps, { intentId: 'alice#0' } ),
	] );
	return {
		outcome,
		texts: [ contentOf( headDoc( server ) ) ],
		proposals: server.proposals,
	};
}

/**
 * Two tabs. Bob's edit is accepted first.
 *
 * @param {Array}   aliceOps   Alice's steps.
 * @param {Array}   bobOps     Bob's steps.
 * @param {boolean} sendsFirst Whether Alice's tab sends her edit before
 *                             Bob's row reaches it.
 * @return {Object} Alice's outcome, the text on the server and in both
 *                  tabs, and the review items.
 */
function runInTabs( aliceOps, bobOps, sendsFirst ) {
	const server = createServer( docWith( START ) );
	const alice = makeTab( 'alice' );
	const bob = makeTab( 'bob' );
	alice.type( aliceOps );
	bob.type( bobOps );

	let outcome;
	if ( sendsFirst ) {
		const batch = takeToSend( alice.client );
		flushClient( server, bob.client );
		// Bob's row arrives before the answer: the tab forecasts it.
		catchUp( server, alice.client );
		const predicted = predictedDisposition( alice.client, 'alice#0' );
		[ outcome ] = serverIngestBatch( server, batch );
		assert.deepEqual( predicted, outcome, 'the forecast was wrong' );
		takeAnswers( server, alice.client );
	} else {
		flushClient( server, bob.client );
		const report = flushClient( server, alice.client );
		if ( report.length === 0 ) {
			// Nothing was left of the edit, so the tab never sent it.
			const [ dropped ] = alice.client.dropped;
			assert.equal( dropped.intent.intentId, 'alice#0' );
			outcome = { status: 'voided', reason: dropped.reason };
		} else {
			assert.deepEqual( report[ 0 ].predicted, report[ 0 ].actual );
			outcome = report[ 0 ].actual;
		}
	}
	catchUp( server, bob.client );
	assert.equal( alice.client.outbox.length, 0 );
	assert.equal( alice.client.sent, null );
	return {
		outcome,
		texts: [
			contentOf( headDoc( server ) ),
			contentOf( alice.client.doc ),
			contentOf( bob.client.doc ),
		],
		proposals: server.proposals,
	};
}

/**
 * Runs one row of the table every way and checks the outcome and the text.
 *
 * @param {Object}      row          The row.
 * @param {Array}       row.alice    Alice's steps.
 * @param {Array}       row.bob      Bob's steps.
 * @param {string}      row.text     The text everyone ends with.
 * @param {string|null} [row.review] Why Alice's edit goes to review, or
 *                                   null when it merges.
 * @param {string|null} [row.gone]   Why nothing was left of Alice's edit,
 *                                   or null.
 */
function assertRow( { alice, bob, text, review = null, gone = null } ) {
	let expected = { status: 'applied' };
	if ( review ) {
		expected = { status: 'escalated', reason: review };
	} else if ( gone ) {
		expected = { status: 'voided', reason: gone };
	}
	const runs = {
		'server alone': runOnServer( alice, bob ),
		'two tabs, the server decides': runInTabs( alice, bob, true ),
		'two tabs, the tab decides': runInTabs( alice, bob, false ),
	};
	for ( const [ name, run ] of Object.entries( runs ) ) {
		assert.deepEqual( run.outcome, expected, name );
		for ( const final of run.texts ) {
			assert.equal( final, text, name );
		}
		if ( ! review ) {
			assert.equal( run.proposals.length, 0, name );
			continue;
		}
		// The edit waits for a person, with its author and the row it
		// clashed with.
		assert.equal( run.proposals.length, 1, name );
		const [ proposal ] = run.proposals;
		assert.equal( proposal.intent.intentId, 'alice#0', name );
		assert.equal( proposal.actorId, 'alice', name );
		assert.equal( proposal.reason, review, name );
		assert.equal( proposal.atSeq, 0, name );
		assert.deepEqual( proposal.intent.payload.ops, alice, name );
	}
}

describe( 'two people change one text at the same time', () => {
	test( 'Alice types at one end, Bob types at the other end: merge', () => {
		assertRow( {
			alice: textOps( 19, 0, ' jumps' ),
			bob: textOps( 0, 0, 'Look: ' ),
			text: 'Look: The quick brown fox jumps',
		} );
		// The same with the ends swapped.
		assertRow( {
			alice: textOps( 0, 0, 'Look: ' ),
			bob: textOps( 19, 0, ' jumps' ),
			text: 'Look: The quick brown fox jumps',
		} );
	} );

	test( 'Alice and Bob type at the same spot: merge, in server order', () => {
		// Bob's text was accepted first, so it stays in front.
		assertRow( {
			alice: textOps( 19, 0, '?' ),
			bob: textOps( 19, 0, '!' ),
			text: 'The quick brown fox!?',
		} );
		assertRow( {
			alice: textOps( 4, 0, 'red ' ),
			bob: textOps( 4, 0, 'big ' ),
			text: 'The big red quick brown fox',
		} );
	} );

	test( 'Alice types inside a range, Bob deletes that range: review, position-in-deleted-range', () => {
		// Bob deletes "quick brown ". Alice types "very " before "brown".
		assertRow( {
			alice: textOps( 10, 0, 'very ' ),
			bob: textOps( 4, 12, '' ),
			text: 'The fox',
			review: 'position-in-deleted-range',
		} );
	} );

	test( 'Alice types at the edge of a range Bob deletes: merge', () => {
		// Touching at an edge is not inside. "very " lands where the
		// range was.
		for ( const at of [ 4, 16 ] ) {
			assertRow( {
				alice: textOps( at, 0, 'very ' ),
				bob: textOps( 4, 12, '' ),
				text: 'The very fox',
			} );
		}
	} );

	test( 'Alice deletes a range, Bob deletes an overlapping range: merge', () => {
		// Bob deletes "brown fox". Alice deletes "quick brown ". Only
		// "quick " is left for her edit to remove.
		assertRow( {
			alice: textOps( 4, 12, '' ),
			bob: textOps( 10, 9, '' ),
			text: 'The ',
		} );
		// Bob deletes "quick brown ". Alice deletes "brown fox": only
		// "fox" is left.
		assertRow( {
			alice: textOps( 10, 9, '' ),
			bob: textOps( 4, 12, '' ),
			text: 'The ',
		} );
	} );

	test( 'Alice deletes a range that Bob deleted whole: nothing is left to do, and nothing goes to review', () => {
		// Bob deletes "quick brown ". Alice deletes "quick ".
		assertRow( {
			alice: textOps( 4, 6, '' ),
			bob: textOps( 4, 12, '' ),
			text: 'The fox',
			gone: 'already-deleted',
		} );
		// The same range twice.
		assertRow( {
			alice: textOps( 4, 6, '' ),
			bob: textOps( 4, 6, '' ),
			text: 'The brown fox',
			gone: 'already-deleted',
		} );
	} );

	test( 'Alice rewrites a word, Bob deletes a range that holds it: review, concurrent-replace-overlap', () => {
		// Alice makes "quick" into "fast". Bob deletes "quick brown ".
		assertRow( {
			alice: textOps( 4, 5, 'fast' ),
			bob: textOps( 4, 12, '' ),
			text: 'The fox',
			review: 'concurrent-replace-overlap',
		} );
	} );

	test( 'Alice rewrites a word, Bob rewrites the same word: review, concurrent-replace-overlap', () => {
		assertRow( {
			alice: textOps( 4, 5, 'fast' ),
			bob: textOps( 4, 5, 'slow' ),
			text: 'The slow brown fox',
			review: 'concurrent-replace-overlap',
		} );
	} );

	test( 'Alice rewrites a word, Bob rewrites a range that holds it: review, concurrent-replace-overlap', () => {
		// Bob makes "quick brown" into "slow".
		assertRow( {
			alice: textOps( 4, 5, 'fast' ),
			bob: textOps( 4, 11, 'slow' ),
			text: 'The slow fox',
			review: 'concurrent-replace-overlap',
		} );
		// Bob's range holds only a part of Alice's word: "ck brown".
		assertRow( {
			alice: textOps( 4, 5, 'fast' ),
			bob: textOps( 7, 8, 'd' ),
			text: 'The quid fox',
			review: 'concurrent-replace-overlap',
		} );
	} );

	test( 'Alice rewrites a word, Bob rewrites the word next to it: merge', () => {
		assertRow( {
			alice: textOps( 4, 5, 'fast' ),
			bob: textOps( 10, 5, 'red' ),
			text: 'The fast red fox',
		} );
	} );

	test( 'Alice types inside a range, Bob rewrites that range: review, position-in-deleted-range', () => {
		// Bob makes "quick brown" into "slow". Alice types "very " before
		// "brown".
		assertRow( {
			alice: textOps( 10, 0, 'very ' ),
			bob: textOps( 4, 11, 'slow' ),
			text: 'The slow fox',
			review: 'position-in-deleted-range',
		} );
	} );

	test( 'Alice deletes a range Bob typed inside: review, concurrent-insert-in-range', () => {
		// The third row of the table, with Bob's edit accepted first.
		assertRow( {
			alice: textOps( 4, 12, '' ),
			bob: textOps( 10, 0, 'very ' ),
			text: 'The quick very brown fox',
			review: 'concurrent-insert-in-range',
		} );
	} );
} );

/*
 * The worked example. The text is "The quick fox". Bob adds "brown " before
 * "fox" and the server accepts it. Alice types " jumps" at the end, one
 * letter per edit, and every letter was typed before Bob's edit reached
 * her. Every letter is placed after Bob's word, and none goes to review.
 */
describe( 'typing at the end while a word is added in the middle', () => {
	const TEXT = 'The quick fox';
	const LETTERS = [ ...' jumps' ];
	const FINAL = 'The quick brown fox jumps';

	/** A server that has accepted Bob's "brown " before "fox". */
	const withBobsWord = () => {
		const server = createServer( docWith( TEXT ) );
		serverIngestBatch( server, [
			edit( 'bob', textOps( 10, 0, 'brown ' ), { intentId: 'bob#0' } ),
		] );
		return server;
	};

	/** Alice's tab, with every letter typed and none sent. */
	const withLettersTyped = () => {
		const alice = makeTab( 'alice', TEXT );
		LETTERS.forEach( ( letter, index ) => {
			alice.type( textOps( 13 + index, 0, letter ) );
		} );
		assert.equal( contentOf( alice.client.doc ), 'The quick fox jumps' );
		return alice;
	};

	test( 'all six letters in one request, with the old position', () => {
		const server = withBobsWord();
		// Each letter counts on the ones before it, and none on Bob's word.
		const dispositions = serverIngestBatch(
			server,
			LETTERS.map( ( letter, index ) =>
				edit( 'alice', textOps( 13 + index, 0, letter ), {
					intentId: `alice#${ index }`,
				} )
			)
		);
		for ( const disposition of dispositions ) {
			assert.deepEqual( disposition, { status: 'applied' } );
		}
		assert.equal( contentOf( headDoc( server ) ), FINAL );
		assert.equal( server.proposals.length, 0 );
		// The server moved each letter past Bob's six units.
		assert.deepEqual(
			server.log.slice( 1 ).map( ( row ) => row.payload.ops ),
			LETTERS.map( ( letter, index ) => textOps( 19 + index, 0, letter ) )
		);
	} );

	test( 'one letter per request, the way a tab sends them', () => {
		const server = withBobsWord();
		const alice = withLettersTyped();
		const sent = [];
		for ( let index = 0; index < LETTERS.length; index++ ) {
			// One letter goes out. The next waits for its answer.
			const group = takeToSend( alice.client, 1 );
			assert.equal( group.length, 1 );
			assert.deepEqual( takeToSend( alice.client, 1 ), [] );
			sent.push( group[ 0 ] );
			const [ disposition ] = serverIngestBatch( server, group );
			assert.deepEqual( disposition, { status: 'applied' } );
			// The answer comes back, and with the first one Bob's row.
			takeAnswers( server, alice.client );
			assert.equal( alice.client.sent, null );
		}
		// The first letter was sent with the old position: the server
		// moved it. Every later letter was moved by the tab when Bob's
		// row arrived, and sent with the position after the tab's rows.
		assert.deepEqual(
			sent.map( ( intent ) => [ intent.baseSeq, intent.payload.ops ] ),
			LETTERS.map( ( letter, index ) => {
				if ( index === 0 ) {
					return [ 0, textOps( 13, 0, letter ) ];
				}
				return [ 1 + index, textOps( 19 + index, 0, letter ) ];
			} )
		);
		assert.equal( contentOf( headDoc( server ) ), FINAL );
		assert.equal( contentOf( alice.client.doc ), FINAL );
		assert.equal( server.proposals.length, 0 );
		assert.equal( alice.client.outbox.length, 0 );
	} );

	test( 'the letters are unsent in the tab when the row arrives, and are sent afterwards', () => {
		const server = withBobsWord();
		const alice = withLettersTyped();
		clientReceive( alice.client, server.log.slice( 0 ), 0 );

		// Every letter was moved in place. None is set aside.
		assert.deepEqual(
			alice.client.outbox.map( ( intent ) => [
				intent.payload.ops,
				intent.setAside ?? null,
			] ),
			LETTERS.map( ( letter, index ) => [
				textOps( 19 + index, 0, letter ),
				null,
			] )
		);
		assert.equal( contentOf( alice.client.doc ), FINAL );

		const group = takeToSend( alice.client );
		assert.deepEqual(
			group.map( ( intent ) => intent.baseSeq ),
			LETTERS.map( () => 1 )
		);
		const dispositions = serverIngestBatch( server, group );
		for ( const disposition of dispositions ) {
			assert.deepEqual( disposition, { status: 'applied' } );
		}
		takeAnswers( server, alice.client );
		assert.equal( contentOf( headDoc( server ) ), FINAL );
		assert.equal( contentOf( alice.client.doc ), FINAL );
		assert.equal( server.proposals.length, 0 );
		assert.equal( alice.client.outbox.length, 0 );
	} );
} );

/*
 * An unsent edit can clash with a row its tab has already received. The
 * server will never see that clash, because the edit is sent with a
 * position after the row. So the tab decides it, and says so with a mark.
 */
describe( 'the set-aside mark a tab makes', () => {
	/**
	 * Bob typed "Look: " at the start (row 0) and then deleted "quick "
	 * (row 1). Alice had typed, and sent nothing:
	 *
	 * - "X" inside "quick";
	 * - "Y" right after the "X";
	 * - "!" at the end of the other field.
	 */
	const clashed = () => {
		const server = createServer( docWith( START ) );
		const bob = makeTab( 'bob' );
		bob.type( textOps( 0, 0, 'Look: ' ) );
		bob.type( textOps( 10, 6, '' ) );
		flushClient( server, bob.client );
		assert.equal( contentOf( headDoc( server ) ), 'Look: The brown fox' );

		const alice = makeTab( 'alice' );
		alice.type( textOps( 6, 0, 'X' ) );
		alice.type( textOps( 7, 0, 'Y' ) );
		alice.type( textOps( 4, 0, '!' ), { field: 'citation' } );
		assert.equal( contentOf( alice.client.doc ), 'The quXYick brown fox' );
		return { server, alice, bob };
	};

	test( 'an unsent edit typed inside text that an arriving row deletes is marked, with the reason and the row', () => {
		const { server, alice } = clashed();
		clientReceive( alice.client, server.log.slice( 0 ), 0 );
		const [ inside ] = alice.client.outbox;
		assert.deepEqual( inside.setAside, {
			reason: 'position-in-deleted-range',
			atSeq: 1,
		} );
		// It is kept as it looked when it met the row: moved past Bob's
		// "Look: ", at the position of the row it clashed with.
		assert.deepEqual( inside.payload.ops, textOps( 12, 0, 'X' ) );
		assert.equal( inside.baseSeq, 1 );
		assert.deepEqual( predictedDisposition( alice.client, 'alice#0' ), {
			status: 'escalated',
			reason: 'position-in-deleted-range',
		} );
		// The person no longer sees the letter.
		assert.equal( contentOf( alice.client.doc ), 'Look: The brown fox' );
	} );

	test( 'a later unsent edit in the same field follows it', () => {
		const { server, alice } = clashed();
		clientReceive( alice.client, server.log.slice( 0 ), 0 );
		const onTop = alice.client.outbox[ 1 ];
		assert.deepEqual( onTop.setAside, {
			reason: 'dependent-on-escalated',
			atSeq: 1,
		} );
		assert.deepEqual( onTop.payload.ops, textOps( 13, 0, 'Y' ) );
		assert.deepEqual( predictedDisposition( alice.client, 'alice#1' ), {
			status: 'escalated',
			reason: 'dependent-on-escalated',
		} );
	} );

	test( 'an unsent edit in another field is untouched', () => {
		const { server, alice } = clashed();
		clientReceive( alice.client, server.log.slice( 0 ), 0 );
		const other = alice.client.outbox[ 2 ];
		assert.equal( other.setAside, undefined );
		assert.deepEqual( other.payload, {
			syncId: 'q1',
			field: 'citation',
			ops: textOps( 4, 0, '!' ),
		} );
		assert.deepEqual( predictedDisposition( alice.client, 'alice#2' ), {
			status: 'applied',
		} );
		assert.equal( citationOf( alice.client.doc ), 'Anon!' );
	} );

	test( 'the server stores the marked edits as review items when they are sent', () => {
		const { server, alice, bob } = clashed();
		clientReceive( alice.client, server.log.slice( 0 ), 0 );

		const group = takeToSend( alice.client );
		// A marked edit keeps its position and its mark. The other one is
		// stamped with the tab's position.
		assert.deepEqual(
			group.map( ( intent ) => [
				intent.intentId,
				intent.baseSeq,
				intent.setAside ?? null,
			] ),
			[
				[
					'alice#0',
					1,
					{ reason: 'position-in-deleted-range', atSeq: 1 },
				],
				[
					'alice#1',
					1,
					{ reason: 'dependent-on-escalated', atSeq: 1 },
				],
				[ 'alice#2', 2, null ],
			]
		);
		const dispositions = serverIngestBatch( server, group );
		assert.deepEqual( dispositions, [
			{ status: 'escalated', reason: 'position-in-deleted-range' },
			{ status: 'escalated', reason: 'dependent-on-escalated' },
			{ status: 'applied' },
		] );
		assert.deepEqual(
			server.proposals.map( ( proposal ) => ( {
				intentId: proposal.intent.intentId,
				actorId: proposal.actorId,
				reason: proposal.reason,
				atSeq: proposal.atSeq,
				ops: proposal.intent.payload.ops,
			} ) ),
			[
				{
					intentId: 'alice#0',
					actorId: 'alice',
					reason: 'position-in-deleted-range',
					atSeq: 1,
					ops: textOps( 12, 0, 'X' ),
				},
				{
					intentId: 'alice#1',
					actorId: 'alice',
					reason: 'dependent-on-escalated',
					atSeq: 1,
					ops: textOps( 13, 0, 'Y' ),
				},
			]
		);

		takeAnswers( server, alice.client );
		catchUp( server, bob.client );
		assert.equal( alice.client.outbox.length, 0 );
		for ( const doc of [
			headDoc( server ),
			alice.client.doc,
			bob.client.doc,
		] ) {
			assert.equal( contentOf( doc ), 'Look: The brown fox' );
			assert.equal( citationOf( doc ), 'Anon!' );
		}
	} );

	test( 'the forecast and the server agree on every marked edit', () => {
		const { server, alice } = clashed();
		const report = flushClient( server, alice.client );
		assert.equal( report.length, 3 );
		for ( const row of report ) {
			assert.deepEqual( row.predicted, row.actual, row.intentId );
		}
	} );

	test( 'typing after the editor showed the document without the letters is clean', () => {
		const { server, alice } = clashed();
		clientReceive( alice.client, server.log.slice( 0 ), 0 );
		// The editor now shows "Look: The brown fox".
		setShown( alice.client, alice.client.cursor );
		alice.type( textOps( 10, 0, 'big ' ) );
		const report = flushClient( server, alice.client );
		assert.deepEqual(
			report.map( ( row ) => row.actual.status ),
			[ 'escalated', 'escalated', 'applied', 'applied' ]
		);
		assert.equal(
			contentOf( headDoc( server ) ),
			'Look: The big brown fox'
		);
		assert.equal(
			contentOf( alice.client.doc ),
			'Look: The big brown fox'
		);
	} );
} );

/*
 * The editor can be behind its tab: rows have arrived that it does not
 * show yet. What a person types there was made on the older document.
 */
describe( 'an edit made in an editor that is behind', () => {
	/** Bob's "Look: " has reached Alice's tab. Her editor does not show it. */
	const behind = () => {
		const server = createServer( docWith( START ) );
		const bob = makeTab( 'bob' );
		bob.type( textOps( 0, 0, 'Look: ' ) );
		flushClient( server, bob.client );
		const alice = makeTab( 'alice' );
		catchUp( server, alice.client );
		assert.equal( alice.client.cursor, 1 );
		assert.equal( alice.client.shownSeq, 0 );
		assert.equal( alice.client.unshown.length, 1 );
		return { server, alice, bob };
	};

	test( 'is adjusted around the rows the editor has not shown', () => {
		const { server, alice } = behind();
		// Typed at the end of "The quick brown fox", then right after it.
		const queued = authorShown( alice.client, [
			alice.make( textOps( 19, 0, ' jumps' ), { baseSeq: 0 } ),
			alice.make( textOps( 25, 0, '!' ), { baseSeq: 0 } ),
		] );
		assert.deepEqual(
			queued.map( ( intent ) => [ intent.baseSeq, intent.payload.ops ] ),
			[
				[ 1, textOps( 25, 0, ' jumps' ) ],
				[ 1, textOps( 31, 0, '!' ) ],
			]
		);
		assert.equal(
			contentOf( alice.client.doc ),
			'Look: The quick brown fox jumps!'
		);
		// The editor still has Bob's row to show.
		assert.equal( alice.client.unshown.length, 1 );

		const report = flushClient( server, alice.client );
		assert.deepEqual(
			report.map( ( row ) => row.actual ),
			[ { status: 'applied' }, { status: 'applied' } ]
		);
		assert.equal(
			contentOf( headDoc( server ) ),
			'Look: The quick brown fox jumps!'
		);
		assert.equal( server.proposals.length, 0 );
	} );

	test( 'typed at the place an unshown row typed at goes behind that row', () => {
		const { alice } = behind();
		const [ queued ] = authorShown( alice.client, [
			alice.make( textOps( 0, 0, 'Hey. ' ), { baseSeq: 0 } ),
		] );
		assert.deepEqual( queued.payload.ops, textOps( 6, 0, 'Hey. ' ) );
		assert.equal(
			contentOf( alice.client.doc ),
			'Look: Hey. The quick brown fox'
		);
	} );

	test( 'is not adjusted once the editor shows every row', () => {
		const { alice } = behind();
		setShown( alice.client, alice.client.cursor );
		assert.equal( alice.client.unshown.length, 0 );
		// Typed at the end of "Look: The quick brown fox".
		const [ queued ] = authorShown( alice.client, [
			alice.make( textOps( 25, 0, ' jumps' ) ),
		] );
		assert.deepEqual( queued.payload.ops, textOps( 25, 0, ' jumps' ) );
		assert.equal(
			contentOf( alice.client.doc ),
			'Look: The quick brown fox jumps'
		);
	} );

	test( 'that clashes with an unshown row is set aside by the tab, as it was made', () => {
		const { server, alice, bob } = behind();
		// Bob deletes "quick " (row 1). It reaches Alice's tab too.
		bob.type( textOps( 10, 6, '' ) );
		flushClient( server, bob.client );
		catchUp( server, alice.client );
		assert.equal( alice.client.unshown.length, 2 );

		// Her editor still shows "The quick brown fox". She types "X"
		// inside "quick", and then "!" in the other field.
		const [ inside, other ] = authorShown( alice.client, [
			alice.make( textOps( 6, 0, 'X' ), { baseSeq: 0 } ),
			alice.make( textOps( 4, 0, '!' ), {
				baseSeq: 0,
				field: 'citation',
			} ),
		] );
		assert.deepEqual( inside.setAside, {
			reason: 'position-in-deleted-range',
			atSeq: 1,
		} );
		assert.deepEqual( inside.payload.ops, textOps( 6, 0, 'X' ) );
		assert.equal( inside.baseSeq, 0 );
		assert.equal( other.setAside, undefined );
		assert.equal( contentOf( alice.client.doc ), 'Look: The brown fox' );
		assert.equal( citationOf( alice.client.doc ), 'Anon!' );

		const report = flushClient( server, alice.client );
		for ( const row of report ) {
			assert.deepEqual( row.predicted, row.actual, row.intentId );
		}
		assert.deepEqual(
			report.map( ( row ) => row.actual ),
			[
				{ status: 'escalated', reason: 'position-in-deleted-range' },
				{ status: 'applied' },
			]
		);
		assert.equal( server.proposals.length, 1 );
		assert.equal( server.proposals[ 0 ].atSeq, 1 );
		assert.equal( contentOf( headDoc( server ) ), 'Look: The brown fox' );
		assert.equal( citationOf( headDoc( server ) ), 'Anon!' );
	} );
} );

/*
 * A tab remembers each of its set-aside edits by the block and field the
 * edit wrote, and a later edit follows it when it reads that block and
 * field. The two must be named on the same document. When a row that
 * splits the block arrives between them, the text moves to another block,
 * so the record of the set-aside edit follows the split (followPhantom).
 * Without that, the later edit was not seen to follow. It was sent with an
 * offset that still counted the set-aside text, and its letter was stored
 * at the wrong place.
 *
 * "Hello world again": Bob splits the block after "Hello" (row 0), then
 * deletes " world" in the new block (row 1). Alice types "XXX" inside
 * "world", and then "Y" after the "a" of "again". The "XXX" is set aside.
 * The "Y" was typed on text that held the "XXX", so it goes to review with
 * it. The defect stored " agaiYn".
 */
describe( 'typing after a set-aside edit, with a split of the block in between', () => {
	const TEXT = 'Hello world again';
	const tailOf = ( doc ) => getBlock( doc, 'tail' ).fields.content.text;

	/** A server with Bob's two rows, and Alice's tab with neither. */
	const setUp = () => {
		const server = createServer( docWith( TEXT ) );
		serverIngestBatch( server, [
			createIntent(
				IntentTypes.SPLIT_BLOCK,
				{ syncId: 'q1', offset: 5, newSyncId: 'tail' },
				{ actorId: 'bob', baseSeq: 0, intentId: 'bob#0' }
			),
		] );
		serverIngestBatch( server, [
			createIntent(
				IntentTypes.EDIT_TEXT,
				{ syncId: 'tail', ops: textOps( 0, 6, '' ) },
				{ actorId: 'bob', baseSeq: 1, intentId: 'bob#1' }
			),
		] );
		assert.equal( tailOf( headDoc( server ) ), ' again' );
		return { server, alice: makeTab( 'alice', TEXT ) };
	};

	/**
	 * Alice's tab sends the "XXX", she types the "Y", and Bob's rows
	 * arrive while the answer is on its way.
	 *
	 * @param {boolean} oneAtATime Whether the two rows arrive one by one.
	 * @return {Object} The server and Alice's tab afterwards.
	 */
	const typeWhileSending = ( oneAtATime ) => {
		const { server, alice } = setUp();
		alice.type( textOps( 8, 0, 'XXX' ) );
		const sent = takeToSend( alice.client );
		alice.type( textOps( 16, 0, 'Y' ) );
		assert.equal( contentOf( alice.client.doc ), 'Hello woXXXrld aYgain' );
		assert.deepEqual( serverIngestBatch( server, sent ), [
			{ status: 'escalated', reason: 'position-in-deleted-range' },
		] );
		if ( oneAtATime ) {
			clientReceive( alice.client, [ server.log[ 0 ] ], 0 );
			clientReceive( alice.client, [ server.log[ 1 ] ], 1 );
		} else {
			clientReceive( alice.client, server.log.slice( 0, 2 ), 0 );
		}
		return { server, alice };
	};

	// The "Y" follows the "XXX" to review, and nothing of it is stored.
	const assertFollows = ( { server, alice } ) => {
		const typedAfter = alice.client.outbox.find(
			( intent ) => intent.intentId === 'alice#1'
		);
		assert.deepEqual( typedAfter.setAside, {
			reason: 'dependent-on-escalated',
			atSeq: 1,
		} );
		takeAnswers( server, alice.client );
		flushClient( server, alice.client );
		assert.deepEqual( server.dispositions.get( 'alice#1' ), {
			status: 'escalated',
			reason: 'dependent-on-escalated',
		} );
		assert.equal( tailOf( headDoc( server ) ), ' again' );
		assert.equal( tailOf( alice.client.doc ), ' again' );
		assert.equal( server.proposals.length, 2 );
	};

	test( 'the later letter follows it when both rows arrive together', () => {
		assertFollows( typeWhileSending( false ) );
	} );

	test( 'the later letter follows it when the rows arrive one at a time', () => {
		assertFollows( typeWhileSending( true ) );
	} );

	test( 'a letter typed afterwards in an editor that still shows the set-aside text follows it', () => {
		const { server, alice } = setUp();
		// The "XXX" is not sent when Bob's rows arrive. The tab sets
		// it aside itself.
		alice.type( textOps( 8, 0, 'XXX' ) );
		catchUp( server, alice.client );
		assert.deepEqual( alice.client.outbox[ 0 ].setAside, {
			reason: 'position-in-deleted-range',
			atSeq: 1,
		} );
		// The editor still shows "Hello woXXXrld again".
		assert.equal( alice.client.shownSeq, 0 );
		authorShown( alice.client, [
			alice.make( textOps( 16, 0, 'Y' ), { baseSeq: 0 } ),
		] );
		assertFollows( { server, alice } );
	} );
} );
