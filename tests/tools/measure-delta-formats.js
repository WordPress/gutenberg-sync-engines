/**
 * Measures whether formatting could move to Delta attributes.
 *
 *   node --no-warnings tests/tools/measure-delta-formats.js
 *
 * Today a field is plain text plus a list of format ranges. A Delta
 * document keeps formatting as attributes on runs of text, and an
 * attribute list has no order. So the question is whether anything in the
 * HTML depends on the order of the ranges, for example how two tags over
 * the same text nest (`<strong><em>` or `<em><strong>`).
 *
 * This script takes every case in `rich-text.json` and checks two things:
 *
 * 1. The field is turned into runs with attributes and back into format
 *    ranges, and the HTML is built again. It must come back byte for byte.
 * 2. The ranges are put in reverse order, and the HTML is built again. If
 *    it is the same, the order of the ranges decides nothing.
 *
 * It changes nothing. Its result says whether the move is safe.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { fieldToHtml } from '../../src/engines/intent-log/rich-text.js';

const vectors = JSON.parse(
	readFileSync(
		path.join(
			path.dirname( fileURLToPath( import.meta.url ) ),
			'../js/engines/intent-log/test-vectors/rich-text.json'
		),
		'utf8'
	)
);

/**
 * A field as runs of text with attributes, the way a Delta document holds
 * it. The attribute names of a run are sorted: they carry no order.
 *
 * @param {{ text: string, formats: Array<{ start: number, end: number, format: string }> }} field Field.
 * @return {Array<{ insert: string, attributes: string[] }>} Runs.
 */
function toRuns( field ) {
	const cuts = new Set( [ 0, field.text.length ] );
	for ( const span of field.formats ) {
		cuts.add( span.start );
		cuts.add( span.end );
	}
	const points = [ ...cuts ].sort( ( a, b ) => a - b );
	const runs = [];
	for ( let i = 0; i + 1 < points.length; i++ ) {
		const [ start, end ] = [ points[ i ], points[ i + 1 ] ];
		const attributes = [
			...new Set(
				field.formats
					.filter(
						( span ) => span.start <= start && span.end >= end
					)
					.map( ( span ) => span.format )
			),
		].sort();
		runs.push( { insert: field.text.slice( start, end ), attributes } );
	}
	return runs;
}

/**
 * Runs with attributes back into a field. Neighbouring runs with the same
 * attribute become one range. The ranges come out in the only order the
 * runs can give: by start, then by name.
 *
 * @param {Array<{ insert: string, attributes: string[] }>} runs Runs.
 * @return {{ text: string, formats: Array<{ start: number, end: number, format: string }> }} Field.
 */
function fromRuns( runs ) {
	let text = '';
	const formats = [];
	const open = new Map();
	for ( const run of runs ) {
		const start = text.length;
		text += run.insert;
		for ( const [ format, span ] of open ) {
			if ( ! run.attributes.includes( format ) ) {
				formats.push( span );
				open.delete( format );
			}
		}
		for ( const format of run.attributes ) {
			const span = open.get( format );
			if ( span ) {
				span.end = text.length;
			} else {
				open.set( format, { start, end: text.length, format } );
			}
		}
	}
	formats.push( ...open.values() );
	formats.sort(
		( a, b ) => a.start - b.start || a.format.localeCompare( b.format )
	);
	return { text, formats };
}

const cases = [ ...vectors.cases.html, ...vectors.cases.field ];
const lost = [];
let orderMatters = 0;
for ( const entry of cases ) {
	const back = fieldToHtml( fromRuns( toRuns( entry.field ) ) );
	if ( back !== entry.serialized ) {
		lost.push( { expected: entry.serialized, got: back } );
	}
	const reversed = fieldToHtml( {
		text: entry.field.text,
		formats: [ ...entry.field.formats ].reverse(),
	} );
	if ( reversed !== entry.serialized ) {
		orderMatters++;
	}
}

console.log(
	`${ cases.length } cases: ${
		cases.length - lost.length
	} come back byte for byte, ${ lost.length } do not`
);
console.log(
	`${ orderMatters } cases give other HTML when their format ranges are put in reverse order`
);
for ( const { expected, got } of lost ) {
	console.log( `  expected ${ JSON.stringify( expected ) }` );
	console.log( `  got      ${ JSON.stringify( got ) }` );
}
