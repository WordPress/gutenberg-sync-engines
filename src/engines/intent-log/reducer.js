/**
 * The deterministic reducer: applies one intent to a document.
 *
 * Pure at the interface: returns a new document, never mutates the input.
 * Given the same log, every replica computes the same document — this is the
 * convergence mechanism (total order + determinism), and the function the
 * PHP twin must mirror exactly.
 *
 * The reducer is deliberately forgiving: the server only appends intents
 * that passed rebase, but the reducer still discards (never throws) on missing
 * targets and on text steps that do not fit the text, and clamps
 * out-of-range split and format positions, so a replayed log can never
 * crash a replica. Every application returns a verdict.
 */

import {
	cloneDocument,
	ensureField,
	ensureProps,
	getBlock,
	locateBlock,
	makeBlock,
	subtreeContains,
} from './document.js';
import { IntentTypes } from './intents.js';
import { apply as applyTextOps } from './text-ops.js';
import { payloadPartIntents } from './text-slices.js';

/** @typedef {import('./engine-types').EngineBlock} EngineBlock */
/** @typedef {import('./engine-types').EngineDocument} EngineDocument */
/** @typedef {import('./engine-types').EngineField} EngineField */
/** @typedef {import('./engine-types').FormatSpan} FormatSpan */
/** @typedef {import('./engine-types').IntentVerdict} IntentVerdict */
/** @typedef {import('./engine-types').IntentEnvelope} IntentEnvelope */
/** @typedef {import('./document.js').BlockSpec} BlockSpec */

/**
 * The reducer's verdict on one intent: the next document (a clone of the
 * input, whether or not anything changed) and the intent's verdict.
 *
 * @typedef {Object} ReducerResult
 * @property {EngineDocument} doc     Next document.
 * @property {IntentVerdict}  verdict 'applied', or 'discarded' with a
 *                                    reason.
 */

/** @typedef {import('./engine-types').IntentPayload} ReducerPayload */

/**
 * @param {EngineDocument} doc Next document.
 * @return {ReducerResult} Applied result.
 */
const applied = ( doc ) => ( { doc, verdict: { status: 'applied' } } );
/**
 * @param {EngineDocument} doc    Next document (unchanged clone).
 * @param {string}         reason Void reason.
 * @return {ReducerResult} Discarded result.
 */
const discarded = ( doc, reason ) => ( {
	doc,
	verdict: { status: 'discarded', reason },
} );

/**
 * Inserts a block after a named sibling: first when the anchor is null,
 * last when the anchor is missing.
 *
 * @param {EngineBlock[]} siblings       Target sibling array (mutated).
 * @param {EngineBlock}   block          Block to insert.
 * @param {string|null}   afterSiblingId Anchor sibling id.
 */
function insertIntoSiblings( siblings, block, afterSiblingId ) {
	if ( afterSiblingId === null ) {
		siblings.unshift( block );
		return;
	}
	const index = siblings.findIndex( ( b ) => b.syncId === afterSiblingId );
	if ( index === -1 ) {
		siblings.push( block );
	} else {
		siblings.splice( index + 1, 0, block );
	}
}

/**
 * Applies one intent to a document.
 *
 * @param {EngineDocument} doc    Document (not mutated).
 * @param {IntentEnvelope} intent Intent.
 * @return {ReducerResult} { doc, verdict: { status: 'applied'|'discarded', reason? } }.
 */
