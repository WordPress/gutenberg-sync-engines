/**
 * The text module by itself: a text edit as a list of steps (keep N units,
 * insert a string, delete N units), and everything the planner asks about
 * two such edits. Positions count UTF-16 units, so an emoji is two.
 *
 * The frozen vectors in `test-vectors/text-ops.json` pin the same functions
 * against the PHP twin (see text-ops-vectors.test.js). This file says what
 * each function is for, with examples a person can check by hand.
 */

import assert from 'node:assert/strict';

import {
	adjust,
	apply,
	applyTextDelete,
	applyTextInsert,
	baseLength,
	changeLength,
	changeOps,
	changes,
	insertedText,
	isInsideRemoved,
	isValid,
	isWellFormed,
	joinEdits,
	misfit,
	movePosition,
	overlaps,
	reverse,
	shift,
	shiftFormatsForDelete,
	shiftFormatsForInsert,
	splitAt,
} from '../../../../src/engines/intent-log/text-ops.js';
import { textOps } from './simulator.js';

// A field with this text and the given format ranges.
const fieldOf = ( text, formats = [] ) => ( { text, formats } );

// The text after the steps. Fails when the steps do not fit.
const textAfter = ( text, ops ) => {
	const field = fieldOf( text );
	assert.equal( apply( field, ops ), null, JSON.stringify( ops ) );
	return field.text;
};

// One half of an emoji, written so that no half emoji is in this file.
const HIGH_HALF = String.fromCharCode( 0xd83c );
const LOW_HALF = String.fromCharCode( 0xdf89 );

describe( 'isWellFormed', () => {
	test( 'takes text made of whole characters', () => {
		for ( const text of [ '', 'abc', 'café 你好', 'a🎉b', '🎉😀' ] ) {
			assert.equal( isWellFormed( text ), true, text );
		}
		assert.equal( isWellFormed( HIGH_HALF + LOW_HALF ), true );
	} );

	test( 'refuses half an emoji standing alone', () => {
		for ( const text of [
			HIGH_HALF,
			LOW_HALF,
			`a${ HIGH_HALF }`,
			`${ HIGH_HALF }x`,
			`a${ LOW_HALF }b`,
			// The two halves the wrong way round.
			LOW_HALF + HIGH_HALF,
			// A whole emoji, then one more first half.
			`🎉${ HIGH_HALF }`,
		] ) {
			assert.equal( isWellFormed( text ), false );
		}
	} );
} );

describe( 'isValid', () => {
	test( 'takes steps in the one form the library writes', () => {
		for ( const ops of [
			[ { insert: 'a' } ],
			[ { delete: 1 } ],
			[ { retain: 3 }, { insert: 'é你🎉' }, { delete: 2 } ],
			[ { insert: 'a' }, { delete: 1 }, { retain: 2 }, { delete: 1 } ],
			[ { retain: 1 }, { delete: 1 }, { retain: 1 }, { insert: 'z' } ],
		] ) {
			assert.equal( isValid( ops ), true, JSON.stringify( ops ) );
		}
	} );

	test( 'refuses anything that is not a list of steps', () => {
		for ( const value of [
			undefined,
			null,
			'insert',
			7,
			{ insert: 'a' },
			[],
			[ null ],
			[ {} ],
			[ [ 'insert', 'a' ] ],
		] ) {
			assert.equal( isValid( value ), false, JSON.stringify( value ) );
		}
	} );

	test( 'refuses a step that is not one of the three kinds', () => {
		for ( const ops of [
			[ { format: 1 } ],
			// Two kinds in one step.
			[ { insert: 'a', retain: 1 } ],
			// Formatting on a step: this engine keeps formats elsewhere.
			[ { insert: 'a', attributes: { bold: true } } ],
			// The library's embeds.
			[ { insert: { image: 'x' } } ],
		] ) {
			assert.equal( isValid( ops ), false, JSON.stringify( ops ) );
		}
	} );

	test( 'refuses an empty step and a length that is not a whole number above zero', () => {
		for ( const ops of [
			[ { insert: '' } ],
			[ { insert: 5 } ],
			[ { delete: 0 } ],
			[ { retain: 0 }, { insert: 'a' } ],
			[ { retain: -1 }, { insert: 'a' } ],
			[ { retain: 1.5 }, { insert: 'a' } ],
			[ { retain: '1' }, { insert: 'a' } ],
			[ { retain: Infinity }, { insert: 'a' } ],
		] ) {
			assert.equal( isValid( ops ), false, JSON.stringify( ops ) );
		}
	} );

	test( 'refuses the forms the library never writes', () => {
		for ( const ops of [
			// A keep at the end does nothing.
			[ { retain: 3 } ],
			[ { insert: 'a' }, { retain: 3 } ],
			// Two steps of one kind in a row are one step.
			[ { insert: 'a' }, { insert: 'b' } ],
			[ { retain: 1 }, { retain: 1 }, { insert: 'a' } ],
			[ { delete: 1 }, { delete: 1 } ],
			// A rewrite is written insert first.
			[ { delete: 1 }, { insert: 'a' } ],
		] ) {
			assert.equal( isValid( ops ), false, JSON.stringify( ops ) );
		}
	} );

	test( 'refuses an insert that holds half an emoji', () => {
		assert.equal( isValid( [ { insert: HIGH_HALF } ] ), false );
		assert.equal( isValid( [ { insert: `a${ LOW_HALF }` } ] ), false );
		assert.equal( isValid( [ { insert: 'a🎉' } ] ), true );
	} );
} );

