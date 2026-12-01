import assert from 'node:assert/strict';

import {
	IntentTypes,
	createIntent,
	withPayload,
} from '../../../../src/engines/intent-log/intents.js';
import { textOps } from './simulator.js';

const ENVELOPE = { authorTabId: 'dana', baseSeq: 0 };

const VALID_PAYLOADS = {
	[ IntentTypes.SET_ATTR ]: {
		syncId: 'b1',
		key: 'align',
		value: 'wide',
		seenVersion: 0,
	},
	[ IntentTypes.REMOVE_ATTR ]: {
		syncId: 'b1',
		key: 'align',
		seenVersion: 1,
	},
	[ IntentTypes.SET_PROPERTY ]: {
		name: 'title',
		value: 'A new title',
		seenVersion: 0,
	},
	[ IntentTypes.INSERT_BLOCK ]: {
		block: { syncId: 'b9', blockType: 'core/paragraph' },
		parentId: null,
		afterSiblingId: 'b1',
	},
	[ IntentTypes.REMOVE_BLOCK ]: { syncId: 'b1' },
	[ IntentTypes.MOVE_BLOCK ]: {
		syncId: 'b1',
		newParentId: 'b2',
		afterSiblingId: null,
	},
	[ IntentTypes.SPLIT_BLOCK ]: { syncId: 'b1', offset: 4, newSyncId: 'b9' },
	[ IntentTypes.MERGE_BLOCKS ]: {
		survivorId: 'b1',
		absorbedId: 'b2',
		joinOffset: 11,
	},
	[ IntentTypes.TRANSFORM_BLOCK ]: {
		syncId: 'b1',
		newBlockType: 'core/heading',
	},
	[ IntentTypes.EDIT_TEXT ]: {
		syncId: 'b1',
		ops: [ { retain: 2 }, { insert: 'LL' }, { delete: 2 } ],
	},
	[ IntentTypes.FORMAT_TEXT ]: {
		syncId: 'b1',
		start: 0,
		end: 5,
		format: 'bold',
		on: true,
	},
	[ IntentTypes.REPLACE_ATTR_CONTENT ]: {
		syncId: 'b1',
		newText: 'entirely new',
		seenVersion: 0,
	},
};

test( 'every vocabulary type is constructible with a valid payload', () => {
	for ( const type of Object.values( IntentTypes ) ) {
		const intent = createIntent( type, VALID_PAYLOADS[ type ], ENVELOPE );
		assert.equal( intent.type, type );
		assert.equal( intent.authorTabId, 'dana' );
		assert.equal( intent.baseSeq, 0 );
		assert.equal( intent.txnId, null );
		assert.ok( intent.intentId.length > 0 );
	}
} );

test( 'unknown type and malformed payloads are rejected', () => {
	assert.throws(
		() => createIntent( 'teleport_block', { syncId: 'b1' }, ENVELOPE ),
		/Unknown intent type/
	);
	assert.throws(
		() => createIntent( IntentTypes.EDIT_TEXT, { syncId: 'b1' }, ENVELOPE ),
		/Invalid payload field/
	);
	assert.throws(
		() =>
			createIntent(
				IntentTypes.SPLIT_BLOCK,
				{ syncId: 'b1', offset: -1, newSyncId: 'b9' },
				ENVELOPE
			),
		/Invalid payload field/
	);
	assert.throws(
		() =>
			createIntent(
				IntentTypes.EDIT_TEXT,
				{ syncId: 'b1', ops: textOps( 0, 0, 'x' ), extra: true },
				ENVELOPE
			),
		/Extraneous payload/
	);
	assert.throws(
		() =>
			createIntent(
				IntentTypes.FORMAT_TEXT,
				{ syncId: 'b1', start: 4, end: 2, format: 'bold', on: true },
				ENVELOPE
			),
		/Range end before start/
	);
	assert.throws(
		() =>
			createIntent(
				IntentTypes.FORMAT_TEXT,
				{ syncId: 'b1', start: 4, end: 4, format: 'bold', on: true },
				ENVELOPE
			),
		/Empty range/
	);
} );

