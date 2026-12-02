/**
 * Generates frozen cross-language vectors for the text module alone
 * (src/engines/intent-log/text-ops.js and its PHP twin
 * WP_Intent_Log_Text_Ops): one input and its expected output per call.
 * The planner vectors exercise the same functions through whole
 * transcripts. These name the one function that differs when the two
 * languages disagree.
 *
 * From the repo root (write BOTH copies — the vector-parity Jest suite
 * fails if they diverge):
 *
 *   node tests/tools/generate-text-ops-vectors.js \
 *     > tests/js/engines/intent-log/test-vectors/text-ops.json
 *   cp tests/js/engines/intent-log/test-vectors/text-ops.json \
 *     tests/phpunit/test-vectors/text-ops.json
 *
 * Determinism: everything derives from fixed seeds; regenerating on any
 * machine yields identical output.
 */

import {
	adjust,
	apply,
	baseLength,
	changeLength,
	changes,
	formatChange,
	isInsideRemoved,
	isValid,
	joinEdits,
	misfit,
	movePosition,
	overlaps,
	shift,
	splitAt,
} from '../../src/engines/intent-log/text-ops.js';
import { mulberry32 } from '../js/engines/intent-log/simulator.js';

// BMP text of one, two and three UTF-8 bytes, and emoji (surrogate pairs).
const PIECES = [ 'a', 'b', ' ', 'é', 'ñ', '你', '好', '🎉', '😀', 'x', 'yz' ];
const FORMATS = [ 'bold', 'em', 'code' ];

const rng = mulberry32( 20261130 );
const int = ( maxExclusive ) => Math.floor( rng() * maxExclusive );
const pick = ( list ) => list[ int( list.length ) ];

function randomText( pieces ) {
	let text = '';
	for ( let i = 0; i < pieces; i++ ) {
		text += pick( PIECES );
	}
	return text;
}

/**
 * Random steps over a text of `length` units, in the one form the library
 * writes. Cuts may fall inside an emoji: `apply` and `misfit` must refuse
 * those, and the other functions do not look at the text.
 *
 * @param {number} length Text length.
 * @return {Array} Steps (never empty).
 */
function randomOps( length ) {
	const ops = [];
	let at = 0;
	let last = '';
	const count = 1 + int( 4 );
	for ( let i = 0; i < count; i++ ) {
		const left = length - at;
		const kinds = [];
		if ( last !== 'retain' && left > 0 ) {
			kinds.push( 'retain' );
		}
		if ( last !== 'insert' && last !== 'delete' ) {
			kinds.push( 'insert' );
		}
		if ( last !== 'delete' && left > 0 ) {
			kinds.push( 'delete' );
		}
		if ( kinds.length === 0 ) {
			break;
		}
		const kind = pick( kinds );
		if ( kind === 'insert' ) {
			const op = { insert: randomText( 1 + int( 3 ) ) };
			if ( rng() < 0.3 ) {
				op.attributes = randomAttributes( false );
			}
			ops.push( op );
		} else {
			const size = 1 + int( Math.min( left, 6 ) );
			const op = { [ kind ]: size };
			if ( kind === 'retain' && rng() < 0.4 ) {
				op.attributes = randomAttributes( true );
			}
			ops.push( op );
			at += size;
		}
		last = kind;
	}
	while (
		ops.length > 0 &&
		'retain' in ops[ ops.length - 1 ] &&
		! ops[ ops.length - 1 ].attributes
	) {
		ops.pop();
	}
	return ops.length > 0 ? ops : [ { insert: pick( PIECES ) } ];
}

/**
 * One or two random formats for a step, names in order.
 *
 * @param {boolean} allowOff Whether a format may be turned off.
 * @return {Object} Formats.
 */
function randomAttributes( allowOff ) {
	const names = [ pick( FORMATS ) ];
	if ( rng() < 0.3 ) {
		const second = pick( FORMATS );
		if ( ! names.includes( second ) ) {
			names.push( second );
		}
	}
	const attributes = {};
	for ( const name of names.sort() ) {
		attributes[ name ] = allowOff && rng() < 0.35 ? null : true;
	}
	return attributes;
}

/**
 * Random format ranges over a text. No range starts or ends inside an
 * emoji: the document never holds such a range.
 *
 * @param {string} text Text.
 * @return {Array} Ranges.
 */
