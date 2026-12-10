/**
 * Reads the updates a tab sends, the way the server does.
 *
 * A tab sends an edit without the fields the server can fill in itself
 * (`sentEditUpdate` in `src/replica/replica.ts`). The server's part is
 * `decode_updates()` in the PHP engine. A test server that takes a tab's
 * updates must fill the fields in the same way.
 */

import { INTENT_LOG_UPDATE_TYPES } from '../../src/engines/intent-log-session';
import type { EngineUpdate } from '../../src/registry/types';

/**
 * The content of each update, in order. An edit gets back what the tab
 * left out:
 *
 * - `authorTabId`: the sender.
 * - `txnId`: null when it is missing.
 * - `baseSeq`: the one of the edit before it in the request when it is
 *   missing.
 *
 * @param updates     The updates of one request.
 * @param authorTabId Who sent the request.
 * @return The content of each update.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Tests read the content as the edit or the message they expect.
export function readSentUpdates(
	updates: EngineUpdate[],
	authorTabId: string
): any[] {
	let previousBaseSeq: number | null = null;

	return updates.map( ( update ) => {
		const content = JSON.parse( update.data );

		if ( INTENT_LOG_UPDATE_TYPES.INTENT !== update.type ) {
			return content;
		}

		if ( 'number' === typeof content.baseSeq ) {
			previousBaseSeq = content.baseSeq;
		} else if ( null !== previousBaseSeq ) {
			content.baseSeq = previousBaseSeq;
		}

		return {
			...content,
			authorTabId: content.authorTabId ?? authorTabId,
			txnId: content.txnId ?? null,
		};
	} );
}
