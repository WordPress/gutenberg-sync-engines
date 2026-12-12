/**
 * Internal dependencies
 */
import {
	getBlock,
	locateBlock,
	subtreeContains,
} from '../engines/intent-log/document.js';
import { applyIntent } from '../engines/intent-log/reducer.js';
import {
	isValid as isValidOps,
	movePosition,
} from '../engines/intent-log/text-ops.js';
import { payloadPartIntents } from '../engines/intent-log/text-slices.js';
import type {
	EngineBlock,
	EngineDocument,
	IntentEnvelope,
	TextOp,
} from '../engines/intent-log/engine-types';
import {
	engineBlockToBlock,
	type RawContentAdapter,
	type RichTextFieldsResolver,
} from '../engines/intent-log-bridge';
import type {
	EditorBlock,
	EditorSelection,
	SelectionEnd,
} from './gutenberg-contract';
import type { BlockIdentityTable } from './identity';
import { findTextChange } from './text-change';

/*
 * Apply: the engine's document in, editor blocks out.
 *
 * The engine's document is the truth. When it changes for a reason the
 * editor does not know about (someone else's edit, a correction to a local
 * edit), the editor is brought to it by handing core-data a new block
 * list. This module builds that list, and moves the person's caret along
 * with the text around it.
 *
 * Two things keep the editor calm when a list arrives:
 *
 * - Every block keeps the clientId the editor already knows it by, from
 *   the id table. A block the person is typing in stays mounted.
 * - A block that did not change is handed over as the very same object as
 *   last time, so the editor can see at a glance that it has nothing to
 *   do for it.
 */

/**
 * What building editor blocks needs.
 */
export interface EditorBlockBuilderOptions {
	/**
	 * The id table. A document block the editor does not hold yet gets a
	 * new clientId, and the link is added.
	 */
	ids: BlockIdentityTable;

	/** The text attributes of a block type. */
	richTextFields: RichTextFieldsResolver;

	/** How blocks whose content is raw markup are written. */
	rawContent?: RawContentAdapter;

	/**
	 * Adds a block type's default values to attributes that leave them
	 * out. Some blocks cannot be saved without them.
	 */
	withAttributeDefaults?: (
		blockName: string,
		attributes: Record< string, unknown >
	) => Record< string, unknown >;

	/** Makes a new clientId. Tests pass a predictable one. */
	mintClientId?: () => string;
}

/**
 * Builds the editor's block list from the engine's document.
 */
export interface EditorBlockBuilder {
	/**
	 * The editor blocks for a document. Blocks that did not change since
	 * the last call are the same objects as last time.
	 */
	build: ( doc: EngineDocument ) => EditorBlock[];

	/**
	 * Forgets the ids of blocks that the document of the last `build`
	 * call does not hold. Call it once the editor shows that document:
	 * from then on the editor cannot name such a block.
	 */
	forgetBlocksThatLeft: () => void;

	/** Forgets the blocks of earlier calls. */
	reset: () => void;
}

/** A block as it was built last time. */
interface BuiltBlock {
	/** The document block's own content, as text, without its children. */
	signature: string;
	block: EditorBlock;
}

/**
 * Creates a builder of editor blocks.
 *
 * @param options The id table and the block type helpers.
 * @return The builder.
 */
