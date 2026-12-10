/**
 * External dependencies
 */
import { describe, expect, it } from '@jest/globals';

/**
 * Internal dependencies
 */
import {
	createIntentLogSession,
	INTENT_LOG_UPDATE_TYPES,
	type IntentLogSession,
} from '../../../src/engines/intent-log-session';
import {
	createDocument,
	getBlock,
} from '../../../src/engines/intent-log/document.js';
import { changeOps } from '../../../src/engines/intent-log/text-ops.js';
import type {
	IntentEnvelope,
	TextOp,
} from '../../../src/engines/intent-log/engine-types';
import {
	deriveInverse,
	deriveInverses,
} from '../../../src/engines/intent-log-undo';
import { createUndoHistory } from '../../../src/editor/undo-history';
import {
	connectToWire,
	createWireServer,
	type WireLinkOptions,
	type WireServer,
} from './wire';

/*
 * What undo sends: the reverse of the person's own accepted edits, worked
 * out against the room's history. These tests make edits of many kinds
 * and check the server's document after undo and redo.
 *
 * How steps are grouped, and what happens while the server has not
 * answered yet, is in undo-history.test.ts.
 */

const GENESIS_BLOCKS = [
	{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello world' },
	{
		syncId: 'q1',
		blockType: 'core/quote',
		fields: {
			content: { text: 'To be or not to be' },
			citation: { text: 'Shakespeare' },
		},
	},
];

const connect = (
	wire: WireServer,
	session: IntentLogSession,
	options: WireLinkOptions = {}
) => connectToWire( wire, session, options );

/**
 * One tab with an undo history, connected to a server.
 *
 * @param userId   The user's id.
 * @param clientId The tab's client id.
 * @param options  How the tab's connection sends.
 * @return The pieces a test drives.
 */
function harness( userId = 1, clientId = 11, options: WireLinkOptions = {} ) {
	const wire = createWireServer( GENESIS_BLOCKS );
	const session = createIntentLogSession( { userId, clientId } );
	const link = connect( wire, session, options );
	const history = createUndoHistory();

	history.attach( session, () => {} );
	link.settle();

	/**
	 * Makes a local edit as one undo step, the way the provider does for
	 * a completed change.
	 *
	 * @param intents The edits.
	 * @return The edits as the session sent them.
	 */
	const edit = (
		intents: Array< { type: string; payload: Record< string, unknown > } >
	) => {
		const envelopes = session.authorFromEditor( intents );

		history.record( session, envelopes, true );

		return envelopes;
	};
	const undo = {
		undo: () => history.undo( session ),
		redo: () => history.redo( session ),
		reset: () => history.reset(),
	};
	const serverText = ( syncId: string, field = 'content' ) =>
		getBlock( wire.doc(), syncId )?.fields[ field ]?.text;

	return { wire, session, link, undo, edit, serverText };
}

describe( 'undo: the reverse of one text edit', () => {
	const before = createDocument( [
		{ syncId: 'p1', blockType: 'core/paragraph', text: 'The quick fox' },
		{ syncId: 'p2', blockType: 'core/paragraph', text: 'jumps' },
	] );
	/**
	 * A stored text edit of the first paragraph.
	 *
	 * @param ops The steps.
	 * @return The row.
	 */
	const stored = ( ops: TextOp[] ): IntentEnvelope => ( {
		intentId: 'edit',
		authorTabId: 'u1c11',
		baseSeq: 0,
		txnId: null,
		type: 'edit_text',
		payload: { syncId: 'p1', field: 'content', ops },
	} );
	const reverseOf = ( ops: TextOp[] ) =>
		deriveInverse( stored( ops ), before, before );

	it( 'removes the text an insert added', () => {
		// "brown " went in before "fox".
		expect( reverseOf( [ { retain: 10 }, { insert: 'brown ' } ] ) ).toEqual(
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: [ { retain: 10 }, { delete: 6 } ],
				},
			}
		);
	} );

	it( 'puts back the text a delete removed, read from the document before it', () => {
		// "quick " came out. The edit does not say what it removed.
		expect( reverseOf( [ { retain: 4 }, { delete: 6 } ] ) ).toEqual( {
			type: 'edit_text',
			payload: {
				syncId: 'p1',
				field: 'content',
				ops: [ { retain: 4 }, { insert: 'quick ' } ],
			},
		} );
	} );

	it( 'swaps the two texts of a rewrite', () => {
		// "quick" was selected and "fast" typed over it.
		expect(
			reverseOf( [ { retain: 4 }, { insert: 'fast' }, { delete: 5 } ] )
		).toEqual( {
			type: 'edit_text',
			payload: {
				syncId: 'p1',
				field: 'content',
				ops: [ { retain: 4 }, { insert: 'quick' }, { delete: 4 } ],
			},
		} );
	} );

	it( 'reverses an edit with several changes in one go', () => {
		// "The" became "A", and "!" went in at the end.
		expect(
			reverseOf( [
				{ insert: 'A' },
				{ delete: 3 },
				{ retain: 10 },
				{ insert: '!' },
			] )?.payload.ops
		).toEqual( [
			{ insert: 'The' },
			{ delete: 1 },
			{ retain: 10 },
			{ delete: 1 },
		] );
	} );

	it( 'has no reverse for steps it cannot read', () => {
		expect( reverseOf( [] ) ).toBeNull();
		expect( reverseOf( [ { retain: 3 } ] ) ).toBeNull();
	} );

	it( 'turns off the format an edit turned on', () => {
		// "quick" became bold.
		expect(
			reverseOf( [
				{ retain: 4 },
				{ retain: 5, attributes: { bold: true } },
			] )?.payload.ops
		).toEqual( [
			{ retain: 4 },
			{ retain: 5, attributes: { bold: null } },
		] );
	} );

	it( 'has no reverse for a format turned off where the text did not have it', () => {
		// Bold is turned off for "quick", which was not bold. The edit
		// changed nothing, so there is nothing to undo. A reverse that
		// said "off" once more would take away bold that someone else
		// added in the meantime.
		expect(
			reverseOf( [
				{ retain: 4 },
				{ retain: 5, attributes: { bold: null } },
			] )
		).toBeNull();
	} );

	it( 'reverses the parts of an edit that a split divided, the last part first', () => {
		// One removal that reaches from the first paragraph into the
		// second: "fox" and "ju".
		const divided: IntentEnvelope = {
			...stored( [ { retain: 10 }, { delete: 5 } ] ),
			payloadParts: [
				{
					syncId: 'p1',
					field: 'content',
					ops: [ { retain: 10 }, { delete: 3 } ],
				},
				{ syncId: 'p2', field: 'content', ops: [ { delete: 2 } ] },
			],
		};

		expect( deriveInverses( divided, before, before ) ).toEqual( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p2',
					field: 'content',
					ops: [ { insert: 'ju' } ],
				},
			},
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: [ { retain: 10 }, { insert: 'fox' } ],
				},
			},
		] );
	} );
} );

