/**
 * External dependencies
 */
import { describe, expect, it } from '@jest/globals';

/**
 * Internal dependencies
 */
import { createDocument } from '../../../src/engines/intent-log/document.js';
import { applyIntent } from '../../../src/engines/intent-log/reducer.js';
import { changeOps } from '../../../src/engines/intent-log/text-ops.js';
import type {
	EngineDocument,
	IntentEnvelope,
	TextOp,
} from '../../../src/engines/intent-log/engine-types';
import {
	caretInFrontOfDelete,
	createEditorBlockBuilder,
	moveSelection,
	moveSelectionByText,
} from '../../../src/editor/apply';
import { createBlockIdentityTable } from '../../../src/editor/identity';
import { deriveInverses } from '../../../src/engines/intent-log-undo';

/**
 * Applies one edit to a document.
 *
 * @param doc     The document.
 * @param type    The edit type.
 * @param payload The edit payload.
 * @return The next document.
 */
function edit(
	doc: EngineDocument,
	type: string,
	payload: Record< string, unknown >
): EngineDocument {
	return applyIntent( doc, {
		intentId: 'test',
		authorTabId: 'test',
		baseSeq: 0,
		txnId: null,
		type,
		payload,
	} ).doc;
}

const startingDocument = () =>
	createDocument( [
		{ syncId: 'p1', blockType: 'core/paragraph', text: 'One' },
		{
			syncId: 'g1',
			blockType: 'core/group',
			children: [
				{ syncId: 'p2', blockType: 'core/paragraph', text: 'Two' },
			],
		},
	] );

/**
 * A builder with predictable clientIds: c1, c2, and so on.
 *
 * @return The builder and its id table.
 */
function setup() {
	const ids = createBlockIdentityTable();
	let next = 0;
	const builder = createEditorBlockBuilder( {
		ids,
		richTextFields: ( name ) =>
			'core/paragraph' === name ? [ 'content' ] : [],
		mintClientId: () => `c${ ++next }`,
	} );

	return { ids, builder };
}