export function createEditorBlockBuilder(
	options: EditorBlockBuilderOptions
): EditorBlockBuilder {
	const { ids, richTextFields, rawContent } = options;
	const mintClientId =
		options.mintClientId ?? ( () => globalThis.crypto.randomUUID() );
	let built = new Map< string, BuiltBlock >();

	const buildBlock = (
		block: EngineBlock,
		next: Map< string, BuiltBlock >
	): EditorBlock => {
		const innerBlocks = block.children.map( ( child ) =>
			buildBlock( child, next )
		);
		let clientId = ids.getClientId( block.syncId );

		if ( undefined === clientId ) {
			clientId = mintClientId();
			ids.link( clientId, block.syncId );
		}

		// Everything about the block but its children. Two blocks with
		// the same text here give the same editor block.
		const signature = JSON.stringify( [
			clientId,
			block.blockType,
			block.attrs,
			block.fields,
		] );
		const previous = built.get( block.syncId );

		if ( previous && previous.signature === signature ) {
			const sameChildren =
				previous.block.innerBlocks.length === innerBlocks.length &&
				previous.block.innerBlocks.every(
					( child, index ) => child === innerBlocks[ index ]
				);
			// Unchanged: the same object. Only the children changed: a new
			// object that shares the attributes, so the block itself has
			// nothing to render again.
			const editorBlock = sameChildren
				? previous.block
				: { ...previous.block, innerBlocks };

			next.set( block.syncId, { signature, block: editorBlock } );

			return editorBlock;
		}

		const bridge = engineBlockToBlock(
			{ ...block, children: [] },
			richTextFields,
			rawContent
		);
		let attributes = bridge.attributes;

		if ( options.withAttributeDefaults ) {
			attributes = options.withAttributeDefaults(
				bridge.name,
				attributes
			);
		}

		const editorBlock: EditorBlock = {
			clientId,
			name: bridge.name,
			// A block built from the document is valid by definition. The
			// editor would otherwise show its "invalid content" notice.
			isValid: true,
			attributes,
			innerBlocks,
		};

		if ( bridge.innerContent ) {
			editorBlock.innerContent = bridge.innerContent;
		}

		next.set( block.syncId, { signature, block: editorBlock } );

		return editorBlock;
	};

	return {
		build: ( doc ) => {
			const next = new Map< string, BuiltBlock >();
			const blocks = doc.root.map( ( block ) =>
				buildBlock( block, next )
			);

			// Blocks that left the document are dropped with the old map.
			built = next;

			return blocks;
		},

		forgetBlocksThatLeft: () => {
			ids.keepOnly( new Set( built.keys() ) );
		},

		reset: () => {
			built = new Map();
		},
	};
}

/**
 * A place in a text: a block, one of its fields, and a position in it.
 */
interface TextPlace {
	syncId: string;
	field: string;
	offset: number;
}

export interface OwnUndoRows {
	isUndoRow: ( row: IntentEnvelope ) => boolean;
	/**
	 * Whether a reverse edit's caret belongs in front of the text it
	 * restores (the undo of a forward Delete).
	 */
	caretInFront: ( row: IntentEnvelope ) => boolean;
	shown: EngineDocument;
	richTextFields?: RichTextFieldsResolver;
}

interface UndoStep {
	before: EngineDocument;
	after: EngineDocument;
	/** Whether the caret belongs in front of the text this row restores. */
	caretInFront: boolean;
}

function placeBeside(
	doc: EngineDocument,
	removedId: string,
	field: string,
	after: EngineDocument,
	richTextFields?: RichTextFieldsResolver
): TextPlace | null {
	const location = locateBlock( doc, removedId );

	if ( ! location ) {
		return null;
	}

	for ( const [ siblings, atEnd ] of [
		[ location.siblings.slice( 0, location.index ).reverse(), true ],
		[ location.siblings.slice( location.index + 1 ), false ],
	] as Array< [ EngineBlock[], boolean ] > ) {
		for ( const sibling of siblings ) {
			const surviving = getBlock( after, sibling.syncId );
			const place =
				surviving &&
				editablePlace( surviving, field, atEnd, richTextFields );

			if ( place ) {
				return place;
			}
		}
	}

	return null;
}

function editablePlace(
	block: EngineBlock,
	preferredField: string,
	atEnd: boolean,
	richTextFields?: RichTextFieldsResolver
): TextPlace | null {
	const children = atEnd ? [ ...block.children ].reverse() : block.children;
	const fields =
		richTextFields?.( block.blockType ) ?? Object.keys( block.fields );
	const field = fields.includes( preferredField )
		? preferredField
		: fields[ 0 ];

	if ( ! atEnd && field && block.fields[ field ] ) {
		return { syncId: block.syncId, field, offset: 0 };
	}

	for ( const child of children ) {
		const place = editablePlace(
			child,
			preferredField,
			atEnd,
			richTextFields
		);

		if ( place ) {
			return place;
		}
	}

	if ( field && block.fields[ field ] ) {
		return {
			syncId: block.syncId,
			field,
			offset: atEnd ? block.fields[ field ].text.length : 0,
		};
	}

	return null;
}