describe( 'misfit', () => {
	test( 'gives null for steps that fit the text', () => {
		assert.equal( misfit( textOps( 0, 0, 'x' ), '' ), null );
		assert.equal( misfit( textOps( 0, 0, 'x' ), 'Hello' ), null );
		assert.equal( misfit( textOps( 5, 0, 'x' ), 'Hello' ), null );
		assert.equal( misfit( textOps( 0, 5, '' ), 'Hello' ), null );
		assert.equal( misfit( textOps( 1, 3, 'ipp' ), 'Hello' ), null );
	} );

	test( 'says out-of-range for a step that reaches past the end', () => {
		assert.equal( misfit( textOps( 6, 0, 'x' ), 'Hello' ), 'out-of-range' );
		assert.equal( misfit( textOps( 3, 3, '' ), 'Hello' ), 'out-of-range' );
		assert.equal( misfit( textOps( 0, 1, '' ), '' ), 'out-of-range' );
	} );

	test( 'refuses a cut inside an emoji', () => {
		// "a🎉b": "a" is at 0, the emoji at 1 and 2, "b" at 3.
		const text = 'a🎉b';
		// An insert between the two halves.
		assert.equal(
			misfit( textOps( 2, 0, 'x' ), text ),
			'splits-character'
		);
		// A delete that ends between them, and one that starts there.
		assert.equal( misfit( textOps( 1, 1, '' ), text ), 'splits-character' );
		assert.equal( misfit( textOps( 0, 2, '' ), text ), 'splits-character' );
		assert.equal( misfit( textOps( 2, 1, '' ), text ), 'splits-character' );
		assert.equal( misfit( textOps( 2, 2, '' ), text ), 'splits-character' );
		// A rewrite that starts there.
		assert.equal(
			misfit( textOps( 1, 2, 'é' ), '🎉😀' ),
			'splits-character'
		);
	} );

	test( 'takes a cut beside an emoji, and the whole emoji', () => {
		const text = 'a🎉b';
		assert.equal( misfit( textOps( 1, 0, 'x' ), text ), null );
		assert.equal( misfit( textOps( 3, 0, 'x' ), text ), null );
		assert.equal( misfit( textOps( 4, 0, 'x' ), text ), null );
		assert.equal( misfit( textOps( 1, 2, '' ), text ), null );
		assert.equal( misfit( textOps( 0, 3, '' ), text ), null );
		assert.equal( misfit( textOps( 2, 2, 'é' ), '🎉😀' ), null );
	} );
} );

describe( 'apply', () => {
	test( 'inserts, deletes and rewrites', () => {
		assert.equal(
			textAfter( 'Hello world', textOps( 5, 0, ',' ) ),
			'Hello, world'
		);
		assert.equal(
			textAfter( 'Hello world', textOps( 5, 6, '' ) ),
			'Hello'
		);
		assert.equal(
			textAfter( 'Hello world', textOps( 0, 5, 'Howdy' ) ),
			'Howdy world'
		);
		assert.equal( textAfter( '', textOps( 0, 0, 'new' ) ), 'new' );
	} );

	test( 'applies several changes, each at its place in the text before the edit', () => {
		// "J" for "H", and "!" at the end.
		assert.equal(
			textAfter( 'Hello world', [
				{ insert: 'J' },
				{ delete: 1 },
				{ retain: 10 },
				{ insert: '!' },
			] ),
			'Jello world!'
		);
		// Delete "He", keep "l", delete "lo".
		assert.equal(
			textAfter( 'Hello world', [
				{ delete: 2 },
				{ retain: 1 },
				{ delete: 2 },
			] ),
			'l world'
		);
	} );

	test( 'returns null and changes the field in place', () => {
		const field = fieldOf( 'Hello' );
		assert.equal( apply( field, textOps( 5, 0, '!' ) ), null );
		assert.deepEqual( field, { text: 'Hello!', formats: [] } );
	} );

	test( 'changes nothing when the steps do not fit', () => {
		const formats = [ { start: 0, end: 5, format: 'bold' } ];
		const field = fieldOf( 'Hello', formats );
		// The second change reaches past the end. The first is not applied
		// either.
		assert.equal(
			apply( field, [
				{ insert: 'J' },
				{ delete: 1 },
				{ retain: 9 },
				{ delete: 1 },
			] ),
			'out-of-range'
		);
		assert.deepEqual( field, {
			text: 'Hello',
			formats: [ { start: 0, end: 5, format: 'bold' } ],
		} );
		assert.equal( field.formats, formats );
	} );

	test( 'refuses a cut inside an emoji and leaves the field alone', () => {
		for ( const ops of [
			textOps( 2, 0, 'x' ),
			textOps( 1, 1, '' ),
			textOps( 2, 1, '' ),
			textOps( 2, 2, 'x' ),
		] ) {
			const field = fieldOf( 'a🎉b', [
				{ start: 1, end: 3, format: 'bold' },
			] );
			assert.equal(
				apply( field, ops ),
				'splits-character',
				JSON.stringify( ops )
			);
			assert.deepEqual( field, {
				text: 'a🎉b',
				formats: [ { start: 1, end: 3, format: 'bold' } ],
			} );
		}
	} );

	test( 'counts an emoji as two units', () => {
		// Replace the emoji, type after it, and delete it.
		assert.equal( textAfter( 'a🎉b', textOps( 1, 2, '😀' ) ), 'a😀b' );
		assert.equal( textAfter( 'a🎉b', textOps( 3, 0, '🎉' ) ), 'a🎉🎉b' );
		assert.equal( textAfter( 'a🎉b', textOps( 1, 2, '' ) ), 'ab' );
		assert.equal( textAfter( '🎉😀', textOps( 2, 2, 'é' ) ), '🎉é' );
	} );

	test( 'moves the format ranges with the text', () => {
		// "Hello world" with "world" bold.
		const bold = () => [ { start: 6, end: 11, format: 'bold' } ];
		const typedBefore = fieldOf( 'Hello world', bold() );
		apply( typedBefore, textOps( 0, 0, 'Oh. ' ) );
		assert.deepEqual( typedBefore.formats, [
			{ start: 10, end: 15, format: 'bold' },
		] );
		const deletedBefore = fieldOf( 'Hello world', bold() );
		apply( deletedBefore, textOps( 0, 6, '' ) );
		assert.deepEqual( deletedBefore.formats, [
			{ start: 0, end: 5, format: 'bold' },
		] );
		// A range whose text is gone is dropped.
		const deletedAll = fieldOf( 'Hello world', bold() );
		apply( deletedAll, textOps( 5, 6, '' ) );
		assert.deepEqual( deletedAll.formats, [] );
	} );
} );