describe( 'building editor blocks from the document', () => {
	it( 'builds valid blocks that carry their lasting id', () => {
		const { builder } = setup();

		expect( builder.build( startingDocument() ) ).toEqual( [
			{
				clientId: 'c1',
				name: 'core/paragraph',
				isValid: true,
				attributes: { content: 'One', metadata: { syncId: 'p1' } },
				innerBlocks: [],
			},
			{
				clientId: 'c3',
				name: 'core/group',
				isValid: true,
				attributes: { metadata: { syncId: 'g1' } },
				innerBlocks: [
					{
						clientId: 'c2',
						name: 'core/paragraph',
						isValid: true,
						attributes: {
							content: 'Two',
							metadata: { syncId: 'p2' },
						},
						innerBlocks: [],
					},
				],
			},
		] );
	} );

	it( 'uses the clientId the editor already knows a block by', () => {
		const { ids, builder } = setup();

		ids.link( 'from-the-editor', 'p1' );

		const [ first ] = builder.build( startingDocument() );

		expect( first.clientId ).toBe( 'from-the-editor' );
	} );

	it( 'links a block the editor does not hold yet to its new clientId', () => {
		const { ids, builder } = setup();
		const [ first ] = builder.build( startingDocument() );

		expect( ids.getSyncId( first.clientId ) ).toBe( 'p1' );
	} );

	it( 'keeps the clientIds over many builds', () => {
		const { builder } = setup();
		const doc = startingDocument();
		const first = builder.build( doc );
		const second = builder.build(
			edit( doc, 'edit_text', {
				syncId: 'p1',
				field: 'content',
				ops: changeOps( 3, 0, '!' ),
			} )
		);

		expect( second.map( ( block ) => block.clientId ) ).toEqual(
			first.map( ( block ) => block.clientId )
		);
	} );

	it( 'forgets the ids of blocks that left the document, when asked', () => {
		const { ids, builder } = setup();

		builder.build( startingDocument() );
		expect( ids.size() ).toBe( 3 );

		// Someone else removed the group. The table keeps its ids until
		// the editor shows the new document.
		builder.build(
			createDocument( [
				{ syncId: 'p1', blockType: 'core/paragraph', text: 'One' },
			] )
		);
		expect( ids.size() ).toBe( 3 );

		builder.forgetBlocksThatLeft();
		expect( ids.size() ).toBe( 1 );
		expect( ids.getClientId( 'p1' ) ).toBe( 'c1' );
	} );

	it( 'hands over the same object for a block that did not change', () => {
		const { builder } = setup();
		const doc = startingDocument();
		const [ paragraphBefore, groupBefore ] = builder.build( doc );
		const [ paragraphAfter, groupAfter ] = builder.build(
			edit( doc, 'edit_text', {
				syncId: 'p1',
				field: 'content',
				ops: changeOps( 3, 0, '!' ),
			} )
		);

		expect( paragraphAfter ).not.toBe( paragraphBefore );
		expect( paragraphAfter.attributes.content ).toBe( 'One!' );
		expect( groupAfter ).toBe( groupBefore );
	} );

	it( 'shares the attributes of a block when only something inside it changed', () => {
		const { builder } = setup();
		const doc = startingDocument();
		const [ , groupBefore ] = builder.build( doc );
		const [ , groupAfter ] = builder.build(
			edit( doc, 'edit_text', {
				syncId: 'p2',
				field: 'content',
				ops: changeOps( 3, 0, '!' ),
			} )
		);

		expect( groupAfter ).not.toBe( groupBefore );
		expect( groupAfter.attributes ).toBe( groupBefore.attributes );
		expect( groupAfter.innerBlocks[ 0 ].attributes.content ).toBe( 'Two!' );
	} );

	it( 'leaves out the attributes the engine keeps for itself', () => {
		const { builder } = setup();
		const [ first ] = builder.build(
			edit( startingDocument(), 'set_attr', {
				syncId: 'p1',
				key: '_wrapper',
				value: { open: '<p>', close: '</p>' },
				seenVersion: 0,
			} )
		);

		expect( first.attributes ).toEqual( {
			content: 'One',
			metadata: { syncId: 'p1' },
		} );
	} );

	it( 'fills in the default values a block type needs', () => {
		const ids = createBlockIdentityTable();
		const builder = createEditorBlockBuilder( {
			ids,
			richTextFields: () => [ 'content' ],
			withAttributeDefaults: ( name, attributes ) => ( {
				dropCap: false,
				...attributes,
			} ),
		} );
		const [ first ] = builder.build( startingDocument() );

		expect( first.attributes.dropCap ).toBe( false );
	} );

	it( 'writes the markup of a raw markup block where the block keeps it', () => {
		const ids = createBlockIdentityTable();
		const builder = createEditorBlockBuilder( {
			ids,
			richTextFields: () => [],
			rawContent: {
				is: ( name ) => 'core/html' === name,
				serialize: () => '',
				hydrate: ( _name, html ) => ( { innerContent: [ html ] } ),
			},
		} );
		const [ html ] = builder.build(
			createDocument( [
				{ syncId: 'h1', blockType: 'core/html', text: 'plain words' },
			] )
		);

		expect( html.innerContent ).toEqual( [ 'plain words' ] );
	} );

	it( 'builds everything anew after a reset', () => {
		const { builder } = setup();
		const doc = startingDocument();
		const [ before ] = builder.build( doc );

		builder.reset();

		const [ after ] = builder.build( doc );

		expect( after ).not.toBe( before );
		expect( after ).toEqual( before );
	} );
} );

/**
 * A selection with both ends at one place in a block's content.
 *
 * @param offset   The place.
 * @param clientId The block.
 * @return The selection.
 */
function caret( offset: number, clientId = 'c-1' ) {
	const end = { clientId, attributeKey: 'content', offset };

	return { selectionStart: end, selectionEnd: end };
}

/**
 * A selected range in one block's content.
 *
 * @param from Where it starts.
 * @param to   Where it ends.
 * @return The selection.
 */
function range( from: number, to: number ) {
	return {
		selectionStart: {
			clientId: 'c-1',
			attributeKey: 'content',
			offset: from,
		},
		selectionEnd: { clientId: 'c-1', attributeKey: 'content', offset: to },
	};
}

