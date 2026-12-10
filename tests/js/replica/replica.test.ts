/**
 * External dependencies
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from '@jest/globals';

/**
 * Internal dependencies
 */
import {
	createReplica,
	INTENT_LOG_UPDATE_TYPES,
	RESET_WAIT_LIMIT_MS,
	type Replica,
	type SettledVerdict,
	type StaleBaseRecovery,
} from '../../../src/replica/replica';
import { createDocument } from '../../../src/engines/intent-log/document.js';
import { createIntent } from '../../../src/engines/intent-log/intents.js';
import {
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../../src/engines/intent-log/rebase.js';
import { changeOps } from '../../../src/engines/intent-log/text-ops.js';
import type {
	IntentEnvelope,
	TextOp,
} from '../../../src/engines/intent-log/engine-types';
import type { EngineUpdate } from '../../../src/registry/types';
import { contentText } from '../known-defects/helpers';
import { readSentUpdates } from '../sent-updates';

/*
 * One room's state in the browser: what each event does in each state.
 * The states are no document, in step, waiting and reset waiting (see
 * src/replica/replica.ts).
 */

const ACTOR = 'u1c11';
const NO_LIMIT = { maxBytes: Infinity };

/**
 * A whole copy of the document, as the server sends it.
 *
 * @param text The paragraph's text.
 * @param seq  The copy's position. Left out for the room's first document.
 * @return The row.
 */
function copy( text: string, seq?: number ): EngineUpdate {
	return {
		data: JSON.stringify( {
			doc: createDocument( [
				{ syncId: 'p1', blockType: 'core/paragraph', text },
			] ),
			seq,
		} ),
		type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
	};
}

/**
 * Another person's accepted text edit.
 *
 * @param id  The edit's id.
 * @param seq The room's position after it.
 * @param ops The steps of the edit.
 * @return The row.
 */
function otherRow( id: string, seq: number, ops: TextOp[] ): EngineUpdate {
	return {
		data: JSON.stringify( {
			...createIntent(
				'edit_text',
				{ syncId: 'p1', field: 'content', ops },
				{ authorTabId: 'u2c22', baseSeq: seq - 1, intentId: id }
			),
			seq,
		} ),
		type: INTENT_LOG_UPDATE_TYPES.INTENT,
	};
}

/**
 * Another person's accepted edit: text put at the start of the paragraph.
 *
 * @param id  The edit's id.
 * @param seq The room's position after it.
 * @return The row.
 */
function otherEdit( id: string, seq: number ): EngineUpdate {
	return otherRow( id, seq, [ { insert: `${ id } ` } ] );
}

/**
 * The row the server stores for one of the person's own edits.
 *
 * @param edit The edit, as it was sent.
 * @param seq  The room's position after it.
 * @return The row.
 */
function ownRow( edit: IntentEnvelope, seq: number ): EngineUpdate {
	return {
		data: JSON.stringify( { ...edit, seq } ),
		type: INTENT_LOG_UPDATE_TYPES.INTENT,
	};
}

/**
 * The edits inside the updates a transport was given.
 *
 * @param updates The updates.
 * @return The edits.
 */
function editsIn( updates: EngineUpdate[] ): IntentEnvelope[] {
	return readSentUpdates( updates, ACTOR );
}

/**
 * One change to the paragraph's text, as an edit to queue.
 *
 * @param start    Where the change is.
 * @param removed  How much text it removes.
 * @param inserted The text it adds.
 * @return The edit's type and payload.
 */
function change( start: number, removed: number, inserted: string ) {
	return {
		type: 'edit_text',
		payload: {
			syncId: 'p1',
			field: 'content',
			ops: changeOps( start, removed, inserted ),
		},
	};
}

/**
 * A replica with everything it reports written down.
 *
 * @return The replica and what it reported.
 */
function setUp() {
	const seen = {
		changes: 0,
		workWaiting: 0,
		resets: 0,
		acceptedRuns: [] as number[],
		settled: [] as SettledVerdict[],
		recoveries: [] as StaleBaseRecovery[],
	};
	const replica: Replica = createReplica( ACTOR, {
		change: () => seen.changes++,
		workWaiting: () => seen.workWaiting++,
		acceptedRows: ( rows ) => seen.acceptedRuns.push( rows.length ),
		settled: ( settled ) => seen.settled.push( settled ),
		proposal: () => {},
		proposalsChange: () => {},
		reset: () => seen.resets++,
		recovery: ( recovery ) => seen.recoveries.push( recovery ),
	} );

	return { replica, seen };
}

/**
 * The person types at the end of the paragraph.
 *
 * @param replica The replica.
 * @param text    The text.
 * @return The edit.
 */
function type( replica: Replica, text: string ) {
	const doc = replica.getClient()?.doc;

	if ( ! doc ) {
		throw new Error( 'The replica has no document.' );
	}

	return replica.author( 'edit_text', {
		syncId: 'p1',
		field: 'content',
		ops: changeOps( contentText( doc, 'p1' ).length, 0, text ),
	} );
}

/**
 * The paragraph's text as the person sees it.
 *
 * @param replica The replica.
 * @return The text.
 */
function shownText( replica: Replica ): string {
	const doc = replica.getClient()?.doc;

	if ( ! doc ) {
		throw new Error( 'The replica has no document.' );
	}

	return contentText( doc, 'p1' );
}

/**
 * The marks of the outgoing list, in order.
 *
 * @param replica The replica.
 * @return The marks.
 */
function marks( replica: Replica ): string[] {
	return replica.getOutgoing().map( ( entry ) => entry.mark );
}

describe( 'the replica of one room', () => {
	beforeEach( () => {
		jest.useFakeTimers();
	} );

	afterEach( () => {
		jest.clearAllTimers();
		jest.useRealTimers();
	} );

	describe( 'the first document', () => {
		it( 'starts the replica, and a repeated copy changes nothing', () => {
			const { replica } = setUp();

			expect( replica.getState() ).toBe( 'no-document' );
			replica.receive( [ copy( 'Hello' ) ] );
			expect( replica.getState() ).toBe( 'in-step' );

			replica.receive( [ copy( 'Other' ) ] );
			expect( shownText( replica ) ).toBe( 'Hello' );
		} );

		it( 'is needed before the person can edit', () => {
			const { replica } = setUp();

			expect( () =>
				replica.author( 'edit_text', {
					syncId: 'p1',
					field: 'content',
					ops: [ { insert: 'x' } ],
				} )
			).toThrow();
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [] );
		} );
	} );

	describe( 'an edit by the person', () => {
		it( 'shows at once, joins the list as not sent, and is announced', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, '!' );

			expect( shownText( replica ) ).toBe( 'Hello!' );
			expect( replica.getState() ).toBe( 'waiting' );
			expect( marks( replica ) ).toEqual( [ 'not-sent' ] );
			expect( seen.workWaiting ).toBe( 1 );
		} );
	} );

	describe( 'what a transport is given to send', () => {
		it( 'is every edit not sent yet as one group, oldest first, and each update once', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [] );

			const first = type( replica, 'a' );
			const second = type( replica, 'b' );
			const sent = replica.takeToSend( NO_LIMIT );

			expect( editsIn( sent ).map( ( edit ) => edit.intentId ) ).toEqual(
				[ first.intentId, second.intentId ]
			);
			expect( marks( replica ) ).toEqual( [ 'in-flight', 'in-flight' ] );
			expect( replica.hasWorkToSend() ).toBe( false );
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [] );
		} );

		it( 'holds no new edit while an edit that was sent has no answer', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const first = type( replica, 'a' );

			replica.takeToSend( NO_LIMIT );

			const second = type( replica, 'b' );

			expect( shownText( replica ) ).toBe( 'Helloab' );
			expect( marks( replica ) ).toEqual( [ 'in-flight', 'not-sent' ] );
			expect( replica.hasWorkToSend() ).toBe( false );
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [] );

			// The answer comes: the first edit's own row.
			replica.receive( [ ownRow( first, 1 ) ] );

			expect( replica.hasWorkToSend() ).toBe( true );

			const next = editsIn( replica.takeToSend( NO_LIMIT ) );

			expect( next.map( ( edit ) => edit.intentId ) ).toEqual( [
				second.intentId,
			] );
			// It is sent with the position the tab has now.
			expect( next[ 0 ].baseSeq ).toBe( 1 );
		} );

		it( 'waits until every edit of the group has its answer', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const first = type( replica, 'a' );
			const second = type( replica, 'b' );

			replica.takeToSend( NO_LIMIT );
			type( replica, 'c' );
			replica.receive( [ ownRow( first, 1 ) ] );

			expect( replica.hasWorkToSend() ).toBe( false );
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [] );

			replica.receive( [ ownRow( second, 2 ) ] );

			expect( replica.takeToSend( NO_LIMIT ) ).toHaveLength( 1 );
		} );

		it( 'says that work waits when the answer arrives and an edit waits', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const first = type( replica, 'a' );

			replica.takeToSend( NO_LIMIT );
			type( replica, 'b' );

			const announcedBefore = seen.workWaiting;

			replica.receive( [ ownRow( first, 1 ) ] );
			expect( seen.workWaiting ).toBe( announcedBefore + 1 );

			// With no edit waiting, an answer announces nothing.
			const [ second ] = editsIn( replica.takeToSend( NO_LIMIT ) );

			replica.receive( [ ownRow( second, 2 ) ] );
			expect( seen.workWaiting ).toBe( announcedBefore + 1 );
		} );

		it( 'says that work waits when the answer is not a row', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const first = type( replica, 'a' );

			replica.takeToSend( NO_LIMIT );
			type( replica, 'b' );

			const announcedBefore = seen.workWaiting;

			replica.receiveAnswers( [
				{
					intentId: first.intentId,
					status: 'discarded',
					reason: 'invalid-payload',
				},
			] );

			expect( seen.workWaiting ).toBe( announcedBefore + 1 );
			expect( replica.takeToSend( NO_LIMIT ) ).toHaveLength( 1 );
		} );

		it( 'still hands over a review decision while an edit waits for its answer', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, 'a' );
			replica.takeToSend( NO_LIMIT );
			type( replica, 'b' );
			replica.resolveProposal( 'item-1', 'dismissed' );

			expect( replica.hasWorkToSend() ).toBe( true );
			expect(
				replica.takeToSend( NO_LIMIT ).map( ( update ) => update.type )
			).toEqual( [ INTENT_LOG_UPDATE_TYPES.DECIDED ] );
			expect( marks( replica ) ).toEqual( [
				'in-flight',
				'not-sent',
				'in-flight',
			] );
		} );

		it( 'stays within the size it is given, and keeps the order', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, 'a' );
			type( replica, 'b' );

			const [ first ] = replica.takeToSend( NO_LIMIT );
			const size =
				new TextEncoder().encode( JSON.stringify( first ) ).length + 1;

			replica.connectionLost();

			expect( replica.takeToSend( { maxBytes: size - 1 } ) ).toEqual(
				[]
			);
			expect( replica.takeToSend( { maxBytes: size } ) ).toHaveLength(
				1
			);
			expect( marks( replica ) ).toEqual( [ 'in-flight', 'send-again' ] );
		} );

		it( 'makes a group of the edits that fit, and the rest wait for its answer', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const first = type( replica, 'a' );
			const second = type( replica, 'b' );

			replica.resolveProposal( 'item-1', 'dismissed' );

			// Room for one edit and the decision behind the edits.
			const sizeOf = ( update: EngineUpdate ): number =>
				new TextEncoder().encode( JSON.stringify( update ) ).length + 1;
			const sent = replica.takeToSend( {
				maxBytes:
					sizeOf( {
						data: JSON.stringify( first ),
						type: INTENT_LOG_UPDATE_TYPES.INTENT,
					} ) +
					sizeOf( {
						data: JSON.stringify( {
							heldEditId: 'item-1',
							decision: 'dismissed',
						} ),
						type: INTENT_LOG_UPDATE_TYPES.DECIDED,
					} ),
			} );

			expect( sent.map( ( update ) => update.type ) ).toEqual( [
				INTENT_LOG_UPDATE_TYPES.DECIDED,
				INTENT_LOG_UPDATE_TYPES.INTENT,
			] );
			expect( editsIn( sent )[ 1 ].intentId ).toBe( first.intentId );
			expect( marks( replica ) ).toEqual( [
				'in-flight',
				'not-sent',
				'in-flight',
			] );
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [] );

			replica.receive( [ ownRow( first, 1 ) ] );
			expect(
				editsIn( replica.takeToSend( NO_LIMIT ) ).map(
					( edit ) => edit.intentId
				)
			).toEqual( [ second.intentId ] );
		} );
	} );

	describe( 'an edit that waits to be sent', () => {
		it( 'is rewritten around a row that arrives, and sent with the tab’s new position', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const edit = type( replica, '!' );

			expect( edit.baseSeq ).toBe( 0 );
			expect( edit.payload.ops ).toEqual( [
				{ retain: 5 },
				{ insert: '!' },
			] );

			replica.receive( [ otherEdit( 'a', 1 ) ] );
			expect( shownText( replica ) ).toBe( 'a Hello!' );
			expect( marks( replica ) ).toEqual( [ 'not-sent' ] );

			const [ sent ] = editsIn( replica.takeToSend( NO_LIMIT ) );

			// The same edit, counted on the text the tab has now.
			expect( sent.intentId ).toBe( edit.intentId );
			expect( sent.baseSeq ).toBe( 1 );
			expect( sent.payload.ops ).toEqual( [
				{ retain: 7 },
				{ insert: '!' },
			] );
			expect( sent.heldByTab ).toBeUndefined();
		} );

		it( 'is rewritten once more for every later row', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, '!' );
			replica.receive( [ otherEdit( 'a', 1 ) ] );
			replica.receive( [ otherEdit( 'b', 2 ), otherEdit( 'c', 3 ) ] );

			const [ sent ] = editsIn( replica.takeToSend( NO_LIMIT ) );

			expect( sent.baseSeq ).toBe( 3 );
			expect( sent.payload.ops ).toEqual( [
				{ retain: 11 },
				{ insert: '!' },
			] );
			expect( shownText( replica ) ).toBe( 'c b a Hello!' );
		} );

		it( 'is not changed any more once it was sent', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, '!' );

			const [ sent ] = replica.takeToSend( NO_LIMIT );

			replica.receive( [ otherEdit( 'a', 1 ) ] );
			expect( shownText( replica ) ).toBe( 'a Hello!' );

			// Sent again after a lost connection, it is the same update.
			replica.connectionLost();
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [ sent ] );
		} );

		it( 'is sent with a mark when it clashes with a row, and the server stores it for review', () => {
			const { replica, seen } = setUp();
			const server = createServer(
				createDocument( [
					{
						syncId: 'p1',
						blockType: 'core/paragraph',
						text: 'Hello world',
					},
				] )
			);

			replica.receive( [ copy( 'Hello world' ) ] );

			// The person selects "world" and types "there". Someone else
			// rewrote the same word first.
			const [ edit ] = replica.authorHead( [ change( 6, 5, 'there' ) ] );
			const others = createIntent(
				'edit_text',
				{
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 6, 5, 'all' ),
				},
				{ authorTabId: 'u2c22', baseSeq: 0, intentId: 'theirs' }
			);

			serverIngestBatch( server, [ others ] );
			replica.receive( [ ownRow( server.log[ 0 ], 1 ) ] );

			// The tab decided it: the edit is off the screen and marked.
			expect( shownText( replica ) ).toBe( 'Hello all' );
			expect(
				replica.getPredictedHeld().map( ( one ) => one.intentId )
			).toEqual( [ edit.intentId ] );
			expect( marks( replica ) ).toEqual( [ 'not-sent' ] );
			expect( seen.settled ).toEqual( [] );

			const [ sent ] = editsIn( replica.takeToSend( NO_LIMIT ) );

			// It goes out as the person made it, at the position before
			// the row it clashed with.
			expect( sent ).toEqual( {
				...edit,
				baseSeq: 0,
				heldByTab: {
					reason: 'concurrent-replace-overlap',
					clashSeq: 0,
				},
			} );

			expect( serverIngestBatch( server, [ sent ] ) ).toEqual( [
				{ status: 'held', reason: 'concurrent-replace-overlap' },
			] );
			expect( server.log ).toHaveLength( 1 );
			expect(
				server.proposals.map( ( proposal ) => proposal.intent.intentId )
			).toEqual( [ edit.intentId ] );
		} );

		it( 'takes what the person typed on top of a marked edit along to review', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello world' ) ] );

			const [ rewrite ] = replica.authorHead( [
				change( 6, 5, 'there' ),
			] );
			// Typed behind the new word: it counts on that word.
			const [ after ] = replica.authorHead( [ change( 11, 0, '!' ) ] );

			replica.receive( [
				otherRow( 'theirs', 1, changeOps( 6, 5, 'all' ) ),
			] );

			expect( shownText( replica ) ).toBe( 'Hello all' );

			const sent = editsIn( replica.takeToSend( NO_LIMIT ) );

			expect( sent.map( ( edit ) => edit.intentId ) ).toEqual( [
				rewrite.intentId,
				after.intentId,
			] );
			expect( sent.map( ( edit ) => edit.heldByTab?.reason ) ).toEqual( [
				'concurrent-replace-overlap',
				'dependent-on-held',
			] );
		} );

		it( 'leaves the list with a local answer when it comes to nothing, and the server never sees it', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello world' ) ] );

			// The person removes "world". Someone else removed " world".
			const [ edit ] = replica.authorHead( [ change( 6, 5, '' ) ] );

			expect( shownText( replica ) ).toBe( 'Hello ' );
			replica.receive( [
				otherRow( 'theirs', 1, changeOps( 5, 6, '' ) ),
			] );

			expect( shownText( replica ) ).toBe( 'Hello' );
			expect( replica.getOutgoing() ).toEqual( [] );
			expect( replica.getState() ).toBe( 'in-step' );
			expect( seen.settled ).toEqual( [
				{
					intentId: edit.intentId,
					status: 'discarded',
					reason: 'already-deleted',
					predicted: null,
				},
			] );
			expect( replica.hasWorkToSend() ).toBe( false );
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [] );
		} );

		it( 'lands where the person typed it when the server stores it', () => {
			const { replica } = setUp();
			const server = createServer(
				createDocument( [
					{
						syncId: 'p1',
						blockType: 'core/paragraph',
						text: 'Hello',
					},
				] )
			);

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, '!' );
			serverIngestBatch( server, [
				createIntent(
					'edit_text',
					{
						syncId: 'p1',
						field: 'content',
						ops: [ { insert: 'Oh, ' } ],
					},
					{ authorTabId: 'u2c22', baseSeq: 0, intentId: 'theirs' }
				),
			] );
			replica.receive( [ ownRow( server.log[ 0 ], 1 ) ] );

			const sent = editsIn( replica.takeToSend( NO_LIMIT ) );

			expect( serverIngestBatch( server, sent ) ).toEqual( [
				{ status: 'applied' },
			] );
			// The server stored it as sent: nothing was left to adjust.
			expect( server.log[ 1 ] ).toEqual( sent[ 0 ] );
			expect( contentText( serverDocAt( server, 2 ), 'p1' ) ).toBe(
				'Oh, Hello!'
			);
		} );
	} );

	describe( 'edits from an editor that is behind', () => {
		it( 'are adjusted around the rows the editor has not shown', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			// The editor shows the first document, and says so.
			replica.setShownSeq( 0 );
			replica.receive( [ otherEdit( 'a', 1 ) ] );

			expect( shownText( replica ) ).toBe( 'a Hello' );

			// The editor still shows "Hello". The person types at its end.
			const [ edit ] = replica.authorShown( [ change( 5, 0, '!' ) ] );

			expect( edit.payload.ops ).toEqual( [
				{ retain: 7 },
				{ insert: '!' },
			] );
			expect( edit.baseSeq ).toBe( 1 );
			expect( shownText( replica ) ).toBe( 'a Hello!' );
			expect( marks( replica ) ).toEqual( [ 'not-sent' ] );
		} );

		it( 'are taken as made when the editor shows the newest document', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			replica.setShownSeq( 0 );
			replica.receive( [ otherEdit( 'a', 1 ) ] );
			replica.setShownSeq( 1 );

			const [ edit ] = replica.authorShown( [ change( 7, 0, '!' ) ] );

			expect( edit.payload.ops ).toEqual( [
				{ retain: 7 },
				{ insert: '!' },
			] );
			expect( shownText( replica ) ).toBe( 'a Hello!' );
		} );

		it( 'are each made on top of the one before', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			replica.setShownSeq( 0 );
			replica.receive( [ otherEdit( 'a', 1 ) ] );

			const edits = replica.authorShown( [
				change( 5, 0, '!' ),
				change( 6, 0, '?' ),
			] );

			expect( edits.map( ( edit ) => edit.payload.ops ) ).toEqual( [
				[ { retain: 7 }, { insert: '!' } ],
				[ { retain: 8 }, { insert: '?' } ],
			] );
			expect( shownText( replica ) ).toBe( 'a Hello!?' );
		} );

		it( 'are set aside by the tab when they clash with such a row', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello world' ) ] );
			replica.setShownSeq( 0 );
			replica.receive( [
				otherRow( 'theirs', 1, changeOps( 6, 5, 'all' ) ),
			] );

			// The editor still shows "Hello world". The person rewrites
			// the word that is gone.
			const [ edit ] = replica.authorShown( [ change( 6, 5, 'there' ) ] );

			expect( edit.heldByTab ).toEqual( {
				reason: 'concurrent-replace-overlap',
				clashSeq: 0,
			} );
			// It is kept as it was made, on the document the editor showed.
			expect( edit.baseSeq ).toBe( 0 );
			expect( edit.payload.ops ).toEqual( changeOps( 6, 5, 'there' ) );
			expect( shownText( replica ) ).toBe( 'Hello all' );
			expect(
				replica.getPredictedHeld().map( ( one ) => one.intentId )
			).toEqual( [ edit.intentId ] );
			expect( editsIn( replica.takeToSend( NO_LIMIT ) ) ).toEqual( [
				edit,
			] );
		} );

		it( 'are left out, with a local answer, when they come to nothing', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello world' ) ] );
			replica.setShownSeq( 0 );
			replica.receive( [
				otherRow( 'theirs', 1, changeOps( 5, 6, '' ) ),
			] );

			expect( replica.authorShown( [ change( 6, 5, '' ) ] ) ).toEqual(
				[]
			);
			expect( replica.getOutgoing() ).toEqual( [] );
			expect( seen.settled ).toHaveLength( 1 );
			expect( seen.settled[ 0 ] ).toMatchObject( {
				status: 'discarded',
				reason: 'already-deleted',
				predicted: null,
			} );
			expect( shownText( replica ) ).toBe( 'Hello' );
		} );

		it( 'need a document, and no edits are no work', () => {
			const { replica, seen } = setUp();

			expect( () =>
				replica.authorShown( [ change( 0, 0, 'x' ) ] )
			).toThrow();

			replica.receive( [ copy( 'Hello' ) ] );

			const changesBefore = seen.changes;

			expect( replica.authorShown( [] ) ).toEqual( [] );
			expect( seen.changes ).toBe( changesBefore );
		} );
	} );

	describe( 'edits worked out on an older document', () => {
		/**
		 * A replica that keeps its history. The person typed "!" at the
		 * end of "Hello", the server stored it, and someone else then put
		 * "a " at the start.
		 *
		 * @return The replica and what it reported.
		 */
		const typedThenOtherEdit = () => {
			const made = setUp();
			const { replica } = made;

			replica.receive( [ copy( 'Hello' ) ] );
			replica.setUndoRetainSeq( 0 );

			const edit = type( replica, '!' );
			const [ sent ] = editsIn( replica.takeToSend( NO_LIMIT ) );

			replica.receive( [ ownRow( sent, 1 ), otherEdit( 'a', 2 ) ] );
			expect( shownText( replica ) ).toBe( 'a Hello!' );

			return { ...made, edit };
		};

		it( 'are moved past every row stored since', () => {
			const { replica } = typedThenOtherEdit();

			// The reverse of the person's edit, on "Hello!": take the
			// sixth letter out.
			const [ undo ] = replica.authorAt( [ change( 5, 1, '' ) ], {
				seq: 1,
			} );

			expect( undo.payload.ops ).toEqual( [
				{ retain: 7 },
				{ delete: 1 },
			] );
			expect( undo.baseSeq ).toBe( 2 );
			expect( shownText( replica ) ).toBe( 'a Hello' );
			expect( marks( replica ) ).toEqual( [ 'not-sent' ] );
		} );

		it( 'are moved past the tab’s own unanswered edits too', () => {
			const { replica } = typedThenOtherEdit();

			type( replica, '?' );
			replica.authorHead( [ change( 0, 0, '> ' ) ] );
			expect( shownText( replica ) ).toBe( '> a Hello!?' );

			const [ undo ] = replica.authorAt( [ change( 5, 1, '' ) ], {
				seq: 1,
			} );

			expect( undo.payload.ops ).toEqual( [
				{ retain: 9 },
				{ delete: 1 },
			] );
			expect( shownText( replica ) ).toBe( '> a Hello?' );
		} );

		it( 'carry the transaction they are given', () => {
			const { replica } = typedThenOtherEdit();
			const [ undo ] = replica.authorAt( [ change( 5, 1, '' ) ], {
				seq: 1,
				txnId: 'undo-1',
			} );

			expect( undo.txnId ).toBe( 'undo-1' );
		} );

		it( 'are set aside by the tab when a row by someone else clashes with them', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			replica.setUndoRetainSeq( 0 );

			const [ made ] = replica.authorHead( [ change( 5, 0, ' world' ) ] );
			const [ sent ] = editsIn( replica.takeToSend( NO_LIMIT ) );

			expect( sent.intentId ).toBe( made.intentId );
			// Someone else then rewrote the word the person had typed.
			replica.receive( [
				ownRow( sent, 1 ),
				otherRow( 'theirs', 2, changeOps( 6, 5, 'all' ) ),
			] );
			expect( shownText( replica ) ).toBe( 'Hello all' );

			// The reverse of the person's edit removes " world".
			const [ undo ] = replica.authorAt( [ change( 5, 6, '' ) ], {
				seq: 1,
			} );

			expect( undo.heldByTab ).toEqual( {
				reason: 'concurrent-replace-overlap',
				clashSeq: 1,
			} );
			expect( shownText( replica ) ).toBe( 'Hello all' );
		} );

		it( 'are worked out on the oldest document the replica holds when the position is older', () => {
			const { replica } = setUp();

			// The replica started from a later whole copy.
			replica.receive( [ copy( 'Hello', 40 ) ] );
			replica.setUndoRetainSeq( 0 );
			replica.receive( [ otherEdit( 'a', 41 ) ] );

			const [ edit ] = replica.authorAt( [ change( 0, 1, '' ) ], {
				seq: 3,
			} );

			// Taken as made on "Hello", and moved past the row since.
			expect( edit.payload.ops ).toEqual( [
				{ retain: 2 },
				{ delete: 1 },
			] );
			expect( shownText( replica ) ).toBe( 'a ello' );
		} );
	} );

	describe( 'what is lost when the room is given up', () => {
		it( 'is every unanswered update, an unsent edit as it would be sent now', () => {
			const { replica } = setUp();

			expect( replica.getUnansweredUpdates() ).toEqual( [] );
			replica.receive( [ copy( 'Hello' ) ] );
			expect( replica.getUnansweredUpdates() ).toEqual( [] );

			type( replica, '!' );

			const [ sent ] = replica.takeToSend( NO_LIMIT );
			const waiting = type( replica, '?' );

			replica.resolveProposal( 'item-1', 'dismissed' );
			replica.receive( [ otherEdit( 'a', 1 ) ] );

			const updates = replica.getUnansweredUpdates();

			expect( updates.map( ( update ) => update.type ) ).toEqual( [
				INTENT_LOG_UPDATE_TYPES.INTENT,
				INTENT_LOG_UPDATE_TYPES.INTENT,
				INTENT_LOG_UPDATE_TYPES.DECIDED,
			] );
			// The sent edit as it was sent.
			expect( updates[ 0 ] ).toEqual( sent );
			// The waiting edit as the row left it.
			expect( JSON.parse( updates[ 1 ].data ) ).toMatchObject( {
				intentId: waiting.intentId,
				payload: {
					ops: [ { retain: 8 }, { insert: '?' } ],
				},
			} );
			// Reading them does not send them.
			expect( marks( replica ) ).toEqual( [
				'in-flight',
				'not-sent',
				'not-sent',
			] );
		} );
	} );

	describe( 'rows from the server', () => {
		it( 'takes a run of edits in one step', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, '!' );

			const changesBefore = seen.changes;

			replica.receive( [
				otherEdit( 'a', 1 ),
				otherEdit( 'b', 2 ),
				otherEdit( 'c', 3 ),
			] );

			expect( seen.acceptedRuns ).toEqual( [ 3 ] );
			expect( seen.changes ).toBe( changesBefore + 1 );
			expect( shownText( replica ) ).toBe( 'c b a Hello!' );
			expect( replica.getClient()?.cursor ).toBe( 3 );
		} );

		it( 'skips a row it has already, also inside one answer', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			replica.receive( [ otherEdit( 'a', 1 ) ] );
			replica.receive( [ otherEdit( 'a', 1 ), otherEdit( 'b', 2 ) ] );

			expect( shownText( replica ) ).toBe( 'b a Hello' );
			expect( replica.takeRestartRequest() ).toBe( false );
		} );

		it( 'asks to start over when a row is missing, and applies nothing more', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			replica.receive( [
				otherEdit( 'a', 1 ),
				otherEdit( 'c', 3 ),
				otherEdit( 'd', 4 ),
			] );

			expect( shownText( replica ) ).toBe( 'a Hello' );
			expect( replica.takeRestartRequest() ).toBe( true );
			expect( replica.takeRestartRequest() ).toBe( false );
		} );

		it( 'takes the person’s own stored edit as its answer', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const edit = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ ownRow( edit, 1 ) ] );

			expect( replica.getState() ).toBe( 'in-step' );
			expect( replica.getOutgoing() ).toEqual( [] );
			expect( shownText( replica ) ).toBe( 'Hello!' );
		} );

		it( 'tells the owner the verdict from the row, and not again when an answer repeats it', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const edit = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			// The server sends no answer for an edit it stored a row for.
			replica.receive( [ ownRow( edit, 1 ) ] );

			expect( seen.settled ).toEqual( [
				{
					intentId: edit.intentId,
					status: 'applied',
					predicted: { status: 'applied' },
				},
			] );

			// An answer that says the same adds nothing.
			replica.receiveAnswers( [
				{ intentId: edit.intentId, status: 'applied' },
			] );
			expect( seen.settled ).toHaveLength( 1 );
		} );

		it( 'tells the owner an answer that says something else than the row did', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const edit = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ ownRow( edit, 1 ) ] );
			// The server stored the edit and threw it away at once. It
			// sends that verdict, because the edit row does not tell it.
			replica.receiveAnswers( [
				{
					intentId: edit.intentId,
					status: 'discarded',
					reason: 'already-removed',
				},
			] );

			expect( seen.settled.map( ( settled ) => settled.status ) ).toEqual(
				[ 'applied', 'discarded' ]
			);
		} );

		it( 'says nothing about a row by someone else', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ), otherEdit( 'a', 1 ) ] );

			expect( seen.settled ).toEqual( [] );
		} );
	} );

	describe( 'an answer', () => {
		it( 'takes the edit off the list, and an edit thrown away off the screen', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const edit = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receiveAnswers( [
				{
					intentId: edit.intentId,
					status: 'discarded',
					reason: 'invalid-payload',
				},
			] );

			expect( replica.getState() ).toBe( 'in-step' );
			expect( shownText( replica ) ).toBe( 'Hello' );
			expect( seen.settled ).toHaveLength( 1 );
		} );

		it( 'for an edit that is not in the list changes nothing', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, '!' );
			replica.receiveAnswers( [
				{ intentId: 'someone-else', status: 'applied' },
			] );

			expect( replica.getState() ).toBe( 'waiting' );
			expect( shownText( replica ) ).toBe( 'Hello!' );
		} );
	} );

	describe( 'a lost connection', () => {
		it( 'makes everything on its way go out again, and newer edits wait for its answer', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const first = type( replica, 'a' );

			replica.takeToSend( NO_LIMIT );

			const second = type( replica, 'b' );
			const announcedBefore = seen.workWaiting;

			replica.connectionLost();

			expect( marks( replica ) ).toEqual( [ 'send-again', 'not-sent' ] );
			expect( seen.workWaiting ).toBe( announcedBefore + 1 );
			expect( replica.hasWorkToSend() ).toBe( true );
			// Only its answer can tell whether the server has it, so the
			// newer edit keeps waiting.
			expect(
				editsIn( replica.takeToSend( NO_LIMIT ) ).map(
					( edit ) => edit.intentId
				)
			).toEqual( [ first.intentId ] );

			replica.receive( [ ownRow( first, 1 ) ] );
			expect(
				editsIn( replica.takeToSend( NO_LIMIT ) ).map(
					( edit ) => edit.intentId
				)
			).toEqual( [ second.intentId ] );
		} );
	} );

	describe( 'a reset', () => {
		it( 'is taken at once when nothing is unanswered', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			replica.receive( [ copy( 'Newer', 40 ) ] );

			expect( seen.resets ).toBe( 1 );
			expect( seen.recoveries ).toEqual( [] );
			expect( shownText( replica ) ).toBe( 'Newer' );
			expect( replica.getClient()?.cursor ).toBe( 40 );
		} );

		it( 'is taken at once when no edit was ever sent, and the edits are handed over to be made again', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, '!' );
			replica.receive( [ copy( 'Newer', 40 ), otherEdit( 'a', 41 ) ] );

			expect( replica.getState() ).toBe( 'in-step' );
			expect( replica.getOutgoing() ).toEqual( [] );
			expect( shownText( replica ) ).toBe( 'a Newer' );
			expect( seen.recoveries ).toHaveLength( 1 );

			// The difference to make again: "!" at the end of "Hello",
			// to be sent at the position after the rows of that answer.
			const [ { base, target, seq } ] = seen.recoveries;

			expect( contentText( base, 'p1' ) ).toBe( 'Hello' );
			expect( contentText( target, 'p1' ) ).toBe( 'Hello!' );
			expect( seq ).toBe( 41 );
		} );

		it( 'waits while an edit that was sent has no answer, and keeps later rows behind it', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const sent = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ copy( 'Newer', 40 ), otherEdit( 'a', 41 ) ] );

			expect( replica.getState() ).toBe( 'reset-waiting' );
			expect( seen.resets ).toBe( 0 );
			expect( shownText( replica ) ).toBe( 'Hello!' );

			// A key typed now shows, is not announced and is not sent.
			const announcedBefore = seen.workWaiting;

			type( replica, '?' );
			expect( shownText( replica ) ).toBe( 'Hello!?' );
			expect( seen.workWaiting ).toBe( announcedBefore );
			expect( replica.hasWorkToSend() ).toBe( false );
			expect( replica.takeToSend( NO_LIMIT ) ).toEqual( [] );

			// The server refuses the edit that was sent. It stays on
			// screen until the reset is taken, which is now.
			replica.receiveAnswers( [
				{
					intentId: sent.intentId,
					status: 'discarded',
					reason: 'stale-base',
				},
			] );

			expect( seen.resets ).toBe( 1 );
			expect( replica.getState() ).toBe( 'in-step' );
			expect( shownText( replica ) ).toBe( 'a Newer' );
			expect( seen.recoveries ).toHaveLength( 1 );
			expect( contentText( seen.recoveries[ 0 ].base, 'p1' ) ).toBe(
				'Hello'
			);
			expect( contentText( seen.recoveries[ 0 ].target, 'p1' ) ).toBe(
				'Hello!?'
			);
		} );

		it( 'does not make an edit again that the server says it stored', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const sent = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ copy( 'Hello!', 40 ) ] );
			replica.receiveAnswers( [
				{ intentId: sent.intentId, status: 'applied' },
			] );

			expect( replica.getState() ).toBe( 'in-step' );
			expect( seen.recoveries ).toEqual( [] );
			expect( shownText( replica ) ).toBe( 'Hello!' );
		} );

		it( 'takes the row of an edit it sent as the answer while it waits', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const sent = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			// The row of the tab's own edit arrives behind the newer
			// copy. No answer follows: the row is the answer.
			replica.receive( [ copy( 'Hello', 40 ), ownRow( sent, 41 ) ] );

			expect( replica.getState() ).toBe( 'in-step' );
			expect( seen.resets ).toBe( 1 );
			expect( seen.recoveries ).toEqual( [] );
			expect( shownText( replica ) ).toBe( 'Hello!' );
			expect( seen.settled.map( ( settled ) => settled.status ) ).toEqual(
				[ 'applied' ]
			);
		} );

		it( 'sends an edit again after a lost connection while it waits, to get its answer', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const sent = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ copy( 'Newer', 40 ) ] );
			type( replica, '?' );
			replica.connectionLost();

			expect( replica.getState() ).toBe( 'reset-waiting' );
			expect(
				replica
					.takeToSend( NO_LIMIT )
					.map( ( update ) => JSON.parse( update.data ).intentId )
			).toEqual( [ sent.intentId ] );
		} );

		it( 'is replaced by a newer one that arrives while it waits', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const sent = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ copy( 'Newer', 40 ), otherEdit( 'a', 41 ) ] );
			replica.receive( [ copy( 'Newest', 90 ), otherEdit( 'b', 91 ) ] );
			replica.receiveAnswers( [
				{
					intentId: sent.intentId,
					status: 'discarded',
					reason: 'stale-base',
				},
			] );

			expect( shownText( replica ) ).toBe( 'b Newest' );
			expect( replica.getClient()?.cursor ).toBe( 91 );
		} );

		it( 'stops waiting when the time limit passes, and counts an edit the server had stored after all', () => {
			const { replica, seen } = setUp();
			const warn = jest
				.spyOn( console, 'warn' )
				.mockImplementation( () => {} );

			replica.receive( [ copy( 'Hello' ) ] );

			const sent = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ copy( 'Newer', 40 ) ] );

			jest.advanceTimersByTime( RESET_WAIT_LIMIT_MS - 1 );
			expect( replica.getState() ).toBe( 'reset-waiting' );

			jest.advanceTimersByTime( 1 );
			expect( replica.getState() ).toBe( 'in-step' );
			expect( shownText( replica ) ).toBe( 'Newer' );
			expect( seen.recoveries ).toHaveLength( 1 );
			expect( replica.getDoubledAfterResetCount() ).toBe( 0 );

			replica.receiveAnswers( [
				{ intentId: sent.intentId, status: 'applied' },
			] );
			expect( replica.getDoubledAfterResetCount() ).toBe( 1 );
			expect( warn ).toHaveBeenCalledTimes( 1 );
			warn.mockRestore();
		} );

		it( 'lets what was held back go out once it is taken', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const sent = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ copy( 'Newer', 40 ) ] );
			replica.resolveProposal( 'item-1', 'dismissed' );

			const announcedBefore = seen.workWaiting;

			expect( replica.hasWorkToSend() ).toBe( false );
			replica.receiveAnswers( [
				{
					intentId: sent.intentId,
					status: 'discarded',
					reason: 'stale-base',
				},
			] );

			expect( seen.workWaiting ).toBe( announcedBefore + 1 );
			expect(
				replica.takeToSend( NO_LIMIT ).map( ( update ) => update.type )
			).toEqual( [ INTENT_LOG_UPDATE_TYPES.DECIDED ] );
		} );
	} );

	describe( 'a room that starts over', () => {
		it( 'drops the document, the list and a reset that waits', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			type( replica, '!' );
			replica.takeToSend( NO_LIMIT );
			replica.receive( [ copy( 'Newer', 40 ) ] );
			replica.restart();

			expect( replica.getState() ).toBe( 'no-document' );
			expect( replica.getOutgoing() ).toEqual( [] );
			expect( seen.resets ).toBe( 1 );

			jest.advanceTimersByTime( RESET_WAIT_LIMIT_MS );
			expect( replica.getState() ).toBe( 'no-document' );

			replica.receive( [ copy( 'Fresh' ) ] );
			expect( shownText( replica ) ).toBe( 'Fresh' );
		} );
	} );

	describe( 'undo of edits that have no answer', () => {
		it( 'takes edits that were never sent off the list and sends nothing', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const edit = type( replica, '!' );

			expect( replica.cancel( [ edit.intentId ] ) ).toBe( true );
			expect( replica.getOutgoing() ).toEqual( [] );
			expect( shownText( replica ) ).toBe( 'Hello' );
			// Nobody else will answer for it.
			expect( seen.settled ).toEqual( [
				{
					intentId: edit.intentId,
					status: 'discarded',
					reason: 'canceled',
					predicted: null,
				},
			] );
		} );

		it( 'sends a cancellation after edits that are on their way', () => {
			const { replica, seen } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const edit = type( replica, '!' );

			replica.takeToSend( NO_LIMIT );

			expect( replica.cancel( [ edit.intentId ] ) ).toBe( true );
			expect( shownText( replica ) ).toBe( 'Hello' );
			expect( seen.settled ).toEqual( [] );
			expect(
				replica.takeToSend( NO_LIMIT ).map( ( update ) => update.type )
			).toEqual( [ INTENT_LOG_UPDATE_TYPES.CANCEL ] );

			// The server's answer takes the cancellation off the list.
			replica.receiveAnswers( [
				{ intentId: `cancel-${ edit.intentId }`, status: 'applied' },
			] );
			expect( replica.getOutgoing() ).toEqual( [] );
		} );

		it( 'is refused for an edit the server answered, and while a reset waits', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );

			const answered = type( replica, 'a' );

			replica.takeToSend( NO_LIMIT );
			replica.receiveAnswers( [
				{ intentId: answered.intentId, status: 'applied' },
			] );
			expect( replica.cancel( [ answered.intentId ] ) ).toBe( false );

			const sent = type( replica, 'b' );

			replica.takeToSend( NO_LIMIT );
			replica.receive( [ copy( 'Newer', 40 ) ] );
			expect( replica.cancel( [ sent.intentId ] ) ).toBe( false );
		} );
	} );

	describe( 'the list of review items', () => {
		/**
		 * A row for an edit of another person that the server set aside.
		 *
		 * @param id The edit's id.
		 * @return The row.
		 */
		const heldByTab = ( id: string ): EngineUpdate => ( {
			data: JSON.stringify( {
				intent: createIntent(
					'edit_text',
					{
						syncId: 'p1',
						field: 'content',
						ops: [ { insert: 'x' } ],
					},
					{ authorTabId: 'u2c22', baseSeq: 0, intentId: id }
				),
				authorTabId: 'u2c22',
				reason: 'concurrent-replace-overlap',
			} ),
			type: INTENT_LOG_UPDATE_TYPES.HELD,
		} );
		const decided = ( id: string ): EngineUpdate => ( {
			data: JSON.stringify( { heldEditId: id, decision: 'dismissed' } ),
			type: INTENT_LOG_UPDATE_TYPES.DECIDED,
		} );

		it( 'drops an item when its decision arrives, and a repeated row does not bring it back', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ), heldByTab( 'item-1' ) ] );
			expect( replica.getOpenProposals() ).toHaveLength( 1 );

			replica.receive( [ decided( 'item-1' ) ] );
			expect( replica.getProposals() ).toEqual( [] );

			replica.receive( [ heldByTab( 'item-1' ) ] );
			expect( replica.getProposals() ).toEqual( [] );
		} );

		it( 'keeps an item this tab decided until the server confirms, and opens it again when the server refuses', () => {
			const { replica } = setUp();

			replica.receive( [
				copy( 'Hello' ),
				heldByTab( 'item-1' ),
				heldByTab( 'item-2' ),
			] );
			replica.resolveProposal( 'item-1', 'dismissed' );
			replica.resolveProposal( 'item-2', 'dismissed' );
			expect( replica.getOpenProposals() ).toEqual( [] );
			expect( replica.getProposals() ).toHaveLength( 2 );

			replica.receiveAnswers( [
				{ intentId: 'item-1', status: 'decided' },
				{
					intentId: 'item-2',
					status: 'refused',
					reason: 'not-allowed',
				},
			] );
			expect(
				replica
					.getOpenProposals()
					.map( ( proposal ) => proposal.intent.intentId )
			).toEqual( [ 'item-2' ] );
			expect( replica.getProposals() ).toHaveLength( 1 );
		} );

		it( 'is emptied when the room starts over, because the new room sends its own', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ), heldByTab( 'item-1' ) ] );
			replica.restart();
			expect( replica.getProposals() ).toEqual( [] );

			// The same room read again from its first row lists it again.
			replica.receive( [ copy( 'Hello' ), heldByTab( 'item-1' ) ] );
			expect( replica.getOpenProposals() ).toHaveLength( 1 );
		} );
	} );

	describe( 'a row with no number', () => {
		it( 'is taken as the next one, and skipped when the history holds it already', () => {
			const { replica } = setUp();
			const row: EngineUpdate = {
				data: JSON.stringify(
					createIntent(
						'edit_text',
						{
							syncId: 'p1',
							field: 'content',
							ops: [ { insert: 'a ' } ],
						},
						{ authorTabId: 'u2c22', baseSeq: 0, intentId: 'a' }
					)
				),
				type: INTENT_LOG_UPDATE_TYPES.INTENT,
			};

			replica.receive( [ copy( 'Hello' ) ] );
			// Something keeps the history: the editor still shows the
			// first document.
			replica.setShownSeq( 0 );
			replica.receive( [ row, row ] );
			replica.receive( [ row ] );

			expect( shownText( replica ) ).toBe( 'a Hello' );
			expect( replica.getClient()?.cursor ).toBe( 1 );
		} );
	} );

	describe( 'a review decision', () => {
		it( 'joins the list and leaves it with the server’s answer', () => {
			const { replica } = setUp();

			replica.receive( [ copy( 'Hello' ) ] );
			replica.resolveProposal( 'item-1', 'dismissed' );

			expect( replica.getState() ).toBe( 'in-step' );
			expect( replica.takeToSend( NO_LIMIT ) ).toHaveLength( 1 );

			replica.connectionLost();
			expect( replica.takeToSend( NO_LIMIT ) ).toHaveLength( 1 );

			replica.receiveAnswers( [
				{ intentId: 'item-1', status: 'decided' },
			] );
			expect( replica.getOutgoing() ).toEqual( [] );
		} );
	} );
} );