describe( 'the format range helpers', () => {
	const span = ( start, end ) => ( { start, end, format: 'bold' } );

	test( 'shiftFormatsForInsert: text before or at the start moves the range, text inside makes it longer, text at or after the end leaves it', () => {
		const at = ( offset ) => {
			const formats = [ span( 4, 9 ) ];
			shiftFormatsForInsert( formats, offset, 2 );
			return [ formats[ 0 ].start, formats[ 0 ].end ];
		};
		assert.deepEqual( at( 0 ), [ 6, 11 ] );
		assert.deepEqual( at( 4 ), [ 6, 11 ] );
		assert.deepEqual( at( 5 ), [ 4, 11 ] );
		assert.deepEqual( at( 8 ), [ 4, 11 ] );
		assert.deepEqual( at( 9 ), [ 4, 9 ] );
		assert.deepEqual( at( 12 ), [ 4, 9 ] );
	} );

	test( 'shiftFormatsForDelete: a range gets shorter by what it loses and is dropped when nothing is left', () => {
		const cut = ( start, end ) =>
			shiftFormatsForDelete( [ span( 4, 9 ) ], start, end ).map(
				( range ) => [ range.start, range.end ]
			);
		// Before the range, across its start, inside, across its end,
		// after it, and all of it.
		assert.deepEqual( cut( 0, 2 ), [ [ 2, 7 ] ] );
		assert.deepEqual( cut( 2, 6 ), [ [ 2, 5 ] ] );
		assert.deepEqual( cut( 5, 7 ), [ [ 4, 7 ] ] );
		assert.deepEqual( cut( 7, 11 ), [ [ 4, 7 ] ] );
		assert.deepEqual( cut( 9, 11 ), [ [ 4, 9 ] ] );
		assert.deepEqual( cut( 4, 9 ), [] );
		assert.deepEqual( cut( 2, 11 ), [] );
	} );

	test( 'applyTextInsert and applyTextDelete change the text and the ranges together', () => {
		const field = fieldOf( 'Hello world', [ span( 6, 11 ) ] );
		applyTextInsert( field, 8, 'XX' );
		assert.deepEqual( field, {
			text: 'Hello woXXrld',
			formats: [ span( 6, 13 ) ],
		} );
		applyTextDelete( field, 0, 8 );
		assert.deepEqual( field, {
			text: 'XXrld',
			formats: [ span( 0, 5 ) ],
		} );
	} );
} );

