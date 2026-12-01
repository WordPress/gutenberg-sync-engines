/**
 * Intent vocabulary and envelope. See SPEC.md.
 *
 * Design principles: identity-addressed (every intent targets a syncId, never
 * a tree position); closed vocabulary with explicit lifecycle operations
 * (split/merge are first-class, never delete+insert); destructive operations
 * are invertible from the document before them; atomic groups via txnId.
 */

import { isValid as isValidOps } from './text-ops.js';

/** @typedef {import('./engine-types').IntentEnvelope} IntentEnvelope */

/**
 * A payload-field validator. Payloads arrive as untrusted, unvalidated
 * input, so predicates inspect `unknown` values.
 *
 * @typedef {(value: unknown) => boolean} PayloadPredicate
 */

/**
 * Envelope fields supplied by the author; intentId and txnId are optional.
 *
 * @typedef {Object} IntentEnvelopeFields
 * @property {string} authorTabId Authoring actor.
 * @property {number} baseSeq     Log position observed when authoring.
 * @property {string} [txnId]     Atomic group id.
 * @property {string} [intentId]  Idempotency key; minted if omitted.
 */

export const IntentTypes = {
	// Map family (the sync-map layer riding the same log).
	SET_ATTR: 'set_attr',
	REMOVE_ATTR: 'remove_attr',
	// Entity family: document-level properties (title, excerpt, …) as
	// per-name registers — the entity analog of the block attr map.
	SET_PROPERTY: 'set_property',
	// Structure family.
	INSERT_BLOCK: 'insert_block',
	REMOVE_BLOCK: 'remove_block',
	MOVE_BLOCK: 'move_block',
	SPLIT_BLOCK: 'split_block',
	MERGE_BLOCKS: 'merge_blocks',
	TRANSFORM_BLOCK: 'transform_block',
	// Text family. One edit carries every insert, delete and rewrite, as
	// Delta steps (see text-ops.js).
	EDIT_TEXT: 'edit_text',
	FORMAT_TEXT: 'format_text',
	// Coarse family (server-agent decomposer fallback).
	REPLACE_ATTR_CONTENT: 'replace_attr_content',
};

/** @type {PayloadPredicate} */
const isString = ( v ) => typeof v === 'string' && v.length > 0;
/** @type {PayloadPredicate} */
const isStringOrNull = ( v ) => v === null || isString( v );
/** @type {PayloadPredicate} */
const isNonNegativeInt = ( v ) =>
	Number.isInteger( v ) && /** @type {number} */ ( v ) >= 0;
/** @type {PayloadPredicate} */
const isBoolean = ( v ) => typeof v === 'boolean';
/** @type {PayloadPredicate} */
const isText = ( v ) => typeof v === 'string';
/** @type {PayloadPredicate} */
const isAny = () => true;

/**
 * Validates a nested block payload (INSERT_BLOCK's `block`), recursively.
 *
 * @param {any} block Candidate block payload — arbitrary, unvalidated
 *                    input walked structurally.
 * @return {boolean} Whether the candidate is a well-formed block payload.
 */
function isBlockPayload( block ) {
	if ( ! block || typeof block !== 'object' ) {
		return false;
	}
	if ( ! isString( block.syncId ) || ! isString( block.blockType ) ) {
		return false;
	}
	if ( block.children && ! block.children.every( isBlockPayload ) ) {
		return false;
	}
	return true;
}

