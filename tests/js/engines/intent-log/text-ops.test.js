/**
 * The text module by itself: a text edit as a list of steps (keep N units,
 * insert a string, delete N units), and everything the planner asks about
 * two such edits. Positions count UTF-16 units, so an emoji is two. A keep
 * or an insert can name formats: `{ retain: 5, attributes: { bold: true } }`
 * makes five units bold, and `null` in place of `true` turns bold off.
 *
 * The frozen vectors in `test-vectors/text-ops.json` pin the same functions
 * against the PHP twin (see text-ops-vectors.test.js). This file says what
 * each function is for, with examples a person can check by hand.
 */

import assert from 'node:assert/strict';

import {
	adjust,
	apply,
	baseLength,
	changeLength,
	changeOps,
	changes,
	deltaToField,
	fieldToDelta,
	formatChange,
	formatStepsWithin,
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
	splitAt,
} from '../../../../src/engines/intent-log/text-ops.js';
import { formatOps, textOps } from './simulator.js';

// A field with this text and the given format ranges.
const fieldOf = ( text, formats = [] ) => ( { text, formats } );

// The field after the steps. Fails when the steps do not fit.
const fieldAfter = ( text, formats, ops ) => {
	const field = fieldOf(
		text,
		formats.map( ( range ) => ( { ...range } ) )
	);
	assert.equal( apply( field, ops ), null, JSON.stringify( ops ) );
	return field;
};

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

	test( 'takes formats on a keep and on an insert', () => {
		for ( const ops of [
			[ { insert: 'a', attributes: { bold: true } } ],
			// A keep at the end is fine when it changes formats.
			[ { retain: 3, attributes: { bold: true } } ],
			[ { retain: 3 }, { retain: 2, attributes: { bold: true } } ],
			[ { insert: 'a' }, { retain: 3, attributes: { bold: true } } ],
			// A keep can turn a format off, and do both in one step.
			[ { retain: 3, attributes: { bold: null } } ],
			[ { retain: 3, attributes: { bold: null, em: true } } ],
			// Two steps of one kind in a row, with different formats.
			[
				{ retain: 2, attributes: { bold: true } },
				{ retain: 3, attributes: { bold: null } },
			],
			[ { insert: 'a' }, { insert: 'b', attributes: { em: true } } ],
			[
				{ insert: 'a', attributes: { bold: true } },
				{ insert: 'b', attributes: { em: true } },
			],
			// A format id can hold any whole characters.
			[
				{
					retain: 1,
					attributes: { 'a|{"href":"https://example.org/é"}': true },
				},
			],
		] ) {
			assert.equal( isValid( ops ), true, JSON.stringify( ops ) );
		}
	} );

	test( 'refuses formats that are not well formed', () => {
		for ( const ops of [
			// An insert cannot turn a format off.
			[ { insert: 'a', attributes: { bold: null } } ],
			// Only true and null are values.
			[ { insert: 'a', attributes: { bold: 'yes' } } ],
			[ { retain: 3, attributes: { bold: false } } ],
			[ { retain: 3, attributes: { bold: 1 } } ],
			// No formats at all is written without `attributes`.
			[ { insert: 'a', attributes: {} } ],
			[ { insert: 'a', attributes: [] } ],
			[ { retain: 1, attributes: null } ],
			// A format needs a name, made of whole characters.
			[ { insert: 'a', attributes: { '': true } } ],
			[ { insert: 'a', attributes: { [ HIGH_HALF ]: true } } ],
			// A delete has no formats.
			[ { delete: 1, attributes: { bold: true } } ],
		] ) {
			assert.equal( isValid( ops ), false, JSON.stringify( ops ) );
		}
	} );

	test( 'refuses two steps of one kind and the same formats in a row, and a plain keep at the end', () => {
		for ( const ops of [
			[
				{ retain: 2, attributes: { bold: true } },
				{ retain: 3, attributes: { bold: true } },
			],
			// The same formats, named in another order.
			[
				{ retain: 2, attributes: { bold: true, em: true } },
				{ retain: 3, attributes: { em: true, bold: true } },
			],
			[
				{ insert: 'a', attributes: { em: true } },
				{ insert: 'b', attributes: { em: true } },
			],
			// A keep without formats at the end does nothing.
			[ { retain: 2, attributes: { bold: true } }, { retain: 3 } ],
		] ) {
			assert.equal( isValid( ops ), false, JSON.stringify( ops ) );
		}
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

	test( 'gives null for format steps that fit the text', () => {
		assert.equal(
			misfit( formatOps( 0, 5, 'bold', true ), 'Hello' ),
			null
		);
		assert.equal(
			misfit( formatOps( 1, 3, 'bold', false ), 'Hello' ),
			null
		);
		assert.equal(
			misfit(
				[ { retain: 5 }, { insert: '!', attributes: { bold: true } } ],
				'Hello'
			),
			null
		);
	} );

	test( 'says out-of-range for a format step that reaches past the end', () => {
		assert.equal(
			misfit( formatOps( 0, 6, 'bold', true ), 'Hello' ),
			'out-of-range'
		);
		assert.equal(
			misfit( formatOps( 3, 6, 'bold', false ), 'Hello' ),
			'out-of-range'
		);
		assert.equal(
			misfit( formatOps( 0, 5, 'bold', true ), 'a🎉b' ),
			'out-of-range'
		);
	} );

	test( 'refuses a format that starts or ends inside an emoji', () => {
		// "a🎉b": "a" is at 0, the emoji at 1 and 2, "b" at 3.
		const text = 'a🎉b';
		// The format ends between the two halves, or starts there.
		for ( const [ start, end ] of [
			[ 0, 2 ],
			[ 1, 2 ],
			[ 2, 3 ],
			[ 2, 4 ],
		] ) {
			assert.equal(
				misfit( formatOps( start, end, 'bold', true ), text ),
				'splits-character',
				`${ start } to ${ end }`
			);
			assert.equal(
				misfit( formatOps( start, end, 'bold', false ), text ),
				'splits-character',
				`${ start } to ${ end }, off`
			);
		}
		// A formatted insert between the two halves.
		assert.equal(
			misfit(
				[ { retain: 2 }, { insert: 'x', attributes: { bold: true } } ],
				text
			),
			'splits-character'
		);
	} );

	test( 'takes a format over a whole emoji, and beside it', () => {
		const text = 'a🎉b';
		for ( const [ start, end ] of [
			[ 1, 3 ],
			[ 0, 1 ],
			[ 0, 3 ],
			[ 3, 4 ],
			[ 0, 4 ],
		] ) {
			assert.equal(
				misfit( formatOps( start, end, 'bold', true ), text ),
				null,
				`${ start } to ${ end }`
			);
		}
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

describe( 'apply: format ranges and plain text', () => {
	const span = ( start, end ) => ( { start, end, format: 'bold' } );
	const ranges = ( field ) =>
		field.formats.map( ( range ) => [ range.start, range.end ] );

	test( 'plain text typed before or at the start moves the range, inside it cuts the range in two, at or after the end leaves it', () => {
		const at = ( offset ) =>
			ranges(
				fieldAfter(
					'The quick brown fox',
					[ span( 4, 9 ) ],
					textOps( offset, 0, 'XX' )
				)
			);
		assert.deepEqual( at( 0 ), [ [ 6, 11 ] ] );
		assert.deepEqual( at( 4 ), [ [ 6, 11 ] ] );
		// The typed text names no format, so it is not bold.
		assert.deepEqual( at( 5 ), [
			[ 4, 5 ],
			[ 7, 11 ],
		] );
		assert.deepEqual( at( 8 ), [
			[ 4, 8 ],
			[ 10, 11 ],
		] );
		assert.deepEqual( at( 9 ), [ [ 4, 9 ] ] );
		assert.deepEqual( at( 12 ), [ [ 4, 9 ] ] );
	} );

	test( 'a range gets shorter by what a delete takes from it and is dropped when nothing is left', () => {
		const cut = ( start, end ) =>
			ranges(
				fieldAfter(
					'The quick brown fox',
					[ span( 4, 9 ) ],
					textOps( start, end - start, '' )
				)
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

	test( 'an insert and a delete change the text and the ranges together', () => {
		const field = fieldOf( 'Hello world', [ span( 6, 11 ) ] );
		apply( field, textOps( 8, 0, 'XX' ) );
		assert.deepEqual( field, {
			text: 'Hello woXXrld',
			formats: [ span( 6, 8 ), span( 10, 13 ) ],
		} );
		apply( field, textOps( 0, 8, '' ) );
		assert.deepEqual( field, {
			text: 'XXrld',
			formats: [ span( 2, 5 ) ],
		} );
	} );
} );

describe( 'apply: format steps', () => {
	const TEXT = 'The quick brown fox';
	const bold = ( start, end ) => ( { start, end, format: 'bold' } );

	test( 'turns a format on over a range', () => {
		assert.deepEqual(
			fieldAfter( TEXT, [], formatOps( 4, 9, 'bold', true ) ),
			{ text: TEXT, formats: [ bold( 4, 9 ) ] }
		);
	} );

	test( 'turns a format off over a range, and keeps what is left on each side', () => {
		// "ui" loses bold: "q" and "ck" keep it.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[ bold( 4, 9 ) ],
				formatOps( 5, 7, 'bold', false )
			).formats,
			[ bold( 4, 5 ), bold( 7, 9 ) ]
		);
		// All of it.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[ bold( 4, 9 ) ],
				formatOps( 4, 9, 'bold', false )
			).formats,
			[]
		);
		// Turning off a format the text does not have changes nothing.
		assert.deepEqual(
			fieldAfter( TEXT, [ bold( 4, 9 ) ], formatOps( 4, 9, 'em', false ) )
				.formats,
			[ bold( 4, 9 ) ]
		);
	} );

	test( 'one step can turn one format on and another off', () => {
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[ bold( 4, 9 ) ],
				[
					{ retain: 4 },
					{ retain: 5, attributes: { bold: null, em: true } },
				]
			).formats,
			[ { start: 4, end: 9, format: 'em' } ]
		);
	} );

	test( 'inserted text has exactly the formats its step names', () => {
		// A bold letter inside the bold word joins the range.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[ bold( 4, 9 ) ],
				[ { retain: 6 }, { insert: 'X', attributes: { bold: true } } ]
			),
			{ text: 'The quXick brown fox', formats: [ bold( 4, 10 ) ] }
		);
		// A plain letter there does not.
		assert.deepEqual(
			fieldAfter( TEXT, [ bold( 4, 9 ) ], textOps( 6, 0, 'X' ) ).formats,
			[ bold( 4, 6 ), bold( 7, 10 ) ]
		);
		// A letter with another format has that format only.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[ bold( 4, 9 ) ],
				[ { retain: 6 }, { insert: 'X', attributes: { em: true } } ]
			).formats,
			[ bold( 4, 6 ), { start: 6, end: 7, format: 'em' }, bold( 7, 10 ) ]
		);
		// A bold letter in plain text is a range of its own.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[],
				[ { retain: 12 }, { insert: 'X', attributes: { bold: true } } ]
			).formats,
			[ bold( 12, 13 ) ]
		);
	} );

	test( 'a rewrite and a format change in one edit', () => {
		// "The" becomes "A", and "quick" becomes bold.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[],
				[
					{ insert: 'A' },
					{ delete: 3 },
					{ retain: 1 },
					{ retain: 5, attributes: { bold: true } },
				]
			),
			{ text: 'A quick brown fox', formats: [ bold( 2, 7 ) ] }
		);
	} );

	test( 'ranges of one format that touch or overlap become one range', () => {
		// A format next to a range of the same format.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[ bold( 4, 9 ) ],
				formatOps( 9, 15, 'bold', true )
			).formats,
			[ bold( 4, 15 ) ]
		);
		// A format over part of a range, and past it.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[ bold( 4, 9 ) ],
				formatOps( 6, 12, 'bold', true )
			).formats,
			[ bold( 4, 12 ) ]
		);
		// Ranges the field already held are joined by any edit.
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[ bold( 6, 12 ), bold( 4, 9 ), bold( 12, 15 ) ],
				textOps( 0, 0, 'X' )
			).formats,
			[ bold( 5, 16 ) ]
		);
	} );

	test( 'the ranges come out by start, then by format id', () => {
		assert.deepEqual(
			fieldAfter(
				TEXT,
				[
					{ start: 10, end: 15, format: 'em' },
					{ start: 4, end: 9, format: 'em' },
					{ start: 4, end: 15, format: 'bold' },
				],
				formatOps( 0, 3, 'strike', true )
			).formats,
			[
				{ start: 0, end: 3, format: 'strike' },
				{ start: 4, end: 15, format: 'bold' },
				{ start: 4, end: 9, format: 'em' },
				{ start: 10, end: 15, format: 'em' },
			]
		);
	} );

	test( 'an object format is one range for each unit', () => {
		// A format id that starts with "obj|" marks one thing, like an
		// image. Two side by side stay two.
		assert.deepEqual(
			fieldAfter( 'abcd', [], formatOps( 1, 3, 'obj|img', true ) )
				.formats,
			[
				{ start: 1, end: 2, format: 'obj|img' },
				{ start: 2, end: 3, format: 'obj|img' },
			]
		);
		assert.deepEqual(
			fieldAfter(
				'abcd',
				[
					{ start: 1, end: 2, format: 'obj|img' },
					{ start: 2, end: 3, format: 'obj|img' },
				],
				textOps( 0, 0, 'X' )
			).formats,
			[
				{ start: 2, end: 3, format: 'obj|img' },
				{ start: 3, end: 4, format: 'obj|img' },
			]
		);
	} );

	test( 'refuses a format that ends inside an emoji and leaves the field alone', () => {
		const field = fieldOf( 'a🎉b', [ { start: 1, end: 3, format: 'em' } ] );
		assert.equal(
			apply( field, formatOps( 0, 2, 'bold', true ) ),
			'splits-character'
		);
		assert.deepEqual( field, {
			text: 'a🎉b',
			formats: [ { start: 1, end: 3, format: 'em' } ],
		} );
	} );
} );

