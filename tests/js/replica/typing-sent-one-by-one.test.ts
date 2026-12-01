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
import type {
	IntentDisposition,
	IntentEnvelope,
} from '../../../src/engines/intent-log/engine-types';
import type { EngineUpdate } from '../../../src/registry/types';
import {
	contentText,
	documentFromBlocks,
	paragraph,
} from '../known-defects/helpers';
import { readSentUpdates } from '../sent-updates';

/*
 * A person's letters are written against their own text: the text they
 * started from plus the letters they typed before. Someone else changed
 * the same paragraph in the meantime.
 *
 * This used to go wrong. The server only remembered a person's earlier
 * letters within one request. When the letters arrived one request each,
 * which is what a WebSocket does, it put a later letter at the wrong place
 * without asking anyone. And when they arrived in one request, it set all
 * of them aside for review, although nothing clashed.
 *
 * Now a tab sends one group of edits and waits for the answer. The letters
 * that wait are adjusted in the tab around every row that arrives, so each
 * is sent counted on the text the server has. The typing lands in a row,
 * and none of it goes to review.
 */

const START = 'Alpha one';
const BOB_TYPES = 'blue blue blue ';
const ALICE_TYPES = ' red';
const BOB = 'u2c22';

/**
 * A new server on which Alice has typed " red" at the end of "Alpha one",
 * each letter answered before the next.
 *
 * @return The server.
 */
function serverAfterAlice() {
	const server = createServer(
		documentFromBlocks( [ paragraph( 'p1', START ) ] )
	);

	[ ...ALICE_TYPES ].forEach( ( text, index ) => {
		serverIngestBatch( server, [
			createIntent(
				'edit_text',
				{
					syncId: 'p1',
					field: 'content',
					ops: changeOps( START.length + index, 0, text ),
				},
				{
					actorId: 'u1c11',
					baseSeq: index,
					intentId: `alice#${ index }`,
				}
			),
		] );
	} );

	return server;
}

type Server = ReturnType< typeof serverAfterAlice >;

/**
 * The paragraph's text on the server.
 *
 * @param server The server.
 * @return The text.
 */
function serverText( server: Server ): string {
	return contentText(
		serverDocAt( server, server.firstSeq + server.log.length ),
		'p1'
	);
}

/**
 * Bob's tab. He was offline the whole time: his tab holds the first
 * document and none of Alice's letters. He typed "blue blue blue " at the
 * start, one letter per edit.
 *
 * @return Bob's replica, and the size of the largest of his edits in a
 *         request.
 */
