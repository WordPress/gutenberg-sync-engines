/**
 * The planner and server ingest. See SPEC.md.
 *
 * Two edits made at the same time are adjusted around each other by one
 * function, adjustPair. The server walks a batch of one tab's edits
 * through every row stored after the batch's position; a tab walks its
 * unanswered edits through every row that arrives. Both run the same
 * function over the same pairs in the same order, so both reach the same
 * result.
 *
 * Text positions are moved by the Delta library (text-ops.js). The rules
 * for blocks, settings and post fields are written out here.
 *
 * Escalation implements the decided offline policy — never lose work, merge
 * what's clean, review what isn't. An escalated intent is not an error; it
 * is routed to the proposal lane, attributed to its author, for human
 * review.
 */

import { locateBlock, subtreeContains } from './document.js';
import { IntentTypes, TEXT_INTENT_TYPES, withPayload } from './intents.js';
import { applyIntent, replay } from './reducer.js';
import {
	adjust,
	changeLength,
	isInsideRemoved,
	joinEdits,
	movePosition,
	overlaps,
	shift,
	splitAt,
} from './text-ops.js';
import { fromParts, textSliceIntents } from './text-slices.js';

/** @typedef {import('./engine-types').EngineDocument} EngineDocument */
/** @typedef {(seq: number) => EngineDocument} DocumentLookup */
/** @typedef {import('./engine-types').IntentEnvelope} IntentEnvelope */
/** @typedef {import('./engine-types').IntentDisposition} IntentDisposition */
/** @typedef {import('./engine-types').IntentProposal} IntentProposal */
/** @typedef {import('./engine-types').PlanRow} PlanRow */
/** @typedef {import('./engine-types').LogReplica} LogReplica */
/** @typedef {import('./engine-types').IntentLogServer} IntentLogServer */
/** @typedef {import('./engine-types').MovedRow} MovedRow */
/** @typedef {import('./engine-types').Phantom} Phantom */
/** @typedef {import('./engine-types').TextOp} TextOp */

/**
 * An intent whose payload fields are read by name. Payload shapes vary per
 * intent type (see intents.js), so the transform reads them dynamically;
 * every IntentEnvelope satisfies this type. (The reducer reads the same
 * fields through the strict IntentPayload; here every rebased envelope
 * flows back through withPayload as a plain IntentEnvelope, so the strict
 * type would need a cast at each of ~17 sites.)
 *
 * @typedef {IntentEnvelope & { payload: Record<string, any> }} Intent
 */

/** @typedef {import('./document.js').BlockSpec} BlockSpec */

/**
 * Outcome of transforming an intent over priors: clean (with the transformed
 * intent), or set aside. Non-clean outcomes of rebaseIntent/planBatch also
 * carry `atSeq`, the absolute log index of the prior that settled them.
 *
 * @typedef {Object} CleanOutcome
 * @property {'clean'}   outcome  Outcome.
 * @property {Intent}    intent   The intent, transformed over the priors.
 * @property {undefined} [reason] Never set.
 * @property {undefined} [atSeq]  Never set.
 */

/**
 * @typedef {Object} TransformSettled
 * @property {'escalate'|'void'} outcome Outcome.
 * @property {Intent}            intent  The intent as transformed so far.
 * @property {string}            reason  Escalation or void reason.
 */

/**
 * @typedef {CleanOutcome|TransformSettled} TransformResult
 */

/**
 * @typedef {Object} EscalateOutcome
 * @property {'escalate'} outcome Outcome.
 * @property {Intent}     intent  The intent as transformed so far.
 * @property {string}     reason  Escalation reason (ESCALATION_REASONS).
 * @property {number}     atSeq   Log index of the settling prior.
 */

/**
 * @typedef {Object} VoidOutcome
 * @property {'void'} outcome Outcome.
 * @property {Intent} intent  The intent as transformed so far.
 * @property {string} reason  Void reason.
 * @property {number} atSeq   Log index of the settling prior.
 */

/**
 * @typedef {CleanOutcome|EscalateOutcome|VoidOutcome} RebaseOutcome
 */

/**
 * What adjustPair returns: my edit as it applies after theirs (or why it
 * does not), and their edit as it looks after mine.
 *
 * @typedef {Object} PairResult
 * @property {TransformResult} mine   My edit, adjusted, set aside or dropped.
 * @property {Intent|null}     theirs Their edit after mine. Unchanged when
 *                                    mine is set aside. Null when nothing
 *                                    is left of it.
 */

/**
 * The document just before a row applied, built only when a rule needs it.
 *
 * @typedef {() => EngineDocument} DocumentGetter
 */

/**
 * @param {Intent} intent Intent.
 * @return {CleanOutcome} Clean outcome.
 */
const clean = ( intent ) => ( { outcome: 'clean', intent } );
/**
 * @param {Intent} intent Intent.
 * @param {string} reason Escalation reason.
 * @return {TransformSettled} Escalate outcome.
 */
const escalate = ( intent, reason ) => ( {
	outcome: 'escalate',
	intent,
	reason,
} );
/**
 * @param {Intent} intent Intent.
 * @param {string} reason Void reason.
 * @return {TransformSettled} Void outcome.
 */
const voidOut = ( intent, reason ) => ( {
	outcome: 'void',
	intent,
	reason,
} );

/**
 * Every reason an intent can escalate. The escalation-soundness oracle
 * rejects any proposal whose reason is not in this set.
 */
export const ESCALATION_REASONS = new Set( [
	'target-deleted', // Rule 1.
	'range-crosses-split', // Rule 2 (replacement placement needs review).
	'concurrent-insert-in-range', // Rule 2.
	'position-in-deleted-range', // Rule 2.
	'concurrent-replace-overlap', // Rule 2.
	'content-replaced', // Rule 2 (coarse family).
	'merge-dropped-field', // Rule 2 (merge drops the absorbed block's other fields).
	'attr-conflict', // Rule 3.
	'property-conflict', // Rule 3 (entity property register analog).
	'dependent-on-escalated', // Follows one of the author's set-aside edits.
] );

/**
 * The reasons a tab may give when it sets aside one of its own unsent
 * edits (see SetAsideMark): the clashes adjustPair finds, and following
 * an edit that was set aside.
 */
export const SET_ASIDE_MARK_REASONS = ESCALATION_REASONS;

/**
 * Block ids that must survive for the intent to remain applicable
 * (escalation rule 1: target or required ancestor deleted).
 *
 * @param {Intent} intent Intent.
 * @return {string[]} Required block ids.
 */
function requiredTargets( intent ) {
	if ( intent.textSlices ) {
		return textSliceIntents( intent ).flatMap( requiredTargets );
	}
	const { type, payload } = intent;
	switch ( type ) {
		case IntentTypes.SET_PROPERTY:
			// Entity properties target the document, not a block.
			return [];
		case IntentTypes.INSERT_BLOCK:
			return payload.parentId === null ? [] : [ payload.parentId ];
		case IntentTypes.MOVE_BLOCK:
			return payload.newParentId === null
				? [ payload.syncId ]
				: [ payload.syncId, payload.newParentId ];
		case IntentTypes.MERGE_BLOCKS:
			return [ payload.survivorId, payload.absorbedId ];
		default:
			return [ payload.syncId ];
	}
}

/**
 * Frame keys name text coordinate frames at FIELD granularity:
 * `syncId::field` for one named field, or a bare `syncId` for the whole
 * block (every field). Field granularity is the point of the field
 * dimension — edits to different fields of the same block never count on
 * each other.
 *
 * Frame keys are derived from payloads only (never from document state), so
 * a tab and the server compute identical keys.
 *
 * They answer one question: does a later edit of the same author count on
 * an earlier one? When the earlier edit is set aside, the later one was
 * made on text the document does not have, and goes to review with it.
 *
 * @param {string} syncId Block id.
 * @param {string} field  Field name.
 * @return {string} Frame key.
 */
