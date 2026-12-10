/**
 * JS-side replay of the frozen cross-language text module vectors.
 *
 * The PHP twin replays `test-vectors/text-ops.json` against
 * WP_Intent_Log_Text_Ops. This file replays the same vectors against the
 * JavaScript module, so a change to either side that moves a text position
 * fails on that side. Each entry is one call: its input and the output the
 * JavaScript module gave when the file was generated
 * (tests/tools/generate-text-ops-vectors.js).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
} from '../../../../src/engines/intent-log/text-ops.js';

const vectors = JSON.parse(
	readFileSync(
		join(
			dirname( fileURLToPath( import.meta.url ) ),
			'test-vectors',
			'text-ops.json'
		),
		'utf8'
	)
);

/**
 * One replay per group of the file. Each takes one entry and compares the
 * module's answer with the stored one.
 */
const REPLAYS = {
	isValid( entry, label ) {
		assert.equal( isValid( entry.value ), entry.expected, label );
	},

	misfit( entry, label ) {
		assert.equal( misfit( entry.ops, entry.text ), entry.expected, label );
	},

	apply( entry, label ) {
		const field = JSON.parse( JSON.stringify( entry.field ) );
		assert.equal( apply( field, entry.ops ), entry.problem, label );
		assert.deepEqual( field, entry.expected, label );
		if ( entry.problem !== null ) {
			// Steps that do not fit change nothing.
			assert.deepEqual( field, entry.field, label );
		}
	},

	adjust( entry, label ) {
		assert.deepEqual(
			adjust( entry.mine, entry.theirs, true ),
			entry.theirsFirst,
			label
		);
		assert.deepEqual(
			adjust( entry.mine, entry.theirs, false ),
			entry.mineFirst,
			label
		);
	},

	movePosition( entry, label ) {
		assert.equal(
			movePosition( entry.ops, entry.index, true ),
			entry.stayBefore,
			label
		);
		assert.equal(
			movePosition( entry.ops, entry.index, false ),
			entry.moveAfter,
			label
		);
	},

	changes( entry, label ) {
		assert.deepEqual( changes( entry.ops ), entry.changes, label );
		assert.equal( baseLength( entry.ops ), entry.baseLength, label );
		assert.equal( changeLength( entry.ops ), entry.changeLength, label );
	},

	isInsideRemoved( entry, label ) {
		assert.equal(
			isInsideRemoved( entry.ops, entry.index ),
			entry.expected,
			label
		);
	},

	overlaps( entry, label ) {
		assert.equal(
			overlaps( entry.mine, entry.theirs ),
			entry.expected,
			label
		);
	},

	splitAt( entry, label ) {
		assert.deepEqual(
			splitAt( entry.ops, entry.index, true ),
			entry.insertGoesLast,
			label
		);
		assert.deepEqual(
			splitAt( entry.ops, entry.index, false ),
			entry.insertGoesFirst,
			label
		);
	},

	shift( entry, label ) {
		assert.deepEqual(
			shift( entry.ops, entry.offset ),
			entry.expected,
			label
		);
	},

	joinEdits( entry, label ) {
		assert.deepEqual(
			joinEdits( entry.first, entry.second, entry.join ),
			entry.expected,
			label
		);
	},

	formatChange( entry, label ) {
		assert.deepEqual(
			formatChange( entry.before, entry.after ),
			entry.expected,
			label
		);
	},
};

describe( 'frozen text module vectors (JS replay)', () => {
	it( 'has cases for every group, and a replay for every group of the file', () => {
		assert.deepEqual(
			Object.keys( vectors.cases ).sort(),
			Object.keys( REPLAYS ).sort()
		);
		for ( const [ group, entries ] of Object.entries( vectors.cases ) ) {
			assert.ok( entries.length > 0, `${ group } has no cases` );
		}
	} );

	for ( const [ group, replay ] of Object.entries( REPLAYS ) ) {
		it( `reproduces: ${ group }`, () => {
			const entries = vectors.cases[ group ] ?? [];
			entries.forEach( ( entry, index ) => {
				replay( entry, `${ group } case ${ index }` );
			} );
		} );
	}

	it( 'holds steps that do not fit: cuts inside an emoji, and steps past the end', () => {
		// Without such cases the file would not pin the rule at all.
		assert.ok(
			vectors.cases.misfit.some(
				( entry ) => entry.expected === 'splits-character'
			)
		);
		assert.ok(
			vectors.cases.apply.some(
				( entry ) => entry.problem === 'splits-character'
			)
		);
		assert.ok(
			vectors.cases.misfit.some(
				( entry ) => entry.expected === 'out-of-range'
			)
		);
	} );
} );
