/**
 * External dependencies
 */
import { describe, expect, it } from '@jest/globals';

/**
 * Internal dependencies
 */
import { buildConflictRecords } from '../../../src/engines/intent-log-conflicts';
import {
	createIntentLogSession,
	INTENT_LOG_UPDATE_TYPES,
} from '../../../src/engines/intent-log-session';
import { getBlock } from '../../../src/engines/intent-log/document.js';
import { createIntent } from '../../../src/engines/intent-log/intents.js';
import {
	createServer,
	serverIngestBatch,
} from '../../../src/engines/intent-log/rebase.js';
import { changeOps } from '../../../src/engines/intent-log/text-ops.js';
import type { IntentEnvelope } from '../../../src/engines/intent-log/engine-types';
import { documentFromBlocks, paragraph } from '../known-defects/helpers';

/*
 * A review record can hold edits that were set aside at different
 * positions in the room's history. To rebuild what their author saw, the
 * review code moves each edit to the newest of those positions, past what
 * other people stored in between (`authorsDocument` in
 * src/engines/intent-log-conflicts.ts).
 *
 * The edit that was set aside first clashed with one of those rows. That
 * is why it was set aside. It is moved past that row as its author saw
 * it, without the row. If it were left out, the "proposed" side would
 * show the later edit only, and a reviewer who accepts that side would
 * close the whole record without anyone having seen the earlier edit.
 *
 * It takes two edits by one person in one block that do not count on each
 * other, each clashing with a different row. Here: the paragraph's
 * alignment, then its text.
 */

describe( 'a review record whose first edit clashed with an earlier row than its second', () => {
	it( 'shows both of the author’s edits on the proposed side', () => {
		const first = documentFromBlocks( [
			paragraph( 'p1', 'Hello world' ),
		] );
		const server = createServer( first );
		const bob = createIntentLogSession( { userId: 2, clientId: 22 } );
		const takeFromBob = (): IntentEnvelope[] =>
			bob
				.takeUpdatesToSend( { maxBytes: Infinity } )
				.map( ( update ) => JSON.parse( update.data ) );

		bob.receiveUpdate( {
			data: JSON.stringify( { doc: first } ),
			type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
		} );
		// Bob's editor shows the first document for the whole test.
		bob.setShownSeq( 0 );

		// Alice sets the alignment, then rewrites the last word.
		serverIngestBatch( server, [
			createIntent(
				'set_attr',
				{
					syncId: 'p1',
					key: 'align',
					value: 'wide',
					seenVersion: 0,
				},
				{ authorTabId: 'u1c11', baseSeq: 0, intentId: 'alice-1' }
			),
		] );
		serverIngestBatch( server, [
			createIntent(
				'edit_text',
				{
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 6, 5, 'all' ),
				},
				{ authorTabId: 'u1c11', baseSeq: 1, intentId: 'alice-2' }
			),
		] );

		// Bob has seen neither. He sets another alignment, which goes
		// out, and rewrites the same word, which waits for the answer.
		bob.authorFromEditor( [
			{
				type: 'set_attr',
				payload: {
					syncId: 'p1',
					key: 'align',
					value: 'full',
					seenVersion: 0,
				},
			},
		] );
		const alignment = takeFromBob();
		bob.authorFromEditor( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: changeOps( 6, 5, 'there' ),
				},
			},
		] );

		// The server sets the alignment aside: it clashed with Alice's
		// first row. Bob's tab sets the rewrite aside itself when Alice's
		// second row arrives.
		expect( serverIngestBatch( server, alignment ) ).toMatchObject( [
			{ status: 'held', reason: 'attr-conflict' },
		] );
		server.log.forEach( ( row, index ) => {
			bob.receiveUpdate( {
				data: JSON.stringify( { ...row, seq: index + 1 } ),
				type: INTENT_LOG_UPDATE_TYPES.INTENT,
			} );
		} );
		bob.receiveUpdate( {
			data: JSON.stringify( server.proposals[ 0 ] ),
			type: INTENT_LOG_UPDATE_TYPES.HELD,
		} );

		const rewrite = takeFromBob();

		expect( rewrite ).toMatchObject( [
			{
				baseSeq: 1,
				heldByTab: {
					reason: 'concurrent-replace-overlap',
					clashSeq: 1,
				},
			},
		] );
		serverIngestBatch( server, rewrite );
		bob.receiveUpdate( {
			data: JSON.stringify( server.proposals[ 1 ] ),
			type: INTENT_LOG_UPDATE_TYPES.HELD,
		} );

		// One record for both edits: same person, same block.
		const records = buildConflictRecords( bob.getOpenProposals(), {
			getDocument: bob.getDocument,
			getDocumentAt: bob.getDocumentAt,
			getLogSince: bob.getLogSince,
			// The text and the alignment of each block.
			serializeBlocks: ( doc, ids ) =>
				ids
					.map( ( id ) => {
						const block = getBlock( doc, id );

						return `${ block?.fields.content.text } (${ String(
							block?.attrs.align
						) })`;
					} )
					.join( '|' ),
		} );

		expect( records ).toHaveLength( 1 );
		expect( records[ 0 ].members ).toHaveLength( 2 );
		expect( records[ 0 ].conflict.current ).toBe( 'Hello all (wide)' );
		// Today: "Hello there (wide)". Bob's alignment is missing.
		expect( records[ 0 ].conflict.proposed ).toBe( 'Hello there (full)' );
	} );
} );