const fieldFrameKey = ( syncId, field ) => `${ syncId }::${ field }`;

/**
 * Whether two frame keys address overlapping text state. A block-wide key
 * (bare syncId) overlaps every field key of that block.
 *
 * @param {string} a Frame key.
 * @param {string} b Frame key.
 * @return {boolean} Whether the frames overlap.
 */
export function frameKeysOverlap( a, b ) {
	if ( a === b ) {
		return true;
	}
	return (
		( ! a.includes( '::' ) && b.startsWith( `${ a }::` ) ) ||
		( ! b.includes( '::' ) && a.startsWith( `${ b }::` ) )
	);
}

/**
 * Frame keys an intent READS — its payload carries offsets or lengths that
 * are only meaningful against a specific text state.
 *
 * `format_text` deliberately does not count: a format never goes to review
 * for following a set-aside edit. A range placed a little off is cosmetic
 * and recoverable; content placement is not.
 *
 * @param {Intent} intent Intent.
 * @return {string[]} Frame keys the payload depends on.
 */
export function frameReadTargets( intent ) {
	if ( intent.textSlices ) {
		return textSliceIntents( intent ).flatMap( frameReadTargets );
	}
	const { type, payload } = intent;
	switch ( type ) {
		case IntentTypes.EDIT_TEXT:
		case IntentTypes.SPLIT_BLOCK:
			return [ fieldFrameKey( payload.syncId, payload.field ) ];
		case IntentTypes.MERGE_BLOCKS:
			// The join point is the survivor's live field length; the
			// absorbed block is read wholesale (its merged field's content
			// AND the fact that its other fields are droppable).
			return [
				fieldFrameKey( payload.survivorId, payload.field ),
				payload.absorbedId,
			];
		default:
			return [];
	}
}

/**
 * Frame keys an intent WRITES (shifts, splits, merges, or replaces),
 * invalidating offsets authored before it.
 *
 * @param {Intent} intent Intent.
 * @return {string[]} Frame keys the intent changes.
 */
export function frameWriteTargets( intent ) {
	if ( intent.textSlices ) {
		return textSliceIntents( intent ).flatMap( frameWriteTargets );
	}
	const { type, payload } = intent;
	switch ( type ) {
		case IntentTypes.EDIT_TEXT:
		case IntentTypes.REPLACE_ATTR_CONTENT:
			return [ fieldFrameKey( payload.syncId, payload.field ) ];
		case IntentTypes.SPLIT_BLOCK:
			return [
				fieldFrameKey( payload.syncId, payload.field ),
				fieldFrameKey( payload.newSyncId, payload.field ),
			];
		case IntentTypes.MERGE_BLOCKS:
			// The whole absorbed block disappears (all fields).
			return [
				fieldFrameKey( payload.survivorId, payload.field ),
				payload.absorbedId,
			];
		default:
			return [];
	}
}

/**
 * @param {BlockSpec} blockPayload Block spec (insert_block payload).
 * @param {string[]}  into         Accumulator.
 * @return {string[]} `into`, with the subtree's ids appended.
 */
function collectBlockIds( blockPayload, into ) {
	into.push( blockPayload.syncId );
	for ( const child of blockPayload.children ?? [] ) {
		collectBlockIds( child, into );
	}
	return into;
}

/**
 * Block ids an intent brings into existence. If the intent does not apply,
 * these ids exist only in its author's local (phantom) state.
 *
 * @param {Intent} intent Intent.
 * @return {string[]} Created block ids.
 */
export function createdIds( intent ) {
	if ( intent.type === IntentTypes.INSERT_BLOCK ) {
		return collectBlockIds( intent.payload.block, [] );
	}
	if ( intent.type === IntentTypes.SPLIT_BLOCK ) {
		return [ intent.payload.newSyncId ];
	}
	return [];
}

/**
 * Whether the intent carries text coordinates in the given block and field
 * (text family ops and split; the ops whose payloads a concurrent edit of
 * that text can move).
 *
 * @param {Intent} intent Intent.
 * @param {string} syncId Block id.
 * @param {string} field  Field name.
 * @return {boolean} Whether the intent targets that exact text.
 */
function targetsTextOf( intent, syncId, field ) {
	return (
		( TEXT_INTENT_TYPES.has( intent.type ) ||
			intent.type === IntentTypes.SPLIT_BLOCK ) &&
		intent.payload.syncId === syncId &&
		intent.payload.field === field
	);
}

/**
 * Whether the intent addresses any text content of the given block,
 * whatever the field (used when the whole block disappears in a merge).
 *
 * @param {Intent} intent Intent.
 * @param {string} syncId Block id.
 * @return {boolean} Whether the intent targets any field of that block.
 */
function targetsAnyTextOf( intent, syncId ) {
	return (
		( TEXT_INTENT_TYPES.has( intent.type ) ||
			intent.type === IntentTypes.SPLIT_BLOCK ||
			intent.type === IntentTypes.REPLACE_ATTR_CONTENT ) &&
		intent.payload.syncId === syncId
	);
}

/**
 * Whether a merge joins text onto the end of the given block's field.
 *
 * @param {Intent} intent Intent.
 * @param {string} syncId Block id.
 * @param {string} field  Field name.
 * @return {boolean} Whether the intent is a merge with that survivor field.
 */
function joinsOnto( intent, syncId, field ) {
	return (
		intent.type === IntentTypes.MERGE_BLOCKS &&
		intent.payload.survivorId === syncId &&
		intent.payload.field === field
	);
}

/**
 * A stored merge row, ready to be combined: its join position is read
 * from the document just before it applied (the reducer joins at the
 * survivor field's real length, whatever the row says), and the length of
 * the absorbed field is noted beside it. Any other row is returned as is.
 * A merge that changed nothing is not combined with at all.
 *
 * @param {Intent}         row    A stored row.
 * @param {DocumentGetter} getDoc The document just before the row applied.
 * @return {Intent|null} The row to combine with, or null.
 */
export function pinMerge( row, getDoc ) {
	if ( row.type !== IntentTypes.MERGE_BLOCKS ) {
		return row;
	}
	const doc = getDoc();
	const survivor = locateBlock( doc, row.payload.survivorId );
	const absorbed = locateBlock( doc, row.payload.absorbedId );
	if ( ! survivor || ! absorbed ) {
		return null;
	}
	return {
		...withPayload( row, {
			joinOffset:
				survivor.block.fields[ row.payload.field ]?.text.length ?? 0,
		} ),
		absorbedLength:
			absorbed.block.fields[ row.payload.field ]?.text.length ?? 0,
	};
}

/**
 * A format range after a text edit: an insert at its start is left out of
 * it, an insert at its end is too, and an insert inside makes it longer.
 *
 * @param {Intent}   intent A format_text intent.
 * @param {TextOp[]} ops    The text edit it moves around.
 * @return {Intent|null} The moved intent, or null when its text is gone.
 */
function moveFormatRange( intent, ops ) {
	const start = movePosition( ops, intent.payload.start, false );
	const end = movePosition( ops, intent.payload.end, true );
	return end > start ? withPayload( intent, { start, end } ) : null;
}

/**
 * The parts of a format range on each side of a split.
 *
 * @param {Intent} intent    A format_text intent.
 * @param {number} cut       The split position.
 * @param {string} newSyncId The block that holds the text after the cut.
 * @return {Intent} The intent: unchanged, moved, or in two parts.
 */