function bobsTab(): { replica: Replica; oneEdit: number } {
	const replica = createReplica( BOB, {
		change: () => {},
		workWaiting: () => {},
		acceptedRows: () => {},
		settled: () => {},
		proposal: () => {},
		proposalsChange: () => {},
		reset: () => {},
		recovery: () => {},
	} );

	replica.receive( [
		{
			data: JSON.stringify( {
				doc: documentFromBlocks( [ paragraph( 'p1', START ) ] ),
			} ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		},
	] );

	let oneEdit = 0;

	[ ...BOB_TYPES ].forEach( ( text, index ) => {
		const edit = replica.author( 'edit_text', {
			syncId: 'p1',
			field: 'content',
			ops: changeOps( index, 0, text ),
		} );
		const update: EngineUpdate = {
			data: JSON.stringify( edit ),
			type: INTENT_LOG_UPDATE_TYPES.INTENT,
		};

		oneEdit = Math.max(
			oneEdit,
			new TextEncoder().encode( JSON.stringify( update ) ).length + 1
		);
	} );

	return { replica, oneEdit };
}

/**
 * Hands Bob's tab the rows it does not have.
 *
 * @param server  The server.
 * @param replica Bob's replica.
 */
function deliverRows( server: Server, replica: Replica ): void {
	const cursor = replica.getClient()?.cursor ?? 0;

	replica.receive(
		server.log.slice( cursor ).map( ( entry, index ) => ( {
			data: JSON.stringify( { ...entry, seq: cursor + index + 1 } ),
			type: INTENT_LOG_UPDATE_TYPES.INTENT,
		} ) )
	);
}

/**
 * Bob's tab sends until it has nothing left. Each request is answered
 * before the next one goes out: the rows first, then the answers.
 *
 * @param server   The server.
 * @param replica  Bob's replica.
 * @param maxBytes How much one request may carry.
 * @return How many requests it took.
 */
function sendEverything(
	server: Server,
	replica: Replica,
	maxBytes: number
): number {
	let requests = 0;

	for (;;) {
		const updates = replica.takeToSend( { maxBytes } );

		if ( 0 === updates.length ) {
			return requests;
		}

		requests++;

		const edits: IntentEnvelope[] = readSentUpdates( updates, BOB );
		const outcomes: IntentDisposition[] = serverIngestBatch(
			server,
			edits
		);

		deliverRows( server, replica );
		replica.receiveAnswers(
			edits.map( ( edit, index ) => ( {
				intentId: edit.intentId,
				...outcomes[ index ],
			} ) )
		);
	}
}

describe( 'typing sent after someone else changed the paragraph', () => {
	it( 'merges when the letters arrive in one request, and none goes to review', () => {
		const server = serverAfterAlice();
		const { replica } = bobsTab();

		expect( sendEverything( server, replica, Infinity ) ).toBe( 1 );

		expect( serverText( server ) ).toBe(
			`${ BOB_TYPES }${ START }${ ALICE_TYPES }`
		);
		expect( server.proposals ).toEqual( [] );
		expect( replica.getState() ).toBe( 'in-step' );
	} );

	it( 'is not put at the wrong place when each letter arrives in its own request', () => {
		const server = serverAfterAlice();
		const { replica, oneEdit } = bobsTab();

		// The first letter goes out before the tab has any of Alice's
		// rows. The rows come back with its answer, and every letter
		// that waits is adjusted around them before it is sent.
		expect( sendEverything( server, replica, oneEdit ) ).toBe(
			BOB_TYPES.length
		);

		expect( serverText( server ) ).toBe(
			`${ BOB_TYPES }${ START }${ ALICE_TYPES }`
		);
		expect( server.proposals ).toEqual( [] );
		expect( replica.getState() ).toBe( 'in-step' );
	} );

	it( 'is not put at the wrong place when the tab catches up first', () => {
		const server = serverAfterAlice();
		const { replica, oneEdit } = bobsTab();

		deliverRows( server, replica );
		sendEverything( server, replica, oneEdit );

		expect( serverText( server ) ).toBe(
			`${ BOB_TYPES }${ START }${ ALICE_TYPES }`
		);
		expect( server.proposals ).toEqual( [] );
	} );

	it( 'is refused by the server when a letter is sent before the answer to the one before it', () => {
		const server = serverAfterAlice();
		/**
		 * One of Bob's letters as a tab would send it that does not wait
		 * for answers: counted on his own text, at the position he saw.
		 *
		 * @param index Which letter.
		 * @return The edit.
		 */
		const letter = ( index: number ): IntentEnvelope =>
			createIntent(
				'edit_text',
				{
					syncId: 'p1',
					field: 'content',
					ops: changeOps( index, 0, BOB_TYPES[ index ] ),
				},
				{ actorId: BOB, baseSeq: 0, intentId: `bob#${ index }` }
			);

		expect( serverIngestBatch( server, [ letter( 0 ) ] ) ).toEqual( [
			{ status: 'applied' },
		] );
		// The server cannot tell where this one belongs, and says so. The
		// tab then builds its work again.
		expect( serverIngestBatch( server, [ letter( 1 ) ] ) ).toEqual( [
			{ status: 'voided', reason: 'stale-base' },
		] );
		expect( serverText( server ) ).toBe( `b${ START }${ ALICE_TYPES }` );
		expect( server.proposals ).toEqual( [] );
	} );
} );