function randomFormats( text ) {
	const length = text.length;
	const whole = ( index ) => {
		const code = text.charCodeAt( index );
		if ( index > 0 && code >= 0xdc00 && code <= 0xdfff ) {
			return index - 1;
		}
		return index;
	};
	const formats = [];
	const count = int( 4 );
	for ( let i = 0; i < count && length > 0; i++ ) {
		const start = whole( int( length ) );
		const end = whole( start + 1 + int( length - start ) );
		if ( end > start ) {
			formats.push( { start, end, format: pick( FORMATS ) } );
		}
	}
	return formats;
}

const cases = {
	isValid: [],
	misfit: [],
	apply: [],
	adjust: [],
	movePosition: [],
	changes: [],
	isInsideRemoved: [],
	overlaps: [],
	splitAt: [],
	shift: [],
	joinEdits: [],
	formatChange: [],
};

// Shapes a tab could send: the valid ones, and one of each kind of fault.
for ( const value of [
	[ { insert: 'a' } ],
	[ { retain: 3 }, { insert: 'é你🎉' }, { delete: 2 } ],
	[ { delete: 1 } ],
	[ { insert: 'a' }, { delete: 1 }, { retain: 2 }, { delete: 1 } ],
	[],
	null,
	'insert',
	{ insert: 'a' },
	[ { retain: 3 } ],
	[ { insert: 'a' }, { retain: 3 } ],
	[ { retain: 0 }, { insert: 'a' } ],
	[ { retain: -1 }, { insert: 'a' } ],
	[ { retain: 1.5 }, { insert: 'a' } ],
	[ { retain: '1' }, { insert: 'a' } ],
	[ { delete: 0 } ],
	[ { insert: '' } ],
	[ { insert: 5 } ],
	[ { insert: 'a' }, { insert: 'b' } ],
	[ { retain: 1 }, { retain: 1 }, { insert: 'a' } ],
	[ { delete: 1 }, { delete: 1 } ],
	[ { delete: 1 }, { insert: 'a' } ],
	[ { insert: 'a', attributes: { bold: true } } ],
	[ { insert: 'a', attributes: { bold: null } } ],
	[ { insert: 'a', attributes: {} } ],
	[ { insert: 'a', attributes: [] } ],
	[ { insert: 'a', attributes: { bold: 'yes' } } ],
	[ { insert: 'a', attributes: { '': true } } ],
	[ { retain: 3, attributes: { bold: true } } ],
	[ { retain: 3, attributes: { bold: null, em: true } } ],
	[ { retain: 3, attributes: { bold: false } } ],
	[ { retain: 3 }, { retain: 2, attributes: { bold: true } } ],
	[ { retain: 2, attributes: { bold: true } }, { retain: 3 } ],
	[
		{ retain: 2, attributes: { bold: true } },
		{ retain: 3, attributes: { bold: true } },
	],
	[
		{ retain: 2, attributes: { bold: true, em: true } },
		{ retain: 3, attributes: { em: true, bold: true } },
	],
	[
		{ retain: 2, attributes: { bold: true } },
		{ retain: 3, attributes: { bold: null } },
	],
	[ { insert: 'a' }, { insert: 'b', attributes: { em: true } } ],
	[
		{ insert: 'a', attributes: { em: true } },
		{ insert: 'b', attributes: { em: true } },
	],
	[ { delete: 1, attributes: { bold: true } } ],
	[ { insert: 'a' }, { delete: 1 }, { retain: 2, attributes: { em: null } } ],
	[
		{
			retain: 1,
			attributes: { 'a|{"href":"https://example.org/é"}': true },
		},
	],
	[ { retain: 1, attributes: null } ],
	[ { insert: 'a', retain: 1 } ],
	[ {} ],
	[ null ],
	[ [ 'insert', 'a' ] ],
	[ { insert: { image: 'x' } } ],
	[ { format: 1 } ],
] ) {
	cases.isValid.push( { value, expected: isValid( value ) } );
}