describe( 'adjust', () => {
	// Two edits made on one text at the same time. The server accepts
	// `first`. Returns the text both ways: first and then second adjusted
	// around it, and second and then first adjusted around it.
	const bothOrders = ( text, first, second ) => ( {
		serverOrder: textAfter(
			textAfter( text, first ),
			adjust( second, first, true )
		),
		otherOrder: textAfter(
			textAfter( text, second ),
			adjust( first, second, false )
		),
	} );

	const TEXT = 'The quick brown fox';

	test( 'typing at two places: "very " before "quick" and " jumps" at the end', () => {
		const first = textOps( 4, 0, 'very ' );
		const second = textOps( 19, 0, ' jumps' );
		assert.deepEqual( adjust( second, first, true ), [
			{ retain: 24 },
			{ insert: ' jumps' },
		] );
		// The earlier place does not move.
		assert.deepEqual( adjust( first, second, false ), first );
		assert.deepEqual( bothOrders( TEXT, first, second ), {
			serverOrder: 'The very quick brown fox jumps',
			otherOrder: 'The very quick brown fox jumps',
		} );
		assert.equal( overlaps( second, first ), null );
		// The same with the other edit accepted first.
		assert.deepEqual( bothOrders( TEXT, second, first ), {
			serverOrder: 'The very quick brown fox jumps',
			otherOrder: 'The very quick brown fox jumps',
		} );
	} );

	test( 'typing at one place: "!" at the end and "?" at the end', () => {
		const first = textOps( 19, 0, '!' );
		const second = textOps( 19, 0, '?' );
		// The text the server accepted first stays in front.
		assert.deepEqual( adjust( second, first, true ), [
			{ retain: 20 },
			{ insert: '?' },
		] );
		assert.deepEqual( adjust( first, second, false ), first );
		assert.deepEqual( bothOrders( TEXT, first, second ), {
			serverOrder: 'The quick brown fox!?',
			otherOrder: 'The quick brown fox!?',
		} );
		assert.equal( overlaps( second, first ), null );
	} );

	test( 'typing inside a range someone deleted: the library combines them, and the rules send it to review', () => {
		// Delete "quick brown ", and insert "very " before "brown".
		const first = textOps( 4, 12, '' );
		const second = textOps( 10, 0, 'very ' );
		assert.deepEqual( adjust( second, first, true ), [
			{ retain: 4 },
			{ insert: 'very ' },
		] );
		assert.deepEqual( bothOrders( TEXT, first, second ), {
			serverOrder: 'The very fox',
			otherOrder: 'The very fox',
		} );
		assert.equal( overlaps( second, first ), 'position-in-deleted-range' );
		// Seen from the delete, when the insert was accepted first.
		assert.equal( overlaps( first, second ), 'concurrent-insert-in-range' );
		assert.deepEqual( bothOrders( TEXT, second, first ), {
			serverOrder: 'The very fox',
			otherOrder: 'The very fox',
		} );
	} );

	test( 'two deletes that share text: delete "quick " and delete "quick brown "', () => {
		const first = textOps( 4, 6, '' );
		const second = textOps( 4, 12, '' );
		// Only "brown " is left for the second to remove.
		assert.deepEqual( adjust( second, first, true ), [
			{ retain: 4 },
			{ delete: 6 },
		] );
		// Nothing is left of the first once the second is in.
		assert.deepEqual( adjust( first, second, false ), [] );
		assert.deepEqual( bothOrders( TEXT, first, second ), {
			serverOrder: 'The fox',
			otherOrder: 'The fox',
		} );
		assert.equal( overlaps( second, first ), null );
		assert.equal( overlaps( first, second ), null );
		// The other way round nothing is left of the shorter delete.
		assert.deepEqual( adjust( first, second, true ), [] );
		assert.deepEqual( adjust( second, first, false ), [
			{ retain: 4 },
			{ delete: 6 },
		] );
	} );

	test( 'two rewrites that share text: "quick" to "fast" and "quick brown" to "slow"', () => {
		const first = textOps( 4, 5, 'fast' );
		const second = textOps( 4, 11, 'slow' );
		assert.deepEqual( adjust( second, first, true ), [
			{ retain: 8 },
			{ insert: 'slow' },
			{ delete: 6 },
		] );
		assert.deepEqual( bothOrders( TEXT, first, second ), {
			serverOrder: 'The fastslow fox',
			otherOrder: 'The fastslow fox',
		} );
		assert.equal( overlaps( second, first ), 'concurrent-replace-overlap' );
		assert.equal( overlaps( first, second ), 'concurrent-replace-overlap' );
	} );

	test( 'who goes first at one place is the caller choice', () => {
		const mine = textOps( 5, 0, 'X' );
		const theirs = textOps( 5, 0, 'Y' );
		assert.deepEqual( adjust( mine, theirs, true ), textOps( 6, 0, 'X' ) );
		assert.deepEqual( adjust( mine, theirs, false ), textOps( 5, 0, 'X' ) );
	} );

	test( 'gives an empty list when nothing is left of the edit', () => {
		assert.deepEqual(
			adjust( textOps( 3, 2, '' ), textOps( 0, 11, '' ), true ),
			[]
		);
	} );

	test( 'keeps an emoji whole', () => {
		// "a🎉b": one person types "😀" before the emoji, the other deletes
		// the emoji.
		const first = textOps( 1, 0, '😀' );
		const second = textOps( 1, 2, '' );
		assert.deepEqual( adjust( second, first, true ), textOps( 3, 2, '' ) );
		assert.deepEqual( bothOrders( 'a🎉b', first, second ), {
			serverOrder: 'a😀b',
			otherOrder: 'a😀b',
		} );
		// One types after the emoji, the other before it.
		assert.deepEqual(
			bothOrders( 'a🎉b', textOps( 3, 0, '!' ), textOps( 1, 0, '😀' ) ),
			{ serverOrder: 'a😀🎉!b', otherOrder: 'a😀🎉!b' }
		);
	} );

	test( 'an edit with several changes is adjusted change by change', () => {
		// Mine: "J" for "H", and "!" at the end. Theirs: delete " world".
		const mine = [
			{ insert: 'J' },
			{ delete: 1 },
			{ retain: 10 },
			{ insert: '!' },
		];
		const theirs = textOps( 5, 6, '' );
		assert.deepEqual( adjust( mine, theirs, true ), [
			{ insert: 'J' },
			{ delete: 1 },
			{ retain: 4 },
			{ insert: '!' },
		] );
		assert.deepEqual( bothOrders( 'Hello world', theirs, mine ), {
			serverOrder: 'Jello!',
			otherOrder: 'Jello!',
		} );
	} );
} );

