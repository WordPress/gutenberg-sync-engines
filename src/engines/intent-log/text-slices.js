/**
 * The parts of one edit that a split divided, one per block and field.
 * No document metadata is needed: the retained log records ownership changes.
 */

/** @typedef {import('./engine-types').IntentEnvelope} IntentEnvelope */

/**
 * The parts of an edit as plain edits, in stored order. Each part touches
 * its own block and field, so the order does not change the result.
 *
 * @param {IntentEnvelope} intent Accepted or predicted intent.
 * @return {IntentEnvelope[]} Plain intents sharing the original envelope.
 */
export function payloadPartIntents( intent ) {
	if ( ! intent.payloadParts ) {
		return [ intent ];
	}
	const { payloadParts, ...envelope } = intent;
	return payloadParts.map( ( payload ) => ( { ...envelope, payload } ) );
}

/**
 * One edit made of several parts. The payload stays as it was, so a
 * reviewer still sees what the author selected.
 *
 * @param {IntentEnvelope}   intent Original intent.
 * @param {IntentEnvelope[]} slices The parts.
 * @return {IntentEnvelope} One edit with several effects.
 */
export function withPayloadParts( intent, slices ) {
	return {
		...intent,
		payloadParts: slices.flatMap( ( slice ) =>
			payloadPartIntents( slice ).map( ( part ) => part.payload )
		),
	};
}

/**
 * An edit from the parts left of it: the part itself when there is one,
 * one edit with several parts when there are more, null when none is left.
 *
 * @param {IntentEnvelope}   intent Original intent.
 * @param {IntentEnvelope[]} parts  The parts, each a plain intent.
 * @return {IntentEnvelope|null} The edit.
 */
export function fromParts( intent, parts ) {
	if ( parts.length === 0 ) {
		return null;
	}
	if ( parts.length === 1 ) {
		const { payloadParts: _dropped, ...envelope } = intent;
		return { ...envelope, payload: parts[ 0 ].payload };
	}
	return withPayloadParts( intent, parts );
}