// Cuts at, beside, and inside an emoji, and steps that reach past the end.
for ( const [ text, ops ] of [
	[ 'a🎉b', [ { retain: 1 }, { insert: 'x' } ] ],
	[ 'a🎉b', [ { retain: 2 }, { insert: 'x' } ] ],
	[ 'a🎉b', [ { retain: 3 }, { insert: 'x' } ] ],
	[ 'a🎉b', [ { retain: 1 }, { delete: 1 } ] ],
	[ 'a🎉b', [ { retain: 1 }, { delete: 2 } ] ],
	[ 'a🎉b', [ { retain: 2 }, { delete: 1 } ] ],
	[ 'a🎉b', [ { delete: 2 } ] ],
	[ 'a🎉b', [ { retain: 4 }, { insert: 'x' } ] ],
	[ 'a🎉b', [ { retain: 5 }, { insert: 'x' } ] ],
	[ 'a🎉b', [ { retain: 3 }, { delete: 2 } ] ],
	[ '', [ { insert: 'x' } ] ],
	[ '', [ { delete: 1 } ] ],
	[ 'a🎉b', [ { retain: 2, attributes: { bold: true } } ] ],
	[ 'a🎉b', [ { retain: 1 }, { retain: 1, attributes: { bold: true } } ] ],
	[ 'a🎉b', [ { retain: 1 }, { retain: 2, attributes: { bold: null } } ] ],
	[ 'a🎉b', [ { retain: 5, attributes: { bold: true } } ] ],
	[ 'a🎉b', [ { retain: 2 }, { insert: 'x', attributes: { bold: true } } ] ],
	[ '🎉😀', [ { retain: 2 }, { insert: 'é' }, { delete: 2 } ] ],
	[ '🎉😀', [ { retain: 1 }, { insert: 'é' }, { delete: 2 } ] ],
] ) {
	cases.misfit.push( { text, ops, expected: misfit( ops, text ) } );
}

for ( let i = 0; i < 160; i++ ) {
	const text = randomText( 2 + int( 10 ) );
	// Every sixteenth edit reaches past the end of the text.
	const ops =
		i % 16 === 0
			? [
					{ retain: text.length + 1 + int( 3 ) },
					{ insert: pick( PIECES ) },
			  ]
			: randomOps( text.length );
	const field = { text, formats: randomFormats( text ) };
	const after = JSON.parse( JSON.stringify( field ) );
	const problem = apply( after, ops );
	cases.misfit.push( { text, ops, expected: misfit( ops, text ) } );
	cases.apply.push( { field, ops, problem, expected: after } );
	cases.changes.push( {
		ops,
		changes: changes( ops ),
		baseLength: baseLength( ops ),
		changeLength: changeLength( ops ),
	} );
}

for ( let i = 0; i < 240; i++ ) {
	const length = 2 + int( 14 );
	const mine = randomOps( length );
	const theirs = randomOps( length );
	cases.adjust.push( {
		mine,
		theirs,
		theirsFirst: adjust( mine, theirs, true ),
		mineFirst: adjust( mine, theirs, false ),
	} );
	cases.overlaps.push( { mine, theirs, expected: overlaps( mine, theirs ) } );
}

for ( let i = 0; i < 120; i++ ) {
	const length = 2 + int( 14 );
	const ops = randomOps( length );
	const index = int( length + 1 );
	cases.movePosition.push( {
		ops,
		index,
		stayBefore: movePosition( ops, index, true ),
		moveAfter: movePosition( ops, index, false ),
	} );
	cases.isInsideRemoved.push( {
		ops,
		index,
		expected: isInsideRemoved( ops, index ),
	} );
	cases.splitAt.push( {
		ops,
		index,
		insertGoesLast: splitAt( ops, index, true ),
		insertGoesFirst: splitAt( ops, index, false ),
	} );
	const offset = int( 6 );
	cases.shift.push( { ops, offset, expected: shift( ops, offset ) } );
}

for ( let i = 0; i < 60; i++ ) {
	const join = int( 10 );
	const first = randomOps( join );
	// The part that came with the absorbed block starts at the join.
	const second = shift( randomOps( 1 + int( 8 ) ), join );
	if ( baseLength( first ) > join ) {
		continue;
	}
	cases.joinEdits.push( {
		first,
		second,
		join,
		expected: joinEdits( first, second, join ),
	} );
}

for ( let i = 0; i < 80; i++ ) {
	const text = randomText( 2 + int( 10 ) );
	const before = { text, formats: randomFormats( text ) };
	const after = {
		text: i % 10 === 0 ? `${ text }x` : text,
		formats: randomFormats( text ),
	};
	cases.formatChange.push( {
		before,
		after,
		expected: formatChange( before, after ),
	} );
}

process.stdout.write(
	JSON.stringify(
		{
			description:
				'Frozen vectors for the intent-log text module. Each entry is one call: its input and the output the JavaScript module gives. The PHP twin must give the same. Regenerate with tests/tools/generate-text-ops-vectors.js only alongside a deliberate change to the module.',
			cases,
		},
		null,
		2
	) + '\n'
);