describe( 'moving the selection through the rows the editor is about to show', () => {
	const ids = createBlockIdentityTable();

	ids.link( 'c-1', 'p1' );
	ids.link( 'c-2', 'p2' );

	let nextRow = 0;

	/**
	 * A row by someone else.
	 *
	 * @param type    The edit type.
	 * @param payload The edit payload.
	 * @return The row.
	 */
	const row = (
		type: string,
		payload: Record< string, unknown >
	): IntentEnvelope => ( {
		intentId: `row-${ ++nextRow }`,
		authorTabId: 'u2c22',
		baseSeq: 0,
		txnId: null,
		type,
		payload,
	} );

	/**
	 * A text edit by someone else.
	 *
	 * @param ops    The steps.
	 * @param syncId The block.
	 * @param field  The field.
	 * @return The row.
	 */
	const textRow = (
		ops: TextOp[],
		syncId = 'p1',
		field = 'content'
	): IntentEnvelope => row( 'edit_text', { syncId, field, ops } );

	const offsetAfter = ( offset: number, rows: IntentEnvelope[] ) =>
		moveSelection( caret( offset ), rows, ids )?.selectionStart?.offset;

	// "The quick fox": someone adds "brown " before "fox".
	const addBrown = textRow( [ { retain: 10 }, { insert: 'brown ' } ] );

	it( 'pushes the caret forward when text is added before it', () => {
		expect( offsetAfter( 13, [ addBrown ] ) ).toBe( 19 );
	} );

	it( 'leaves the caret alone when text is added after it', () => {
		const selection = caret( 4 );

		expect( moveSelection( selection, [ addBrown ], ids ) ).toBe(
			selection
		);
	} );

	it( 'keeps a still caret in front of text added right at it', () => {
		expect( offsetAfter( 10, [ addBrown ] ) ).toBe( 10 );
	} );

	it( 'pulls the caret back when text before it is removed', () => {
		// "Hello world": someone removes "Hello ".
		expect( offsetAfter( 8, [ textRow( [ { delete: 6 } ] ) ] ) ).toBe( 2 );
	} );

	it( 'puts a caret that was inside removed text where that text began', () => {
		// "Hello world": someone removes "o wo".
		expect(
			offsetAfter( 6, [ textRow( [ { retain: 4 }, { delete: 4 } ] ) ] )
		).toBe( 4 );
	} );

	it( 'puts a caret that was inside rewritten text behind the text that replaced it', () => {
		// "The quick fox": someone selects "quick" and types "fast".
		const rewrite = textRow( [
			{ retain: 4 },
			{ insert: 'fast' },
			{ delete: 5 },
		] );

		expect( offsetAfter( 6, [ rewrite ] ) ).toBe( 8 );
		// A caret right in front of the rewritten text stays there.
		expect( offsetAfter( 4, [ rewrite ] ) ).toBe( 4 );
		// A caret behind it keeps its place among the letters after it.
		expect( offsetAfter( 10, [ rewrite ] ) ).toBe( 9 );
	} );

	it( 'does not grow a selected range around text added at its start', () => {
		// "The quick fox" with "quick" selected. Someone types at 4.
		const moved = moveSelection(
			range( 4, 9 ),
			[ textRow( [ { retain: 4 }, { insert: 'very ' } ] ) ],
			ids
		);

		expect( moved?.selectionStart?.offset ).toBe( 9 );
		expect( moved?.selectionEnd?.offset ).toBe( 14 );
	} );

	it( 'does not grow a selected range around text added at its end', () => {
		// "The quick fox" with "quick" selected. Someone types at 9.
		const selection = range( 4, 9 );
		const moved = moveSelection(
			selection,
			[ textRow( [ { retain: 9 }, { insert: 'est' } ] ) ],
			ids
		);

		expect( moved?.selectionStart?.offset ).toBe( 4 );
		expect( moved?.selectionEnd?.offset ).toBe( 9 );
	} );

	it( 'moves both ends of a selected range past text added before it', () => {
		const moved = moveSelection( range( 4, 9 ), [ addBrown ], ids );

		expect( moved?.selectionStart?.offset ).toBe( 4 );
		expect( moved?.selectionEnd?.offset ).toBe( 9 );

		const movedBoth = moveSelection( range( 11, 13 ), [ addBrown ], ids );

		expect( movedBoth?.selectionStart?.offset ).toBe( 17 );
		expect( movedBoth?.selectionEnd?.offset ).toBe( 19 );
	} );

	it( 'follows two rows in one field, the second counted on the text after the first', () => {
		// "The quick fox" becomes "The quick brown fox", then "A quick
		// brown fox". A caret before "fox" goes from 10 to 16 to 14.
		const rows = [
			textRow( [ { retain: 10 }, { insert: 'brown ' } ] ),
			textRow( [ { insert: 'A' }, { delete: 3 } ] ),
		];

		expect( offsetAfter( 13, rows ) ).toBe( 17 );
		expect( offsetAfter( 11, rows ) ).toBe( 15 );
	} );

	it( 'takes no notice of a row in another block or another field', () => {
		const selection = caret( 13 );

		expect(
			moveSelection(
				selection,
				[
					textRow( [ { insert: 'Oh, ' } ], 'p2' ),
					textRow( [ { insert: 'Oh, ' } ], 'p1', 'citation' ),
				],
				ids
			)
		).toBe( selection );
	} );

	it( 'moves a caret behind the cut of a split to the new block', () => {
		const split = row( 'split_block', {
			syncId: 'p1',
			field: 'content',
			offset: 4,
			newSyncId: 'p2',
		} );
		const moved = moveSelection( caret( 10 ), [ split ], ids );

		expect( moved?.selectionStart ).toEqual( {
			clientId: 'c-2',
			attributeKey: 'content',
			offset: 6,
		} );
		expect( moved?.selectionEnd ).toEqual( moved?.selectionStart );
	} );

	it( 'leaves a caret at or before the cut of a split in the first block', () => {
		const split = row( 'split_block', {
			syncId: 'p1',
			field: 'content',
			offset: 4,
			newSyncId: 'p2',
		} );
		const atCut = caret( 4 );
		const beforeCut = caret( 2 );

		expect( moveSelection( atCut, [ split ], ids ) ).toBe( atCut );
		expect( moveSelection( beforeCut, [ split ], ids ) ).toBe( beforeCut );
	} );

	it( 'leaves the caret alone when the editor does not know the new block of a split', () => {
		const split = row( 'split_block', {
			syncId: 'p1',
			field: 'content',
			offset: 4,
			newSyncId: 'p-unknown',
		} );
		const selection = caret( 10 );

		expect( moveSelection( selection, [ split ], ids ) ).toBe( selection );
	} );

	it( 'moves a caret in a merged block to the block that took its text', () => {
		const merge = row( 'merge_blocks', {
			survivorId: 'p1',
			absorbedId: 'p2',
			field: 'content',
			joinOffset: 13,
		} );
		const moved = moveSelection( caret( 3, 'c-2' ), [ merge ], ids );

		expect( moved?.selectionStart ).toEqual( {
			clientId: 'c-1',
			attributeKey: 'content',
			offset: 16,
		} );
	} );

	it( 'follows a split and then an edit of the new block', () => {
		const rows = [
			row( 'split_block', {
				syncId: 'p1',
				field: 'content',
				offset: 4,
				newSyncId: 'p2',
			} ),
			textRow( [ { insert: 'very ' } ], 'p2' ),
		];
		const moved = moveSelection( caret( 10 ), rows, ids );

		expect( moved?.selectionStart ).toEqual( {
			clientId: 'c-2',
			attributeKey: 'content',
			offset: 11,
		} );
	} );

	it( 'follows the part of a divided edit that touches the caret’s text', () => {
		// One edit that a split divided: a part for each block.
		const divided: IntentEnvelope = {
			...textRow( [ { retain: 2 }, { delete: 4 } ] ),
			payloadParts: [
				{
					syncId: 'p1',
					field: 'content',
					ops: [ { retain: 2 }, { delete: 2 } ],
				},
				{ syncId: 'p2', field: 'content', ops: [ { delete: 2 } ] },
			],
		};

		expect( offsetAfter( 4, [ divided ] ) ).toBe( 2 );
		expect(
			moveSelection( caret( 5, 'c-2' ), [ divided ], ids )?.selectionStart
				?.offset
		).toBe( 3 );
	} );

	it( 'keeps the caret inside the text when the whole text is replaced', () => {
		const replaced = row( 'set_text', {
			syncId: 'p1',
			field: 'content',
			newText: 'Short',
		} );

		expect( offsetAfter( 12, [ replaced ] ) ).toBe( 5 );
		expect( offsetAfter( 3, [ replaced ] ) ).toBe( 3 );
	} );

	it( 'returns the same selection when there are no rows', () => {
		const selection = caret( 5 );

		expect( moveSelection( selection, [], ids ) ).toBe( selection );
	} );

	it( 'leaves a selection it cannot place as it is', () => {
		const blockOnly = {
			selectionStart: { clientId: 'c-1' },
			selectionEnd: { clientId: 'c-1' },
		};
		const unknownBlock = {
			selectionStart: {
				clientId: 'c-unknown',
				attributeKey: 'content',
				offset: 3,
			},
			selectionEnd: {},
		};
		const rows = [ textRow( [ { insert: 'Oh, ' } ] ) ];

		expect( moveSelection( blockOnly, rows, ids ) ).toBe( blockOnly );
		expect( moveSelection( unknownBlock, rows, ids ) ).toBe( unknownBlock );
		expect( moveSelection( undefined, rows, ids ) ).toBeUndefined();
	} );
} );

