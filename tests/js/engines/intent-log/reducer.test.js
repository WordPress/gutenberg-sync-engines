import assert from 'node:assert/strict';

import {
	allSyncIds,
	canonicalJson,
	createDocument,
	documentsEqual,
	getBlock,
} from '../../../../src/engines/intent-log/document.js';
import {
	IntentTypes,
	createIntent,
} from '../../../../src/engines/intent-log/intents.js';
import {
	applyIntent,
	replay,
} from '../../../../src/engines/intent-log/reducer.js';
import { formatOps, textOps } from './simulator.js';

const ENVELOPE = { authorTabId: 'dana', baseSeq: 0 };

const intent = ( type, payload ) => createIntent( type, payload, ENVELOPE );

const baseDoc = () =>
	createDocument( [
		{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello world' },
		{
			syncId: 'g1',
			blockType: 'core/group',
			children: [
				{
					syncId: 'p2',
					blockType: 'core/paragraph',
					text: 'Nested',
				},
			],
		},
		{ syncId: 'p3', blockType: 'core/paragraph', text: 'Tail' },
	] );

test( 'applyIntent never mutates its input document', () => {
	const doc = baseDoc();
	const before = canonicalJson( doc );
	applyIntent(
		doc,
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 5, 0, '!' ),
		} )
	);
	applyIntent( doc, intent( IntentTypes.REMOVE_BLOCK, { syncId: 'g1' } ) );
	assert.equal( canonicalJson( doc ), before );
} );

test( 'set_attr bumps the per-key register version', () => {
	let { doc } = applyIntent(
		baseDoc(),
		intent( IntentTypes.SET_ATTR, {
			syncId: 'p1',
			key: 'align',
			value: 'wide',
			seenVersion: 0,
		} )
	);
	assert.equal( getBlock( doc, 'p1' ).attrs.align, 'wide' );
	assert.equal( getBlock( doc, 'p1' ).attrVersions.align, 1 );
	( { doc } = applyIntent(
		doc,
		intent( IntentTypes.REMOVE_ATTR, {
			syncId: 'p1',
			key: 'align',
			seenVersion: 1,
		} )
	) );
	assert.equal( getBlock( doc, 'p1' ).attrs.align, undefined );
	assert.equal( getBlock( doc, 'p1' ).attrVersions.align, 2 );
} );

test( 'insert_block anchors after sibling, at start, and falls back on missing sibling', () => {
	const insert = ( afterSiblingId, syncId ) =>
		intent( IntentTypes.INSERT_BLOCK, {
			block: { syncId, blockType: 'core/paragraph' },
			parentId: null,
			afterSiblingId,
		} );
	let { doc } = applyIntent( baseDoc(), insert( 'p1', 'n1' ) );
	assert.deepEqual(
		doc.root.map( ( b ) => b.syncId ),
		[ 'p1', 'n1', 'g1', 'p3' ]
	);
	( { doc } = applyIntent( doc, insert( null, 'n2' ) ) );
	assert.equal( doc.root[ 0 ].syncId, 'n2' );
	( { doc } = applyIntent( doc, insert( 'ghost', 'n3' ) ) );
	assert.equal( doc.root.at( -1 ).syncId, 'n3' );
} );

test( 'insert_block discards on duplicate id (idempotency backstop)', () => {
	const { verdict } = applyIntent(
		baseDoc(),
		intent( IntentTypes.INSERT_BLOCK, {
			block: { syncId: 'p1', blockType: 'core/paragraph' },
			parentId: null,
			afterSiblingId: null,
		} )
	);
	assert.deepEqual( verdict, {
		status: 'discarded',
		reason: 'duplicate-id',
	} );
} );

test( 'remove_block removes the subtree; second removal discards clean', () => {
	const { doc } = applyIntent(
		baseDoc(),
		intent( IntentTypes.REMOVE_BLOCK, { syncId: 'g1' } )
	);
	assert.deepEqual( allSyncIds( doc ), [ 'p1', 'p3' ] );
	const { verdict } = applyIntent(
		doc,
		intent( IntentTypes.REMOVE_BLOCK, { syncId: 'g1' } )
	);
	assert.deepEqual( verdict, {
		status: 'discarded',
		reason: 'already-removed',
	} );
} );