/** @type {Record<string, Record<string, PayloadPredicate>>} */
const PAYLOAD_SCHEMAS = {
	[ IntentTypes.SET_ATTR ]: {
		syncId: isString,
		key: isString,
		value: isAny,
		seenVersion: isNonNegativeInt,
	},
	[ IntentTypes.REMOVE_ATTR ]: {
		syncId: isString,
		key: isString,
		seenVersion: isNonNegativeInt,
	},
	[ IntentTypes.SET_PROPERTY ]: {
		name: isString,
		value: isAny,
		seenVersion: isNonNegativeInt,
	},
	[ IntentTypes.INSERT_BLOCK ]: {
		block: isBlockPayload,
		parentId: isStringOrNull,
		afterSiblingId: isStringOrNull,
	},
	[ IntentTypes.REMOVE_BLOCK ]: {
		syncId: isString,
	},
	[ IntentTypes.MOVE_BLOCK ]: {
		syncId: isString,
		newParentId: isStringOrNull,
		afterSiblingId: isStringOrNull,
	},
	[ IntentTypes.SPLIT_BLOCK ]: {
		syncId: isString,
		field: isString,
		offset: isNonNegativeInt,
		newSyncId: isString,
	},
	[ IntentTypes.MERGE_BLOCKS ]: {
		survivorId: isString,
		absorbedId: isString,
		field: isString,
		joinOffset: isNonNegativeInt,
	},
	[ IntentTypes.TRANSFORM_BLOCK ]: {
		syncId: isString,
		newBlockType: isString,
	},
	[ IntentTypes.EDIT_TEXT ]: {
		syncId: isString,
		field: isString,
		ops: isValidOps,
	},
	[ IntentTypes.FORMAT_TEXT ]: {
		syncId: isString,
		field: isString,
		start: isNonNegativeInt,
		end: isNonNegativeInt,
		format: isString,
		on: isBoolean,
	},
	[ IntentTypes.REPLACE_ATTR_CONTENT ]: {
		syncId: isString,
		field: isString,
		newText: isText,
		seenVersion: isNonNegativeInt,
	},
};

export const TEXT_INTENT_TYPES = new Set( [
	IntentTypes.EDIT_TEXT,
	IntentTypes.FORMAT_TEXT,
] );

/**
 * Creates a validated, frozen intent.
 *
 * @param {string}                  type     One of IntentTypes.
 * @param {Record<string, unknown>} payload  Type-specific payload (see
 *                                           PAYLOAD_SCHEMAS).
 * @param {IntentEnvelopeFields}    envelope Envelope fields. `authorTabId` is,
 *                                           in production, stamped
 *                                           server-side from the
 *                                           authenticated request, never
 *                                           trusted from the client.
 * @return {IntentEnvelope} Frozen intent.
 */
export function createIntent( type, payload, envelope ) {
	const schema = PAYLOAD_SCHEMAS[ type ];
	if ( ! schema ) {
		throw new TypeError( `Unknown intent type: ${ type }` );
	}
	// Normalization: field-scoped intents default to the `content` field.
	// The frozen payload always carries the field explicitly.
	if ( 'field' in schema && payload.field === undefined ) {
		payload = { ...payload, field: 'content' };
	}
	for ( const [ field, predicate ] of Object.entries( schema ) ) {
		if ( ! ( field in payload ) || ! predicate( payload[ field ] ) ) {
			throw new TypeError(
				`Invalid payload field "${ field }" for intent type "${ type }"`
			);
		}
	}
	const extraneous = Object.keys( payload ).filter(
		( field ) => ! ( field in schema )
	);
	if ( extraneous.length ) {
		throw new TypeError(
			`Extraneous payload fields for "${ type }": ${ extraneous.join(
				', '
			) }`
		);
	}
	if (
		type === IntentTypes.FORMAT_TEXT &&
		/** @type {number} */ ( payload.end ) <
			/** @type {number} */ ( payload.start )
	) {
		throw new TypeError( `Range end before start for "${ type }"` );
	}
	if ( type === IntentTypes.FORMAT_TEXT && payload.end === payload.start ) {
		throw new TypeError( `Empty range for "${ type }"` );
	}
	if ( ! envelope || ! isString( envelope.authorTabId ) ) {
		throw new TypeError( 'Envelope requires an authorTabId' );
	}
	if ( ! isNonNegativeInt( envelope.baseSeq ) ) {
		throw new TypeError( 'Envelope requires a non-negative baseSeq' );
	}
	return Object.freeze( {
		intentId: envelope.intentId ?? globalThis.crypto.randomUUID(),
		authorTabId: envelope.authorTabId,
		baseSeq: envelope.baseSeq,
		txnId: envelope.txnId ?? null,
		type,
		payload: Object.freeze( { ...payload } ),
	} );
}

/**
 * Returns a copy of an intent with a transformed payload (used by rebase).
 * Envelope fields are preserved verbatim — attribution survives transforms.
 *
 * @param {IntentEnvelope}          intent         Source intent.
 * @param {Record<string, unknown>} payloadChanges Payload fields to override.
 * @return {IntentEnvelope} Frozen transformed intent.
 */
export function withPayload( intent, payloadChanges ) {
	return Object.freeze( {
		...intent,
		payload: Object.freeze( { ...intent.payload, ...payloadChanges } ),
	} );
}