describe( 'moving the selection by comparing two texts, after a reset', () => {
	const ids = createBlockIdentityTable();

	ids.link( 'c-1', 'p1' );

	const before = createDocument( [
		{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello world' },
	] );
	/**
	 * The document after one change to the paragraph.
	 *
	 * @param start    Where the change is.
	 * @param removed  How much text it removes.
	 * @param inserted The text it adds.
	 * @return The document.
	 */
	const changed = ( start: number, removed: number, inserted: string ) =>
		edit( before, 'edit_text', {
			syncId: 'p1',
			field: 'content',
			ops: changeOps( start, removed, inserted ),
		} );
	const offsetAfter = ( offset: number, after: EngineDocument ) =>
		moveSelectionByText( caret( offset ), before, after, ids )
			?.selectionStart?.offset;

	it( 'pushes the caret forward when text is added before it', () => {
		expect( offsetAfter( 5, changed( 0, 0, 'Oh, ' ) ) ).toBe( 9 );
	} );

	it( 'leaves the caret alone when text is added after it', () => {
		expect( offsetAfter( 5, changed( 11, 0, '!' ) ) ).toBe( 5 );
	} );

	it( 'keeps the caret in front of text added right at it', () => {
		expect( offsetAfter( 5, changed( 5, 0, ',' ) ) ).toBe( 5 );
	} );

	it( 'pulls the caret back when text before it is removed', () => {
		expect( offsetAfter( 8, changed( 0, 6, '' ) ) ).toBe( 2 );
	} );

	it( 'puts a caret that was inside removed text where that text was', () => {
		expect( offsetAfter( 6, changed( 4, 4, '' ) ) ).toBe( 4 );
	} );

	it( 'moves both ends of a selected range', () => {
		const moved = moveSelectionByText(
			range( 0, 5 ),
			before,
			changed( 0, 0, 'Oh, ' ),
			ids
		);

		expect( moved?.selectionStart?.offset ).toBe( 0 );
		expect( moved?.selectionEnd?.offset ).toBe( 9 );
	} );

	it( 'returns the same selection when nothing near it changed', () => {
		const selection = caret( 5 );

		expect( moveSelectionByText( selection, before, before, ids ) ).toBe(
			selection
		);
	} );

	it( 'leaves a selection it cannot place as it is', () => {
		const blockOnly = {
			selectionStart: { clientId: 'c-1' },
			selectionEnd: { clientId: 'c-1' },
		};
		const unknownBlock = {
			selectionStart: {
				clientId: 'c-unknown',
				attributeKey: 'content',
				offset: 3,
			},
			selectionEnd: {},
		};

		expect( moveSelectionByText( blockOnly, before, before, ids ) ).toBe(
			blockOnly
		);
		expect( moveSelectionByText( unknownBlock, before, before, ids ) ).toBe(
			unknownBlock
		);
		expect(
			moveSelectionByText( undefined, before, before, ids )
		).toBeUndefined();
	} );
} );

describe( 'moving the selection through the person’s own undo and redo', () => {
	const ids = createBlockIdentityTable();

	ids.link( 'c-1', 'p1' );
	ids.link( 'c-2', 'p2' );

	const shown = createDocument( [
		{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello world' },
		{ syncId: 'p2', blockType: 'core/paragraph', text: '' },
	] );

	const row = (
		intentId: string,
		type: string,
		payload: Record< string, unknown >
	): IntentEnvelope => ( {
		intentId,
		authorTabId: 'u1c11',
		baseSeq: 0,
		txnId: null,
		type,
		payload,
	} );

	const own = (
		document: EngineDocument,
		caretInFront: ( candidate: IntentEnvelope ) => boolean = () => false
	) => ( {
		isUndoRow: ( candidate: IntentEnvelope ) =>
			candidate.intentId.startsWith( 'undo' ),
		caretInFront,
		shown: document,
	} );

	const putBack = ( intentId: string ) =>
		row( intentId, 'edit_text', {
			syncId: 'p1',
			field: 'content',
			ops: [ { retain: 11 }, { insert: ' ab' } ],
		} );

	it( 'puts the caret behind text a redo puts back right at it', () => {
		const moved = moveSelection(
			caret( 11 ),
			[ putBack( 'undo-1' ) ],
			ids,
			own( shown )
		);

		expect( moved?.selectionStart?.offset ).toBe( 14 );
		expect( moved?.selectionEnd?.offset ).toBe( 14 );
	} );

	it( 'brings the caret from elsewhere to the text a redo puts back', () => {
		const fromSameBlock = moveSelection(
			caret( 2 ),
			[ putBack( 'undo-1' ) ],
			ids,
			own( shown )
		);
		const fromOtherBlock = moveSelection(
			caret( 0, 'c-2' ),
			[ putBack( 'undo-1' ) ],
			ids,
			own( shown )
		);
		const end = { clientId: 'c-1', attributeKey: 'content', offset: 14 };

		expect( fromSameBlock?.selectionStart ).toEqual( end );
		expect( fromOtherBlock ).toEqual( {
			selectionStart: end,
			selectionEnd: end,
		} );
	} );

	it( 'brings the caret to where an undo takes text out', () => {
		const takeOut = row( 'undo-1', 'edit_text', {
			syncId: 'p1',
			field: 'content',
			ops: [ { retain: 5 }, { delete: 6 } ],
		} );
		const moved = moveSelection(
			caret( 0, 'c-2' ),
			[ takeOut ],
			ids,
			own( shown )
		);

		expect( moved?.selectionStart ).toEqual( {
			clientId: 'c-1',
			attributeKey: 'content',
			offset: 5,
		} );
	} );

	it( 'leaves the caret where it is when an undo changes formats only', () => {
		const selection = caret( 2 );
		const unbold = row( 'undo-1', 'edit_text', {
			syncId: 'p1',
			field: 'content',
			ops: [ { retain: 5, attributes: { strong: null } } ],
		} );

		expect(
			moveSelection( selection, [ unbold ], ids, own( shown ) )
		).toBe( selection );
	} );

	it( 'still keeps the caret in front of text someone else adds right at it', () => {
		const moved = moveSelection(
			caret( 11 ),
			[ putBack( 'peer-1' ) ],
			ids,
			own( shown )
		);

		expect( moved?.selectionStart?.offset ).toBe( 11 );
	} );

	it( 'puts the caret at the end of the block before when an undo removes its block', () => {
		const moved = moveSelection(
			caret( 0, 'c-2' ),
			[ row( 'undo-1', 'remove_block', { syncId: 'p2' } ) ],
			ids,
			own( shown )
		);
		const end = { clientId: 'c-1', attributeKey: 'content', offset: 11 };

		expect( moved ).toEqual( { selectionStart: end, selectionEnd: end } );
	} );

	it( 'puts the caret at the start of the block after when an undo removes the first block', () => {
		const moved = moveSelection(
			caret( 5 ),
			[ row( 'undo-1', 'remove_block', { syncId: 'p1' } ) ],
			ids,
			own( shown )
		);
		const end = { clientId: 'c-2', attributeKey: 'content', offset: 0 };

		expect( moved ).toEqual( { selectionStart: end, selectionEnd: end } );
	} );

	it( 'puts the caret at the start of the new block when a redo splits its block again', () => {
		const joined = createDocument( [
			{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello world' },
		] );
		const split = ( intentId: string ) =>
			row( intentId, 'split_block', {
				syncId: 'p1',
				field: 'content',
				offset: 5,
				newSyncId: 'p2',
			} );
		const start = { clientId: 'c-2', attributeKey: 'content', offset: 0 };
		const atCut = caret( 5 );

		expect(
			moveSelection( atCut, [ split( 'undo-1' ) ], ids, own( joined ) )
		).toEqual( { selectionStart: start, selectionEnd: start } );
		expect(
			moveSelection( atCut, [ split( 'peer-1' ) ], ids, own( joined ) )
		).toBe( atCut );
	} );

	const flagsUndos = ( candidate: IntentEnvelope ) =>
		candidate.intentId.startsWith( 'undo' );

	it( 'puts the caret in front of the text an undone forward Delete brings back', () => {
		const deleted = createDocument( [
			{ syncId: 'p1', blockType: 'core/paragraph', text: 'Helloworld' },
		] );
		const restore = row( 'undo-1', 'edit_text', {
			syncId: 'p1',
			field: 'content',
			ops: [ { retain: 5 }, { insert: ' ' } ],
		} );

		// The caret sat in front of the deleted space, so its undo keeps it
		// there, at offset 5, not behind the restored space at offset 6.
		expect(
			moveSelection(
				caret( 5 ),
				[ restore ],
				ids,
				own( deleted, flagsUndos )
			)?.selectionStart?.offset
		).toBe( 5 );

		// Without the flag (a Backspace) the caret stays behind the space.
		expect(
			moveSelection( caret( 5 ), [ restore ], ids, own( deleted ) )
				?.selectionStart?.offset
		).toBe( 6 );
	} );

	it( 'puts the caret at the end of the first block when an undone Delete join re-splits it', () => {
		const joined = createDocument( [
			{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello world' },
		] );
		const split = ( intentId: string ) =>
			row( intentId, 'split_block', {
				syncId: 'p1',
				field: 'content',
				offset: 5,
				newSyncId: 'p2',
			} );

		// The Delete joined the next paragraph at offset 5, so its undo puts
		// the caret at the end of the first block, not the start of the new
		// one.
		const endOfFirst = {
			clientId: 'c-1',
			attributeKey: 'content',
			offset: 5,
		};

		expect(
			moveSelection(
				caret( 5 ),
				[ split( 'undo-1' ) ],
				ids,
				own( joined, flagsUndos )
			)
		).toEqual( { selectionStart: endOfFirst, selectionEnd: endOfFirst } );
	} );

	it( 'leaves the caret alone when someone else removes its block', () => {
		const selection = caret( 0, 'c-2' );

		expect(
			moveSelection(
				selection,
				[ row( 'peer-1', 'remove_block', { syncId: 'p2' } ) ],
				ids,
				own( shown )
			)
		).toBe( selection );
	} );

	it( 'puts the caret into a block a redo brings back', () => {
		const withoutSecond = edit( shown, 'remove_block', { syncId: 'p2' } );
		const [ bringBack ] = deriveInverses(
			row( 'removal', 'remove_block', { syncId: 'p2' } ),
			shown,
			withoutSecond
		);
		const moved = moveSelection(
			caret( 11 ),
			[ row( 'undo-2', bringBack.type, bringBack.payload ) ],
			ids,
			own( withoutSecond )
		);
		const end = { clientId: 'c-2', attributeKey: 'content', offset: 0 };

		expect( moved ).toEqual( { selectionStart: end, selectionEnd: end } );
	} );

	it( 'uses an editable descendant of a neighboring or restored group', () => {
		ids.link( 'c-group', 'g1' );
		ids.link( 'c-child', 'p3' );
		const document = createDocument( [
			{
				syncId: 'g1',
				blockType: 'core/group',
				children: [
					{
						syncId: 'p3',
						blockType: 'core/paragraph',
						text: 'Child',
					},
				],
			},
			{ syncId: 'p2', blockType: 'core/paragraph', text: '' },
		] );
		const resolver = ( name: string ) =>
			'core/paragraph' === name ? [ 'content' ] : [];
		const moved = moveSelection(
			caret( 0, 'c-2' ),
			[ row( 'undo-1', 'remove_block', { syncId: 'p2' } ) ],
			ids,
			{ ...own( document ), richTextFields: resolver }
		);
		expect( moved?.selectionStart ).toEqual( {
			clientId: 'c-child',
			attributeKey: 'content',
			offset: 5,
		} );

		const withoutGroup = edit( document, 'remove_block', { syncId: 'g1' } );
		const [ insert ] = deriveInverses(
			row( 'removal', 'remove_block', { syncId: 'g1' } ),
			document,
			withoutGroup
		);
		const restored = moveSelection(
			caret( 0, 'c-2' ),
			[ row( 'undo-2', insert.type, insert.payload ) ],
			ids,
			{ ...own( withoutGroup ), richTextFields: resolver }
		);
		expect( restored?.selectionStart ).toEqual( {
			clientId: 'c-child',
			attributeKey: 'content',
			offset: 5,
		} );
	} );

	it( 'does not rebuild the document for rows that hold no undo or redo', () => {
		const unreadable = null as unknown as EngineDocument;

		expect(
			moveSelection( caret( 11 ), [ putBack( 'peer-1' ) ], ids, {
				isUndoRow: () => false,
				caretInFront: () => false,
				shown: unreadable,
			} )?.selectionStart?.offset
		).toBe( 11 );
	} );

	it( 'follows an undo and a redo that are shown together', () => {
		const withoutSecond = edit( shown, 'remove_block', { syncId: 'p2' } );
		const [ bringBack ] = deriveInverses(
			row( 'removal', 'remove_block', { syncId: 'p2' } ),
			shown,
			withoutSecond
		);
		const moved = moveSelection(
			caret( 0, 'c-2' ),
			[
				row( 'undo-1', 'remove_block', { syncId: 'p2' } ),
				row( 'undo-2', bringBack.type, bringBack.payload ),
			],
			ids,
			own( shown )
		);

		expect( moved?.selectionStart ).toEqual( {
			clientId: 'c-2',
			attributeKey: 'content',
			offset: 0,
		} );
	} );
} );

describe( 'moving the selection by comparing two texts, when its block is gone', () => {
	const ids = createBlockIdentityTable();

	ids.link( 'c-1', 'p1' );
	ids.link( 'c-2', 'p2' );
	ids.link( 'c-3', 'p3' );

	const before = createDocument( [
		{ syncId: 'p1', blockType: 'core/paragraph', text: 'One' },
		{ syncId: 'p2', blockType: 'core/paragraph', text: 'Two' },
		{ syncId: 'p3', blockType: 'core/paragraph', text: 'Three' },
	] );
	const without = ( ...syncIds: string[] ) =>
		syncIds.reduce(
			( doc, syncId ) => edit( doc, 'remove_block', { syncId } ),
			before
		);

	it( 'puts the caret at the end of the block before', () => {
		const end = { clientId: 'c-1', attributeKey: 'content', offset: 3 };

		expect(
			moveSelectionByText(
				caret( 1, 'c-2' ),
				before,
				without( 'p2' ),
				ids
			)
		).toEqual( { selectionStart: end, selectionEnd: end } );
	} );

	it( 'puts the caret at the start of the block after when there is none before', () => {
		const end = { clientId: 'c-2', attributeKey: 'content', offset: 0 };

		expect(
			moveSelectionByText( caret( 1 ), before, without( 'p1' ), ids )
		).toEqual( { selectionStart: end, selectionEnd: end } );
	} );

	it( 'leaves the caret alone when the blocks beside it are gone too', () => {
		const selection = caret( 1, 'c-2' );

		expect(
			moveSelectionByText(
				selection,
				before,
				without( 'p1', 'p2', 'p3' ),
				ids
			)
		).toBe( selection );
	} );

	it( 'skips removed siblings to find a surviving block', () => {
		const moved = moveSelectionByText(
			caret( 2, 'c-3' ),
			before,
			without( 'p2', 'p3' ),
			ids
		);
		expect( moved?.selectionStart ).toEqual( {
			clientId: 'c-1',
			attributeKey: 'content',
			offset: 3,
		} );
	} );
} );

describe( 'telling a forward Delete from a Backspace at record time', () => {
	const ids = createBlockIdentityTable();

	ids.link( 'c-1', 'p1' );

	const caretAt = ( offset: number ) => ( {
		selectionStart: { clientId: 'c-1', attributeKey: 'content', offset },
		selectionEnd: { clientId: 'c-1', attributeKey: 'content', offset },
	} );

	const deleteRow = ( ops: TextOp[] ): IntentEnvelope => ( {
		intentId: 'd1',
		authorTabId: 'u1',
		baseSeq: 0,
		txnId: null,
		type: 'edit_text',
		payload: { syncId: 'p1', field: 'content', ops },
	} );

	// Removing the space at offset 5 of 'Hello world'.
	const removeSpace = deleteRow( [ { retain: 5 }, { delete: 1 } ] );

	it( 'is true when the caret sat at the start of the deletion', () => {
		expect(
			caretInFrontOfDelete( caretAt( 5 ), ids, [ removeSpace ] )
		).toBe( true );
	} );

	it( 'is false when the caret sat at the end of the deletion', () => {
		expect(
			caretInFrontOfDelete( caretAt( 6 ), ids, [ removeSpace ] )
		).toBe( false );
	} );

	it( 'is true for a forward Delete that joined the next block at the caret', () => {
		const merge: IntentEnvelope = {
			intentId: 'm1',
			authorTabId: 'u1',
			baseSeq: 0,
			txnId: null,
			type: 'merge_blocks',
			payload: {
				survivorId: 'p1',
				absorbedId: 'p2',
				field: 'content',
				joinOffset: 5,
			},
		};

		// The caret sat at the join, the end of the surviving block.
		expect( caretInFrontOfDelete( caretAt( 5 ), ids, [ merge ] ) ).toBe(
			true
		);
		// Anywhere else is a Backspace join, left as before.
		expect( caretInFrontOfDelete( caretAt( 4 ), ids, [ merge ] ) ).toBe(
			false
		);
	} );

	it( 'is false for a range, a non-deletion, or no selection', () => {
		const rangeSelection = {
			selectionStart: {
				clientId: 'c-1',
				attributeKey: 'content',
				offset: 5,
			},
			selectionEnd: {
				clientId: 'c-1',
				attributeKey: 'content',
				offset: 6,
			},
		};
		const insertRow = deleteRow( [ { retain: 5 }, { insert: 'x' } ] );

		expect(
			caretInFrontOfDelete( rangeSelection, ids, [ removeSpace ] )
		).toBe( false );
		expect( caretInFrontOfDelete( caretAt( 5 ), ids, [ insertRow ] ) ).toBe(
			false
		);
		expect( caretInFrontOfDelete( undefined, ids, [ removeSpace ] ) ).toBe(
			false
		);
	} );
} );