function splitFormatRange( intent, cut, newSyncId ) {
	const { start, end } = intent.payload;
	if ( end <= cut ) {
		return intent;
	}
	if ( start >= cut ) {
		return withPayload( intent, {
			syncId: newSyncId,
			start: start - cut,
			end: end - cut,
		} );
	}
	return /** @type {Intent} */ (
		fromParts( intent, [
			withPayload( intent, { end: cut } ),
			withPayload( intent, {
				syncId: newSyncId,
				start: 0,
				end: end - cut,
			} ),
		] )
	);
}

/**
 * The parts of a text edit on each side of a split.
 *
 * @param {Intent}  intent              An edit_text intent.
 * @param {number}  cut                 The split position.
 * @param {string}  newSyncId           The block that holds the text after
 *                                      the cut.
 * @param {boolean} insertAtCutGoesLast Whether an insert exactly at the cut
 *                                      goes to the new block.
 * @return {{ intent: Intent|null, crosses: boolean }} The intent (null when
 *         nothing is left), and whether a rewrite spans the cut.
 */
function splitTextEdit( intent, cut, newSyncId, insertAtCutGoesLast ) {
	const { before, after, crosses } = splitAt(
		intent.payload.ops,
		cut,
		insertAtCutGoesLast
	);
	/** @type {IntentEnvelope[]} */
	const parts = [];
	if ( before.length > 0 ) {
		parts.push( withPayload( intent, { ops: before } ) );
	}
	if ( after.length > 0 ) {
		parts.push( withPayload( intent, { syncId: newSyncId, ops: after } ) );
	}
	return { intent: fromParts( intent, parts ), crosses };
}

/**
 * The text a merge row joins onto its survivor, as a text edit of the
 * survivor's field: an insert of the absorbed length at the join
 * position. Only the length matters, so the text is blank.
 *
 * @param {Intent} merge A merge row, pinned (see pinMerge).
 * @return {TextOp[]|null} The steps, or null when nothing is joined on.
 */
function landedText( merge ) {
	const length = merge.absorbedLength ?? 0;
	if ( length <= 0 ) {
		return null;
	}
	return shift( [ { insert: ' '.repeat( length ) } ], merge.payload.joinOffset );
}

/**
 * My edit as it applies after theirs. Both were made on the same document
 * at the same time, and the server accepted theirs first.
 *
 * @param {Intent}         mine   My edit.
 * @param {Intent}         theirs Their edit (no parts: see adjustPair).
 * @param {DocumentGetter} getDoc The document just before theirs applied
 *                                (for subtree checks).
 * @param {boolean}        force  See adjustPair.
 * @return {TransformResult} { outcome: 'clean'|'escalate'|'void', intent,
 *                           reason? }.
 */
function mineAfter( mine, theirs, getDoc, force ) {
	const { type, payload } = mine;
	const other = theirs.payload;

	switch ( theirs.type ) {
		case IntentTypes.REMOVE_BLOCK: {
			const removed = locateBlock( getDoc(), other.syncId );
			if ( ! removed ) {
				return clean( mine );
			}
			for ( const id of requiredTargets( mine ) ) {
				if ( subtreeContains( removed.block, id ) ) {
					if (
						type === IntentTypes.REMOVE_BLOCK &&
						id === payload.syncId
					) {
						return voidOut( mine, 'already-removed' );
					}
					return escalate( mine, 'target-deleted' );
				}
			}
			return clean( mine );
		}

		case IntentTypes.SPLIT_BLOCK: {
			const cut = other.offset;
			if ( joinsOnto( mine, other.syncId, other.field ) ) {
				// The end of the survivor's text is in the new block now,
				// so the absorbed text joins there.
				return clean(
					withPayload( mine, {
						survivorId: other.newSyncId,
						joinOffset: Math.max( 0, payload.joinOffset - cut ),
					} )
				);
			}
			// Only the split field's coordinates move; intents on the same
			// block's OTHER fields stay whole on the head — clean.
			if ( ! targetsTextOf( mine, other.syncId, other.field ) ) {
				return clean( mine );
			}
			if ( type === IntentTypes.SPLIT_BLOCK ) {
				if ( payload.offset < cut ) {
					return clean( mine );
				}
				return clean(
					withPayload( mine, {
						syncId: other.newSyncId,
						offset: payload.offset - cut,
					} )
				);
			}
			if ( type === IntentTypes.EDIT_TEXT ) {
				const moved = splitTextEdit( mine, cut, other.newSyncId, true );
				if ( moved.crosses ) {
					// Where a rewrite across a split belongs needs review.
					return escalate( mine, 'range-crosses-split' );
				}
				return moved.intent
					? clean( moved.intent )
					: voidOut( mine, 'already-deleted' );
			}
			return clean( splitFormatRange( mine, cut, other.newSyncId ) );
		}

		case IntentTypes.MERGE_BLOCKS: {
			if ( ! targetsAnyTextOf( mine, other.absorbedId ) ) {
				/*
				 * The merge consumes the absorbed block (and its subtree):
				 * identity-addressed intents on it — attr writes, moves,
				 * transforms, inserts anchored under it — reference
				 * structure the log dropped. Mirroring the remove_block
				 * case, they escalate rather than silently void at apply
				 * time: the drop must never swallow another actor's work.
				 * The one idempotent case: a concurrent merge of the SAME
				 * pair already achieved this intent's effect — nothing was
				 * lost, so it voids.
				 */
				if (
					type === IntentTypes.MERGE_BLOCKS &&
					payload.absorbedId === other.absorbedId &&
					payload.survivorId === other.survivorId
				) {
					return voidOut( mine, 'already-merged' );
				}
				const absorbedLocation = locateBlock(
					getDoc(),
					other.absorbedId
				);
				if ( absorbedLocation ) {
					for ( const id of requiredTargets( mine ) ) {
						if ( subtreeContains( absorbedLocation.block, id ) ) {
							return escalate( mine, 'target-deleted' );
						}
					}
				}
				if ( joinsOnto( mine, other.survivorId, other.field ) ) {
					// Two merges onto one block: theirs joined first, so
					// mine joins after what theirs added.
					return clean(
						withPayload( mine, {
							joinOffset:
								payload.joinOffset +
								( theirs.absorbedLength ?? 0 ),
						} )
					);
				}
				if ( targetsTextOf( mine, other.survivorId, other.field ) ) {
					/*
					 * The absorbed text lands in the field my edit is in.
					 * Usually it lands at the end, behind everything I
					 * touch, and nothing moves. After two merges onto one
					 * block it can land in the middle (see theirsAfter).
					 * Either way it moves my positions like an insert of
					 * the same length, and my own text at that place
					 * stays in front of it.
					 */
					const landed = landedText( theirs );
					if ( landed === null ) {
						return clean( mine );
					}
					if ( type === IntentTypes.EDIT_TEXT ) {
						const reason = force
							? null
							: overlaps( payload.ops, landed );
						if ( reason ) {
							return escalate( mine, reason );
						}
						return clean(
							withPayload( mine, {
								ops: adjust( payload.ops, landed, false ),
							} )
						);
					}
					if ( type === IntentTypes.SPLIT_BLOCK ) {
						return clean(
							withPayload( mine, {
								offset: movePosition(
									landed,
									payload.offset,
									true
								),
							} )
						);
					}
					return clean(
						moveFormatRange( mine, landed ) ?? mine
					);
				}
				return clean( mine );
			}
			// Intents on the absorbed block's OTHER fields (or a wholesale
			// field rewrite) address content the merge dropped — the drop
			// must not silently swallow another actor's work.
			if (
				type === IntentTypes.REPLACE_ATTR_CONTENT ||
				payload.field !== other.field
			) {
				return escalate( mine, 'merge-dropped-field' );
			}
			// The merged field follows the content across the join.
			const join = other.joinOffset;
			if ( type === IntentTypes.SPLIT_BLOCK ) {
				return clean(
					withPayload( mine, {
						syncId: other.survivorId,
						offset: payload.offset + join,
					} )
				);
			}
			if ( type === IntentTypes.EDIT_TEXT ) {
				return clean(
					withPayload( mine, {
						syncId: other.survivorId,
						ops: shift( payload.ops, join ),
					} )
				);
			}
			return clean(
				withPayload( mine, {
					syncId: other.survivorId,
					start: payload.start + join,
					end: payload.end + join,
				} )
			);
		}

		case IntentTypes.EDIT_TEXT: {
			if ( joinsOnto( mine, other.syncId, other.field ) ) {
				return clean(
					withPayload( mine, {
						joinOffset: Math.max(
							0,
							payload.joinOffset + changeLength( other.ops )
						),
					} )
				);
			}
			if ( ! targetsTextOf( mine, other.syncId, other.field ) ) {
				return clean( mine );
			}
			if ( type === IntentTypes.EDIT_TEXT ) {
				const reason = force
					? null
					: overlaps( payload.ops, other.ops );
				if ( reason ) {
					return escalate( mine, reason );
				}
				// Two inserts at one place keep the order the server
				// accepted them in: theirs first.
				const ops = adjust( payload.ops, other.ops, true );
				return ops.length > 0
					? clean( withPayload( mine, { ops } ) )
					: voidOut( mine, 'already-deleted' );
			}
			if ( type === IntentTypes.SPLIT_BLOCK ) {
				if (
					! force &&
					isInsideRemoved( other.ops, payload.offset )
				) {
					return escalate( mine, 'position-in-deleted-range' );
				}
				return clean(
					withPayload( mine, {
						offset: movePosition( other.ops, payload.offset, false ),
					} )
				);
			}
			const moved = moveFormatRange( mine, other.ops );
			return moved ? clean( moved ) : voidOut( mine, 'already-deleted' );
		}

		case IntentTypes.REPLACE_ATTR_CONTENT: {
			// Field-scoped: a wholesale rewrite of one field leaves
			// concurrent edits to the block's other fields untouched.
			if ( targetsTextOf( mine, other.syncId, other.field ) ) {
				return escalate( mine, 'content-replaced' );
			}
			if (
				type === IntentTypes.REPLACE_ATTR_CONTENT &&
				payload.syncId === other.syncId &&
				payload.field === other.field
			) {
				return escalate( mine, 'content-replaced' );
			}
			if ( joinsOnto( mine, other.syncId, other.field ) ) {
				return clean(
					withPayload( mine, { joinOffset: other.newText.length } )
				);
			}
			return clean( mine );
		}

		case IntentTypes.SET_ATTR:
		case IntentTypes.REMOVE_ATTR: {
			const mineIsMapWrite =
				type === IntentTypes.SET_ATTR ||
				type === IntentTypes.REMOVE_ATTR;
			if (
				mineIsMapWrite &&
				payload.syncId === other.syncId &&
				payload.key === other.key
			) {
				// Escalation rule 3: the per-key register saw a write this
				// intent did not observe.
				return escalate( mine, 'attr-conflict' );
			}
			return clean( mine );
		}

		case IntentTypes.SET_PROPERTY: {
			if (
				type === IntentTypes.SET_PROPERTY &&
				payload.name === other.name
			) {
				// Escalation rule 3, entity analog: the per-property register
				// saw a write this intent did not observe.
				return escalate( mine, 'property-conflict' );
			}
			return clean( mine );
		}

		// insert_block, move_block, transform_block, format_text: never
		// invalidate concurrent intents (identity addressing; formats do not
		// shift text).
		default:
			return clean( mine );
	}
}