describe( 'movePosition', () => {
	test( 'a position before the edit stays, a position after it moves', () => {
		const typed = textOps( 4, 0, 'ab' );
		assert.equal( movePosition( typed, 2, false ), 2 );
		assert.equal( movePosition( typed, 7, false ), 9 );
		const deleted = textOps( 4, 5, '' );
		assert.equal( movePosition( deleted, 2, false ), 2 );
		assert.equal( movePosition( deleted, 10, false ), 5 );
	} );

	test( 'a position exactly at an insert stays in front of it or moves behind it', () => {
		const typed = textOps( 4, 0, 'ab' );
		assert.equal( movePosition( typed, 4, true ), 4 );
		assert.equal( movePosition( typed, 4, false ), 6 );
	} );

	test( 'a position inside removed text lands where the removed text began', () => {
		const deleted = textOps( 4, 5, '' );
		for ( const index of [ 4, 5, 6, 8, 9 ] ) {
			assert.equal( movePosition( deleted, index, false ), 4 );
			assert.equal( movePosition( deleted, index, true ), 4 );
		}
	} );

	test( 'counts an emoji as two units', () => {
		assert.equal( movePosition( textOps( 0, 0, '🎉' ), 3, false ), 5 );
		assert.equal( movePosition( textOps( 0, 2, '' ), 3, false ), 1 );
	} );
} );

describe( 'reverse', () => {
	const TEXT = 'The quick brown fox';

	test( 'gives the edit that undoes an insert, a delete and a rewrite', () => {
		assert.deepEqual( reverse( textOps( 4, 0, 'very ' ), TEXT ), [
			{ retain: 4 },
			{ delete: 5 },
		] );
		assert.deepEqual( reverse( textOps( 4, 6, '' ), TEXT ), [
			{ retain: 4 },
			{ insert: 'quick ' },
		] );
		assert.deepEqual( reverse( textOps( 4, 5, 'fast' ), TEXT ), [
			{ retain: 4 },
			{ insert: 'quick' },
			{ delete: 4 },
		] );
	} );

	test( 'applying an edit and then its reverse gives the text back', () => {
		for ( const [ text, ops ] of [
			[ TEXT, textOps( 4, 0, 'very ' ) ],
			[ TEXT, textOps( 4, 6, '' ) ],
			[ TEXT, textOps( 4, 5, 'fast' ) ],
			[ TEXT, textOps( 0, 19, '' ) ],
			[ '', textOps( 0, 0, 'new' ) ],
			[ 'a🎉b', textOps( 1, 2, '' ) ],
			[ 'a🎉b', textOps( 1, 2, '😀😀' ) ],
			[
				'Hello world',
				[
					{ insert: 'J' },
					{ delete: 1 },
					{ retain: 10 },
					{ insert: '!' },
				],
			],
		] ) {
			const undo = reverse( ops, text );
			assert.equal( isValid( undo ), true, JSON.stringify( undo ) );
			assert.equal(
				textAfter( textAfter( text, ops ), undo ),
				text,
				JSON.stringify( ops )
			);
		}
	} );

	test( 'puts back a whole emoji', () => {
		assert.deepEqual( reverse( textOps( 1, 2, '' ), 'a🎉b' ), [
			{ retain: 1 },
			{ insert: '🎉' },
		] );
	} );
} );

describe( 'changes', () => {
	test( 'lists an insert, a delete and a rewrite in positions of the text before the edit', () => {
		assert.deepEqual( changes( textOps( 4, 0, 'very ' ) ), [
			{ start: 4, end: 4, text: 'very ' },
		] );
		assert.deepEqual( changes( textOps( 4, 6, '' ) ), [
			{ start: 4, end: 10, text: '' },
		] );
		assert.deepEqual( changes( textOps( 4, 5, 'fast' ) ), [
			{ start: 4, end: 9, text: 'fast' },
		] );
		assert.deepEqual( changes( textOps( 0, 0, 'x' ) ), [
			{ start: 0, end: 0, text: 'x' },
		] );
	} );

	test( 'lists several changes left to right', () => {
		assert.deepEqual(
			changes( [
				{ insert: 'a' },
				{ delete: 1 },
				{ retain: 2 },
				{ delete: 1 },
				{ retain: 1 },
				{ insert: 'z' },
			] ),
			[
				{ start: 0, end: 1, text: 'a' },
				{ start: 3, end: 4, text: '' },
				{ start: 5, end: 5, text: 'z' },
			]
		);
	} );
} );

describe( 'changeOps', () => {
	test( 'builds the steps of one change', () => {
		assert.deepEqual( changeOps( 4, 0, 'very ' ), [
			{ retain: 4 },
			{ insert: 'very ' },
		] );
		assert.deepEqual( changeOps( 0, 3, '' ), [ { delete: 3 } ] );
		assert.deepEqual( changeOps( 4, 5, 'fast' ), [
			{ retain: 4 },
			{ insert: 'fast' },
			{ delete: 5 },
		] );
	} );

	test( 'gives valid steps, the same as the test helper', () => {
		for ( const [ start, removed, inserted ] of [
			[ 0, 0, 'x' ],
			[ 4, 0, 'x' ],
			[ 0, 2, '' ],
			[ 4, 2, '' ],
			[ 0, 2, 'x' ],
			[ 4, 2, '🎉' ],
		] ) {
			const ops = changeOps( start, removed, inserted );
			assert.equal( isValid( ops ), true );
			assert.deepEqual( ops, textOps( start, removed, inserted ) );
		}
	} );

	test( 'gives no steps for a change that does nothing', () => {
		assert.deepEqual( changeOps( 4, 0, '' ), [] );
		assert.deepEqual( changeOps( 0, 0, '' ), [] );
	} );
} );