test( 'move_block reparents and refuses cycles', () => {
	const { doc } = applyIntent(
		baseDoc(),
		intent( IntentTypes.MOVE_BLOCK, {
			syncId: 'p1',
			newParentId: 'g1',
			afterSiblingId: 'p2',
		} )
	);
	assert.deepEqual(
		getBlock( doc, 'g1' ).children.map( ( b ) => b.syncId ),
		[ 'p2', 'p1' ]
	);
	const { verdict } = applyIntent(
		doc,
		intent( IntentTypes.MOVE_BLOCK, {
			syncId: 'g1',
			newParentId: 'p2',
			afterSiblingId: null,
		} )
	);
	assert.deepEqual( verdict, { status: 'discarded', reason: 'cycle' } );
} );

test( 'split_block divides text and formats, stamps syncParent, keeps first-half identity', () => {
	const withFormat = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: formatOps( 3, 8, 'bold', true ),
		} )
	).doc;
	const { doc } = applyIntent(
		withFormat,
		intent( IntentTypes.SPLIT_BLOCK, {
			syncId: 'p1',
			offset: 5,
			newSyncId: 'p1b',
		} )
	);
	const head = getBlock( doc, 'p1' );
	const tail = getBlock( doc, 'p1b' );
	assert.equal( head.fields.content.text, 'Hello' );
	assert.equal( tail.fields.content.text, ' world' );
	assert.equal( tail.syncParent, 'p1' );
	assert.deepEqual( head.fields.content.formats, [
		{ start: 3, end: 5, format: 'bold' },
	] );
	assert.deepEqual( tail.fields.content.formats, [
		{ start: 0, end: 3, format: 'bold' },
	] );
	assert.deepEqual(
		doc.root.map( ( b ) => b.syncId ),
		[ 'p1', 'p1b', 'g1', 'p3' ]
	);
} );

test( 'merge_blocks joins text/formats/children into the survivor', () => {
	const withFormat = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p3',
			ops: formatOps( 0, 4, 'em', true ),
		} )
	).doc;
	const { doc } = applyIntent(
		withFormat,
		intent( IntentTypes.MERGE_BLOCKS, {
			survivorId: 'p1',
			absorbedId: 'p3',
			joinOffset: 11,
		} )
	);
	const survivor = getBlock( doc, 'p1' );
	assert.equal( survivor.fields.content.text, 'Hello worldTail' );
	assert.deepEqual( survivor.fields.content.formats, [
		{ start: 11, end: 15, format: 'em' },
	] );
	assert.equal( getBlock( doc, 'p3' ), null );
} );

test( 'text edits: insert, delete, format on/off, rewrite', () => {
	let { doc } = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 5, 0, ',' ),
		} )
	);
	assert.equal( getBlock( doc, 'p1' ).fields.content.text, 'Hello, world' );
	( { doc } = applyIntent(
		doc,
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 5, 2, '' ),
		} )
	) );
	assert.equal( getBlock( doc, 'p1' ).fields.content.text, 'Helloworld' );
	( { doc } = applyIntent(
		doc,
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: formatOps( 0, 10, 'bold', true ),
		} )
	) );
	( { doc } = applyIntent(
		doc,
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: formatOps( 2, 4, 'bold', false ),
		} )
	) );
	assert.deepEqual( getBlock( doc, 'p1' ).fields.content.formats, [
		{ start: 0, end: 2, format: 'bold' },
		{ start: 4, end: 10, format: 'bold' },
	] );
	( { doc } = applyIntent(
		doc,
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 0, 5, 'Howdy' ),
		} )
	) );
	assert.equal( getBlock( doc, 'p1' ).fields.content.text, 'Howdyworld' );
} );