/**
 * An edit that stands in for one of their rows on my document, where the
 * row itself cannot say what it did there. It moves positions, or removes
 * a block, the way their row did. It is never stored and never applied.
 *
 * @param {Intent}                  theirs  Their row.
 * @param {string}                  type    The stand-in's type.
 * @param {Record<string, unknown>} payload The stand-in's payload.
 * @return {Intent} The stand-in, with their row's envelope.
 */
function standIn( theirs, type, payload ) {
	const {
		absorbedLength: _length,
		textSlices: _slices,
		...envelope
	} = theirs;
	return { ...envelope, type, payload };
}

/**
 * Their edit as it looks after mine: the same change, expressed on the
 * document that already holds my edit. It is never applied to a document.
 * It only moves the positions of whatever the same author made after
 * `mine`, so it has to be right about positions and nothing else.
 *
 * @param {Intent}         theirs Their edit (no parts: see adjustPair).
 * @param {Intent}         mine   My edit (no parts), as it was before it
 *                                was adjusted around theirs.
 * @param {DocumentGetter} getDoc The document just before theirs applied.
 * @return {Intent|null} Their edit after mine, or null when nothing of it
 *                       is left there.
 */
function theirsAfter( theirs, mine, getDoc ) {
	const { type, payload } = theirs;
	const own = mine.payload;

	switch ( mine.type ) {
		case IntentTypes.REMOVE_BLOCK: {
			const removed = locateBlock( getDoc(), own.syncId );
			if ( ! removed ) {
				return theirs;
			}
			/** @param {string} id */
			const isGone = ( id ) => subtreeContains( removed.block, id );
			/*
			 * Their row put a block into what I removed: it joined the
			 * block's text onto a removed block, or moved the block
			 * under one. On my document that block is simply gone.
			 */
			if (
				type === IntentTypes.MERGE_BLOCKS &&
				isGone( payload.survivorId ) &&
				! isGone( payload.absorbedId )
			) {
				return standIn( theirs, IntentTypes.REMOVE_BLOCK, {
					syncId: payload.absorbedId,
				} );
			}
			if (
				type === IntentTypes.MOVE_BLOCK &&
				payload.newParentId !== null &&
				isGone( payload.newParentId ) &&
				! isGone( payload.syncId )
			) {
				return standIn( theirs, IntentTypes.REMOVE_BLOCK, {
					syncId: payload.syncId,
				} );
			}
			// Anything else they did inside what I removed stays as it
			// is. Nothing I made afterwards can count on it.
			return theirs;
		}

		case IntentTypes.SPLIT_BLOCK: {
			const cut = own.offset;
			if ( type === IntentTypes.MERGE_BLOCKS ) {
				if ( joinsOnto( theirs, own.syncId, own.field ) ) {
					// The place their text joins at is in the new block,
					// unless it lies before my cut.
					if ( payload.joinOffset < cut ) {
						return theirs;
					}
					return withPayload( theirs, {
						survivorId: own.newSyncId,
						joinOffset: payload.joinOffset - cut,
					} );
				}
				if (
					payload.absorbedId === own.syncId &&
					payload.field === own.field &&
					theirs.absorbedLength !== undefined
				) {
					// Only the text before the cut is absorbed now.
					return {
						...theirs,
						absorbedLength: Math.min( theirs.absorbedLength, cut ),
					};
				}
				return theirs;
			}
			if ( ! targetsTextOf( theirs, own.syncId, own.field ) ) {
				return theirs;
			}
			if ( type === IntentTypes.SPLIT_BLOCK ) {
				// Their split at the same place stays in the first block:
				// theirs came first, so mine cuts after it.
				if ( payload.offset <= cut ) {
					return theirs;
				}
				return withPayload( theirs, {
					syncId: own.newSyncId,
					offset: payload.offset - cut,
				} );
			}
			if ( type === IntentTypes.EDIT_TEXT ) {
				return splitTextEdit( theirs, cut, own.newSyncId, false ).intent;
			}
			return splitFormatRange( theirs, cut, own.newSyncId );
		}

		case IntentTypes.MERGE_BLOCKS: {
			if ( type === IntentTypes.MERGE_BLOCKS ) {
				if (
					payload.absorbedId === own.absorbedId &&
					payload.survivorId === own.survivorId
				) {
					return null;
				}
				if ( payload.field !== own.field ) {
					return theirs;
				}
				if ( payload.survivorId === own.absorbedId ) {
					// Their survivor is part of mine now.
					return withPayload( theirs, {
						survivorId: own.survivorId,
						joinOffset: payload.joinOffset + own.joinOffset,
					} );
				}
				/*
				 * Two merges onto one block need no change. Theirs
				 * joined first, so on my document their absorbed text
				 * sits where it joined: after the survivor's own text,
				 * and before the text I joined on.
				 */
				return theirs;
			}
			if ( ! targetsAnyTextOf( theirs, own.absorbedId ) ) {
				return theirs;
			}
			if ( payload.field !== own.field ) {
				// My merge dropped the field they changed.
				return null;
			}
			if ( type === IntentTypes.REPLACE_ATTR_CONTENT ) {
				/*
				 * They rewrote the whole text my merge joined on. On my
				 * document that is a rewrite of the joined part, so what
				 * I made in that part afterwards clashes with it.
				 */
				const replaced =
					locateBlock( getDoc(), payload.syncId )?.block.fields[
						payload.field
					]?.text.length ?? 0;
				/** @type {TextOp[]} */
				const ops = [];
				if ( payload.newText !== '' ) {
					ops.push( { insert: payload.newText } );
				}
				if ( replaced > 0 ) {
					ops.push( { delete: replaced } );
				}
				if ( ops.length === 0 ) {
					return null;
				}
				return standIn( theirs, IntentTypes.EDIT_TEXT, {
					syncId: own.survivorId,
					field: own.field,
					ops: shift( ops, own.joinOffset ),
				} );
			}
			const join = own.joinOffset;
			if ( type === IntentTypes.SPLIT_BLOCK ) {
				return withPayload( theirs, {
					syncId: own.survivorId,
					offset: payload.offset + join,
				} );
			}
			if ( type === IntentTypes.EDIT_TEXT ) {
				return withPayload( theirs, {
					syncId: own.survivorId,
					ops: shift( payload.ops, join ),
				} );
			}
			return withPayload( theirs, {
				syncId: own.survivorId,
				start: payload.start + join,
				end: payload.end + join,
			} );
		}

		case IntentTypes.EDIT_TEXT: {
			if ( type === IntentTypes.MERGE_BLOCKS ) {
				if ( joinsOnto( theirs, own.syncId, own.field ) ) {
					// My text at the join stays in front of theirs.
					return withPayload( theirs, {
						joinOffset: movePosition(
							own.ops,
							payload.joinOffset,
							false
						),
					} );
				}
				if (
					payload.absorbedId === own.syncId &&
					payload.field === own.field &&
					theirs.absorbedLength !== undefined
				) {
					return {
						...theirs,
						absorbedLength: Math.max(
							0,
							theirs.absorbedLength + changeLength( own.ops )
						),
					};
				}
				return theirs;
			}
			if ( ! targetsTextOf( theirs, own.syncId, own.field ) ) {
				return theirs;
			}
			if ( type === IntentTypes.EDIT_TEXT ) {
				const ops = adjust( payload.ops, own.ops, false );
				return ops.length > 0 ? withPayload( theirs, { ops } ) : null;
			}
			if ( type === IntentTypes.SPLIT_BLOCK ) {
				// My insert exactly at their cut went to the new block.
				return withPayload( theirs, {
					offset: movePosition( own.ops, payload.offset, true ),
				} );
			}
			return moveFormatRange( theirs, own.ops );
		}

		case IntentTypes.REPLACE_ATTR_CONTENT: {
			if ( joinsOnto( theirs, own.syncId, own.field ) ) {
				return withPayload( theirs, {
					joinOffset: own.newText.length,
				} );
			}
			// My rewrite replaced the text their positions were in.
			return targetsTextOf( theirs, own.syncId, own.field )
				? null
				: theirs;
		}

		// set_attr, remove_attr, set_property, insert_block, move_block,
		// transform_block, format_text: move no positions.
		default:
			return theirs;
	}
}

