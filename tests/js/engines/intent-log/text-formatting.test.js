/**
 * Where the format ranges of a text are after a text edit.
 *
 * A format range is `{ start, end, format }` over the field's text. A text
 * edit moves the ranges with the text:
 *
 * - typed text has exactly the formats its step names, so plain text typed
 *   inside a bold word is not bold, and it cuts the range in two;
 * - typed text that names bold joins the bold range it touches;
 * - a format change is a step of a text edit too: a keep with formats.
 *
 * When one person formats a word while another types strictly inside it,
 * the typed text gets the format. Both orders give the same ranges.
 */

import assert from 'node:assert/strict';

import {
	canonicalJson,
	createDocument,
	getBlock,
} from '../../../../src/engines/intent-log/document.js';
import {
	IntentTypes,
	createIntent,
} from '../../../../src/engines/intent-log/intents.js';
import { applyIntent } from '../../../../src/engines/intent-log/reducer.js';
import {
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../../../src/engines/intent-log/rebase.js';
import {
	authorIntent,
	catchUp,
	createClient,
	flushClient,
} from '../../../../src/engines/intent-log/client.js';
import { formatOps, textOps } from './simulator.js';

// "quick" is at 4..9.
const TEXT = 'The quick brown fox';
const BOLD_QUICK = { start: 4, end: 9, format: 'bold' };

// The paragraph, with the given format ranges.
const docWith = ( formats = [] ) =>
	createDocument( [
		{
			syncId: 'p1',
			blockType: 'core/paragraph',
			fields: {
				content: {
					text: TEXT,
					formats: formats.map( ( range ) => ( { ...range } ) ),
				},
			},
		},
	] );

const contentOf = ( doc ) => getBlock( doc, 'p1' ).fields.content;
const headDoc = ( server ) => serverDocAt( server, server.log.length );

const textEdit = ( authorTabId, ops ) =>
	createIntent(
		IntentTypes.EDIT_TEXT,
		{ syncId: 'p1', ops },
		{ authorTabId, baseSeq: 0, intentId: `${ authorTabId }#0` }
	);

const boldQuick = ( authorTabId, on = true ) =>
	textEdit( authorTabId, formatOps( 4, 9, 'bold', on ) );

// The steps that type bold text at one place.
const boldTyped = ( start, removed, inserted ) => {
	const ops = [];
	if ( start > 0 ) {
		ops.push( { retain: start } );
	}
	ops.push( { insert: inserted, attributes: { bold: true } } );
	if ( removed > 0 ) {
		ops.push( { delete: removed } );
	}
	return ops;
};

// The field after one text edit of the paragraph with "quick" bold.
const afterEdit = ( ops ) => {
	const { doc, verdict } = applyIntent(
		docWith( [ BOLD_QUICK ] ),
		textEdit( 'alice', ops )
	);
	assert.deepEqual( verdict, { status: 'applied' } );
	return contentOf( doc );
};

// The bold text of a field, range by range.
const boldText = ( field ) =>
	field.formats
		.filter( ( range ) => range.format === 'bold' )
		.map( ( range ) => field.text.slice( range.start, range.end ) );

describe( 'typing next to and inside a bold word', () => {
	test( 'text typed inside the word is bold when its step names bold', () => {
		const field = afterEdit( boldTyped( 6, 0, 'XX' ) );
		assert.equal( field.text, 'The quXXick brown fox' );
		assert.deepEqual( field.formats, [
			{ start: 4, end: 11, format: 'bold' },
		] );
		assert.deepEqual( boldText( field ), [ 'quXXick' ] );
	} );

	test( 'plain text typed inside the word is not bold, and cuts the range in two', () => {
		const field = afterEdit( textOps( 6, 0, 'XX' ) );
		assert.equal( field.text, 'The quXXick brown fox' );
		assert.deepEqual( field.formats, [
			{ start: 4, end: 6, format: 'bold' },
			{ start: 8, end: 11, format: 'bold' },
		] );
		assert.deepEqual( boldText( field ), [ 'qu', 'ick' ] );
	} );

	test( 'bold text typed at the start or the end of the word joins the range', () => {
		const atStart = afterEdit( boldTyped( 4, 0, 'XX' ) );
		assert.deepEqual( atStart.formats, [
			{ start: 4, end: 11, format: 'bold' },
		] );
		assert.deepEqual( boldText( atStart ), [ 'XXquick' ] );
		const atEnd = afterEdit( boldTyped( 9, 0, 'XX' ) );
		assert.deepEqual( atEnd.formats, [
			{ start: 4, end: 11, format: 'bold' },
		] );
		assert.deepEqual( boldText( atEnd ), [ 'quickXX' ] );
	} );

	test( 'text typed at the start of the word is not bold', () => {
		const field = afterEdit( textOps( 4, 0, 'XX' ) );
		assert.equal( field.text, 'The XXquick brown fox' );
		assert.deepEqual( field.formats, [
			{ start: 6, end: 11, format: 'bold' },
		] );
		assert.deepEqual( boldText( field ), [ 'quick' ] );
	} );

	test( 'text typed at the end of the word is not bold', () => {
		const field = afterEdit( textOps( 9, 0, 'XX' ) );
		assert.equal( field.text, 'The quickXX brown fox' );
		assert.deepEqual( field.formats, [
			{ start: 4, end: 9, format: 'bold' },
		] );
		assert.deepEqual( boldText( field ), [ 'quick' ] );
	} );

	test( 'text typed before or after the word moves the range, or leaves it', () => {
		assert.deepEqual( afterEdit( textOps( 0, 0, 'XX' ) ).formats, [
			{ start: 6, end: 11, format: 'bold' },
		] );
		assert.deepEqual( afterEdit( textOps( 12, 0, 'XX' ) ).formats, [
			{ start: 4, end: 9, format: 'bold' },
		] );
	} );
} );

describe( 'replacing part of a bold word', () => {
	test( 'text that replaces the start of the word is not bold', () => {
		// "qu" becomes "XY".
		const field = afterEdit( textOps( 4, 2, 'XY' ) );
		assert.equal( field.text, 'The XYick brown fox' );
		assert.deepEqual( field.formats, [
			{ start: 6, end: 9, format: 'bold' },
		] );
		assert.deepEqual( boldText( field ), [ 'ick' ] );
	} );

	test( 'text that replaces the middle of the word is bold when its step names bold', () => {
		// "uic" becomes "XY".
		const field = afterEdit( boldTyped( 5, 3, 'XY' ) );
		assert.equal( field.text, 'The qXYk brown fox' );
		assert.deepEqual( field.formats, [
			{ start: 4, end: 8, format: 'bold' },
		] );
		assert.deepEqual( boldText( field ), [ 'qXYk' ] );
	} );

	test( 'plain text that replaces the middle of the word is not bold', () => {
		// "uic" becomes "XY".
		const field = afterEdit( textOps( 5, 3, 'XY' ) );
		assert.equal( field.text, 'The qXYk brown fox' );
		assert.deepEqual( field.formats, [
			{ start: 4, end: 5, format: 'bold' },
			{ start: 7, end: 8, format: 'bold' },
		] );
		assert.deepEqual( boldText( field ), [ 'q', 'k' ] );
	} );

	test( 'text that replaces the end of the word is NOT bold', () => {
		// "ck" becomes "XY".
		const field = afterEdit( textOps( 7, 2, 'XY' ) );
		assert.equal( field.text, 'The quiXY brown fox' );
		assert.deepEqual( field.formats, [
			{ start: 4, end: 7, format: 'bold' },
		] );
		assert.deepEqual( boldText( field ), [ 'qui' ] );
	} );

	test( 'text that replaces the whole word is not bold, and the range is gone', () => {
		const field = afterEdit( textOps( 4, 5, 'fast' ) );
		assert.equal( field.text, 'The fast brown fox' );
		assert.deepEqual( field.formats, [] );
	} );

	test( 'a replacement that reaches past the word keeps what is left of it bold', () => {
		// "ck br" becomes "XY": the range loses "ck".
		const acrossEnd = afterEdit( textOps( 7, 5, 'XY' ) );
		assert.equal( acrossEnd.text, 'The quiXYown fox' );
		assert.deepEqual( boldText( acrossEnd ), [ 'qui' ] );
		// "he qu" becomes "XY": the range loses "qu".
		const acrossStart = afterEdit( textOps( 1, 5, 'XY' ) );
		assert.equal( acrossStart.text, 'TXYick brown fox' );
		assert.deepEqual( boldText( acrossStart ), [ 'ick' ] );
	} );

	test( 'a rewrite gives the same ranges as a delete and then an insert at that place', () => {
		for ( const [ start, removed ] of [
			[ 4, 2 ],
			[ 5, 3 ],
			[ 7, 2 ],
			[ 4, 5 ],
			[ 7, 5 ],
			[ 1, 5 ],
			[ 0, 19 ],
		] ) {
			const inTwoSteps = contentOf(
				applyIntent(
					applyIntent(
						docWith( [ BOLD_QUICK ] ),
						textEdit( 'alice', textOps( start, removed, '' ) )
					).doc,
					textEdit( 'alice', textOps( start, 0, 'XY' ) )
				).doc
			);
			assert.deepEqual(
				afterEdit( textOps( start, removed, 'XY' ) ),
				inTwoSteps,
				`${ removed } units at ${ start }`
			);
		}
	} );

	test( 'deleting inside the word makes the range shorter, and deleting all of it drops the range', () => {
		assert.deepEqual( afterEdit( textOps( 5, 3, '' ) ).formats, [
			{ start: 4, end: 6, format: 'bold' },
		] );
		assert.deepEqual( afterEdit( textOps( 4, 5, '' ) ).formats, [] );
		assert.deepEqual( afterEdit( textOps( 2, 9, '' ) ).formats, [] );
	} );
} );

describe( 'one person makes a word bold while the other types in it', () => {
	/**
	 * Both edits were made on the plain paragraph. Runs them on the server
	 * alone and through two tabs, with each of the two accepted first.
	 *
	 * @param {Array}   typing  The steps of the person who types.
	 * @param {Array}   formats The format ranges both started from.
	 * @param {boolean} on      Whether the other person turns bold on.
	 * @return {Object[]} The field every run ends with.
	 */
	const everyRun = ( typing, formats = [], on = true ) => {
		const startDoc = () => docWith( formats );
		const fields = [];
		for ( const typingFirst of [ true, false ] ) {
			const typed = textEdit( 'alice', typing );
			const bold = boldQuick( 'bob', on );
			let order = [ bold, typed ];
			if ( typingFirst ) {
				order = [ typed, bold ];
			}

			// The server alone.
			const server = createServer( startDoc() );
			for ( const intent of order ) {
				const [ verdict ] = serverIngestBatch( server, [ intent ] );
				assert.deepEqual( verdict, { status: 'applied' } );
			}
			fields.push( contentOf( headDoc( server ) ) );

			// Two tabs.
			const tabServer = createServer( startDoc() );
			const tabs = {
				alice: createClient( 'alice', startDoc() ),
				bob: createClient( 'bob', startDoc() ),
			};
			authorIntent( tabs.alice, typed );
			authorIntent( tabs.bob, bold );
			for ( const intent of order ) {
				const report = flushClient(
					tabServer,
					tabs[ intent.authorTabId ]
				);
				assert.deepEqual( report[ 0 ].actual, { status: 'applied' } );
				assert.deepEqual( report[ 0 ].predicted, report[ 0 ].actual );
			}
			for ( const tab of Object.values( tabs ) ) {
				catchUp( tabServer, tab );
				assert.equal(
					canonicalJson( tab.doc ),
					canonicalJson( headDoc( tabServer ) )
				);
			}
			assert.equal( tabServer.proposals.length, 0 );
			fields.push( contentOf( headDoc( tabServer ) ) );
		}
		return fields;
	};

	test( 'the bold range grows around text typed inside the word', () => {
		for ( const field of everyRun( textOps( 6, 0, 'XX' ) ) ) {
			assert.equal( field.text, 'The quXXick brown fox' );
			assert.deepEqual( field.formats, [
				{ start: 4, end: 11, format: 'bold' },
			] );
		}
	} );

	test( 'text typed at the start of the word stays out of the range', () => {
		for ( const field of everyRun( textOps( 4, 0, 'XX' ) ) ) {
			assert.equal( field.text, 'The XXquick brown fox' );
			assert.deepEqual( field.formats, [
				{ start: 6, end: 11, format: 'bold' },
			] );
		}
	} );

	test( 'text typed at the end of the word stays out of the range', () => {
		for ( const field of everyRun( textOps( 9, 0, 'XX' ) ) ) {
			assert.equal( field.text, 'The quickXX brown fox' );
			assert.deepEqual( field.formats, [
				{ start: 4, end: 9, format: 'bold' },
			] );
		}
	} );

	test( 'bold text typed at the start or the end of the word joins the range', () => {
		// The typed text names bold itself, so it touches the new range
		// and the two become one.
		for ( const field of everyRun( boldTyped( 4, 0, 'XX' ) ) ) {
			assert.equal( field.text, 'The XXquick brown fox' );
			assert.deepEqual( field.formats, [
				{ start: 4, end: 11, format: 'bold' },
			] );
		}
		for ( const field of everyRun( boldTyped( 9, 0, 'XX' ) ) ) {
			assert.equal( field.text, 'The quickXX brown fox' );
			assert.deepEqual( field.formats, [
				{ start: 4, end: 11, format: 'bold' },
			] );
		}
	} );

	test( 'a bold letter typed inside the word loses bold when the other person turns bold off for the word', () => {
		for ( const field of everyRun(
			boldTyped( 6, 0, 'X' ),
			[ BOLD_QUICK ],
			false
		) ) {
			assert.equal( field.text, 'The quXick brown fox' );
			assert.deepEqual( field.formats, [] );
		}
	} );

	test( 'a bold letter typed at the end of the word keeps bold when the other person turns bold off for the word', () => {
		for ( const field of everyRun(
			boldTyped( 9, 0, 'X' ),
			[ BOLD_QUICK ],
			false
		) ) {
			assert.equal( field.text, 'The quickX brown fox' );
			assert.deepEqual( field.formats, [
				{ start: 9, end: 10, format: 'bold' },
			] );
		}
	} );

	test( 'the range gets shorter when the other person deletes part of the word', () => {
		// "ic" is deleted.
		for ( const field of everyRun( textOps( 6, 2, '' ) ) ) {
			assert.equal( field.text, 'The quk brown fox' );
			assert.deepEqual( field.formats, [
				{ start: 4, end: 7, format: 'bold' },
			] );
		}
	} );

	test( 'the range follows the word when the other person types in front of it', () => {
		for ( const field of everyRun( textOps( 0, 0, 'Look: ' ) ) ) {
			assert.equal( field.text, 'Look: The quick brown fox' );
			assert.deepEqual( field.formats, [
				{ start: 10, end: 15, format: 'bold' },
			] );
		}
	} );
} );