describe( 'fieldToDelta and deltaToField', () => {
	test( 'a field becomes pieces of text, each with the formats that cover it', () => {
		assert.deepEqual(
			fieldToDelta(
				fieldOf( 'Hello world', [
					{ start: 0, end: 8, format: 'bold' },
					{ start: 6, end: 11, format: 'em' },
				] )
			).ops,
			[
				{ insert: 'Hello ', attributes: { bold: true } },
				{ insert: 'wo', attributes: { bold: true, em: true } },
				{ insert: 'rld', attributes: { em: true } },
			]
		);
		assert.deepEqual( fieldToDelta( fieldOf( 'Hello' ) ).ops, [
			{ insert: 'Hello' },
		] );
		assert.deepEqual( fieldToDelta( fieldOf( '' ) ).ops, [] );
	} );

	test( 'there and back gives the same field', () => {
		for ( const field of [
			fieldOf( '' ),
			fieldOf( 'Hello world' ),
			fieldOf( 'Hello world', [
				{ start: 0, end: 8, format: 'bold' },
				{ start: 6, end: 11, format: 'em' },
			] ),
			fieldOf( 'a🎉b', [ { start: 1, end: 3, format: 'bold' } ] ),
			fieldOf( 'abc', [
				{ start: 0, end: 1, format: 'obj|img' },
				{ start: 1, end: 2, format: 'obj|img' },
			] ),
		] ) {
			assert.deepEqual( deltaToField( fieldToDelta( field ) ), field );
		}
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

describe( 'adjust: one person formats while the other types', () => {
	const TEXT = 'The quick brown fox';
	const bold = ( start, end ) => ( { start, end, format: 'bold' } );
	const boldQuick = formatOps( 4, 9, 'bold', true );

	// Two edits made on one field at the same time. Returns the field both
	// ways: with `first` accepted first, and with `second` accepted first.
	const bothOrders = ( formats, first, second ) => ( {
		firstThenSecond: fieldAfter(
			fieldAfter( TEXT, formats, first ).text,
			fieldAfter( TEXT, formats, first ).formats,
			adjust( second, first, true )
		),
		secondThenFirst: fieldAfter(
			fieldAfter( TEXT, formats, second ).text,
			fieldAfter( TEXT, formats, second ).formats,
			adjust( first, second, false )
		),
	} );

	test( 'text typed strictly inside the formatted range gets the format, whichever arrives first', () => {
		const typed = textOps( 6, 0, 'XX' );
		// The typing moved around the format: it now names the format.
		for ( const theirsFirst of [ true, false ] ) {
			assert.deepEqual( adjust( typed, boldQuick, theirsFirst ), [
				{ retain: 6 },
				{ insert: 'XX', attributes: { bold: true } },
			] );
			// The format moved around the typing: it covers the typed text.
			assert.deepEqual(
				adjust( boldQuick, typed, theirsFirst ),
				formatOps( 4, 11, 'bold', true )
			);
		}
		const expected = {
			text: 'The quXXick brown fox',
			formats: [ bold( 4, 11 ) ],
		};
		assert.deepEqual( bothOrders( [], boldQuick, typed ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
		assert.deepEqual( bothOrders( [], typed, boldQuick ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
	} );

	test( 'text typed exactly at the start of the range stays outside it', () => {
		const typed = textOps( 4, 0, 'XX' );
		for ( const theirsFirst of [ true, false ] ) {
			assert.deepEqual( adjust( typed, boldQuick, theirsFirst ), typed );
			assert.deepEqual(
				adjust( boldQuick, typed, theirsFirst ),
				formatOps( 6, 11, 'bold', true )
			);
		}
		const expected = {
			text: 'The XXquick brown fox',
			formats: [ bold( 6, 11 ) ],
		};
		assert.deepEqual( bothOrders( [], boldQuick, typed ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
		assert.deepEqual( bothOrders( [], typed, boldQuick ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
	} );

	test( 'text typed exactly at the end of the range stays outside it', () => {
		const typed = textOps( 9, 0, 'XX' );
		for ( const theirsFirst of [ true, false ] ) {
			assert.deepEqual( adjust( typed, boldQuick, theirsFirst ), typed );
			assert.deepEqual(
				adjust( boldQuick, typed, theirsFirst ),
				boldQuick
			);
		}
		const expected = {
			text: 'The quickXX brown fox',
			formats: [ bold( 4, 9 ) ],
		};
		assert.deepEqual( bothOrders( [], boldQuick, typed ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
		assert.deepEqual( bothOrders( [], typed, boldQuick ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
	} );

	test( 'text typed at the first place of the text is never inside a range', () => {
		const boldThe = formatOps( 0, 3, 'bold', true );
		const typed = textOps( 0, 0, 'X' );
		assert.deepEqual( adjust( typed, boldThe, true ), typed );
		const expected = {
			text: 'XThe quick brown fox',
			formats: [ bold( 1, 4 ) ],
		};
		assert.deepEqual( bothOrders( [], boldThe, typed ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
	} );

	test( 'turning a format off around a typed letter that has it: the letter loses it too', () => {
		// "quick" is bold. One person types a bold "X" inside it while the
		// other turns bold off for the whole word.
		const typed = [
			{ retain: 6 },
			{ insert: 'X', attributes: { bold: true } },
		];
		const unbold = formatOps( 4, 9, 'bold', false );
		for ( const theirsFirst of [ true, false ] ) {
			assert.deepEqual(
				adjust( typed, unbold, theirsFirst ),
				textOps( 6, 0, 'X' )
			);
			assert.deepEqual(
				adjust( unbold, typed, theirsFirst ),
				formatOps( 4, 10, 'bold', false )
			);
		}
		const expected = { text: 'The quXick brown fox', formats: [] };
		assert.deepEqual( bothOrders( [ bold( 4, 9 ) ], unbold, typed ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
		assert.deepEqual( bothOrders( [ bold( 4, 9 ) ], typed, unbold ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
	} );

	test( 'typed text keeps a format of its own and gets the other one added', () => {
		const typed = [
			{ retain: 6 },
			{ insert: 'X', attributes: { em: true } },
		];
		assert.deepEqual( adjust( typed, boldQuick, true ), [
			{ retain: 6 },
			{ insert: 'X', attributes: { bold: true, em: true } },
		] );
		const expected = {
			text: 'The quXick brown fox',
			formats: [ bold( 4, 10 ), { start: 6, end: 7, format: 'em' } ],
		};
		assert.deepEqual( bothOrders( [], boldQuick, typed ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
		assert.deepEqual( bothOrders( [], typed, boldQuick ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
		} );
	} );

	test( 'a format follows its text when the other person types in front of it or deletes part of it', () => {
		assert.deepEqual(
			adjust( boldQuick, textOps( 0, 0, 'Look: ' ), true ),
			formatOps( 10, 15, 'bold', true )
		);
		// "ic" is deleted: three units of the word are left.
		assert.deepEqual(
			adjust( boldQuick, textOps( 6, 2, '' ), true ),
			formatOps( 4, 7, 'bold', true )
		);
		// The whole word is deleted: nothing is left to format.
		assert.deepEqual( adjust( boldQuick, textOps( 4, 5, '' ), true ), [] );
	} );

	test( 'two people format ranges that share text: both formats hold', () => {
		const emBrown = formatOps( 6, 15, 'em', true );
		const expected = {
			text: TEXT,
			formats: [ bold( 4, 9 ), { start: 6, end: 15, format: 'em' } ],
		};
		assert.deepEqual( bothOrders( [], boldQuick, emBrown ), {
			firstThenSecond: expected,
			secondThenFirst: expected,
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
		assert.deepEqual(
			reverse( textOps( 4, 0, 'very ' ), fieldOf( TEXT ) ),
			[ { retain: 4 }, { delete: 5 } ]
		);
		assert.deepEqual( reverse( textOps( 4, 6, '' ), fieldOf( TEXT ) ), [
			{ retain: 4 },
			{ insert: 'quick ' },
		] );
		assert.deepEqual( reverse( textOps( 4, 5, 'fast' ), fieldOf( TEXT ) ), [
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
			const undo = reverse( ops, fieldOf( text ) );
			assert.equal( isValid( undo ), true, JSON.stringify( undo ) );
			assert.equal(
				textAfter( textAfter( text, ops ), undo ),
				text,
				JSON.stringify( ops )
			);
		}
	} );

	test( 'puts back a whole emoji', () => {
		assert.deepEqual( reverse( textOps( 1, 2, '' ), fieldOf( 'a🎉b' ) ), [
			{ retain: 1 },
			{ insert: '🎉' },
		] );
	} );

	test( 'turns a format off again where the edit turned it on, and only there', () => {
		const boldQuick = formatOps( 4, 9, 'bold', true );
		assert.deepEqual(
			reverse( boldQuick, fieldOf( TEXT ) ),
			formatOps( 4, 9, 'bold', false )
		);
		// "qu" was bold already: the reverse leaves it bold.
		assert.deepEqual(
			reverse(
				boldQuick,
				fieldOf( TEXT, [ { start: 4, end: 6, format: 'bold' } ] )
			),
			formatOps( 6, 9, 'bold', false )
		);
		// All of it was bold already: the edit changed nothing.
		assert.deepEqual(
			reverse(
				boldQuick,
				fieldOf( TEXT, [ { start: 0, end: 19, format: 'bold' } ] )
			),
			[]
		);
	} );

	test( 'turns a format on again where the edit turned it off', () => {
		const before = fieldOf( TEXT, [
			{ start: 4, end: 9, format: 'bold' },
		] );
		assert.deepEqual(
			reverse( formatOps( 5, 7, 'bold', false ), before ),
			formatOps( 5, 7, 'bold', true )
		);
		// Bold is turned off for the whole text, and only "quick" was bold.
		// The reverse puts bold back on "quick" and leaves the rest alone.
		// Saying "off" again for the rest would take away bold that
		// someone else added there in the meantime.
		assert.deepEqual(
			reverse( formatOps( 0, 19, 'bold', false ), before ),
			formatOps( 4, 9, 'bold', true )
		);
	} );

	test( 'puts removed text back with the formats it had', () => {
		// "quick " is deleted, and "quick" was bold.
		assert.deepEqual(
			reverse(
				textOps( 4, 6, '' ),
				fieldOf( TEXT, [ { start: 4, end: 9, format: 'bold' } ] )
			),
			[
				{ retain: 4 },
				{ insert: 'quick', attributes: { bold: true } },
				{ insert: ' ' },
			]
		);
	} );

	test( 'removes a formatted insert', () => {
		assert.deepEqual(
			reverse(
				[ { retain: 6 }, { insert: 'X', attributes: { bold: true } } ],
				fieldOf( TEXT, [ { start: 4, end: 9, format: 'bold' } ] )
			),
			[ { retain: 6 }, { delete: 1 } ]
		);
	} );

	test( 'applying an edit and then its reverse gives the field back, formats too', () => {
		const formats = [
			{ start: 4, end: 9, format: 'bold' },
			{ start: 6, end: 15, format: 'em' },
		];
		for ( const ops of [
			formatOps( 4, 9, 'bold', false ),
			formatOps( 0, 19, 'bold', true ),
			formatOps( 0, 19, 'em', false ),
			textOps( 4, 6, '' ),
			textOps( 5, 9, 'XY' ),
			[ { retain: 7 }, { insert: 'X', attributes: { bold: true } } ],
			[
				{ insert: 'A' },
				{ delete: 3 },
				{ retain: 1 },
				{ retain: 5, attributes: { bold: null, strike: true } },
			],
		] ) {
			const undo = reverse( ops, fieldOf( TEXT, formats ) );
			assert.equal( isValid( undo ), true, JSON.stringify( undo ) );
			const after = fieldAfter( TEXT, formats, ops );
			assert.deepEqual(
				fieldAfter( after.text, after.formats, undo ),
				fieldOf( TEXT, formats ),
				JSON.stringify( ops )
			);
		}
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

describe( 'changeOps with the field before and after', () => {
	// "quick" is bold. The tab compares the field as it is with the field
	// as it will be, where the typed text sits at `start`.
	const TEXT = 'The quick brown fox';
	const current = fieldOf( TEXT, [ { start: 4, end: 9, format: 'bold' } ] );

	test( 'text typed into a bold word names bold', () => {
		const target = fieldOf( 'The quXick brown fox', [
			{ start: 4, end: 10, format: 'bold' },
		] );
		assert.deepEqual( changeOps( 6, 0, 'X', target, current ), [
			{ retain: 6 },
			{ insert: 'X', attributes: { bold: true } },
		] );
		// A rewrite does too.
		assert.deepEqual(
			changeOps(
				5,
				3,
				'XY',
				fieldOf( 'The qXYk brown fox', [
					{ start: 4, end: 8, format: 'bold' },
				] ),
				current
			),
			[
				{ retain: 5 },
				{ insert: 'XY', attributes: { bold: true } },
				{ delete: 3 },
			]
		);
	} );

	test( 'text typed outside the bold word is plain', () => {
		const target = fieldOf( 'The quick Xbrown fox', [
			{ start: 4, end: 9, format: 'bold' },
		] );
		assert.deepEqual(
			changeOps( 10, 0, 'X', target, current ),
			textOps( 10, 0, 'X' )
		);
	} );

	test( 'typed text that is only partly bold becomes one insert for each part', () => {
		// "XY" is typed at the end of the word, and only "X" is bold.
		const target = fieldOf( 'The quickXY brown fox', [
			{ start: 4, end: 10, format: 'bold' },
		] );
		assert.deepEqual( changeOps( 9, 0, 'XY', target, current ), [
			{ retain: 9 },
			{ insert: 'X', attributes: { bold: true } },
			{ insert: 'Y' },
		] );
	} );

	test( 'takes only the formats the field has already', () => {
		// The typed letter is bold and italic. The field has no italic
		// text yet, so italic is left to a format step of its own.
		const target = fieldOf( 'The quXick brown fox', [
			{ start: 4, end: 10, format: 'bold' },
			{ start: 6, end: 7, format: 'em' },
		] );
		assert.deepEqual( changeOps( 6, 0, 'X', target, current ), [
			{ retain: 6 },
			{ insert: 'X', attributes: { bold: true } },
		] );
		// A field without any format gives a plain insert.
		assert.deepEqual(
			changeOps( 6, 0, 'X', target, fieldOf( TEXT ) ),
			textOps( 6, 0, 'X' )
		);
		// Italic alone, new to the field: a plain insert too.
		assert.deepEqual(
			changeOps(
				12,
				0,
				'X',
				fieldOf( 'The quick brXown fox', [
					{ start: 4, end: 9, format: 'bold' },
					{ start: 12, end: 13, format: 'em' },
				] ),
				current
			),
			textOps( 12, 0, 'X' )
		);
	} );

	test( 'never takes an object format, even one the field has already', () => {
		const withImage = fieldOf( TEXT, [
			{ start: 0, end: 1, format: 'obj|img' },
			{ start: 4, end: 9, format: 'bold' },
		] );
		const target = fieldOf( 'The quXick brown fox', [
			{ start: 0, end: 1, format: 'obj|img' },
			{ start: 4, end: 10, format: 'bold' },
			{ start: 6, end: 7, format: 'obj|img' },
		] );
		assert.deepEqual( changeOps( 6, 0, 'X', target, withImage ), [
			{ retain: 6 },
			{ insert: 'X', attributes: { bold: true } },
		] );
	} );

	test( 'gives a plain insert when the field after does not hold the text at that place', () => {
		const target = fieldOf( 'The quick brown fox', [
			{ start: 4, end: 9, format: 'bold' },
		] );
		assert.deepEqual(
			changeOps( 6, 0, 'X', target, current ),
			textOps( 6, 0, 'X' )
		);
	} );

	test( 'gives valid steps', () => {
		const target = fieldOf( 'The quickXY brown fox', [
			{ start: 4, end: 10, format: 'bold' },
		] );
		assert.equal(
			isValid( changeOps( 9, 0, 'XY', target, current ) ),
			true
		);
	} );
} );

describe( 'formatChange', () => {
	const TEXT = 'The quick brown fox';
	const bold = ( start, end ) => ( { start, end, format: 'bold' } );

	test( 'gives the steps that turn a format on, or off', () => {
		assert.deepEqual(
			formatChange( fieldOf( TEXT ), fieldOf( TEXT, [ bold( 4, 9 ) ] ) ),
			formatOps( 4, 9, 'bold', true )
		);
		assert.deepEqual(
			formatChange( fieldOf( TEXT, [ bold( 4, 9 ) ] ), fieldOf( TEXT ) ),
			formatOps( 4, 9, 'bold', false )
		);
	} );

	test( 'covers only the stretch that differs', () => {
		// Bold grows from "quick" to "quick brown".
		assert.deepEqual(
			formatChange(
				fieldOf( TEXT, [ bold( 4, 9 ) ] ),
				fieldOf( TEXT, [ bold( 4, 15 ) ] )
			),
			formatOps( 9, 15, 'bold', true )
		);
		// Bold shrinks to "ui".
		assert.deepEqual(
			formatChange(
				fieldOf( TEXT, [ bold( 4, 9 ) ] ),
				fieldOf( TEXT, [ bold( 5, 7 ) ] )
			),
			[
				{ retain: 4 },
				{ retain: 1, attributes: { bold: null } },
				{ retain: 2 },
				{ retain: 2, attributes: { bold: null } },
			]
		);
	} );

	test( 'puts several formats in one list of steps', () => {
		// Bold moves from "quick" to "brown", and "fox" becomes italic.
		assert.deepEqual(
			formatChange(
				fieldOf( TEXT, [ bold( 4, 9 ) ] ),
				fieldOf( TEXT, [
					bold( 10, 15 ),
					{ start: 16, end: 19, format: 'em' },
				] )
			),
			[
				{ retain: 4 },
				{ retain: 5, attributes: { bold: null } },
				{ retain: 1 },
				{ retain: 5, attributes: { bold: true } },
				{ retain: 1 },
				{ retain: 3, attributes: { em: true } },
			]
		);
		// One stretch can change two formats.
		assert.deepEqual(
			formatChange(
				fieldOf( TEXT, [ bold( 4, 9 ) ] ),
				fieldOf( TEXT, [ { start: 4, end: 9, format: 'em' } ] )
			),
			[
				{ retain: 4 },
				{ retain: 5, attributes: { bold: null, em: true } },
			]
		);
	} );

	test( 'gives no steps when the formats are the same, or the texts differ', () => {
		assert.deepEqual(
			formatChange(
				fieldOf( TEXT, [ bold( 4, 9 ) ] ),
				fieldOf( TEXT, [ bold( 4, 9 ) ] )
			),
			[]
		);
		// The same formats, written as two ranges that touch.
		assert.deepEqual(
			formatChange(
				fieldOf( TEXT, [ bold( 4, 9 ) ] ),
				fieldOf( TEXT, [ bold( 4, 6 ), bold( 6, 9 ) ] )
			),
			[]
		);
		assert.deepEqual(
			formatChange(
				fieldOf( TEXT ),
				fieldOf( `${ TEXT }!`, [ bold( 4, 9 ) ] )
			),
			[]
		);
	} );

	test( 'the steps are valid and bring the first field to the second', () => {
		for ( const [ before, after ] of [
			[ [], [ bold( 4, 9 ) ] ],
			[ [ bold( 4, 9 ) ], [] ],
			[ [ bold( 4, 9 ) ], [ bold( 5, 7 ) ] ],
			[ [ bold( 0, 19 ) ], [ bold( 0, 4 ), bold( 15, 19 ) ] ],
			[
				[ bold( 4, 9 ), { start: 6, end: 15, format: 'em' } ],
				[ { start: 0, end: 8, format: 'em' }, bold( 10, 15 ) ],
			],
		] ) {
			const ops = formatChange(
				fieldOf( TEXT, before ),
				fieldOf( TEXT, after )
			);
			assert.equal( isValid( ops ), true, JSON.stringify( ops ) );
			assert.deepEqual(
				fieldAfter( TEXT, before, ops ),
				fieldOf( TEXT, after ),
				JSON.stringify( ops )
			);
		}
	} );
} );

describe( 'formatStepsWithin', () => {
	const boldQuick = formatOps( 4, 9, 'bold', true );

	test( 'gives the steps back when they fit the text', () => {
		assert.deepEqual( formatStepsWithin( boldQuick, 19 ), boldQuick );
		assert.deepEqual( formatStepsWithin( boldQuick, 9 ), boldQuick );
	} );

	test( 'cuts the steps to a shorter text', () => {
		assert.deepEqual(
			formatStepsWithin( boldQuick, 6 ),
			formatOps( 4, 6, 'bold', true )
		);
		// The second format is past the end, and the keep in front of it
		// is left out with it.
		assert.deepEqual(
			formatStepsWithin(
				[
					{ retain: 2, attributes: { bold: true } },
					{ retain: 4 },
					{ retain: 3, attributes: { em: null } },
				],
				5
			),
			[ { retain: 2, attributes: { bold: true } } ]
		);
	} );

	test( 'gives no steps when nothing of the format is left', () => {
		assert.deepEqual( formatStepsWithin( boldQuick, 4 ), [] );
		assert.deepEqual( formatStepsWithin( boldQuick, 0 ), [] );
	} );

	test( 'gives no steps for an edit that also inserts or removes text', () => {
		assert.deepEqual(
			formatStepsWithin(
				[ { retain: 4, attributes: { bold: true } }, { insert: 'X' } ],
				19
			),
			[]
		);
		assert.deepEqual(
			formatStepsWithin(
				[ { retain: 4, attributes: { bold: true } }, { delete: 2 } ],
				19
			),
			[]
		);
		assert.deepEqual( formatStepsWithin( textOps( 4, 0, 'X' ), 19 ), [] );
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

describe( 'splitAt: format steps', () => {
	// "Hello world" is split after "Hello", at 5.
	test( 'a format across the cut is divided, and does not count as crossing', () => {
		assert.deepEqual( splitAt( formatOps( 2, 8, 'bold', true ), 5, true ), {
			before: formatOps( 2, 5, 'bold', true ),
			after: formatOps( 0, 3, 'bold', true ),
			crosses: false,
		} );
		assert.deepEqual(
			splitAt( formatOps( 2, 8, 'bold', false ), 5, true ),
			{
				before: formatOps( 2, 5, 'bold', false ),
				after: formatOps( 0, 3, 'bold', false ),
				crosses: false,
			}
		);
	} );

	test( 'a format on one side of the cut stays whole in that part', () => {
		assert.deepEqual( splitAt( formatOps( 1, 5, 'bold', true ), 5, true ), {
			before: formatOps( 1, 5, 'bold', true ),
			after: [],
			crosses: false,
		} );
		assert.deepEqual(
			splitAt( formatOps( 6, 11, 'bold', true ), 5, true ),
			{
				before: [],
				after: formatOps( 1, 6, 'bold', true ),
				crosses: false,
			}
		);
	} );

	test( 'an insert keeps its formats in the part it goes to', () => {
		const typed = [
			{ retain: 5 },
			{ insert: '!', attributes: { bold: true } },
		];
		assert.deepEqual( splitAt( typed, 5, true ), {
			before: [],
			after: [ { insert: '!', attributes: { bold: true } } ],
			crosses: false,
		} );
		assert.deepEqual( splitAt( typed, 5, false ), {
			before: typed,
			after: [],
			crosses: false,
		} );
	} );

	test( 'the two parts, applied to the two halves, give the same formats as the edit and then the split', () => {
		// "lo wo" becomes bold, and a bold "!" is typed at the end.
		const ops = [
			{ retain: 3 },
			{ retain: 5, attributes: { bold: true } },
			{ retain: 3 },
			{ insert: '!', attributes: { bold: true } },
		];
		const { before, after } = splitAt( ops, 5, true );
		assert.deepEqual( fieldAfter( 'Hello', [], before ), {
			text: 'Hello',
			formats: [ { start: 3, end: 5, format: 'bold' } ],
		} );
		assert.deepEqual( fieldAfter( ' world', [], after ), {
			text: ' world!',
			formats: [
				{ start: 0, end: 3, format: 'bold' },
				{ start: 6, end: 7, format: 'bold' },
			],
		} );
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