function movePlaceWithBlock(
	place: TextPlace,
	row: IntentEnvelope,
	step: UndoStep,
	richTextFields?: RichTextFieldsResolver
): TextPlace | null {
	const payload: Record< string, unknown > = row.payload;

	if ( 'remove_block' === row.type && 'string' === typeof payload.syncId ) {
		const removed = getBlock( step.before, payload.syncId );

		if ( ! removed || ! subtreeContains( removed, place.syncId ) ) {
			return null;
		}

		return placeBeside(
			step.before,
			payload.syncId,
			place.field,
			step.after,
			richTextFields
		);
	}

	if ( 'insert_block' === row.type ) {
		const spec = payload.block as { syncId?: unknown } | undefined;
		const inserted =
			'string' === typeof spec?.syncId
				? getBlock( step.after, spec.syncId )
				: null;

		if ( ! inserted ) {
			return null;
		}

		return editablePlace( inserted, place.field, true, richTextFields );
	}

	if (
		'split_block' === row.type &&
		'string' === typeof payload.newSyncId &&
		'string' === typeof payload.field &&
		getBlock( step.after, payload.newSyncId )
	) {
		// Undoing a Delete that joined the next paragraph re-splits it. The
		// caret belongs at the end of the first block, where the Delete was
		// pressed, not at the start of the block the split brought back (a
		// Backspace join's undo, which keeps today's start-of-block place).
		if (
			step.caretInFront &&
			'string' === typeof payload.syncId &&
			getBlock( step.after, payload.syncId )
		) {
			return {
				syncId: payload.syncId,
				field: payload.field,
				offset: Number( payload.offset ),
			};
		}

		return { syncId: payload.newSyncId, field: payload.field, offset: 0 };
	}

	return null;
}

function endOfChange( ops: TextOp[] ): number | null {
	let at = 0;
	let end: number | null = null;

	for ( const op of ops ) {
		if ( 'retain' in op ) {
			at += op.retain;
		} else if ( 'insert' in op ) {
			at += op.insert.length;
			end = at;
		} else {
			end = at;
		}
	}

	return end;
}

/**
 * The offset where a change begins: in front of its first insert or delete.
 * The undo of a forward Delete puts the caret here, in front of the text it
 * brings back, rather than at `endOfChange` behind it.
 *
 * @param ops The ops.
 * @return The start offset, or null when nothing is inserted or deleted.
 */
function startOfChange( ops: TextOp[] ): number | null {
	let at = 0;

	for ( const op of ops ) {
		if ( 'retain' in op ) {
			at += op.retain;
		} else {
			return at;
		}
	}

	return null;
}

/**
 * The caret of a collapsed selection, as a place, or null when the selection
 * is missing, a range, or in a block the identity table does not know.
 *
 * @param selection The editor selection.
 * @param ids       The block identity table.
 * @return The place, or null.
 */
function collapsedCaret(
	selection: EditorSelection | undefined,
	ids: BlockIdentityTable
): TextPlace | null {
	const start = selection?.selectionStart;
	const end = selection?.selectionEnd;

	if (
		! start ||
		! end ||
		undefined === start.clientId ||
		undefined === start.attributeKey ||
		'number' !== typeof start.offset ||
		start.clientId !== end.clientId ||
		start.attributeKey !== end.attributeKey ||
		start.offset !== end.offset
	) {
		return null;
	}

	const syncId = ids.getSyncId( start.clientId );

	if ( undefined === syncId ) {
		return null;
	}

	return { syncId, field: start.attributeKey, offset: start.offset };
}

/**
 * Where a row's pure deletion sits, within a block and field, or null when
 * the row is not a single contiguous deletion of that field's text (a run
 * with an insert, or no delete, is not one).
 *
 * @param row    The row.
 * @param syncId The block.
 * @param field  The field.
 * @return The deletion's start offset and length, or null.
 */
function pureDeleteSpan(
	row: IntentEnvelope,
	syncId: string,
	field: string
): { at: number; length: number } | null {
	const payload: Record< string, unknown > = row.payload;

	if (
		row.payloadParts ||
		'edit_text' !== row.type ||
		payload.syncId !== syncId ||
		payload.field !== field ||
		! isValidOps( payload.ops )
	) {
		return null;
	}

	let at = 0;
	let length = 0;
	let sawDelete = false;

	for ( const op of payload.ops ) {
		if ( 'insert' in op ) {
			return null;
		}

		if ( 'retain' in op ) {
			if ( ! sawDelete ) {
				at += op.retain;
			}
		} else {
			length += op.delete;
			sawDelete = true;
		}
	}

	return sawDelete ? { at, length } : null;
}

