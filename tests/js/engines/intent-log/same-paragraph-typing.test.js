/**
 * Two or three people type in ONE paragraph, each at their own place,
 * with sends, answers and catch-ups in a random order.
 *
 * Their edits never overlap, so no keystroke may go to review, and every
 * letter must land where its author typed it. Before text positions were
 * moved by the Delta library and a tab sent one group of edits at a time,
 * about a third of these keystrokes went to review.
 */

import assert from 'node:assert/strict';

import {
	createDocument,
	getBlock,
} from '../../../../src/engines/intent-log/document.js';
import { createIntent } from '../../../../src/engines/intent-log/intents.js';
import {
	createServer,
	serverDocAt,
} from '../../../../src/engines/intent-log/rebase.js';
import {
	authorIntent,
	catchUp,
	createClient,
	flushClient,
} from '../../../../src/engines/intent-log/client.js';
import { mulberry32, textOps } from './simulator.js';

const MARKERS = [ 'ALPHA', 'BRAVO', 'CHARLIE' ];

/**
 * What a person has typed so far, read from a text: the lowercase letters
 * right after their marker.
 *
 * @param {string} text   The paragraph's text.
 * @param {string} marker The person's marker.
 * @return {{ at: number, letters: string }} Where the letters start, and
 *                                           the letters.
 */
function typedAfter( text, marker ) {
	const at = text.indexOf( `${ marker }:` ) + marker.length + 1;
	return { at, letters: text.slice( at ).match( /^[a-z]*/ )[ 0 ] };
}

/**
 * Runs one schedule.
 *
 * @param {number} seed   The seed.
 * @param {number} people How many people type.
 * @return {{ typed: number, review: number, misplaced: string[] }} What
 *         happened.
 */
function run( seed, people ) {
	const rng = mulberry32( seed * 7 + people );
	const markers = MARKERS.slice( 0, people );
	const doc = createDocument( [
		{
			syncId: 'p1',
			blockType: 'core/paragraph',
			text: `${ markers
				.map( ( marker ) => `${ marker }:` )
				.join( ' filler text here. ' ) } end.`,
		},
	] );
	const server = createServer( doc );
	const clients = markers.map( ( _, index ) =>
		createClient( `person-${ index }`, doc )
	);
	const typed = markers.map( () => '' );

	for ( let step = 0; step < 120; step++ ) {
		const index = Math.floor( rng() * people );
		const client = clients[ index ];
		const roll = rng();
		if ( roll < 0.6 ) {
			// One letter, right after what this person typed so far.
			const text = getBlock( client.doc, 'p1' ).fields.content.text;
			const { at, letters } = typedAfter( text, markers[ index ] );
			const letter = String.fromCharCode(
				97 + ( typed[ index ].length % 26 )
			);
			authorIntent(
				client,
				createIntent(
					'edit_text',
					{
						syncId: 'p1',
						field: 'content',
						ops: textOps( at + letters.length, 0, letter ),
					},
					{
						authorTabId: client.authorTabId,
						baseSeq: client.cursor,
						intentId: `${ client.authorTabId }#${ typed[ index ].length }`,
					}
				)
			);
			typed[ index ] += letter;
			// Over a WebSocket a keystroke usually goes out at once.
			if ( rng() < 0.5 ) {
				flushClient( server, client );
			}
		} else if ( roll < 0.85 ) {
			flushClient( server, client );
		} else {
			catchUp( server, client );
		}
	}
	for ( const client of clients ) {
		flushClient( server, client );
	}

	const final = getBlock( serverDocAt( server, server.log.length ), 'p1' )
		.fields.content.text;
	return {
		typed: typed.join( '' ).length,
		review: server.proposals.length,
		misplaced: markers.filter(
			( marker, index ) =>
				typedAfter( final, marker ).letters !== typed[ index ]
		),
	};
}

for ( const people of [ 2, 3 ] ) {
	test( `${ people } people typing at different places in one paragraph: nothing goes to review`, () => {
		let typed = 0;
		for ( let seed = 1; seed <= 40; seed++ ) {
			const result = run( seed, people );
			typed += result.typed;
			assert.equal( result.review, 0, `seed ${ seed }: review items` );
			assert.deepEqual(
				result.misplaced,
				[],
				`seed ${ seed }: letters out of place`
			);
		}
		// The schedules really did type.
		assert.ok( typed > 2000 );
	} );
}