test( 'one text edit can hold several changes, each at its place in the text before the edit', () => {
	// "Hello world": "J" for "H", and "!" at the end.
	const { doc, verdict } = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: [
				{ insert: 'J' },
				{ delete: 1 },
				{ retain: 10 },
				{ insert: '!' },
			],
		} )
	);
	assert.deepEqual( verdict, { status: 'applied' } );
	assert.equal( getBlock( doc, 'p1' ).fields.content.text, 'Jello world!' );
} );

test( 'a rewrite removes first and inserts second, so format ranges come out as a delete and an insert give them', () => {
	// "Hello world" with "Hello" bold.
	const bold = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: formatOps( 0, 5, 'bold', true ),
		} )
	).doc;
	const rewrite = ( start, removed, inserted ) =>
		getBlock(
			applyIntent(
				bold,
				intent( IntentTypes.EDIT_TEXT, {
					syncId: 'p1',
					ops: textOps( start, removed, inserted ),
				} )
			).doc,
			'p1'
		).fields.content;
	const inTwoSteps = ( start, removed, inserted ) => {
		let doc = bold;
		for ( const ops of [
			textOps( start, removed, '' ),
			textOps( start, 0, inserted ),
		] ) {
			( { doc } = applyIntent(
				doc,
				intent( IntentTypes.EDIT_TEXT, { syncId: 'p1', ops } )
			) );
		}
		return getBlock( doc, 'p1' ).fields.content;
	};
	// The end of the bold word, its middle, its start, and all of it.
	for ( const [ start, removed ] of [
		[ 3, 2 ],
		[ 1, 3 ],
		[ 0, 2 ],
		[ 0, 5 ],
	] ) {
		assert.deepEqual(
			rewrite( start, removed, 'XY' ),
			inTwoSteps( start, removed, 'XY' ),
			`rewrite of ${ removed } at ${ start }`
		);
	}
	// "Hel" stays bold. The new end of the word is not.
	assert.deepEqual( rewrite( 3, 2, 'XY' ), {
		text: 'HelXY world',
		formats: [ { start: 0, end: 3, format: 'bold' } ],
	} );
} );

test( 'set_text replaces text wholesale and clears formats', () => {
	const { doc } = applyIntent(
		baseDoc(),
		intent( IntentTypes.SET_TEXT, {
			syncId: 'p1',
			newText: 'agent-written',
			seenVersion: 0,
		} )
	);
	assert.equal( getBlock( doc, 'p1' ).fields.content.text, 'agent-written' );
	assert.deepEqual( getBlock( doc, 'p1' ).fields.content.formats, [] );
} );

test( 'text edits void on a missing target and on steps that do not fit the text', () => {
	const missing = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'ghost',
			ops: textOps( 0, 0, 'x' ),
		} )
	);
	assert.deepEqual( missing.verdict, {
		status: 'discarded',
		reason: 'missing-target',
	} );
	// "Hello world" has 11 units. An insert at the end fits.
	const atEnd = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 11, 0, '!' ),
		} )
	);
	assert.equal(
		getBlock( atEnd.doc, 'p1' ).fields.content.text,
		'Hello world!'
	);
	// A position or a range past the end changes nothing.
	for ( const ops of [ textOps( 999, 0, '!' ), textOps( 9, 3, '' ) ] ) {
		const pastEnd = applyIntent(
			baseDoc(),
			intent( IntentTypes.EDIT_TEXT, { syncId: 'p1', ops } )
		);
		assert.deepEqual( pastEnd.verdict, {
			status: 'discarded',
			reason: 'out-of-range',
		} );
		assert.equal(
			canonicalJson( pastEnd.doc ),
			canonicalJson( baseDoc() )
		);
	}
} );