/**
 * Whether a row is a forward Delete that joined the next block: a merge
 * whose caret sat at the end of the surviving block, where the join is. A
 * Backspace join starts from the front of the block that is absorbed, so its
 * caret is in another block and this is false, keeping today's behaviour.
 *
 * @param row   The row.
 * @param caret The caret before the batch.
 * @return Whether the caret was in front of a merge this row made.
 */
function caretInFrontOfMerge( row: IntentEnvelope, caret: TextPlace ): boolean {
	const payload: Record< string, unknown > = row.payload;

	return (
		'merge_blocks' === row.type &&
		payload.survivorId === caret.syncId &&
		payload.field === caret.field &&
		caret.offset === Number( payload.joinOffset )
	);
}

/**
 * Whether a batch's caret sat in FRONT of the text a forward Delete removed,
 * rather than behind it as a Backspace's caret does. The rows the two leave
 * are the same, so the undo needs this noted to put the caret back right.
 *
 * True for a collapsed caret at the start of a single pure deletion of its
 * own block and field, or at the join of a merge the Delete made. A Backspace
 * (caret at the end of the deletion, or in the absorbed block) and a range
 * deletion both return false, which keeps today's behaviour.
 *
 * @param selection The selection of the batch before it was applied.
 * @param ids       The block identity table.
 * @param rows      The batch's edits.
 * @return Whether the caret was in front of the deleted text.
 */
export function caretInFrontOfDelete(
	selection: EditorSelection | undefined,
	ids: BlockIdentityTable,
	rows: IntentEnvelope[]
): boolean {
	const caret = collapsedCaret( selection, ids );

	if ( ! caret ) {
		return false;
	}

	return rows.some( ( row ) => {
		const span = pureDeleteSpan( row, caret.syncId, caret.field );

		return (
			( !! span && caret.offset === span.at ) ||
			caretInFrontOfMerge( row, caret )
		);
	} );
}

/**
 * Moves a place in a text through one row: an edit the editor is about to
 * show.
 *
 * @param place          The place, in the document before the row.
 * @param row            The row.
 * @param stayBefore     When the row inserts text exactly at the place: true
 *                       keeps the place in front of that text.
 * @param undoStep       Set when the row is the person's own undo or redo:
 *                       the documents around it.
 * @param richTextFields Resolves the editable fields of a block type.
 * @return The place in the document after the row.
 */
function movePlace(
	place: TextPlace,
	row: IntentEnvelope,
	stayBefore: boolean,
	undoStep: UndoStep | null = null,
	richTextFields?: RichTextFieldsResolver
): TextPlace {
	if ( row.payloadParts ) {
		// One part per block and field. At most one touches the place.
		return payloadPartIntents( row ).reduce(
			( moved, part ) =>
				movePlace( moved, part, stayBefore, undoStep, richTextFields ),
			place
		);
	}

	const payload: Record< string, unknown > = row.payload;

	if ( undoStep ) {
		const withBlock = movePlaceWithBlock(
			place,
			row,
			undoStep,
			richTextFields
		);

		if ( withBlock ) {
			return withBlock;
		}

		const ops =
			'edit_text' === row.type && isValidOps( payload.ops )
				? payload.ops
				: null;
		const end = ops ? endOfChange( ops ) : null;

		if (
			null !== end &&
			'string' === typeof payload.syncId &&
			'string' === typeof payload.field
		) {
			// A forward Delete's undo puts the caret in front of the text it
			// brings back; every other own undo leaves it behind, at the end.
			const offset = undoStep.caretInFront
				? startOfChange( ops! ) ?? end
				: end;

			return {
				syncId: payload.syncId,
				field: payload.field,
				offset,
			};
		}
	}
	const inField = ( syncId: unknown ): boolean =>
		syncId === place.syncId && payload.field === place.field;

	switch ( row.type ) {
		case 'edit_text': {
			if ( ! inField( payload.syncId ) || ! isValidOps( payload.ops ) ) {
				return place;
			}

			return {
				...place,
				offset: movePosition( payload.ops, place.offset, stayBefore ),
			};
		}

		case 'split_block': {
			const cut = Number( payload.offset );

			// A place exactly at the cut stays at the end of the first
			// block.
			if (
				! inField( payload.syncId ) ||
				'string' !== typeof payload.newSyncId ||
				place.offset <= cut
			) {
				return place;
			}

			return {
				...place,
				syncId: payload.newSyncId,
				offset: place.offset - cut,
			};
		}

		case 'merge_blocks': {
			if (
				! inField( payload.absorbedId ) ||
				'string' !== typeof payload.survivorId
			) {
				return place;
			}

			return {
				...place,
				syncId: payload.survivorId,
				offset: place.offset + Number( payload.joinOffset ),
			};
		}

		case 'set_text': {
			if (
				! inField( payload.syncId ) ||
				'string' !== typeof payload.newText
			) {
				return place;
			}

			// The whole text was replaced. No letter around the place is
			// left to follow.
			return {
				...place,
				offset: Math.min( place.offset, payload.newText.length ),
			};
		}

		default:
			return place;
	}
}