describe( 'undo: the reverse edits', () => {
	it.each( [
		// The format covers "lo wo". The delete removes it.
		[
			'format',
			[
				{ retain: 3 },
				{ retain: 5, attributes: { bold: true as const } },
			],
		],
		[ 'delete', changeOps( 3, 5, '' ) ],
	] )(
		'undo and redo keep a %s that a split divided in one piece',
		( kind, ops ) => {
			const { wire, session, link, undo, edit, serverText } = harness();
			const peer = createIntentLogSession( { userId: 2, clientId: 22 } );
			const peerLink = connect( wire, peer );
			peerLink.poll();
			// Both edits are authored against the unsplit text; the split arrives first.
			edit( [
				{
					type: 'edit_text',
					payload: { syncId: 'p1', field: 'content', ops },
				},
			] );
			peer.author( 'split_block', {
				syncId: 'p1',
				field: 'content',
				offset: 5,
				newSyncId: 'tail',
			} );
			peerLink.poll();
			link.settle();
			const expected = wire.doc();
			const serverFormats = ( syncId: string ) =>
				getBlock( wire.doc(), syncId )?.fields.content?.formats;
			if ( kind === 'delete' ) {
				expect( serverText( 'p1' ) ).toBe( 'Hel' );
				expect( serverText( 'tail' ) ).toBe( 'rld' );
			} else {
				// "lo" in the first block and " wo" in the second.
				expect( serverFormats( 'p1' ) ).toEqual( [
					{ start: 3, end: 5, format: 'bold' },
				] );
				expect( serverFormats( 'tail' ) ).toEqual( [
					{ start: 0, end: 3, format: 'bold' },
				] );
			}
			undo.undo();
			link.settle();
			expect( serverText( 'p1' ) ).toBe( 'Hello' );
			expect( serverText( 'tail' ) ).toBe( ' world' );
			expect( serverFormats( 'p1' ) ).toEqual( [] );
			expect( serverFormats( 'tail' ) ).toEqual( [] );
			undo.redo();
			link.settle();
			expect( wire.doc() ).toEqual( expected );
			expect( session.getDocument() ).toEqual( expected );
		}
	);

	it( 'redo holds back every slice when a peer changed one selected range', () => {
		// The reverse edits of one step must reach the server in one
		// request for it to treat them as one. This tab sends when it is
		// polled, so they do.
		const { wire, session, link, undo, edit, serverText } = harness(
			1,
			11,
			{ takes: 'when-polled' }
		);
		const peer = createIntentLogSession( { userId: 2, clientId: 22 } );
		const peerLink = connect( wire, peer );
		peerLink.poll();
		edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					// Removes "lo wo".
					ops: changeOps( 3, 5, '' ),
				},
			},
		] );
		peer.author( 'split_block', {
			syncId: 'p1',
			field: 'content',
			offset: 5,
			newSyncId: 'tail',
		} );
		peerLink.poll();
		link.settle();
		undo.undo();
		link.settle();
		peerLink.poll();
		peer.author( 'edit_text', {
			syncId: 'tail',
			field: 'content',
			ops: changeOps( 1, 0, 'PEER' ),
		} );
		peerLink.poll();
		link.settle();
		undo.redo();
		const results = link.settle();
		expect(
			results?.filter( ( result ) => result.status === 'held' )
		).toHaveLength( 2 );
		expect( serverText( 'p1' ) ).toBe( 'Hello' );
		expect( serverText( 'tail' ) ).toBe( ' PEERworld' );
		// The tab shows the same: nothing of the redo is on screen.
		expect( session.getDocument() ).toEqual( wire.doc() );
	} );

	it( 'a settled text edit undoes and redoes, converging on the server', () => {
		const { link, undo, edit, serverText } = harness();

		edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 11, 0, ' EDIT' ),
				},
			},
		] );
		// Not yet settled — but undoable anyway: a fully-pending unit is
		// CANCELABLE, so hasUndo no longer waits for the settle
		// round trip.
		link.settle();
		expect( serverText( 'p1' ) ).toBe( 'Hello world EDIT' );

		undo.undo();
		link.settle();
		expect( serverText( 'p1' ) ).toBe( 'Hello world' );

		undo.redo();
		link.settle();
		expect( serverText( 'p1' ) ).toBe( 'Hello world EDIT' );
	} );

	it( 'undo inside the settle window CANCELS the pending unit', () => {
		const { session, link, undo, edit, serverText } = harness();

		edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 11, 0, ' EDIT' ),
				},
			},
		] );
		expect( session.getPendingCount() ).toBe( 1 );

		// Undo BEFORE any poll: the intent cancels instead of no-oping.
		expect( undo.undo() ).toBe( true );
		expect( session.getPendingCount() ).toBe( 0 );

		// The queued intent and its cancel travel in the SAME batch: the
		// server drops the pair and the edit never lands.
		link.settle();
		expect( serverText( 'p1' ) ).toBe( 'Hello world' );
	} );

	it( 'a cancel that lost the race resurrects the unit as a settled undo candidate', () => {
		const { wire, session, link, undo, edit, serverText } = harness();

		const envelopes = edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 11, 0, ' EDIT' ),
				},
			},
		] );

		// The intent reaches the server out-of-band (its POST was already
		// in flight when the user pressed undo).
		wire.ingest(
			[
				{
					data: JSON.stringify( envelopes[ 0 ] ),
					type: INTENT_LOG_UPDATE_TYPES.INTENT,
				},
			],
			envelopes[ 0 ].authorTabId
		);

		// Local cancel still succeeds (no ack processed yet)…
		expect( undo.undo() ).toBe( true );
		expect( session.getPendingCount() ).toBe( 0 );

		// …but the wire copy was ingested: the poll redelivers the intent
		// (idempotent), the cancel acks too-late, the accepted row
		// resurrects the effect, and the unit returns to the stack as a
		// normal settled candidate.
		link.settle();
		expect( serverText( 'p1' ) ).toBe( 'Hello world EDIT' );

		// The second undo inverts it the ordinary way.
		undo.undo();
		link.settle();
		expect( serverText( 'p1' ) ).toBe( 'Hello world' );
	} );

	it( 'cancellation is all-or-nothing: a settled unit does not cancel', () => {
		const { session, link, edit } = harness();

		const envelopes = edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 11, 0, ' EDIT' ),
				},
			},
		] );
		link.settle(); // Settles: outbox empty.

		expect(
			session.cancelPendingIntents(
				envelopes.map( ( envelope ) => envelope.intentId )
			)
		).toBe( false );
	} );

	it( 'undo reverts only this client, transformed over a peer row that shifted the text', () => {
		const alice = harness( 1, 11 );
		const bobSession = createIntentLogSession( {
			userId: 2,
			clientId: 22,
		} );
		const bobLink = connect( alice.wire, bobSession );
		bobLink.poll();

		alice.edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 11, 0, ' ALICE' ),
				},
			},
		] );
		alice.link.settle();

		// Bob prepends BEFORE Alice's range, shifting it by four.
		bobLink.poll();
		bobSession.authorHead( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 0, 0, 'BOB ' ),
				},
			},
		] );
		bobLink.poll();
		alice.link.settle();
		expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello world ALICE' );

		alice.undo.undo();
		alice.link.settle();
		// Alice's words came out; Bob's survived the rebase.
		expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello world' );
	} );

	describe( 'after someone else typed earlier in the same paragraph', () => {
		/**
		 * Alice makes one change to "Hello world", and the server stores
		 * it. Then Bob puts "BOB " at the start of the paragraph.
		 *
		 * @param ops Alice's change.
		 * @return Alice's tab.
		 */
		const aliceThenBob = ( ops: TextOp[] ) => {
			const alice = harness( 1, 11 );
			const bobSession = createIntentLogSession( {
				userId: 2,
				clientId: 22,
			} );
			const bobLink = connect( alice.wire, bobSession );

			bobLink.poll();
			alice.edit( [
				{
					type: 'edit_text',
					payload: { syncId: 'p1', field: 'content', ops },
				},
			] );
			alice.link.settle();
			bobLink.poll();
			bobSession.author( 'edit_text', {
				syncId: 'p1',
				field: 'content',
				ops: [ { insert: 'BOB ' } ],
			} );
			bobLink.poll();
			alice.link.settle();

			return alice;
		};
		/**
		 * The paragraph as Alice's tab shows it.
		 *
		 * @param alice Alice's tab.
		 * @return The text.
		 */
		const shownText = ( alice: ReturnType< typeof harness > ) => {
			const doc = alice.session.getDocument();

			return doc ? getBlock( doc, 'p1' )?.fields.content.text : undefined;
		};

		it( 'undo takes out the letters an insert added, and redo puts them back there', () => {
			const alice = aliceThenBob( changeOps( 5, 0, ', dear' ) );

			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello, dear world' );

			alice.undo.undo();
			expect( shownText( alice ) ).toBe( 'BOB Hello world' );
			alice.link.settle();
			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello world' );

			alice.undo.redo();
			alice.link.settle();
			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello, dear world' );
			expect( shownText( alice ) ).toBe( 'BOB Hello, dear world' );
		} );

		it( 'undo puts removed letters back where they were, and redo removes the same letters', () => {
			// Alice removed "world".
			const alice = aliceThenBob( changeOps( 6, 5, '' ) );

			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello ' );

			alice.undo.undo();
			expect( shownText( alice ) ).toBe( 'BOB Hello world' );
			alice.link.settle();
			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello world' );

			alice.undo.redo();
			alice.link.settle();
			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello ' );
			expect( shownText( alice ) ).toBe( 'BOB Hello ' );
		} );

		it( 'undo puts a rewritten word back, and redo rewrites the same word', () => {
			// Alice selected "world" and typed "there".
			const alice = aliceThenBob( changeOps( 6, 5, 'there' ) );

			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello there' );

			alice.undo.undo();
			expect( shownText( alice ) ).toBe( 'BOB Hello world' );
			alice.link.settle();
			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello world' );

			alice.undo.redo();
			alice.link.settle();
			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello there' );
			expect( shownText( alice ) ).toBe( 'BOB Hello there' );
		} );

		it( 'undo lands on the right letters when the other person’s row arrives after it was asked for', () => {
			// Alice's edit is stored. Bob's text is stored too, but has
			// not reached Alice when she presses undo.
			const alice = harness( 1, 11 );
			const bobSession = createIntentLogSession( {
				userId: 2,
				clientId: 22,
			} );
			const bobLink = connect( alice.wire, bobSession );

			bobLink.poll();
			alice.edit( [
				{
					type: 'edit_text',
					payload: {
						syncId: 'p1',
						field: 'content',
						ops: changeOps( 6, 5, 'there' ),
					},
				},
			] );
			alice.link.settle();
			bobLink.poll();
			bobSession.author( 'edit_text', {
				syncId: 'p1',
				field: 'content',
				ops: [ { insert: 'BOB ' } ],
			} );
			bobLink.poll();

			alice.undo.undo();
			expect( shownText( alice ) ).toBe( 'Hello world' );
			alice.link.settle();

			expect( alice.serverText( 'p1' ) ).toBe( 'BOB Hello world' );
			expect( shownText( alice ) ).toBe( 'BOB Hello world' );
		} );
	} );

	it( 'a multi-intent capture batch reverts as one unit', () => {
		const { link, undo, edit, serverText, wire } = harness();

		edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 11, 0, '!' ),
				},
			},
			{
				type: 'set_attr',
				payload: {
					syncId: 'p1',
					key: 'align',
					value: 'wide',
					seenVersion: 0,
				},
			},
			{
				type: 'edit_text',
				payload: {
					syncId: 'q1',
					field: 'citation',
					ops: changeOps( 0, 0, 'W. ' ),
				},
			},
		] );
		link.settle();
		expect( serverText( 'q1', 'citation' ) ).toBe( 'W. Shakespeare' );

		undo.undo();
		link.settle();
		expect( serverText( 'p1' ) ).toBe( 'Hello world' );
		expect( serverText( 'q1', 'citation' ) ).toBe( 'Shakespeare' );
		// The attr write inverted to a removal (it had no prior value).
		expect( getBlock( wire.doc(), 'p1' )?.attrs.align ).toBeUndefined();
	} );

	it( 'undoing a block removal reinserts the subtree with all its fields at its old position', () => {
		const { link, undo, edit, wire } = harness();

		edit( [ { type: 'remove_block', payload: { syncId: 'q1' } } ] );
		link.settle();
		expect( getBlock( wire.doc(), 'q1' ) ).toBeNull();

		undo.undo();
		link.settle();
		const restored = getBlock( wire.doc(), 'q1' );
		expect( restored ).not.toBeNull();
		expect( restored?.fields.content.text ).toBe( 'To be or not to be' );
		expect( restored?.fields.citation.text ).toBe( 'Shakespeare' );
		// Back at its old position: after p1 at the root.
		expect( wire.doc().root.map( ( block ) => block.syncId ) ).toEqual( [
			'p1',
			'q1',
		] );
	} );

	it( 'a set_attr with a prior value restores it; walks past no-inverse units', () => {
		const { link, undo, edit, wire } = harness();

		edit( [
			{
				type: 'set_attr',
				payload: {
					syncId: 'p1',
					key: 'align',
					value: 'wide',
					seenVersion: 0,
				},
			},
		] );
		link.settle();
		edit( [
			{
				type: 'set_attr',
				payload: {
					syncId: 'p1',
					key: 'align',
					value: 'full',
					seenVersion: 1,
				},
			},
		] );
		link.settle();
		expect( getBlock( wire.doc(), 'p1' )?.attrs.align ).toBe( 'full' );

		undo.undo();
		link.settle();
		expect( getBlock( wire.doc(), 'p1' )?.attrs.align ).toBe( 'wide' );
	} );

	it( 'a new edit clears the redo stack', () => {
		const { link, undo, edit } = harness();

		edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 11, 0, ' one' ),
				},
			},
		] );
		link.settle();
		undo.undo();
		link.settle();

		edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 11, 0, ' two' ),
				},
			},
		] );

		expect( undo.redo() ).toBe( false );
	} );

	it( 'a horizon reset clears both stacks', () => {
		const { link, undo, edit, session } = harness();

		edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 0, 0, 'X' ),
				},
			},
		] );
		link.settle();

		// A compaction checkpoint beyond our cursor re-bootstraps the
		// replica; documents below it are gone.
		session.receiveUpdate( {
			data: JSON.stringify( {
				doc: createDocument( GENESIS_BLOCKS ),
				seq: 500,
			} ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );

		expect( undo.undo() ).toBe( false );
		expect( undo.redo() ).toBe( false );
	} );

	it( 'retention pins the replica log to the oldest tracked row', () => {
		const { link, edit, session } = harness();

		const first = edit( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 0, 0, 'A' ),
				},
			},
		] );
		link.settle();
		// Move what the editor shows forward; without the undo pin the replica
		// would be free to trim the first row away.
		session.setShownSeq( session.getSeq() );
		for ( let i = 0; i < 5; i++ ) {
			edit( [
				{
					type: 'edit_text',
					payload: {
						syncId: 'p1',
						field: 'content',
						ops: changeOps( 0, 0, String( i ) ),
					},
				},
			] );
			link.settle();
			session.setShownSeq( session.getSeq() );
		}
		expect( session.getRetainedFloor() ).toBeLessThanOrEqual( 0 );
		// The first unit is still derivable and undoable…
		expect( session.getDocumentAt( 0 ) ).not.toBeNull();
		void first;
	} );
} );