/**
 * Makes one edit of the parts left after a pair was adjusted. A merge can
 * bring two parts of a text edit into one field: the part that was there
 * already, and the part that came with the absorbed block. Those two
 * become one part.
 *
 * @param {Intent}                                         intent The edit the
 *                                                                parts belong
 *                                                                to.
 * @param {Array<{ part: IntentEnvelope, came: boolean }>} parts  The parts.
 *                                                                `came` is
 *                                                                true for a
 *                                                                part that
 *                                                                changed block.
 * @param {Intent}                                         cause  The edit the
 *                                                                parts were
 *                                                                adjusted
 *                                                                around.
 * @return {Intent|null} The edit, or null when no part is left.
 */
function combineParts( intent, parts, cause ) {
	if (
		cause.type !== IntentTypes.MERGE_BLOCKS ||
		intent.type !== IntentTypes.EDIT_TEXT
	) {
		return fromParts(
			intent,
			parts.map( ( entry ) => entry.part )
		);
	}
	/** @type {IntentEnvelope[]} */
	const combined = [];
	for ( const entry of parts ) {
		const { syncId, field } = entry.part.payload;
		const index = combined.findIndex(
			( part ) =>
				part.payload.syncId === syncId && part.payload.field === field
		);
		if ( index === -1 ) {
			combined.push( entry.part );
			continue;
		}
		const mate = /** @type {Intent} */ ( combined[ index ] );
		const [ front, rest ] = entry.came
			? [ mate, entry.part ]
			: [ entry.part, mate ];
		combined[ index ] = withPayload( mate, {
			ops: joinEdits(
				/** @type {TextOp[]} */ ( front.payload.ops ),
				/** @type {TextOp[]} */ ( rest.payload.ops ),
				cause.payload.joinOffset
			),
		} );
	}
	return fromParts( intent, combined );
}

/**
 * Adjusts two edits made at the same time around each other. The server
 * accepted `theirs` first.
 *
 * The server and a tab both walk their pairs with this one function, so
 * they agree on every outcome.
 *
 * An edit that a split divided has one part per block and field. Its parts
 * were made together and touch different fields, so each part is adjusted
 * by itself and the results are put together again.
 *
 * @param {Intent}         mine    My edit.
 * @param {Intent}         theirs  Their edit, made on the same document.
 * @param {DocumentGetter} getDoc  The document just before theirs applied.
 *                                 Called only when a rule needs it.
 * @param {boolean}        [force] Combine two overlapping text edits the
 *                                 way the library does, without sending
 *                                 mine to review. Only a tab uses it, for
 *                                 an edit that goes around the same
 *                                 person's own edits (see authorAt in
 *                                 client.js). The server never does.
 * @return {PairResult} My edit after theirs, and their edit after mine.
 */