export function applyIntent( doc, intent ) {
	if ( intent.payloadParts ) {
		let next = doc;
		for ( const part of payloadPartIntents( intent ) ) {
			const result = applyIntent( next, part );
			if ( result.verdict.status !== 'applied' ) {return {
				 ...result, doc };
			}
			next = result.doc;
		}
		return applied( next );
	}
	const next = cloneDocument( doc );
	const { payload } = /** @type {IntentEnvelope & { payload: ReducerPayload }} */ ( intent );

	switch ( intent.type ) {
		case IntentTypes.SET_ATTR: {
			const block = getBlock( next, payload.syncId );
			if ( ! block ) {
				return discarded( next, 'missing-target' );
			}
			block.attrs[ payload.key ] = payload.value;
			block.attrVersions[ payload.key ] =
				( block.attrVersions[ payload.key ] ?? 0 ) + 1;
			return applied( next );
		}

		case IntentTypes.REMOVE_ATTR: {
			const block = getBlock( next, payload.syncId );
			if ( ! block ) {
				return discarded( next, 'missing-target' );
			}
			delete block.attrs[ payload.key ];
			block.attrVersions[ payload.key ] =
				( block.attrVersions[ payload.key ] ?? 0 ) + 1;
			return applied( next );
		}

		case IntentTypes.SET_PROPERTY: {
			const { props, propVersions } = ensureProps( next );
			props[ payload.name ] = payload.value;
			propVersions[ payload.name ] =
				( propVersions[ payload.name ] ?? 0 ) + 1;
			return applied( next );
		}

		case IntentTypes.INSERT_BLOCK: {
			// EVERY id the payload subtree brings in must be new, and unique
			// within the payload itself: a nested duplicate would silently
			// retarget all later intents addressing that id.
			/** @type {string[]} */
			const incomingIds = [];
			( /** @param {BlockSpec} blockPayload */ function collectIds( blockPayload ) {
				incomingIds.push( blockPayload.syncId );
				for ( const child of blockPayload.children ?? [] ) {
					collectIds( child );
				}
			} )( payload.block );
			/** @type {Set<string>} */
			const seenIds = new Set();
			for ( const id of incomingIds ) {
				if ( getBlock( next, id ) || seenIds.has( id ) ) {
					return discarded( next, 'duplicate-id' );
				}
				seenIds.add( id );
			}
			let siblings = next.root;
			if ( payload.parentId !== null ) {
				const parent = getBlock( next, payload.parentId );
				if ( ! parent ) {
					return discarded( next, 'missing-parent' );
				}
				siblings = parent.children;
			}
			insertIntoSiblings(
				siblings,
				makeBlock( payload.block ),
				payload.afterSiblingId
			);
			return applied( next );
		}

		case IntentTypes.REMOVE_BLOCK: {
			const location = locateBlock( next, payload.syncId );
			if ( ! location ) {
				return discarded( next, 'already-removed' );
			}
			location.siblings.splice( location.index, 1 );
			return applied( next );
		}

		case IntentTypes.MOVE_BLOCK: {
			const location = locateBlock( next, payload.syncId );
			if ( ! location ) {
				return discarded( next, 'missing-target' );
			}
			let siblings = next.root;
			if ( payload.newParentId !== null ) {
				if ( subtreeContains( location.block, payload.newParentId ) ) {
					return discarded( next, 'cycle' );
				}
				const parent = getBlock( next, payload.newParentId );
				if ( ! parent ) {
					return discarded( next, 'missing-parent' );
				}
				siblings = parent.children;
			}
			const [ block ] = location.siblings.splice( location.index, 1 );
			insertIntoSiblings( siblings, block, payload.afterSiblingId );
			return applied( next );
		}

		case IntentTypes.SPLIT_BLOCK: {
			const location = locateBlock( next, payload.syncId );
			if ( ! location ) {
				return discarded( next, 'missing-target' );
			}
			if ( getBlock( next, payload.newSyncId ) ) {
				return discarded( next, 'duplicate-id' );
			}
			const { block } = location;
			const field = ensureField( block, payload.field );
			const offset = Math.min( payload.offset, field.text.length );
			// The tail receives only the split field; the block's other
			// fields stay whole on the head (matches editor split: the
			// edited rich-text attribute divides, siblings like a citation
			// stay put).
			const tail = makeBlock( {
				syncId: payload.newSyncId,
				blockType: block.blockType,
				attrs: block.attrs,
				fields: {
					[ payload.field ]: { text: field.text.slice( offset ) },
				},
				syncParent: block.syncId,
			} );
			const tailField = tail.fields[ payload.field ];
			for ( const span of field.formats ) {
				if ( span.end > offset ) {
					tailField.formats.push( {
						start: Math.max( 0, span.start - offset ),
						end: span.end - offset,
						format: span.format,
					} );
				}
			}
			field.text = field.text.slice( 0, offset );
			field.formats = field.formats
				.map( ( span ) => ( {
					...span,
					end: Math.min( span.end, offset ),
				} ) )
				.filter( ( span ) => span.end > span.start );
			location.siblings.splice( location.index + 1, 0, tail );
			return applied( next );
		}

		case IntentTypes.MERGE_BLOCKS: {
			const survivor = getBlock( next, payload.survivorId );
			const absorbedLocation = locateBlock( next, payload.absorbedId );
			if ( ! survivor || ! absorbedLocation ) {
				return discarded( next, 'missing-target' );
			}
			if ( payload.survivorId === payload.absorbedId ) {
				return discarded( next, 'self-merge' );
			}
			if (
				subtreeContains( absorbedLocation.block, payload.survivorId )
			) {
				return discarded( next, 'cycle' );
			}
			const absorbed = absorbedLocation.block;
			// Only the named field is joined; the absorbed block's OTHER
			// fields are dropped (matches editor merge semantics — merging
			// into a paragraph discards a citation). A concurrent edit to a
			// dropped field holds during rebase, so the drop cannot
			// silently swallow another actor's work.
			const survivorField = ensureField( survivor, payload.field );
			const absorbedField = absorbed.fields[ payload.field ] ?? {
				text: '',
				formats: [],
			};
			const joinOffset = survivorField.text.length;
			survivorField.text += absorbedField.text;
			for ( const span of absorbedField.formats ) {
				survivorField.formats.push( {
					start: span.start + joinOffset,
					end: span.end + joinOffset,
					format: span.format,
				} );
			}
			survivor.children.push( ...absorbed.children );
			absorbedLocation.siblings.splice( absorbedLocation.index, 1 );
			return applied( next );
		}

		case IntentTypes.TRANSFORM_BLOCK: {
			const block = getBlock( next, payload.syncId );
			if ( ! block ) {
				return discarded( next, 'missing-target' );
			}
			block.blockType = payload.newBlockType;
			return applied( next );
		}

		case IntentTypes.EDIT_TEXT: {
			const block = getBlock( next, payload.syncId );
			if ( ! block ) {
				return discarded( next, 'missing-target' );
			}
			// Steps that do not fit the text change nothing, not even
			// the list of fields.
			const field = block.fields[ payload.field ] ?? {
				text: '',
				formats: [],
			};
			const problem = applyTextOps( field, payload.ops );
			if ( problem ) {
				return discarded( next, problem );
			}
			block.fields[ payload.field ] = field;
			return applied( next );
		}

		case IntentTypes.FORMAT_TEXT: {
			const block = getBlock( next, payload.syncId );
			if ( ! block ) {
				return discarded( next, 'missing-target' );
			}
			const field = ensureField( block, payload.field );
			const start = Math.min( payload.start, field.text.length );
			const end = Math.min( payload.end, field.text.length );
			if ( end <= start ) {
				return discarded( next, 'empty-after-clamp' );
			}
			if ( payload.on ) {
				field.formats.push( { start, end, format: payload.format } );
				return applied( next );
			}
			/** @type {FormatSpan[]} */
			const nextFormats = [];
			for ( const span of field.formats ) {
				if (
					span.format !== payload.format ||
					span.end <= start ||
					span.start >= end
				) {
					nextFormats.push( span );
					continue;
				}
				if ( span.start < start ) {
					nextFormats.push( { ...span, end: start } );
				}
				if ( span.end > end ) {
					nextFormats.push( { ...span, start: end } );
				}
			}
			field.formats = nextFormats;
			return applied( next );
		}

		case IntentTypes.REPLACE_ATTR_CONTENT: {
			const block = getBlock( next, payload.syncId );
			if ( ! block ) {
				return discarded( next, 'missing-target' );
			}
			const field = ensureField( block, payload.field );
			field.text = payload.newText;
			field.formats = [];
			return applied( next );
		}

		default:
			return discarded( next, 'unknown-type' );
	}
}

/**
 * Replays a log of intents from an initial document.
 *
 * @param {EngineDocument}   initialDoc Genesis document.
 * @param {IntentEnvelope[]} log        Ordered accepted intents.
 * @return {EngineDocument} Final document.
 */
export function replay( initialDoc, log ) {
	let doc = initialDoc;
	for ( const intent of log ) {
		( { doc } = applyIntent( doc, intent ) );
	}
	return doc;
}