test( 'a text edit that cuts an emoji in two is discarded and changes nothing', () => {
	// "a🎉b": the emoji is two units, at 1 and 2.
	const emojiDoc = () =>
		createDocument( [
			{ syncId: 'e1', blockType: 'core/paragraph', text: 'a🎉b' },
		] );
	for ( const ops of [
		textOps( 2, 0, 'x' ),
		textOps( 1, 1, '' ),
		textOps( 2, 1, '' ),
		textOps( 2, 2, 'x' ),
	] ) {
		const cut = applyIntent(
			emojiDoc(),
			intent( IntentTypes.EDIT_TEXT, { syncId: 'e1', ops } )
		);
		assert.deepEqual(
			cut.verdict,
			{ status: 'discarded', reason: 'splits-character' },
			JSON.stringify( ops )
		);
		assert.equal( canonicalJson( cut.doc ), canonicalJson( emojiDoc() ) );
	}
	// Beside the emoji, and the whole emoji, are fine.
	const whole = applyIntent(
		emojiDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'e1',
			ops: textOps( 1, 2, '😀' ),
		} )
	);
	assert.deepEqual( whole.verdict, { status: 'applied' } );
	assert.equal( getBlock( whole.doc, 'e1' ).fields.content.text, 'a😀b' );
} );

test( 'a discarded text edit does not add its field to the block', () => {
	const result = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			field: 'citation',
			ops: textOps( 3, 0, 'x' ),
		} )
	);
	assert.deepEqual( result.verdict, {
		status: 'discarded',
		reason: 'out-of-range',
	} );
	assert.equal( getBlock( result.doc, 'p1' ).fields.citation, undefined );
	// An insert at 0 into a field the block does not have yet creates it.
	const created = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			field: 'citation',
			ops: textOps( 0, 0, 'x' ),
		} )
	);
	assert.deepEqual( getBlock( created.doc, 'p1' ).fields.citation, {
		text: 'x',
		formats: [],
	} );
} );

test( 'a split position past the end is clamped, and a format past the end is refused', () => {
	const split = applyIntent(
		baseDoc(),
		intent( IntentTypes.SPLIT_BLOCK, {
			syncId: 'p1',
			offset: 999,
			newSyncId: 'p1b',
		} )
	);
	assert.deepEqual( split.verdict, { status: 'applied' } );
	assert.equal(
		getBlock( split.doc, 'p1' ).fields.content.text,
		'Hello world'
	);
	assert.equal( getBlock( split.doc, 'p1b' ).fields.content.text, '' );
	// A format is a text edit, and a text edit that reaches past the end
	// is refused whole. Nothing is cut to fit.
	const format = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: formatOps( 6, 999, 'bold', true ),
		} )
	);
	assert.deepEqual( format.verdict, {
		status: 'discarded',
		reason: 'out-of-range',
	} );
	assert.deepEqual( getBlock( format.doc, 'p1' ).fields.content, {
		text: 'Hello world',
		formats: [],
	} );
	// The same format up to the end of the text is applied.
	const fits = applyIntent(
		baseDoc(),
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: formatOps( 6, 11, 'bold', true ),
		} )
	);
	assert.deepEqual( fits.verdict, { status: 'applied' } );
	assert.deepEqual( getBlock( fits.doc, 'p1' ).fields.content.formats, [
		{ start: 6, end: 11, format: 'bold' },
	] );
} );

test( 'replay is deterministic', () => {
	const log = [
		intent( IntentTypes.EDIT_TEXT, {
			syncId: 'p1',
			ops: textOps( 11, 0, '!' ),
		} ),
		intent( IntentTypes.SPLIT_BLOCK, {
			syncId: 'p1',
			offset: 5,
			newSyncId: 'p1b',
		} ),
		intent( IntentTypes.MOVE_BLOCK, {
			syncId: 'p1b',
			newParentId: 'g1',
			afterSiblingId: null,
		} ),
		intent( IntentTypes.SET_ATTR, {
			syncId: 'p3',
			key: 'dropCap',
			value: true,
			seenVersion: 0,
		} ),
	];
	assert.ok(
		documentsEqual( replay( baseDoc(), log ), replay( baseDoc(), log ) )
	);
} );