/**
 * Moves one end of the selection through the rows the editor is about to
 * show.
 *
 * @param end            The selection end.
 * @param rows           The rows, in order.
 * @param ids            The id table.
 * @param stayBefore     See movePlace().
 * @param undoSteps      For each row, the documents around it when it is the
 *                       person's own undo or redo, and null otherwise.
 * @param richTextFields Resolves the editable fields of a block type.
 * @return The selection end for the new document.
 */
function moveSelectionEnd(
	end: SelectionEnd | undefined,
	rows: IntentEnvelope[],
	ids: BlockIdentityTable,
	stayBefore: boolean,
	undoSteps: Array< UndoStep | null >,
	richTextFields?: RichTextFieldsResolver
): SelectionEnd | undefined {
	if (
		! end ||
		undefined === end.clientId ||
		undefined === end.attributeKey ||
		'number' !== typeof end.offset
	) {
		return end;
	}

	const syncId = ids.getSyncId( end.clientId );

	if ( undefined === syncId ) {
		return end;
	}

	const start: TextPlace = {
		syncId,
		field: end.attributeKey,
		offset: end.offset,
	};
	const moved = rows.reduce(
		( place, row, index ) =>
			movePlace(
				place,
				row,
				undoSteps[ index ] ? false : stayBefore,
				undoSteps[ index ],
				richTextFields
			),
		start
	);

	if (
		moved.syncId === start.syncId &&
		moved.field === start.field &&
		moved.offset === start.offset
	) {
		return end;
	}

	// The text went to another block (a split or a merge). The editor
	// must know that block already.
	const clientId = ids.getClientId( moved.syncId );

	if ( undefined === clientId ) {
		return end;
	}

	return {
		...end,
		clientId,
		attributeKey: moved.field,
		offset: moved.offset,
	};
}

/**
 * Moves the person's selection along when other people's edits are shown.
 * Each end is moved through every edit in turn, so it stays between the
 * same two letters.
 *
 *   before "Hello| world", someone adds "Oh, " at the start
 *   after  "Oh, Hello| world": the caret moved from 5 to 9
 *
 * When someone inserts exactly at the caret, the caret stays in front of
 * their text. A selected range does not grow around someone else's text:
 * its start moves past text put in exactly there, and its end stays.
 *
 * A selection outside a text, or in a block that someone else removed, is
 * returned as it is.
 *
 * @param selection The editor's selection.
 * @param rows      What the editor has not shown yet, in order, each as it
 *                  applies on top of what the editor shows (see
 *                  `getUnshown` of the session).
 * @param ids       The id table. It must know the blocks of the document
 *                  the editor is about to show.
 * @param own       Which rows are the person's own undo or redo, and the
 *                  document the editor shows.
 * @return The selection to hand to the editor with the new blocks, or
 *         undefined when there was none.
 */
export function moveSelection(
	selection: EditorSelection | undefined,
	rows: IntentEnvelope[],
	ids: BlockIdentityTable,
	own?: OwnUndoRows
): EditorSelection | undefined {
	if ( ! selection ) {
		return undefined;
	}

	const isUndoRow = rows.map( ( row ) => own?.isUndoRow( row ) ?? false );
	const lastUndoRow = isUndoRow.lastIndexOf( true );
	let doc = own?.shown ?? null;
	const undoSteps = rows.map( ( row, index ) => {
		if ( ! doc || index > lastUndoRow ) {
			return null;
		}

		const before = doc;

		doc = applyIntent( before, row ).doc;

		return isUndoRow[ index ]
			? {
					before,
					after: doc,
					caretInFront: own?.caretInFront( row ) ?? false,
			  }
			: null;
	} );

	const { selectionStart: start, selectionEnd: end } = selection;
	const isRange =
		undefined !== start &&
		undefined !== end &&
		( start.clientId !== end.clientId ||
			start.attributeKey !== end.attributeKey ||
			start.offset !== end.offset );
	const selectionStart = moveSelectionEnd(
		start,
		rows,
		ids,
		! isRange,
		undoSteps,
		own?.richTextFields
	);
	const selectionEnd = moveSelectionEnd(
		end,
		rows,
		ids,
		true,
		undoSteps,
		own?.richTextFields
	);

	if ( selectionStart === start && selectionEnd === end ) {
		return selection;
	}

	return { ...selection, selectionStart, selectionEnd };
}