export function adjustPair( mine, theirs, getDoc, force = false ) {
	const myParts = textSliceIntents( mine );
	const theirParts = textSliceIntents( theirs );

	// My edit after theirs: each of my parts goes around every part of
	// theirs.
	/** @type {Array<{ part: IntentEnvelope, came: boolean }>} */
	const kept = [];
	let voidReason = 'already-deleted';
	for ( const part of myParts ) {
		/** @type {Intent|null} */
		let current = part;
		for ( const other of theirParts ) {
			const result = mineAfter( current, other, getDoc, force );
			if ( result.outcome === 'escalate' ) {
				// A set-aside edit is not in the document, so theirs stays
				// as it is.
				return { mine: { ...result, intent: mine }, theirs };
			}
			if ( result.outcome === 'void' ) {
				voidReason = result.reason;
				current = null;
				break;
			}
			current = result.intent;
		}
		if ( current ) {
			for ( const moved of textSliceIntents( current ) ) {
				kept.push( {
					part: moved,
					came: moved.payload.syncId !== part.payload.syncId,
				} );
			}
		}
	}
	/** @type {Intent|null} */
	let mineMoved;
	if ( mine.textSlices ) {
		mineMoved = combineParts( mine, kept, theirs );
		voidReason = 'already-deleted';
	} else {
		// One part went in, so the parts that came out are one edit.
		mineMoved =
			kept.length > 0
				? fromParts(
						mine,
						kept.map( ( entry ) => entry.part )
				  )
				: null;
		if ( kept.length === 1 ) {
			mineMoved = kept[ 0 ].part;
		}
	}

	// Their edit after mine, the same way.
	/** @type {Array<{ part: IntentEnvelope, came: boolean }>} */
	const left = [];
	for ( const part of theirParts ) {
		/** @type {Intent|null} */
		let current = part;
		for ( const own of myParts ) {
			current = theirsAfter( current, own, getDoc );
			if ( current === null ) {
				break;
			}
		}
		if ( current ) {
			for ( const moved of textSliceIntents( current ) ) {
				left.push( {
					part: moved,
					came: moved.payload.syncId !== part.payload.syncId,
				} );
			}
		}
	}
	/** @type {Intent|null} */
	let theirsMoved;
	if ( theirs.textSlices ) {
		theirsMoved = combineParts( theirs, left, mine );
	} else if ( left.length === 1 ) {
		theirsMoved = left[ 0 ].part;
	} else {
		theirsMoved = fromParts(
			theirs,
			left.map( ( entry ) => entry.part )
		);
	}

	return {
		mine: mineMoved ? clean( mineMoved ) : voidOut( mine, voidReason ),
		theirs: theirsMoved,
	};
}

/**
 * Moves one edit past a list of rows, in order. The rows are not changed:
 * use it for an edit that goes in after them.
 *
 * @param {Intent}         intent The edit.
 * @param {MovedRow[]}     rows   The rows, each with its log index.
 * @param {DocumentLookup} docAt  Document at a log position (read-only).
 * @return {RebaseOutcome} The edit after the rows, or how it was settled
 *                         and by which row.
 */
export function moveIntentPast( intent, rows, docAt ) {
	let current = intent;
	for ( const row of rows ) {
		if ( row.intent === null ) {
			continue;
		}
		const pair = adjustPair( current, row.intent, () => docAt( row.seq ) );
		if ( pair.mine.outcome !== 'clean' ) {
			return { ...pair.mine, atSeq: row.seq };
		}
		current = pair.mine.intent;
	}
	return clean( current );
}

/**
 * The first of the author's set-aside edits that an edit counts on, or
 * null. An edit counts on a set-aside one when it reads a field the other
 * wrote, or needs a block the other created.
 *
 * @param {Phantom[]} phantoms The author's edits that are not in the
 *                             document.
 * @param {Intent}    intent   The edit.
 * @return {Phantom|null} The set-aside edit it counts on.
 */
export function dependsOnPhantom( phantoms, intent ) {
	if ( phantoms.length === 0 ) {
		return null;
	}
	const required = requiredTargets( intent );
	const reads = frameReadTargets( intent );
	/** @type {Phantom|null} */
	let found = null;
	for ( const phantom of phantoms ) {
		const counts =
			required.some( ( id ) => phantom.created.includes( id ) ) ||
			reads.some( ( key ) =>
				phantom.writes.some( ( written ) =>
					frameKeysOverlap( written, key )
				)
			);
		if ( counts && ( found === null || phantom.atSeq > found.atSeq ) ) {
			found = phantom;
		}
	}
	return found;
}

/**
 * What a set-aside edit leaves behind for the edits after it.
 *
 * @param {Intent} intent The set-aside edit.
 * @param {number} atSeq  Log index of the row that settled it.
 * @return {Phantom} The record.
 */
export function phantomOf( intent, atSeq ) {
	return {
		intentId: intent.intentId,
		writes: frameWriteTargets( intent ),
		created: createdIds( intent ),
		atSeq,
	};
}

/**
 * Creates a server: the single ordering and trust authority.
 *
 * @param {EngineDocument} initialDoc Genesis document (server-owned).
 * @param {number}         [firstSeq] Engine seq of the initial document
 *                                    (> 0 when reconstructed from a
 *                                    compaction checkpoint).
 * @return {IntentLogServer} Server state.
 */
export function createServer( initialDoc, firstSeq = 0 ) {
	return {
		initialDoc,
		// Engine seq of log[0]; > 0 when initialized from a compaction
		// checkpoint rather than genesis.
		firstSeq,
		log: [],
		proposals: [],
		dispositions: new Map(),
		// seq → document snapshot. Append-only log makes entries permanently
		// valid; callers must treat returned documents as read-only.
		docCache: new Map( [ [ firstSeq, initialDoc ] ] ),
	};
}

/**
 * Document state at a given log position. Cached: computes forward from the
 * nearest earlier snapshot, so repeated ingests stay linear instead of
 * replaying from genesis each time.
 *
 * @param {LogReplica} server Server (or any replica holding a log copy
 *                            and document cache — the client qualifies).
 * @param {number}     seq    Log position (0 = genesis).
 * @return {EngineDocument} Document (read-only — do not mutate).
 */
export function serverDocAt( server, seq ) {
	const cached = server.docCache.get( seq );
	if ( cached ) {
		return cached;
	}
	// The log array holds entries [firstSeq ..); replicas initialized from a
	// checkpoint (server compaction) have firstSeq > 0. Absolute seqs are
	// the public coordinate; array indices are translated here only.
	const firstSeq = server.firstSeq ?? 0;
	let nearest = firstSeq;
	for ( const key of server.docCache.keys() ) {
		if ( key <= seq && key > nearest ) {
			nearest = key;
		}
	}
	const doc = replay(
		/** @type {EngineDocument} */ ( server.docCache.get( nearest ) ),
		server.log.slice( nearest - firstSeq, seq - firstSeq )
	);
	server.docCache.set( seq, doc );
	return doc;
}

/**
 * Groups a batch into atomic units.
 *
 * @param {IntentEnvelope[]} intents Intents in authoring order.
 * @return {IntentEnvelope[][]} Units: contiguous runs sharing a txnId,
 *                              singletons otherwise. Shared by server
 *                              ingest and the client's prediction path so
 *                              both resolve rule 4 identically.
 */
export function groupUnits( intents ) {
	/** @type {IntentEnvelope[][]} */
	const units = [];
	for ( const intent of intents ) {
		const last = units.at( -1 );
		if (
			intent.txnId !== null &&
			last &&
			last[ 0 ].txnId === intent.txnId
		) {
			last.push( intent );
		} else {
			units.push( [ intent ] );
		}
	}
	return units;
}