describe( 'insertedText', () => {
	test( 'joins every insert of an edit, in order', () => {
		assert.equal( insertedText( textOps( 4, 0, 'very ' ) ), 'very ' );
		assert.equal( insertedText( textOps( 4, 6, '' ) ), '' );
		assert.equal(
			insertedText( [
				{ insert: 'J' },
				{ delete: 1 },
				{ retain: 10 },
				{ insert: '🎉!' },
			] ),
			'J🎉!'
		);
	} );
} );

describe( 'baseLength', () => {
	test( 'counts the text an edit reads: up to the end of its last change', () => {
		assert.equal( baseLength( textOps( 0, 0, 'x' ) ), 0 );
		assert.equal( baseLength( textOps( 4, 0, 'very ' ) ), 4 );
		assert.equal( baseLength( textOps( 4, 6, '' ) ), 10 );
		assert.equal( baseLength( textOps( 4, 5, 'fast' ) ), 9 );
		assert.equal(
			baseLength( [
				{ insert: 'J' },
				{ delete: 1 },
				{ retain: 10 },
				{ insert: '!' },
			] ),
			11
		);
	} );
} );

describe( 'changeLength', () => {
	test( 'says how much longer or shorter an edit makes the text', () => {
		assert.equal( changeLength( textOps( 4, 0, 'very ' ) ), 5 );
		assert.equal( changeLength( textOps( 4, 6, '' ) ), -6 );
		assert.equal( changeLength( textOps( 4, 5, 'fast' ) ), -1 );
		assert.equal( changeLength( textOps( 4, 5, 'quick' ) ), 0 );
		// An emoji is two units.
		assert.equal( changeLength( textOps( 0, 0, '🎉' ) ), 2 );
	} );

	test( 'matches the length of the text after the edit', () => {
		for ( const ops of [
			textOps( 4, 0, 'very ' ),
			textOps( 4, 6, '' ),
			textOps( 4, 5, 'fast' ),
			[ { delete: 2 }, { retain: 1 }, { insert: '🎉' }, { delete: 2 } ],
		] ) {
			const text = 'The quick brown fox';
			assert.equal(
				textAfter( text, ops ).length,
				text.length + changeLength( ops )
			);
		}
	} );
} );

describe( 'isInsideRemoved', () => {
	test( 'is true only strictly inside a removed range', () => {
		// Removes the units at 4..8.
		const deleted = textOps( 4, 5, '' );
		assert.equal( isInsideRemoved( deleted, 3 ), false );
		assert.equal( isInsideRemoved( deleted, 4 ), false );
		assert.equal( isInsideRemoved( deleted, 5 ), true );
		assert.equal( isInsideRemoved( deleted, 8 ), true );
		assert.equal( isInsideRemoved( deleted, 9 ), false );
		assert.equal( isInsideRemoved( deleted, 10 ), false );
		// A rewrite removes its range too.
		assert.equal( isInsideRemoved( textOps( 4, 5, 'fast' ), 6 ), true );
	} );

	test( 'is never true for an insert, or for one removed unit', () => {
		for ( const index of [ 0, 3, 4, 5, 9 ] ) {
			assert.equal(
				isInsideRemoved( textOps( 4, 0, 'very ' ), index ),
				false
			);
			assert.equal(
				isInsideRemoved( textOps( 4, 1, '' ), index ),
				false
			);
		}
	} );

	test( 'looks at every change of the edit', () => {
		const ops = [ { delete: 3 }, { retain: 4 }, { delete: 3 } ];
		assert.equal( isInsideRemoved( ops, 1 ), true );
		assert.equal( isInsideRemoved( ops, 5 ), false );
		assert.equal( isInsideRemoved( ops, 8 ), true );
	} );
} );

