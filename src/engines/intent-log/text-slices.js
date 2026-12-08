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
export function textSliceIntents( intent ) {
	if ( ! intent.textSlices ) {
		return [ intent ];
	}
	const { textSlices, ...envelope } = intent;
	return textSlices.map( ( payload ) => ( { ...envelope, payload } ) );
}

/**
 * One edit made of several parts. The payload stays as it was, so a
 * reviewer still sees what the author selected.
 *
 * @param {IntentEnvelope}   intent Original intent.
 * @param {IntentEnvelope[]} slices The parts.
 * @return {IntentEnvelope} One edit with several effects.
 */
export function withTextSlices( intent, slices ) {
	return {
		...intent,
		textSlices: slices.flatMap( ( slice ) =>
			textSliceIntents( slice ).map( ( part ) => part.payload )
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
		const { textSlices: _dropped, ...envelope } = intent;
		return { ...envelope, payload: parts[ 0 ].payload };
	}
	return withTextSlices( intent, parts );
}