/**
 * A set-aside edit's record after a later row, for a tab that keeps the
 * record while rows arrive. The record names the fields the edit wrote. A
 * split or a merge moves text to another block, and edits made after the
 * set-aside one move with it. So the record names that block too.
 *
 * The record only grows. It may then name a field the set-aside text is
 * not in, and an edit there goes to review with it. That is the safe side:
 * the other mistake would store text at the wrong place.
 *
 * @param {Phantom} phantom The record.
 * @param {Intent}  row     A row stored after the set-aside edit was made.
 * @return {Phantom} The record: the same one, or a wider copy.
 */
export function followPhantom( phantom, row ) {
	const { payload } = row;
	/** @type {string[]} */
	const added = [];
	if ( row.type === IntentTypes.SPLIT_BLOCK ) {
		const from = fieldFrameKey( payload.syncId, payload.field );
		if (
			phantom.writes.some( ( written ) =>
				frameKeysOverlap( written, from )
			)
		) {
			added.push( fieldFrameKey( payload.newSyncId, payload.field ) );
		}
	} else if ( row.type === IntentTypes.MERGE_BLOCKS ) {
		if (
			phantom.writes.some( ( written ) =>
				frameKeysOverlap( written, payload.absorbedId )
			)
		) {
			added.push( fieldFrameKey( payload.survivorId, payload.field ) );
		}
	}
	const fresh = added.filter( ( key ) => ! phantom.writes.includes( key ) );
	if ( fresh.length === 0 ) {
		return phantom;
	}
	return { ...phantom, writes: [ ...phantom.writes, ...fresh ] };
}

/**
 * The escalated member that settles its unit: the one with the LOWEST
 * trigger position (ties broken by unit order).
 *
 * @template T
 * @template {T & { atSeq: number }} E
 * @param {T[]}                            outcomes    Per-member outcomes
 *                                                     carrying
 *                                                     { outcome|kind, atSeq }.
 * @param {( outcome: T ) => outcome is E} isEscalated ( outcome ) → boolean.
 * @return {E|null} The settling outcome, or null.
 */
export function unitEscalation( outcomes, isEscalated ) {
	/** @type {E|null} */
	let best = null;
	for ( const outcome of outcomes ) {
		if ( ! isEscalated( outcome ) ) {
			continue;
		}
		if ( best === null || outcome.atSeq < best.atSeq ) {
			best = outcome;
		}
	}
	return best;
}

/**
 * Whether the mark a tab put on one of its own unsent edits can be taken
 * (see SetAsideMark). A tab can only use the mark to keep its own edit out
 * of the document, so this checks the shape and that the row it names is
 * there and was written by someone else. An edit that follows one of the
 * tab's own set-aside edits has no such row to name: for that reason only
 * the position is checked.
 *
 * @param {IntentEnvelope}   intent   The marked edit.
 * @param {IntentEnvelope[]} log      Accepted log.
 * @param {number}           firstSeq Engine seq of log[0].
 * @return {boolean} Whether the mark is usable.
 */
export function isValidSetAside( intent, log, firstSeq = 0 ) {
	const mark = intent.setAside;
	if (
		! mark ||
		typeof mark !== 'object' ||
		typeof mark.reason !== 'string' ||
		! SET_ASIDE_MARK_REASONS.has( mark.reason ) ||
		! Number.isInteger( mark.atSeq ) ||
		mark.atSeq < 0 ||
		Object.keys( mark ).length !== 2
	) {
		return false;
	}
	const head = firstSeq + log.length;
	if ( mark.reason === 'dependent-on-escalated' ) {
		return mark.atSeq <= head;
	}
	if ( mark.atSeq < intent.baseSeq || mark.atSeq >= head ) {
		return false;
	}
	const row = log[ mark.atSeq - firstSeq ];
	return row !== undefined && row.actorId !== intent.actorId;
}

/**
 * Whether a tab sent an edit before the answer to its earlier edits was
 * in. A tab sends one group, waits for the answer, and only then sends
 * the next. So no row of its own can sit after the position its new edit
 * names: the edit would have been made on top of that row, and its
 * positions would count it twice.
 *
 * @param {IntentEnvelope}   intent   A fresh edit without a set-aside mark.
 * @param {IntentEnvelope[]} log      Accepted log.
 * @param {number}           firstSeq Engine seq of log[0].
 * @return {boolean} Whether a row by the same author follows the edit's
 *                   position.
 */
export function followsOwnRow( intent, log, firstSeq = 0 ) {
	for ( let i = Math.max( 0, intent.baseSeq - firstSeq ); i < log.length; i++ ) {
		if ( log[ i ].actorId === intent.actorId ) {
			return true;
		}
	}
	return false;
}

/**
 * Plans one tab's batch against a log: THE shared deterministic core.
 *
 * Pure function of (units, log, docAt): no server state, no side effects.
 * The server commits a plan's rows at ingest; a tab runs the SAME function
 * over its copy of the log to forecast what the server will decide for
 * the group it sent. The PHP twin mirrors exactly this function.
 *
 * The walk, for the batch's edits (mine) and the rows stored after the
 * batch's position (theirs):
 *
 *   for each of my edits, in order:
 *       for each of their rows, in order:
 *           adjust the pair
 *           keep my adjusted edit for the next row
 *           keep their adjusted row for my next edit
 *
 * Each edit of the batch was made on the document at its `baseSeq` plus
 * the batch's earlier edits, so their rows are moved past each of my edits
 * before my next edit meets them.
 *
 * What goes to review:
 *
 * - An edit that clashes with one of their rows (adjustPair says why).
 * - A unit (edits marked as one group): all of it, when one member does.
 * - An edit that follows a set-aside edit of this batch: it reads a field
 *   that one wrote, or needs a block that one created
 *   (`dependent-on-escalated`). It was made on text the document does not
 *   have.
 * - An edit the tab marked itself (see SetAsideMark). It is not combined.
 *
 * @param {IntentEnvelope[][]}                units      Batch grouped into
 *                                                       units (groupUnits),
 *                                                       in authoring order.
 * @param {IntentEnvelope[]}                  log        Accepted log (the
 *                                                       batch's intents NOT
 *                                                       included).
 * @param {( seq: number ) => EngineDocument} docAt      ( seq ) → document
 *                                                       at that log position
 *                                                       (read-only).
 * @param {number}                            [firstSeq] Engine seq of
 *                                                       log[0]; callers
 *                                                       guarantee every
 *                                                       intent's baseSeq >=
 *                                                       firstSeq.
 * @return {{ rows: PlanRow[], headDoc: EngineDocument, moved: MovedRow[] }}
 *         { rows, headDoc, moved }. Each row: { intent, disposition,
 *         accepted, proposal } — `accepted` is the adjusted intent to
 *         append (null if not accepted), `proposal` the proposal-lane
 *         record (null if not escalated) carrying the intent as sent and
 *         `atSeq`, the log index of the row that settled it. `moved` holds the rows after the
 *         batch's last position, each as it looks after the batch.
 */
