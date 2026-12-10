/**
 * External dependencies
 */
import { describe, expect, it } from '@jest/globals';

/**
 * Internal dependencies
 */
import {
	createReplica,
	INTENT_LOG_UPDATE_TYPES,
	type Replica,
} from '../../../src/replica/replica';
import { createIntent } from '../../../src/engines/intent-log/intents.js';
import {
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../../src/engines/intent-log/rebase.js';
import { changeOps } from '../../../src/engines/intent-log/text-ops.js';
import type { IntentEnvelope } from '../../../src/engines/intent-log/engine-types';
import type { EngineUpdate } from '../../../src/registry/types';
import {
	contentText,
	documentFromBlocks,
	paragraph,
} from '../known-defects/helpers';
import { readSentUpdates } from '../sent-updates';

/*
 * Edits made together with one `txnId` are one unit: all of it is stored,
 * or all of it goes to review. The server can only keep that promise for
 * edits that arrive in one request.
 *
 * A transport that sends the moment it hears "work waits", as the
 * WebSocket manager does while its socket is open, must find the whole
 * unit in the list by then. So the replica says "work waits" once, when
 * every edit of a batch has joined the list (`together` in
 * src/replica/replica.ts). If it said so at the first edit, the unit
 * would be cut in two: when the second part clashed with someone else's
 * edit, the first part would be stored anyway, and an undo, a redo or an
 * accepted review result would be only half done.
 */

const ACTOR = 'u1c11';
const NO_LIMIT = { maxBytes: Infinity };
const BLOCKS = [
	paragraph( 'p1', 'Hello world' ),
	paragraph( 'p2', 'Second' ),
];

/**
 * A tab whose transport sends the moment the replica says that work
 * waits.
 *
 * @return The replica, and each request the transport sent.
 */
function tabThatSendsAtOnce(): {
	replica: Replica;
	requests: IntentEnvelope[][];
} {
	const requests: IntentEnvelope[][] = [];
	const replica: Replica = createReplica( ACTOR, {
		change: () => {},
		workWaiting: () => {
			const updates = replica.takeToSend( NO_LIMIT );

			if ( updates.length > 0 ) {
				requests.push( readSentUpdates( updates, ACTOR ) );
			}
		},
		acceptedRows: () => {},
		settled: () => {},
		proposal: () => {},
		proposalsChange: () => {},
		reset: () => {},
		recovery: () => {},
	} );

	replica.receive( [
		{
			data: JSON.stringify( { doc: documentFromBlocks( BLOCKS ) } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		},
	] );

	return { replica, requests };
}

/** One unit: "!" at the end of the second paragraph, and a new last word in the first. */
const UNIT = [
	{
		type: 'edit_text',
		payload: {
			syncId: 'p2',
			field: 'content',
			ops: changeOps( 6, 0, '!' ),
		},
	},
	{
		type: 'edit_text',
		payload: {
			syncId: 'p1',
			field: 'content',
			ops: changeOps( 6, 5, 'there' ),
		},
	},
];

describe( 'a unit of edits on a transport that sends at once', () => {
	it( 'goes out in one request', () => {
		const { replica, requests } = tabThatSendsAtOnce();

		replica.authorHead( UNIT, { txnId: 'unit-1' } );

		// Today: one request with the first edit. The second edit waits
		// for its answer.
		expect( requests ).toHaveLength( 1 );
		expect( requests[ 0 ] ).toHaveLength( 2 );
	} );

	it( 'is set aside whole when one of its edits clashes', () => {
		const server = createServer( documentFromBlocks( BLOCKS ) );
		const { replica, requests } = tabThatSendsAtOnce();

		// Someone else rewrote the last word of the first paragraph. The
		// tab has not seen it.
		serverIngestBatch( server, [
			createIntent(
				'edit_text',
				{
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 6, 5, 'all' ),
				},
				{ authorTabId: 'u2c22', baseSeq: 0, intentId: 'theirs' }
			),
		] );

		replica.authorHead( UNIT, { txnId: 'unit-1' } );

		// Every request is answered before the next one is looked at: the
		// rows first, then the answers.
		for ( let index = 0; index < requests.length; index++ ) {
			const request = requests[ index ];
			const proposalsBefore = server.proposals.length;
			const outcomes = serverIngestBatch( server, request );
			const cursor = replica.getClient()?.cursor ?? 0;
			const rows: EngineUpdate[] = server.log
				.slice( cursor )
				.map( ( entry, offset ) => ( {
					data: JSON.stringify( {
						...entry,
						seq: cursor + offset + 1,
					} ),
					type: INTENT_LOG_UPDATE_TYPES.INTENT,
				} ) );

			for ( const proposal of server.proposals.slice(
				proposalsBefore
			) ) {
				rows.push( {
					data: JSON.stringify( proposal ),
					type: INTENT_LOG_UPDATE_TYPES.HELD,
				} );
			}

			replica.receive( rows );
			replica.receiveAnswers(
				request.map( ( edit, position ) => ( {
					intentId: edit.intentId,
					...outcomes[ position ],
				} ) )
			);
		}

		const doc = serverDocAt( server, server.log.length );

		// Today: the "!" is stored ("Second!") and only the rewrite is in
		// review.
		expect( contentText( doc, 'p2' ) ).toBe( 'Second' );
		expect( server.proposals ).toHaveLength( 2 );
	} );
} );
