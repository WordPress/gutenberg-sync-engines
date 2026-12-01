/**
 * External dependencies
 */
import { describe, expect, it, jest } from '@jest/globals';

/**
 * Internal dependencies
 */
import {
	createIntentLogSession,
	INTENT_LOG_UPDATE_TYPES,
	type IntentLogSession,
} from '../../../src/engines/intent-log-session';
import type { EngineUpdate } from '../../../src/registry/types';
import type { EngineDocument } from '../../../src/engines/intent-log/engine-types';
// The engine core is the same code the deterministic simulator validates;
// its in-memory server is the vector-pinned twin of WP_Intent_Log_Engine.
import {
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../../src/engines/intent-log/rebase.js';
import {
	canonicalJson,
	createDocument,
} from '../../../src/engines/intent-log/document.js';
import { changeOps } from '../../../src/engines/intent-log/text-ops.js';
import { readSentUpdates } from '../sent-updates';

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

/**
 * A wire-level stand-in for WP_Intent_Log_Engine: rows in storage order
 * (snapshot first), planner-backed ingest, dispositions as the ack. Mirrors
 * the PHP engine's commit rules (accepted → intent rows, escalations →
 * parked rows, voided → marker rows).
 */
function makeWireServer() {
	const initialDoc = createDocument( GENESIS_BLOCKS );
	const server = createServer( initialDoc );
	const rows: EngineUpdate[] = [
		{
			data: JSON.stringify( { doc: initialDoc } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		},
	];

	return {
		ingest( sent: EngineUpdate[], actorId: string ) {
			const intents = readSentUpdates( sent, actorId );
			const logBefore = server.log.length;
			const proposalsBefore = server.proposals.length;
			const results = serverIngestBatch( server, intents );
			// As the PHP engine does, each stored edit carries the room's
			// position after it.
			let seq = logBefore;
			for ( const entry of server.log.slice( logBefore ) ) {
				seq += 1;
				rows.push( {
					data: JSON.stringify( { ...entry, seq } ),
					type: INTENT_LOG_UPDATE_TYPES.INTENT,
				} );
			}
			for ( const proposal of server.proposals.slice(
				proposalsBefore
			) ) {
				rows.push( {
					data: JSON.stringify( proposal ),
					type: INTENT_LOG_UPDATE_TYPES.PARKED,
				} );
			}
			const dispositions = intents.map(
				( intent: { intentId: string }, index: number ) => ( {
					intentId: intent.intentId,
					...results[ index ],
				} )
			);
			for ( const disposition of dispositions ) {
				if ( 'voided' === disposition.status ) {
					rows.push( {
						data: JSON.stringify( {
							intentId: disposition.intentId,
							reason: disposition.reason,
						} ),
						type: INTENT_LOG_UPDATE_TYPES.VOIDED,
					} );
				}
			}
			return dispositions;
		},
		rowsAfter: ( cursor: number ) => rows.slice( cursor ),
		rowCount: () => rows.length,
		doc: () => serverDocAt( server, server.log.length ),
	};
}

/**
 * Connects a session to the wire server the way the polling transport does:
 * queued local updates are sent with each poll; the response's rows are
 * processed first, then the dispositions ack (the transport-guaranteed
 * ordering).
 *
 * @param wire    Wire server.
 * @param session Session under test.
 */
function connect(
	wire: ReturnType< typeof makeWireServer >,
	session: IntentLogSession
) {
	const queue: EngineUpdate[] = [];
	session.onWorkWaiting( () =>
		queue.push( ...session.takeUpdatesToSend( { maxBytes: Infinity } ) )
	);

	return {
		poll() {
			const sent = queue.splice( 0 );
			const dispositions = sent.length
				? wire.ingest( sent, session.actorId )
				: null;
			const updates = wire.rowsAfter( this.cursor );
			this.cursor = wire.rowCount();
			for ( const update of updates ) {
				session.receiveUpdate( update );
			}
			if ( dispositions && session.receiveDispositions ) {
				session.receiveDispositions( dispositions );
			}
			return dispositions;
		},
		cursor: 0,
	};
}

function makeSession( userId: number, clientId: number ) {
	return createIntentLogSession( { userId, clientId } );
}

/**
 * The payload of a text edit that puts text into a field.
 *
 * @param syncId The block.
 * @param offset Where the text goes.
 * @param text   The text.
 * @param field  The field.
 * @return The payload.
 */
function insertAt(
	syncId: string,
	offset: number,
	text: string,
	field = 'content'
) {
	return { syncId, field, ops: changeOps( offset, 0, text ) };
}

/**
 * The payload of a text edit that replaces part of a paragraph's text.
 *
 * @param syncId  The block.
 * @param start   Where the replaced text starts.
 * @param removed How long it is.
 * @param text    The text that takes its place.
 * @return The payload.
 */
function rewriteAt(
	syncId: string,
	start: number,
	removed: number,
	text: string
) {
	return { syncId, field: 'content', ops: changeOps( start, removed, text ) };
}

describe( 'intent-log session codec', () => {
	it( 'bootstraps from the snapshot row and ignores duplicate snapshots', () => {
		const session = makeSession( 1, 11 );
		expect( session.isInitialized() ).toBe( false );
		expect( () =>
			session.author( 'edit_text', insertAt( 'p1', 0, 'x' ) )
		).toThrow( 'snapshot' );

		const snapshot = {
			data: JSON.stringify( { doc: createDocument( GENESIS_BLOCKS ) } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		};
		session.receiveUpdate( snapshot );
		expect( session.isInitialized() ).toBe( true );
		const before = canonicalJson( session.getDocument()! );

		// A concurrent-initializer duplicate (different content) is ignored.
		session.receiveUpdate( {
			data: JSON.stringify( { doc: createDocument( [] ) } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );
		expect( canonicalJson( session.getDocument()! ) ).toBe( before );
	} );

	it( 'stale-base recovery leaves out an edit the server set aside and builds every other unanswered edit again', () => {
		const session = makeSession( 1, 11 );
		session.receiveUpdate( {
			data: JSON.stringify( { doc: createDocument( GENESIS_BLOCKS ) } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );
		const recover =
			jest.fn<
				Parameters< IntentLogSession[ 'onStaleBaseRecovery' ] >[ 0 ]
			>();
		session.onStaleBaseRecovery( recover );
		const stale = session.author( 'edit_text', insertAt( 'p1', 11, '!' ) );
		const rejected = session.author(
			'edit_text',
			insertAt( 'q1', 0, 'rejected ' )
		);
		session.author( 'edit_text', insertAt( 'p1', 0, 'pending ' ) );
		// All three go out as one group.
		expect(
			session.takeUpdatesToSend( { maxBytes: Infinity } )
		).toHaveLength( 3 );
		const acks = [
			{
				intentId: stale.intentId,
				status: 'voided',
				reason: 'stale-base',
			},
			{
				intentId: rejected.intentId,
				status: 'escalated',
				reason: 'requires-approval',
			},
		];
		session.receiveDispositions!( acks );
		expect( recover ).toHaveBeenCalledTimes( 1 );
		const [ { base, target, seq } ] = recover.mock.calls[ 0 ];
		expect( seq ).toBe( 0 );
		// Everything unanswered is taken off the list and built again:
		// the refused edit and the one typed after it.
		expect( base.root[ 0 ].fields.content.text ).toBe( 'Hello world' );
		expect( target.root[ 0 ].fields.content.text ).toBe(
			'pending Hello world!'
		);
		// The edit the server set aside is not sent again silently.
		expect( target.root[ 1 ] ).toEqual( base.root[ 1 ] );
		expect( target.root[ 1 ].fields.content.text ).toBe(
			'To be or not to be'
		);
		expect( session.getPendingCount() ).toBe( 0 );
		session.receiveDispositions!( acks );
		expect( recover ).toHaveBeenCalledTimes( 1 );
	} );

	it( 'a checkpoint snapshot past the cursor DEFERS behind pending work, then resets when it settles', () => {
		const session = makeSession( 1, 11 );
		let resets = 0;
		const recoveries: Array< {
			base: EngineDocument;
			target: EngineDocument;
			seq: number;
			resets: number;
		} > = [];
		session.onStaleBaseRecovery( ( recovery ) => {
			recoveries.push( { ...recovery, resets } );
		} );
		session.receiveUpdate( {
			data: JSON.stringify( { doc: createDocument( GENESIS_BLOCKS ) } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );
		session.onReset( () => resets++ );

		// Pending local work exists when the reset arrives.
		const pending = session.author(
			'edit_text',
			insertAt( 'p1', 0, 'pending' )
		);
		expect( session.getPendingCount() ).toBe( 1 );
		// The transport takes the edit, so the server may have it.
		expect(
			session.takeUpdatesToSend( { maxBytes: Infinity } )
		).toHaveLength( 1 );

		const checkpointDoc = createDocument( [
			{
				syncId: 'p9',
				blockType: 'core/paragraph',
				text: 'After compaction',
			},
		] );
		session.receiveUpdate( {
			data: JSON.stringify( { doc: checkpointDoc, seq: 40 } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );

		/*
		 * The reset waits: only the answer says whether the new copy
		 * holds the edit that was sent.
		 */
		expect( resets ).toBe( 0 );
		expect( session.hasDeferredReset() ).toBe( true );
		expect( session.getSeq() ).not.toBe( 40 );

		// The pending intent settles (the server voided it as below the
		// horizon) — the deferred reset applies immediately after.
		session.receiveDispositions!( [
			{
				intentId: pending.intentId,
				status: 'voided',
				reason: 'stale-base',
			} as never,
		] );

		expect( resets ).toBe( 1 );
		expect( session.hasDeferredReset() ).toBe( false );

		// The refused edit is not in the checkpoint. It is handed to the
		// recovery listener after the reset, to be authored again against
		// the checkpoint: the document without it, and with it.
		expect( recoveries ).toHaveLength( 1 );
		const [ { base, target, seq, resets: resetsBefore } ] = recoveries;
		expect( resetsBefore ).toBe( 1 );
		expect( seq ).toBe( 40 );
		expect( base.root[ 0 ].fields.content.text ).toBe( 'Hello world' );
		expect( target.root[ 0 ].fields.content.text ).toBe(
			'pendingHello world'
		);
		expect( session.getSeq() ).toBe( 40 );
		expect( session.getPendingCount() ).toBe( 0 );
		expect( canonicalJson( session.getDocument()! ) ).toBe(
			canonicalJson( checkpointDoc )
		);

		// A STALE snapshot (seq at/below cursor) never resets.
		session.receiveUpdate( {
			data: JSON.stringify( {
				doc: createDocument( GENESIS_BLOCKS ),
				seq: 40,
			} ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );
		expect( resets ).toBe( 1 );
		expect( canonicalJson( session.getDocument()! ) ).toBe(
			canonicalJson( checkpointDoc )
		);
	} );

	it( 'shows an edit at once and hands it to the transport with its byte size', () => {
		const wire = makeWireServer();
		const session = makeSession( 1, 11 );
		const emitted: Array< { update: EngineUpdate; size: number } > = [];
		session.onWorkWaiting( ( size ) => {
			for ( const update of session.takeUpdatesToSend( {
				maxBytes: Infinity,
			} ) ) {
				emitted.push( { update, size } );
			}
		} );
		session.receiveUpdate( wire.rowsAfter( 0 )[ 0 ] );

		const intent = session.author( 'edit_text', insertAt( 'p1', 5, '!' ) );

		expect( intent.actorId ).toBe( 'u1c11' );
		expect( intent.payload.field ).toBe( 'content' );
		expect( session.getPendingCount() ).toBe( 1 );
		expect( emitted ).toHaveLength( 1 );
		expect( emitted[ 0 ].update.type ).toBe( 'intent' );
		expect( emitted[ 0 ].size ).toBe(
			new TextEncoder().encode( emitted[ 0 ].update.data ).length
		);
		// Optimistic apply is visible immediately.
		expect( session.getDocument()!.root[ 0 ].fields.content.text ).toBe(
			'Hello! world'
		);
	} );

	it( 'converges two sessions through the wire server, transformed own intents included', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();

		// Alice's insert is accepted first; Bob authors at the same base
		// offset — his accepted form must come back TRANSFORMED (shifted).
		alice.author( 'edit_text', insertAt( 'p1', 0, 'AA' ) );
		aliceLink.poll();
		bob.author( 'edit_text', insertAt( 'p1', 5, 'B' ) );
		const dispositions = bobLink.poll()!;
		aliceLink.poll();

		expect( dispositions[ 0 ].status ).toBe( 'applied' );
		expect( bob.getPendingCount() ).toBe( 0 );
		const serverJson = canonicalJson( wire.doc() );
		expect( canonicalJson( alice.getDocument()! ) ).toBe( serverJson );
		expect( canonicalJson( bob.getDocument()! ) ).toBe( serverJson );
		expect( wire.doc().root[ 0 ].fields.content.text ).toBe(
			'AAHelloB world'
		);
	} );

	it( 'a redelivered log row does not desync the replica (overlapping transport windows)', () => {
		// Regression: the WS daemon's response window (client-supplied
		// cursor) can overlap its broadcast window (server-side cursor),
		// redelivering a row. The log is positional, so before the
		// intentId guard the duplicate counted as a NEW entry, the local
		// head passed the server's, and every later local intent was
		// voided as invalid-payload — silent permanent divergence.
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();

		alice.author( 'edit_text', insertAt( 'p1', 0, 'AA' ) );
		aliceLink.poll();
		bobLink.poll();

		// Redeliver Alice's accepted row to Bob (the overlap).
		const aliceRow = wire.rowsAfter( 1 )[ 0 ];
		bob.receiveUpdate( aliceRow );

		// Bob's next intent must still be accepted and converge — before
		// the guard, the inflated local head made the server void it.
		bob.author( 'edit_text', insertAt( 'p1', 5, 'B' ) );
		const dispositions = bobLink.poll()!;
		aliceLink.poll();

		expect( dispositions[ 0 ].status ).toBe( 'applied' );
		const serverJson = canonicalJson( wire.doc() );
		expect( canonicalJson( bob.getDocument()! ) ).toBe( serverJson );
		expect( canonicalJson( alice.getDocument()! ) ).toBe( serverJson );
	} );

	it( 'escalates a register conflict into a proposal on every session and stays converged', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();

		const bobProposals: unknown[] = [];
		bob.onProposal( ( proposal ) => bobProposals.push( proposal ) );

		alice.author( 'set_attr', {
			syncId: 'p1',
			key: 'align',
			value: 'wide',
			observedVersion: 0,
		} );
		aliceLink.poll();

		// Bob writes the same register from the same base, unaware.
		bob.author( 'set_attr', {
			syncId: 'p1',
			key: 'align',
			value: 'full',
			observedVersion: 0,
		} );
		const settled: unknown[] = [];
		bob.onDisposition( ( disposition ) => settled.push( disposition ) );
		const dispositions = bobLink.poll()!;
		aliceLink.poll();

		expect( dispositions[ 0 ] ).toMatchObject( {
			status: 'escalated',
			reason: 'attr-conflict',
		} );
		expect( settled ).toHaveLength( 1 );
		expect( bob.getPendingCount() ).toBe( 0 );
		expect( bobProposals ).toHaveLength( 1 );
		expect( bob.getProposals()[ 0 ].reason ).toBe( 'attr-conflict' );
		// The escalated write is parked, not applied anywhere.
		const serverJson = canonicalJson( wire.doc() );
		expect( canonicalJson( bob.getDocument()! ) ).toBe( serverJson );
		expect( canonicalJson( alice.getDocument()! ) ).toBe( serverJson );
		expect( wire.doc().root[ 0 ].attrs.align ).toBe( 'wide' );
	} );

	it( 'merges typing at the start with typing someone else did at the end at the same time', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();

		// Alice appends a space. Bob has not seen it when he types "ab".
		alice.author( 'edit_text', insertAt( 'p1', 11, ' ' ) );
		aliceLink.poll();
		bob.author( 'edit_text', insertAt( 'p1', 0, 'a' ) );
		bob.author( 'edit_text', insertAt( 'p1', 1, 'b' ) );
		// The first letter goes out at once. The second waits for its
		// answer, and is adjusted around Alice's row in the meantime.
		const first = bobLink.poll()!;
		const second = bobLink.poll()!;
		aliceLink.poll();

		// Nothing overlaps, so nothing goes to review.
		expect( first ).toMatchObject( [ { status: 'applied' } ] );
		expect( second ).toMatchObject( [ { status: 'applied' } ] );
		expect( bob.getProposals() ).toEqual( [] );
		expect( wire.doc().root[ 0 ].fields.content.text ).toBe(
			'abHello world '
		);
		const serverJson = canonicalJson( wire.doc() );
		expect( canonicalJson( bob.getDocument()! ) ).toBe( serverJson );
		expect( canonicalJson( alice.getDocument()! ) ).toBe( serverJson );
	} );

	it( 'sets aside a keystroke typed on top of a set-aside edit the editor still shows, and the server stores it for review', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();
		// Bob's editor shows the first document, and says so.
		bob.setShownSeq( 0 );

		// Alice rewrites "world". Bob has not seen it when he rewrites
		// the same word.
		alice.author( 'edit_text', rewriteAt( 'p1', 6, 5, 'all' ) );
		aliceLink.poll();
		bob.authorFromEditor( [
			{ type: 'edit_text', payload: rewriteAt( 'p1', 6, 5, 'there' ) },
		] );
		const first = bobLink.poll()!;
		expect( first ).toMatchObject( [
			{ status: 'escalated', reason: 'concurrent-replace-overlap' },
		] );
		// The review item names the row that settled it: Alice's, at 0.
		expect( bob.getProposals()[ 0 ] ).toMatchObject( {
			reason: 'concurrent-replace-overlap',
			atSeq: 0,
		} );
		expect( bob.getDocument()!.root[ 0 ].fields.content.text ).toBe(
			'Hello all'
		);

		// Bob's editor still shows "Hello there", so "!" is typed behind
		// a word the document does not have.
		const [ after ] = bob.authorFromEditor( [
			{ type: 'edit_text', payload: insertAt( 'p1', 11, '!' ) },
		] );
		// The tab decides it: the edit is marked, and not on screen.
		expect( after.setAside ).toEqual( {
			reason: 'dependent-on-escalated',
			atSeq: 0,
		} );
		expect( after.baseSeq ).toBe( 0 );
		expect(
			bob.getPredictedSetAside().map( ( edit ) => edit.intentId )
		).toEqual( [ after.intentId ] );
		expect( bob.getDocument()!.root[ 0 ].fields.content.text ).toBe(
			'Hello all'
		);
		const second = bobLink.poll()!;
		expect( second[ 0 ] ).toMatchObject( {
			status: 'escalated',
			reason: 'dependent-on-escalated',
		} );
		expect(
			bob.getProposals().map( ( proposal ) => proposal.reason )
		).toEqual( [ 'concurrent-replace-overlap', 'dependent-on-escalated' ] );
		aliceLink.poll();
		const serverJson = canonicalJson( wire.doc() );
		expect( canonicalJson( bob.getDocument()! ) ).toBe( serverJson );
		expect( canonicalJson( alice.getDocument()! ) ).toBe( serverJson );
		expect( wire.doc().root[ 0 ].fields.content.text ).toBe( 'Hello all' );

		// The editor is brought to the newest document. An edit made on
		// it is an ordinary one again.
		bob.setShownSeq( bob.getSeq() );
		const [ clean ] = bob.authorFromEditor( [
			{ type: 'edit_text', payload: insertAt( 'p1', 1, 'x' ) },
		] );
		expect( clean.setAside ).toBeUndefined();
		const third = bobLink.poll()!;
		expect( third[ 0 ] ).toMatchObject( { status: 'applied' } );
		expect( wire.doc().root[ 0 ].fields.content.text ).toBe( 'Hxello all' );
	} );

	it( 'lists what the editor has not shown yet: other people’s rows and edits made by other code', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();
		bob.setShownSeq( 0 );
		expect( bob.getUnshown() ).toEqual( [] );

		// An edit from the editor is on screen already.
		bob.authorFromEditor( [
			{ type: 'edit_text', payload: insertAt( 'p1', 11, '!' ) },
		] );
		expect( bob.getUnshown() ).toEqual( [] );

		// Alice's row arrives while Bob's edit waits. It is listed as it
		// applies on top of what Bob's editor shows.
		alice.author( 'edit_text', insertAt( 'p1', 0, 'AA' ) );
		aliceLink.poll();
		bobLink.poll();
		expect( bob.getUnshown().map( ( row ) => row.payload ) ).toEqual( [
			insertAt( 'p1', 0, 'AA' ),
		] );

		// An edit made by other code (a review decision, an undo) is not
		// on screen either.
		const byOtherCode = bob.author(
			'edit_text',
			insertAt( 'p1', 2, '> ' )
		);
		expect( bob.getUnshown().map( ( row ) => row.intentId ) ).toEqual( [
			expect.any( String ),
			byOtherCode.intentId,
		] );

		// The editor shows everything: nothing is left.
		bob.setShownSeq( bob.getSeq() );
		expect( bob.getUnshown() ).toEqual( [] );
	} );

	it( 'moves an edit worked out on an older stored document past what was stored since', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();
		// The undo history keeps the rows since its oldest step.
		bob.setUndoRetainSeq( 0 );

		bob.author( 'edit_text', insertAt( 'p1', 11, '!' ) );
		bobLink.poll();
		alice.author( 'edit_text', insertAt( 'p1', 0, 'AA' ) );
		aliceLink.poll();
		bobLink.poll();
		expect( bob.getDocument()!.root[ 0 ].fields.content.text ).toBe(
			'AAHello world!'
		);

		// The reverse of Bob's edit, on the document right after it.
		const [ undo ] = bob.authorAt(
			[ { type: 'edit_text', payload: rewriteAt( 'p1', 11, 1, '' ) } ],
			{ seq: 1, txnId: 'undo-1' }
		);
		expect( undo.payload.ops ).toEqual( [ { retain: 13 }, { delete: 1 } ] );
		expect( undo.txnId ).toBe( 'undo-1' );
		expect( bobLink.poll()! ).toMatchObject( [ { status: 'applied' } ] );
		aliceLink.poll();
		expect( wire.doc().root[ 0 ].fields.content.text ).toBe(
			'AAHello world'
		);
		expect( canonicalJson( alice.getDocument()! ) ).toBe(
			canonicalJson( wire.doc() )
		);
	} );

	describe( 'the position stored with each edit', () => {
		const row = ( id: string, seq: number, offset = 0 ): EngineUpdate => ( {
			type: INTENT_LOG_UPDATE_TYPES.INTENT,
			data: JSON.stringify( {
				intentId: id,
				actorId: 'u9c99',
				baseSeq: seq - 1,
				txnId: null,
				type: 'edit_text',
				payload: insertAt( 'p1', offset, 'x' ),
				seq,
			} ),
		} );
		const text = ( session: IntentLogSession ) =>
			session.getDocument()!.root[ 0 ].fields.content.text;

		function openSession() {
			const session = makeSession( 1, 11 );
			session.receiveUpdate( {
				data: JSON.stringify( {
					doc: createDocument( GENESIS_BLOCKS ),
				} ),
				type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
			} );
			return session;
		}

		it( 'applies rows in order and skips one it already has', () => {
			const session = openSession();

			session.receiveUpdate( row( 'a', 1 ) );
			session.receiveUpdate( row( 'b', 2 ) );
			// The same position again, under an id it has not seen.
			session.receiveUpdate( row( 'b-again', 2 ) );

			expect( text( session ) ).toBe( 'xxHello world' );
			expect( session.getSeq() ).toBe( 2 );
			expect( session.takeRestartRequest!() ).toBe( false );
		} );

		it( 'asks to start the room over when a row is missing, and applies nothing more', () => {
			const session = openSession();

			session.receiveUpdate( row( 'a', 1 ) );
			// Row 2 never arrived.
			session.receiveUpdate( row( 'c', 3 ) );
			session.receiveUpdate( row( 'd', 4 ) );

			expect( text( session ) ).toBe( 'xHello world' );
			expect( session.takeRestartRequest!() ).toBe( true );
			// The request is given once.
			expect( session.takeRestartRequest!() ).toBe( false );
		} );

		it( 'asks to start the room over when the server is ahead after its own answer', () => {
			const session = openSession();

			session.receiveUpdate( row( 'a', 1 ) );
			session.receiveHeadSeq!( 1 );
			expect( session.takeRestartRequest!() ).toBe( false );

			session.receiveHeadSeq!( 2 );
			expect( session.takeRestartRequest!() ).toBe( true );
		} );

		it( 'reads the room again after the transport starts it over', () => {
			const session = openSession();
			session.receiveUpdate( row( 'a', 1 ) );
			session.receiveUpdate( row( 'c', 3 ) );
			expect( session.takeRestartRequest!() ).toBe( true );

			expect( session.onRoomRestart() ).toBe( 'rebootstrap' );
			session.receiveUpdate( {
				data: JSON.stringify( {
					doc: createDocument( GENESIS_BLOCKS ),
				} ),
				type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
			} );
			session.receiveUpdate( row( 'a', 1 ) );
			session.receiveUpdate( row( 'b', 2 ) );
			session.receiveUpdate( row( 'c', 3 ) );

			expect( text( session ) ).toBe( 'xxxHello world' );
			expect( session.takeRestartRequest!() ).toBe( false );
		} );
	} );

	it( 'opens a review item again when the server refuses the decision on it', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();

		// Two changes to one attribute that did not see each other: the
		// later one is set aside for review.
		alice.author( 'set_attr', {
			syncId: 'p1',
			key: 'align',
			value: 'wide',
			observedVersion: 0,
		} );
		bob.author( 'set_attr', {
			syncId: 'p1',
			key: 'align',
			value: 'full',
			observedVersion: 0,
		} );
		aliceLink.poll();
		bobLink.poll();
		aliceLink.poll();
		const [ item ] = alice.getOpenProposals();
		expect( item ).toBeDefined();

		const settled = jest.fn();
		const changed = jest.fn();
		alice.onDisposition( settled );
		alice.onProposalsChange( changed );

		// Alice decides. The item closes here at once.
		alice.resolveProposal( item.intent.intentId, 'restored' );
		expect( alice.getOpenProposals() ).toHaveLength( 0 );
		changed.mockClear();

		// The server answers that she may not decide it.
		alice.receiveDispositions!( [
			{
				intentId: item.intent.intentId,
				status: 'refused',
				reason: 'not-allowed',
			},
		] );

		expect( alice.getOpenProposals() ).toHaveLength( 1 );
		expect( changed ).toHaveBeenCalledTimes( 1 );
		// It is not the verdict of an edit, so those listeners hear nothing.
		expect( settled ).not.toHaveBeenCalled();
	} );

	it( 'takes no notice of an answer that names a row by its place and not by an id', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const aliceLink = connect( wire, alice );
		aliceLink.poll();
		const settled = jest.fn();
		alice.onDisposition( settled );

		alice.author( 'edit_text', insertAt( 'p1', 0, 'x' ) );
		const before = canonicalJson( alice.getDocument()! );

		// The server answers an update it could read no id from like this.
		// This session never sends one, so the answer settles nothing.
		alice.receiveDispositions!( [
			{ row: 0, status: 'voided', reason: 'invalid-payload' },
		] );

		expect( settled ).not.toHaveBeenCalled();
		expect( alice.getPendingCount() ).toBe( 1 );
		expect( canonicalJson( alice.getDocument()! ) ).toBe( before );
	} );

	it( 'settles a voided intent through its marker row', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();

		alice.author( 'remove_block', { syncId: 'p1' } );
		aliceLink.poll();
		bob.author( 'remove_block', { syncId: 'p1' } );
		const dispositions = bobLink.poll()!;

		expect( dispositions[ 0 ] ).toMatchObject( {
			status: 'voided',
			reason: 'already-removed',
		} );
		expect( bob.getPendingCount() ).toBe( 0 );
		expect( canonicalJson( bob.getDocument()! ) ).toBe(
			canonicalJson( wire.doc() )
		);
	} );

	it( 'field-scoped concurrency: different fields of one block merge cleanly end to end', () => {
		const wire = makeWireServer();
		const alice = makeSession( 1, 11 );
		const bob = makeSession( 2, 22 );
		const aliceLink = connect( wire, alice );
		const bobLink = connect( wire, bob );
		aliceLink.poll();
		bobLink.poll();

		alice.author( 'edit_text', insertAt( 'q1', 0, 'Q: ' ) );
		aliceLink.poll();
		bob.author( 'edit_text', insertAt( 'q1', 0, 'Wm. ', 'citation' ) );
		const dispositions = bobLink.poll()!;
		aliceLink.poll();

		expect( dispositions[ 0 ].status ).toBe( 'applied' );
		const doc = wire.doc();
		expect( doc.root[ 1 ].fields.content.text ).toBe(
			'Q: To be or not to be'
		);
		expect( doc.root[ 1 ].fields.citation.text ).toBe( 'Wm. Shakespeare' );
		expect( canonicalJson( alice.getDocument()! ) ).toBe(
			canonicalJson( doc )
		);
		expect( canonicalJson( bob.getDocument()! ) ).toBe(
			canonicalJson( doc )
		);
	} );

	it( 'passes presence through', () => {
		const session = makeSession( 1, 11 );

		session.setLocalAwareness( { user: 'alice' } );
		expect( session.getLocalAwareness() ).toEqual( { user: 'alice' } );
		session.applyRemoteAwareness( { 22: { user: 'bob' } } );
		expect( session.getPeers() ).toEqual( { 22: { user: 'bob' } } );
	} );

	it( 'tells the onDiscard listeners which updates a transport gave up', () => {
		const wire = makeWireServer();
		const session = makeSession( 1, 11 );

		session.receiveUpdate( wire.rowsAfter( 0 )[ 0 ] );

		const intent = session.author( 'edit_text', insertAt( 'p1', 5, '!' ) );
		const listener = jest.fn< ( updates: EngineUpdate[] ) => void >();

		session.onDiscard( listener );
		session.onUpdatesDiscarded();
		expect( listener ).toHaveBeenCalledTimes( 1 );

		// The edit, in the form a tab sends it.
		const [ updates ] = listener.mock.calls[ 0 ];

		expect(
			updates.map( ( update: EngineUpdate ) => update.type )
		).toEqual( [ 'intent' ] );
		expect( readSentUpdates( updates, session.actorId ) ).toEqual( [
			intent,
		] );

		// destroy() detaches listeners; later discards are no-ops.
		session.destroy();
		session.onUpdatesDiscarded();
		expect( listener ).toHaveBeenCalledTimes( 1 );
	} );

	it( 'a room restart drops the replica, fires onReset, and re-bootstraps from the next genesis', () => {
		const session = makeSession( 1, 11 );
		const onReset = jest.fn();
		session.onReset( onReset );
		session.receiveUpdate( {
			data: JSON.stringify( { doc: createDocument( GENESIS_BLOCKS ) } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );
		session.author( 'edit_text', insertAt( 'p1', 0, 'x' ) );
		expect( session.isInitialized() ).toBe( true );

		expect( session.onRoomRestart() ).toBe( 'rebootstrap' );
		expect( session.isInitialized() ).toBe( false );
		expect( onReset ).toHaveBeenCalledTimes( 1 );

		// The new room's genesis (a seq-0 snapshot, which a live replica
		// would have ignored as stale) bootstraps the replica afresh.
		const fresh = [
			{ syncId: 'z9', blockType: 'core/paragraph', text: 'Saved' },
		];
		session.receiveUpdate( {
			data: JSON.stringify( { doc: createDocument( fresh ) } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );
		expect( session.isInitialized() ).toBe( true );
		expect( session.getBootstrapSeq() ).toBe( 0 );
		expect( canonicalJson( session.getDocument()! ) ).toBe(
			canonicalJson( createDocument( fresh ) )
		);
	} );

	it( 'keeps the log sliceable from the base of every open proposal', () => {
		const session = createIntentLogSession( { userId: 7, clientId: 1 } );
		const remote = ( intentId: string, offset: number ) => ( {
			data: JSON.stringify( {
				intentId,
				actorId: 'u9c9',
				baseSeq: 0,
				txnId: null,
				type: 'edit_text',
				payload: insertAt( 'p1', offset, 'x' ),
			} ),
			type: INTENT_LOG_UPDATE_TYPES.INTENT,
		} );
		session.receiveUpdate( {
			data: JSON.stringify( { doc: createDocument( GENESIS_BLOCKS ) } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );
		// The editor displays the genesis (the manager records this at
		// bootstrap), so the log stays sliceable from it for now.
		session.setShownSeq( 0 );
		session.receiveUpdate( remote( 'r1', 0 ) );
		session.receiveUpdate( remote( 'r2', 1 ) );

		// An edit authored against the genesis parks for review.
		session.receiveUpdate( {
			data: JSON.stringify( {
				intent: {
					intentId: 'parked-1',
					actorId: 'u8c8',
					baseSeq: 0,
					txnId: null,
					type: 'edit_text',
					payload: rewriteAt( 'p1', 5, 1, '!' ),
				},
				actorId: 'u8c8',
				reason: 'concurrent-replace-overlap',
			} ),
			type: INTENT_LOG_UPDATE_TYPES.PARKED,
		} );

		// The editor catches up to the head. Without the open proposal the
		// log would now trim up to what the editor shows.
		session.setShownSeq( session.getSeq() );
		session.receiveUpdate( remote( 'r3', 2 ) );
		expect( session.getRetainedFloor() ).toBe( 0 );
		expect( session.getDocumentAt( 0 ) ).not.toBeNull();

		// Closing the proposal releases the floor.
		session.receiveUpdate( {
			data: JSON.stringify( {
				proposalId: 'parked-1',
				resolution: 'dismissed',
			} ),
			type: INTENT_LOG_UPDATE_TYPES.RESOLVED,
		} );
		session.setShownSeq( session.getSeq() );
		session.receiveUpdate( remote( 'r4', 3 ) );
		expect( session.getRetainedFloor() ).toBeGreaterThan( 0 );
		expect( session.getDocumentAt( 0 ) ).toBeNull();
	} );
} );