export function planBatch( units, log, docAt, firstSeq = 0 ) {
	/** @type {PlanRow[]} */
	const rows = [];
	let headDoc = docAt( firstSeq + log.length );
	// Their rows after `base`, each moved past the batch's edits so far.
	/** @type {number|null} */
	let base = null;
	/** @type {MovedRow[]} */
	let theirs = [];
	// The batch's own set-aside edits, for the edits that follow them.
	/** @type {Phantom[]} */
	const phantoms = [];

	/** @param {number} baseSeq The next edit's position. */
	const alignTo = ( baseSeq ) => {
		if ( base === null || baseSeq < base ) {
			theirs = log.slice( baseSeq - firstSeq ).map( ( row, index ) => {
				const seq = baseSeq + index;
				return {
					seq,
					intent: pinMerge( row, () => docAt( seq ) ),
				};
			} );
		} else if ( baseSeq > base ) {
			// The author had seen these rows before making the edit.
			theirs = theirs.filter( ( row ) => row.seq >= baseSeq );
		}
		base = baseSeq;
	};

	for ( const unit of units ) {
		const firstWalked = unit.find( ( member ) => ! member.setAside );
		if ( firstWalked ) {
			alignTo( firstWalked.baseSeq );
		}
		// A unit applies whole or not at all, so its walk can be undone.
		/** @type {{ base: number|null, theirs: MovedRow[] }} */
		const before = { base, theirs };
		/** @type {RebaseOutcome[]} */
		const outcomes = [];
		/** @type {Phantom[]} */
		const unitPhantoms = [];

		for ( const intent of unit ) {
			if ( intent.setAside ) {
				outcomes.push( {
					...escalate( intent, intent.setAside.reason ),
					atSeq: intent.setAside.atSeq,
				} );
				continue;
			}
			alignTo( intent.baseSeq );
			const phantom = dependsOnPhantom(
				[ ...phantoms, ...unitPhantoms ].filter(
					( entry ) => intent.baseSeq <= entry.atSeq
				),
				intent
			);
			if ( phantom ) {
				outcomes.push( {
					...escalate( intent, 'dependent-on-escalated' ),
					atSeq: phantom.atSeq,
				} );
				unitPhantoms.push( phantomOf( intent, phantom.atSeq ) );
				continue;
			}
			/** @type {Intent} */
			let current = intent;
			/** @type {RebaseOutcome|null} */
			let settled = null;
			/** @type {MovedRow[]} */
			const next = [];
			for ( let i = 0; i < theirs.length; i++ ) {
				const row = theirs[ i ];
				if ( row.intent === null ) {
					next.push( row );
					continue;
				}
				const pair = adjustPair( current, row.intent, () =>
					docAt( row.seq )
				);
				if ( pair.mine.outcome === 'escalate' ) {
					settled = { ...pair.mine, intent: current, atSeq: row.seq };
					break;
				}
				next.push( { seq: row.seq, intent: pair.theirs } );
				if ( pair.mine.outcome === 'void' ) {
					// Nothing is left of my edit. The rest of their rows
					// stay as they are.
					settled = { ...pair.mine, intent: current, atSeq: row.seq };
					next.push( ...theirs.slice( i + 1 ) );
					break;
				}
				current = pair.mine.intent;
			}
			if ( settled?.outcome === 'escalate' ) {
				// Not in the document: their rows stay as they were.
				unitPhantoms.push( phantomOf( intent, settled.atSeq ) );
			} else {
				theirs = next;
			}
			outcomes.push( settled ?? clean( current ) );
		}

		const escalation = unitEscalation(
			outcomes,
			/**
			 * @param {RebaseOutcome} outcome
			 * @return {outcome is EscalateOutcome} Whether it is set aside.
			 */
			( outcome ) => outcome.outcome === 'escalate'
		);
		if ( escalation ) {
			( { base, theirs } = before );
		}
		for ( let j = 0; j < unit.length; j++ ) {
			const intent = unit[ j ];
			const result = outcomes[ j ];
			/** @type {IntentDisposition|null} */
			let disposition = null;
			/** @type {IntentEnvelope|null} */
			let accepted = null;
			/** @type {IntentProposal|null} */
			let proposal = null;
			if ( escalation ) {
				// The unit escalates together, attributed to its author.
				// Each review item carries the edit as its author sent
				// it: made on the document at its `baseSeq` plus the
				// author's own earlier edits. A reviewer is shown what
				// the author saw.
				disposition = {
					status: 'escalated',
					reason: escalation.reason,
				};
				proposal = {
					intent,
					actorId: intent.actorId,
					reason: escalation.reason,
					atSeq: escalation.atSeq,
				};
				// The tab decided who follows an edit it marked itself.
				if ( ! intent.setAside ) {
					phantoms.push( phantomOf( intent, escalation.atSeq ) );
				}
			} else if ( result.outcome === 'void' ) {
				disposition = { status: 'voided', reason: result.reason };
			} else {
				const applied = applyIntent( headDoc, result.intent );
				headDoc = applied.doc;
				accepted = result.intent;
				disposition =
					applied.disposition.status === 'applied'
						? { status: 'applied' }
						: {
								status: 'voided',
								reason: applied.disposition.reason,
						  };
			}
			rows.push( { intent, disposition, accepted, proposal } );
		}
	}
	return { rows, headDoc, moved: theirs };
}

/**
 * Ingests a batch of intents from one client, in authoring order: plans the
 * fresh intents with planBatch and commits the plan.
 *
 * Contiguous intents sharing a txnId form an atomic unit: if any member
 * escalates, the whole unit escalates and none of it is applied.
 * Ingest is idempotent per intentId (at-least-once transport is safe) —
 * freshness is filtered within units so a redelivered prefix cannot fuse
 * two distinct units.
 *
 * In production, actorId is stamped here from the authenticated request;
 * the prototype trusts the envelope because the simulator plays both roles.
 *
 * @param {IntentLogServer}  server  Server.
 * @param {IntentEnvelope[]} intents Intents in authoring order.
 * @return {IntentDisposition[]} Dispositions, one per intent.
 */
export function serverIngestBatch( server, intents ) {
	// Optional transcript recorder (see tools/generate-planner-vectors.js):
	// captures every ingest batch so a twin implementation can replay the
	// exact call sequence against frozen expectations.
	if ( server.recorder ) {
		server.recorder.push( intents );
	}
	const firstSeq = server.firstSeq ?? 0;
	// Idempotency covers duplicates WITHIN one batch too, not only
	// redeliveries of settled intents: without the in-batch set, a batch
	// containing the same intentId twice would double-apply (the settled
	// map is only populated after planning).
	/** @type {Set<string>} */
	const seenInBatch = new Set();
	const units = groupUnits( intents )
		.map( ( unit ) =>
			unit.filter( ( intent ) => {
				if (
					server.dispositions.has( intent.intentId ) ||
					seenInBatch.has( intent.intentId )
				) {
					return false;
				}
				seenInBatch.add( intent.intentId );
				if ( intent.setAside ) {
					if ( isValidSetAside( intent, server.log, firstSeq ) ) {
						return true;
					}
					server.dispositions.set( intent.intentId, {
						status: 'voided',
						reason: 'invalid-payload',
					} );
					return false;
				}
				if ( followsOwnRow( intent, server.log, firstSeq ) ) {
					// The tab rebuilds its work from what its editor shows.
					server.dispositions.set( intent.intentId, {
						status: 'voided',
						reason: 'stale-base',
					} );
					return false;
				}
				return true;
			} )
		)
		.filter( ( unit ) => unit.length > 0 );
	const { rows, headDoc } = planBatch(
		units,
		server.log,
		( seq ) => serverDocAt( server, seq ),
		firstSeq
	);
	for ( const row of rows ) {
		server.dispositions.set( row.intent.intentId, row.disposition );
		if ( row.proposal ) {
			server.proposals.push( row.proposal );
		}
		if ( row.accepted ) {
			server.log.push( row.accepted );
		}
	}
	server.docCache.set( firstSeq + server.log.length, headDoc );
	// Every intent in the batch was planned now or settled earlier, so the
	// lookup never misses; the cast records that invariant for the checker.
	return /** @type {IntentDisposition[]} */ (
		intents.map( ( intent ) => server.dispositions.get( intent.intentId ) )
	);
}