test( 'the removed text edits are no longer part of the vocabulary', () => {
	for ( const type of [ 'insert_text', 'delete_text', 'replace_text' ] ) {
		assert.throws(
			() =>
				createIntent(
					type,
					{ syncId: 'b1', offset: 0, text: 'x' },
					ENVELOPE
				),
			/Unknown intent type/
		);
	}
} );

test( 'edit_text takes only well-formed steps', () => {
	const make = ( ops ) =>
		createIntent( IntentTypes.EDIT_TEXT, { syncId: 'b1', ops }, ENVELOPE );
	// An insert, a delete, a rewrite, and several changes in one edit.
	for ( const ops of [
		[ { insert: 'a' } ],
		[ { retain: 3 }, { delete: 2 } ],
		[ { retain: 3 }, { insert: 'é你🎉' }, { delete: 2 } ],
		[ { insert: 'a' }, { delete: 1 }, { retain: 2 }, { delete: 1 } ],
	] ) {
		assert.deepEqual( make( ops ).payload.ops, ops );
	}
	for ( const ops of [
		// Not a list of steps at all.
		undefined,
		null,
		'insert',
		[],
		// A position or a length that is not a whole number above zero.
		[ { retain: -1 }, { insert: 'x' } ],
		[ { retain: 0 }, { insert: 'x' } ],
		[ { retain: 1.5 }, { insert: 'x' } ],
		[ { delete: 0 } ],
		// An empty insert, and an insert that is not text.
		[ { insert: '' } ],
		[ { insert: 5 } ],
		// Half an emoji.
		[ { insert: '\ud83c' } ],
		// Not the one form the library writes.
		[ { retain: 3 } ],
		[ { insert: 'a' }, { retain: 3 } ],
		[ { insert: 'a' }, { insert: 'b' } ],
		[ { delete: 1 }, { insert: 'a' } ],
		// A step with formatting, which this engine keeps elsewhere.
		[ { insert: 'a', attributes: { bold: true } } ],
	] ) {
		assert.throws(
			() => make( ops ),
			/Invalid payload field "ops"/,
			JSON.stringify( ops )
		);
	}
} );

test( 'nested block payloads are validated recursively', () => {
	assert.throws( () =>
		createIntent(
			IntentTypes.INSERT_BLOCK,
			{
				block: {
					syncId: 'b9',
					blockType: 'core/group',
					children: [ { blockType: 'core/paragraph' } ],
				},
				parentId: null,
				afterSiblingId: null,
			},
			ENVELOPE
		)
	);
} );

test( 'envelope requires authorTabId and baseSeq; txnId and intentId pass through', () => {
	assert.throws(
		() =>
			createIntent(
				IntentTypes.REMOVE_BLOCK,
				{ syncId: 'b1' },
				{ baseSeq: 0 }
			),
		/authorTabId/
	);
	assert.throws(
		() =>
			createIntent(
				IntentTypes.REMOVE_BLOCK,
				{ syncId: 'b1' },
				{ authorTabId: 'dana' }
			),
		/baseSeq/
	);
	const intent = createIntent(
		IntentTypes.REMOVE_BLOCK,
		{ syncId: 'b1' },
		{ authorTabId: 'dana', baseSeq: 7, txnId: 't1', intentId: 'i1' }
	);
	assert.equal( intent.txnId, 't1' );
	assert.equal( intent.intentId, 'i1' );
} );

test( 'intents are frozen; withPayload preserves envelope (attribution)', () => {
	const intent = createIntent(
		IntentTypes.EDIT_TEXT,
		{ syncId: 'b1', ops: textOps( 2, 0, 'hi' ) },
		{ authorTabId: 'dana', baseSeq: 3, intentId: 'i1' }
	);
	assert.throws( () => {
		intent.payload.ops = textOps( 99, 0, 'hi' );
	}, TypeError );
	const shifted = withPayload( intent, { ops: textOps( 9, 0, 'hi' ) } );
	assert.deepEqual( shifted.payload.ops, [
		{ retain: 9 },
		{ insert: 'hi' },
	] );
	assert.equal( shifted.payload.syncId, 'b1' );
	assert.equal( shifted.payload.field, 'content' );
	assert.equal( shifted.authorTabId, 'dana' );
	assert.equal( shifted.intentId, 'i1' );
	assert.deepEqual( intent.payload.ops, [ { retain: 2 }, { insert: 'hi' } ] );
} );