describe( 'overlaps', () => {
	// On "The quick brown fox": "quick" is 4..9, "brown" is 10..15.
	const typeAt = ( index ) => textOps( index, 0, 'X' );
	const deleteQuick = textOps( 4, 5, '' );
	const rewriteQuick = textOps( 4, 5, 'fast' );

	test( 'two inserts never overlap, not even at one place', () => {
		assert.equal( overlaps( typeAt( 4 ), typeAt( 4 ) ), null );
		assert.equal( overlaps( typeAt( 4 ), typeAt( 9 ) ), null );
	} );

	test( 'my insert strictly inside a range they removed: position-in-deleted-range', () => {
		for ( const index of [ 5, 6, 8 ] ) {
			assert.equal(
				overlaps( typeAt( index ), deleteQuick ),
				'position-in-deleted-range'
			);
			// The same when they rewrote the range.
			assert.equal(
				overlaps( typeAt( index ), rewriteQuick ),
				'position-in-deleted-range'
			);
		}
	} );

	test( 'their insert strictly inside a range I remove: concurrent-insert-in-range', () => {
		for ( const index of [ 5, 6, 8 ] ) {
			assert.equal(
				overlaps( deleteQuick, typeAt( index ) ),
				'concurrent-insert-in-range'
			);
			assert.equal(
				overlaps( rewriteQuick, typeAt( index ) ),
				'concurrent-insert-in-range'
			);
		}
	} );

	test( 'an insert at the edge of a range, or away from it, is not overlap', () => {
		for ( const index of [ 0, 4, 9, 12 ] ) {
			assert.equal( overlaps( typeAt( index ), deleteQuick ), null );
			assert.equal( overlaps( deleteQuick, typeAt( index ) ), null );
			assert.equal( overlaps( typeAt( index ), rewriteQuick ), null );
			assert.equal( overlaps( rewriteQuick, typeAt( index ) ), null );
		}
	} );

	test( 'two plain deletes that share text combine', () => {
		// The same range, one inside the other, and a partial overlap.
		assert.equal( overlaps( deleteQuick, deleteQuick ), null );
		assert.equal( overlaps( deleteQuick, textOps( 4, 11, '' ) ), null );
		assert.equal( overlaps( textOps( 4, 11, '' ), deleteQuick ), null );
		assert.equal( overlaps( deleteQuick, textOps( 7, 8, '' ) ), null );
	} );

	test( 'two ranges that share text, when either side also inserts: concurrent-replace-overlap', () => {
		// Rewrite and rewrite, rewrite and delete, delete and rewrite.
		assert.equal(
			overlaps( rewriteQuick, textOps( 4, 5, 'slow' ) ),
			'concurrent-replace-overlap'
		);
		assert.equal(
			overlaps( rewriteQuick, textOps( 4, 11, '' ) ),
			'concurrent-replace-overlap'
		);
		assert.equal(
			overlaps( textOps( 4, 11, '' ), rewriteQuick ),
			'concurrent-replace-overlap'
		);
		// One shared unit is enough.
		assert.equal(
			overlaps( rewriteQuick, textOps( 8, 4, 'X' ) ),
			'concurrent-replace-overlap'
		);
	} );

	test( 'two ranges that only touch at an edge do not overlap', () => {
		// "quick" rewritten, and the space after it removed or rewritten.
		assert.equal( overlaps( rewriteQuick, textOps( 9, 1, '' ) ), null );
		assert.equal( overlaps( rewriteQuick, textOps( 9, 1, '-' ) ), null );
		assert.equal( overlaps( textOps( 9, 1, '-' ), rewriteQuick ), null );
		// "The " removed, right in front of the rewrite.
		assert.equal( overlaps( rewriteQuick, textOps( 0, 4, '' ) ), null );
		// Far apart.
		assert.equal( overlaps( rewriteQuick, textOps( 10, 5, 'red' ) ), null );
	} );

	test( 'looks at every change of both edits', () => {
		// Mine: delete "The ", and type inside "brown".
		const mine = [ { delete: 4 }, { retain: 8 }, { insert: 'X' } ];
		assert.equal( overlaps( mine, deleteQuick ), null );
		assert.equal(
			overlaps( mine, textOps( 10, 5, '' ) ),
			'position-in-deleted-range'
		);
		assert.equal(
			overlaps( mine, textOps( 2, 0, 'Y' ) ),
			'concurrent-insert-in-range'
		);
	} );
} );

describe( 'splitAt', () => {
	// "Hello world" is split after "Hello", at 5.
	test( 'an edit before the cut stays whole in the first part', () => {
		assert.deepEqual( splitAt( textOps( 2, 0, '!' ), 5, true ), {
			before: textOps( 2, 0, '!' ),
			after: [],
			crosses: false,
		} );
		assert.deepEqual( splitAt( textOps( 1, 3, 'ipp' ), 5, true ), {
			before: textOps( 1, 3, 'ipp' ),
			after: [],
			crosses: false,
		} );
	} );

	test( 'an edit after the cut goes to the second part, counted from the cut', () => {
		assert.deepEqual( splitAt( textOps( 9, 0, '!' ), 5, true ), {
			before: [],
			after: textOps( 4, 0, '!' ),
			crosses: false,
		} );
		assert.deepEqual( splitAt( textOps( 6, 5, 'there' ), 5, true ), {
			before: [],
			after: textOps( 1, 5, 'there' ),
			crosses: false,
		} );
	} );

	test( 'an insert exactly at the cut goes where the caller says', () => {
		assert.deepEqual( splitAt( textOps( 5, 0, '!' ), 5, true ), {
			before: [],
			after: textOps( 0, 0, '!' ),
			crosses: false,
		} );
		assert.deepEqual( splitAt( textOps( 5, 0, '!' ), 5, false ), {
			before: textOps( 5, 0, '!' ),
			after: [],
			crosses: false,
		} );
	} );

	test( 'a delete across the cut is divided, and does not count as crossing', () => {
		// "lo wo": "lo" is before the cut, " wo" after it.
		assert.deepEqual( splitAt( textOps( 3, 5, '' ), 5, true ), {
			before: textOps( 3, 2, '' ),
			after: textOps( 0, 3, '' ),
			crosses: false,
		} );
	} );

	test( 'a rewrite across the cut is reported: where its new text belongs needs a person', () => {
		const { before, after, crosses } = splitAt(
			textOps( 3, 5, 'NEW' ),
			5,
			true
		);
		assert.equal( crosses, true );
		assert.deepEqual( before, textOps( 3, 2, 'NEW' ) );
		assert.deepEqual( after, textOps( 0, 3, '' ) );
	} );

	test( 'a rewrite that ends or starts at the cut does not cross it', () => {
		assert.deepEqual( splitAt( textOps( 3, 2, 'NEW' ), 5, true ), {
			before: textOps( 3, 2, 'NEW' ),
			after: [],
			crosses: false,
		} );
		assert.deepEqual( splitAt( textOps( 5, 2, 'NEW' ), 5, true ), {
			before: [],
			after: textOps( 0, 2, 'NEW' ),
			crosses: false,
		} );
	} );

	test( 'an edit with a change on each side is divided between the parts', () => {
		// "J" for "H", and "!" at the end.
		assert.deepEqual(
			splitAt(
				[
					{ insert: 'J' },
					{ delete: 1 },
					{ retain: 10 },
					{ insert: '!' },
				],
				5,
				true
			),
			{
				before: textOps( 0, 1, 'J' ),
				after: textOps( 6, 0, '!' ),
				crosses: false,
			}
		);
	} );

	test( 'the two parts, applied to the two halves, give the same text as the edit and then the split', () => {
		const text = 'Hello world';
		for ( const ops of [
			textOps( 2, 0, '!' ),
			textOps( 9, 0, '!' ),
			textOps( 5, 0, '!' ),
			textOps( 3, 5, '' ),
			textOps( 0, 11, '' ),
			[ { insert: 'J' }, { delete: 1 }, { retain: 10 }, { insert: '!' } ],
		] ) {
			const { before, after } = splitAt( ops, 5, true );
			let head = text.slice( 0, 5 );
			let tail = text.slice( 5 );
			if ( before.length > 0 ) {
				head = textAfter( head, before );
			}
			if ( after.length > 0 ) {
				tail = textAfter( tail, after );
			}
			assert.equal(
				head + tail,
				textAfter( text, ops ),
				JSON.stringify( ops )
			);
		}
	} );
} );