/**
 * Moves one end of the selection by comparing the text before and after.
 * See moveSelectionByText().
 *
 * @param end            The selection end.
 * @param before         The document the editor showed.
 * @param after          The document it is about to show.
 * @param ids            The id table.
 * @param richTextFields Resolves the editable fields of a block type.
 * @return The selection end for the new document.
 */
function moveSelectionEndByText(
	end: SelectionEnd | undefined,
	before: EngineDocument,
	after: EngineDocument,
	ids: BlockIdentityTable,
	richTextFields?: RichTextFieldsResolver
): SelectionEnd | undefined {
	if (
		! end ||
		undefined === end.clientId ||
		undefined === end.attributeKey ||
		'number' !== typeof end.offset
	) {
		return end;
	}

	const syncId = ids.getSyncId( end.clientId );

	if ( undefined === syncId ) {
		return end;
	}

	const oldText = getBlock( before, syncId )?.fields[ end.attributeKey ]
		?.text;

	if ( undefined !== oldText && ! getBlock( after, syncId ) ) {
		const beside = placeBeside(
			before,
			syncId,
			end.attributeKey,
			after,
			richTextFields
		);
		const clientId =
			beside && getBlock( after, beside.syncId )
				? ids.getClientId( beside.syncId )
				: undefined;

		if ( ! beside || undefined === clientId ) {
			return end;
		}

		return {
			...end,
			clientId,
			attributeKey: beside.field,
			offset: Math.min(
				beside.offset,
				getBlock( after, beside.syncId )?.fields[ beside.field ]?.text
					.length ?? 0
			),
		};
	}

	const newText = getBlock( after, syncId )?.fields[ end.attributeKey ]?.text;

	if ( undefined === oldText || undefined === newText ) {
		return end;
	}

	const { change } = findTextChange( oldText, newText );

	if ( ! change || end.offset <= change.start ) {
		// The text changed after the caret, or not at all.
		return end;
	}

	const removedEnd = change.start + change.removed.length;

	if ( end.offset >= removedEnd ) {
		// The text changed before the caret: the caret keeps its place
		// among the letters after the change.
		return {
			...end,
			offset: end.offset + change.inserted.length - change.removed.length,
		};
	}

	// The caret was inside text that is gone. It goes to the end of what
	// replaced it.
	return { ...end, offset: change.start + change.inserted.length };
}

/**
 * Moves the person's selection by comparing the text before and after: a
 * guess, for the two cases where the edits in between are not known,
 * which are a session that jumped to a newer whole copy of the document
 * and an undo that took edits back before the server saw them.
 *
 * @param selection      The editor's selection.
 * @param before         The document the editor showed.
 * @param after          The document it is about to show.
 * @param ids            The id table.
 * @param richTextFields Resolves the editable fields of a block type.
 * @return The selection to hand to the editor with the new blocks, or
 *         undefined when there was none.
 */
export function moveSelectionByText(
	selection: EditorSelection | undefined,
	before: EngineDocument,
	after: EngineDocument,
	ids: BlockIdentityTable,
	richTextFields?: RichTextFieldsResolver
): EditorSelection | undefined {
	if ( ! selection ) {
		return undefined;
	}

	const selectionStart = moveSelectionEndByText(
		selection.selectionStart,
		before,
		after,
		ids,
		richTextFields
	);
	const selectionEnd = moveSelectionEndByText(
		selection.selectionEnd,
		before,
		after,
		ids,
		richTextFields
	);

	if (
		selectionStart === selection.selectionStart &&
		selectionEnd === selection.selectionEnd
	) {
		return selection;
	}

	return { ...selection, selectionStart, selectionEnd };
}