describe( 'shift', () => {
	test( 'moves an edit to the right', () => {
		assert.deepEqual(
			shift( textOps( 0, 2, 'x' ), 3 ),
			textOps( 3, 2, 'x' )
		);
		assert.deepEqual(
			shift( textOps( 2, 2, 'x' ), 3 ),
			textOps( 5, 2, 'x' )
		);
		assert.deepEqual(
			shift( textOps( 0, 0, '🎉' ), 2 ),
			textOps( 2, 0, '🎉' )
		);
	} );

	test( 'gives the edit back as it is for no offset', () => {
		const ops = textOps( 2, 2, 'x' );
		assert.equal( shift( ops, 0 ), ops );
		assert.equal( shift( ops, -3 ), ops );
	} );

	test( 'does the same to a text with that much more in front', () => {
		const ops = textOps( 1, 2, 'X' );
		assert.equal(
			textAfter( 'Hello Tail', shift( ops, 6 ) ),
			`Hello ${ textAfter( 'Tail', ops ) }`
		);
	} );
} );

describe( 'joinEdits', () => {
	// "Hello" and "Tail" were joined into "HelloTail": the join is at 5.
	test( 'makes one edit of an edit of the front part and an edit of the rest', () => {
		// Delete "lo" in the front part, and "Tai" in the rest.
		assert.deepEqual(
			joinEdits(
				textOps( 3, 2, '' ),
				shift( textOps( 0, 3, '' ), 5 ),
				5
			),
			textOps( 3, 5, '' )
		);
		// Type "a" in the front part and "b" in the rest.
		assert.deepEqual(
			joinEdits(
				textOps( 1, 0, 'a' ),
				shift( textOps( 2, 0, 'b' ), 5 ),
				5
			),
			[ { retain: 1 }, { insert: 'a' }, { retain: 6 }, { insert: 'b' } ]
		);
	} );

	test( 'takes an empty edit on either side', () => {
		assert.deepEqual(
			joinEdits( [], shift( textOps( 0, 3, '' ), 5 ), 5 ),
			textOps( 5, 3, '' )
		);
		assert.deepEqual(
			joinEdits( textOps( 1, 0, 'a' ), [], 5 ),
			textOps( 1, 0, 'a' )
		);
	} );

	test( 'does not change the edits it is given', () => {
		const first = textOps( 1, 0, 'a' );
		const second = shift( textOps( 2, 0, 'b' ), 5 );
		joinEdits( first, second, 5 );
		assert.deepEqual( first, textOps( 1, 0, 'a' ) );
		assert.deepEqual( second, textOps( 7, 0, 'b' ) );
	} );

	test( 'the joined edit does to the joined text what the two edits do to the two parts', () => {
		for ( const [ first, rest ] of [
			[ textOps( 3, 2, '' ), textOps( 0, 3, '' ) ],
			[ textOps( 1, 0, 'a' ), textOps( 2, 0, 'b' ) ],
			[ textOps( 0, 5, 'Bye' ), textOps( 4, 0, 's' ) ],
			[ textOps( 5, 0, '!' ), textOps( 0, 0, '?' ) ],
		] ) {
			const joined = joinEdits( first, shift( rest, 5 ), 5 );
			assert.equal( isValid( joined ), true );
			assert.equal(
				textAfter( 'HelloTail', joined ),
				textAfter( 'Hello', first ) + textAfter( 'Tail', rest ),
				JSON.stringify( [ first, rest ] )
			);
		}
	} );
} );
