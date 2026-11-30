/**
 * A tab's side of the engine. See SPEC.md ("The tab").
 *
 * A tab keeps a copy of the rows it has received (`log`, up to `cursor`)
 * and one list of the edits the server has not answered (`outbox`). It
 * sends ONE group of edits, waits for the answer, and only then sends the
 * next group.
 *
 * - The group that was sent (`sent`) stays exactly as sent. The server
 *   adjusts it around the rows the tab had not seen. The tab runs the
 *   same function, planBatch, over the same rows as they arrive, so it
 *   knows what the server will decide: its forecast.
 * - The edits not yet sent are adjusted HERE, each time a row arrives.
 *   They are rewritten in place, so when they are sent they count only on
 *   the rows the tab has seen and on the edits sent with them.
 *
 * An unsent edit can clash with a row the tab already has. The server
 * will never see that clash, because the edit is sent with a position
 * after that row. So the tab decides it: the edit gets a set-aside mark
 * (see SetAsideMark) and the server stores it as a review item.
 *
 * The document the person sees (`doc`) is the confirmed document plus the
 * forecast of the sent group plus the unsent edits.
 *
 * The editor can be behind: rows have arrived that it does not show yet.
 * `unshown` holds those rows, each as it applies on top of what the editor
 * shows. An edit that comes from the editor is adjusted around them
 * before it joins the list (authorShown).
 */

import { cloneDocument } from './document.js';
import { applyIntent } from './reducer.js';
import {
	adjustPair,
	dependsOnPhantom,
	followPhantom,
	groupUnits,
	phantomOf,
	pinMerge,
	planBatch,
	serverDocAt,
	serverIngestBatch,
} from './rebase.js';

/** @typedef {import('./engine-types').ClientReplica} ClientReplica */
/** @typedef {import('./engine-types').EngineDocument} EngineDocument */
/** @typedef {import('./engine-types').IntentDisposition} IntentDisposition */
/** @typedef {import('./engine-types').IntentEnvelope} IntentEnvelope */
/** @typedef {import('./engine-types').IntentLogServer} IntentLogServer */
/** @typedef {import('./engine-types').MovedRow} MovedRow */
/** @typedef {import('./engine-types').Phantom} Phantom */
/** @typedef {import('./engine-types').SetAsideMark} SetAsideMark */

/**
 * One flushed intent's predicted vs actual disposition, for the
 * simulator's prediction oracle.
 *
 * @typedef {Object} FlushReportRow
 * @property {string}                 intentId  Intent id.
 * @property {IntentDisposition|null} predicted The client's prediction.
 * @property {IntentDisposition}      [actual]  The server's disposition.
 */

/**
 * Creates a client replica.
 *
 * @param {string}         actorId    Actor id.
 * @param {EngineDocument} initialDoc Genesis document.
 * @param {number}         [firstSeq] Engine seq of the initial document (> 0 when
 *                                    bootstrapping from a server checkpoint).
 * @return {ClientReplica} Client state.
 */
export function createClient( actorId, initialDoc, firstSeq = 0 ) {
	return {
		actorId,
		cursor: firstSeq,
		online: true,
		outbox: [],
		sent: null,
		nextIntent: 0,
		// Verbatim copy of the observed log entries [firstSeq ..), plus the
		// same seq → document cache shape the server uses (serverDocAt works
		// on both). firstSeq > 0 when initialized from a server compaction
		// checkpoint, or after trimClientLog().
		firstSeq,
		// Lowest seq the log must stay sliceable from, beyond what the
		// sent group and the editor need (see trimClientLog); null imposes
		// nothing.
		retainFrom: null,
		shownSeq: firstSeq,
		unshown: [],
		phantoms: [],
		dropped: [],
		log: [],
		docCache: new Map( [ [ firstSeq, cloneDocument( initialDoc ) ] ] ),
		baseDoc: cloneDocument( initialDoc ),
		doc: cloneDocument( initialDoc ),
		// intentId → predicted disposition, from the latest refresh.
		predictions: /** @type {Map<string, IntentDisposition>} */ ( new Map() ),
	};
}

/**
 * @param {ClientReplica}  client Client.
 * @param {IntentEnvelope} intent An unanswered edit.
 * @return {boolean} Whether the edit was sent and has no answer.
 */
const isSent = ( client, intent ) =>
	client.sent !== null && client.sent.pending.has( intent.intentId );

/**
 * An edit with a set-aside mark, at the position it clashed.
 *
 * @param {IntentEnvelope} intent  The edit, as adjusted so far.
 * @param {string}         reason  Why it is set aside.
 * @param {number}         atSeq   Log index of the row that settled it.
 * @param {number}         baseSeq The position its payload holds at.
 * @return {IntentEnvelope} The marked edit.
 */
function withSetAside( intent, reason, atSeq, baseSeq ) {
	return Object.freeze( {
		...intent,
		baseSeq,
		setAside: Object.freeze( { reason, atSeq } ),
	} );
}

/**
 * The record of a set-aside edit (see phantomOf), brought up to the tab's
 * position: the fields it names follow the splits and merges other people
 * stored since the edit was made. The unsent edits were moved by those
 * rows too, so the two can be compared.
 *
 * @param {ClientReplica}  client Client.
 * @param {IntentEnvelope} intent The set-aside edit.
 * @param {number}         atSeq  Log index of the row that settled it.
 * @param {number}         from   The position the edit holds at.
 * @return {Phantom} The record.
 */
function phantomAtCursor( client, intent, atSeq, from ) {
	let phantom = phantomOf( intent, atSeq );
	const start = Math.max( from, client.firstSeq );
	for ( let seq = start; seq < client.cursor; seq++ ) {
		const row = client.log[ seq - client.firstSeq ];
		if ( row.actorId !== client.actorId ) {
			phantom = followPhantom( phantom, row );
		}
	}
	return phantom;
}

/**
 * Builds the document the person sees and the forecast for every
 * unanswered edit: the confirmed document, then the sent group as the
 * server will store it, then the unsent edits.
 *
 * @param {ClientReplica} client Client.
 */
function refresh( client ) {
	let doc = client.baseDoc;
	/** @type {Map<string, IntentDisposition>} */
	const predictions = new Map();
	const { sent } = client;
	if ( sent ) {
		for ( const row of sent.rows ) {
			if ( ! sent.pending.has( row.intent.intentId ) ) {
				continue;
			}
			predictions.set( row.intent.intentId, row.disposition );
			if ( row.accepted ) {
				( { doc } = applyIntent( doc, row.accepted ) );
			}
		}
	}
	for ( const intent of client.outbox ) {
		if ( isSent( client, intent ) ) {
			continue;
		}
		if ( intent.setAside ) {
			predictions.set( intent.intentId, {
				status: 'escalated',
				reason: intent.setAside.reason,
			} );
			continue;
		}
		const applied = applyIntent( doc, intent );
		doc = applied.doc;
		predictions.set( intent.intentId, applied.disposition );
	}
	client.doc = doc;
	client.predictions = predictions;
}

/**
 * Marks the unit that holds one unsent edit as set aside, and after it
 * every later unsent edit that counts on a marked one.
 *
 * @param {ClientReplica} client  Client.
 * @param {number}        index   Outbox index of the edit that clashed.
 * @param {string}        reason  Why.
 * @param {number}        atSeq   Log index of the row that settled it.
 * @param {number}        baseSeq The position the edits' payloads hold at.
 */
function markUnit( client, index, reason, atSeq, baseSeq ) {
	const { outbox } = client;
	const { txnId } = outbox[ index ];
	let from = index;
	let to = index;
	if ( txnId !== null ) {
		while (
			from > 0 &&
			outbox[ from - 1 ].txnId === txnId &&
			! isSent( client, outbox[ from - 1 ] )
		) {
			from--;
		}
		while ( to + 1 < outbox.length && outbox[ to + 1 ].txnId === txnId ) {
			to++;
		}
	}
	for ( let i = from; i <= to; i++ ) {
		if ( outbox[ i ].setAside ) {
			continue;
		}
		outbox[ i ] = withSetAside( outbox[ i ], reason, atSeq, baseSeq );
		client.phantoms.push(
			phantomAtCursor( client, outbox[ i ], atSeq, baseSeq )
		);
	}
	markDependents( client, to + 1, baseSeq );
}

/**
 * Marks every unsent edit from `from` on that counts on one of the tab's
 * own set-aside edits: it was made on text the document does not have.
 *
 * @param {ClientReplica} client  Client.
 * @param {number}        from    Outbox index to start at.
 * @param {number}        baseSeq The position the edits' payloads hold at.
 */
function markDependents( client, from, baseSeq ) {
	for ( let i = from; i < client.outbox.length; i++ ) {
		const intent = client.outbox[ i ];
		if ( intent.setAside || isSent( client, intent ) ) {
			continue;
		}
		const phantom = dependsOnPhantom( client.phantoms, intent );
		if ( phantom ) {
			// Marks the rest of its unit too, and goes on from there.
			markUnit(
				client,
				i,
				'dependent-on-escalated',
				phantom.atSeq,
				baseSeq
			);
			return;
		}
	}
}

/**
 * Works out what the server will decide for the sent group, from the rows
 * the tab holds. Does nothing once an answer has arrived: the server had
 * decided the whole group by then.
 *
 * @param {ClientReplica} client Client.
 * @return {MovedRow[]|null} The rows after the group's position, each as it
 *                           looks after the group. Null when there is no
 *                           forecast to make.
 */
function forecast( client ) {
	const { sent } = client;
	if ( ! sent || sent.frozen ) {
		return null;
	}
	const plan = planBatch(
		groupUnits( sent.members ),
		client.log,
		( seq ) => serverDocAt( client, seq ),
		client.firstSeq
	);
	sent.rows = plan.rows;
	// The group's edits that will be set aside are not in the document.
	const ids = new Set( sent.members.map( ( member ) => member.intentId ) );
	client.phantoms = client.phantoms.filter(
		( phantom ) => ! ids.has( phantom.intentId )
	);
	for ( const row of plan.rows ) {
		if ( row.proposal ) {
			client.phantoms.push(
				phantomAtCursor(
					client,
					row.intent,
					row.proposal.atSeq,
					row.intent.baseSeq
				)
			);
		}
	}
	return sent.members.some( ( member ) => ! member.setAside )
		? plan.moved
		: null;
}

/**
 * Adjusts the unsent edits around one row, in place, and returns the row
 * as it looks after them. An unsent edit that clashes with the row gets a
 * set-aside mark, with its unit and with the edits that count on it.
 *
 * @param {ClientReplica} client Client.
 * @param {MovedRow}      row    The row, already moved past the sent group.
 * @return {IntentEnvelope|null} The row after every unanswered edit.
 */
function walkUnsent( client, row ) {
	let image = row.intent;
	const { outbox } = client;
	const getDoc = () => serverDocAt( client, row.seq );
	let index = 0;
	while ( index < outbox.length && image !== null ) {
		if ( isSent( client, outbox[ index ] ) || outbox[ index ].setAside ) {
			index++;
			continue;
		}
		// One unit at a time: it is set aside whole, or not at all.
		let end = index + 1;
		const { txnId } = outbox[ index ];
		while (
			txnId !== null &&
			end < outbox.length &&
			outbox[ end ].txnId === txnId
		) {
			end++;
		}
		const imageBefore = image;
		/** @type {Array<IntentEnvelope|null>} */
		const rewritten = [];
		/** @type {string|null} */
		let clash = null;
		/** @type {Array<{ intent: IntentEnvelope, reason: string }>} */
		const dropped = [];
		for ( let i = index; i < end && clash === null; i++ ) {
			const member = outbox[ i ];
			if ( member.setAside || image === null ) {
				rewritten.push( member );
				continue;
			}
			const pair = adjustPair( member, image, getDoc );
			if ( pair.mine.outcome === 'escalate' ) {
				clash = pair.mine.reason;
			} else if ( pair.mine.outcome === 'void' ) {
				dropped.push( { intent: member, reason: pair.mine.reason } );
				rewritten.push( null );
				image = pair.theirs;
			} else {
				rewritten.push( pair.mine.intent );
				image = pair.theirs;
			}
		}
		if ( clash !== null ) {
			// The unit is not in the document, so the row stays as it was.
			image = imageBefore;
			markUnit( client, index, clash, row.seq, row.seq );
			index = end;
			continue;
		}
		client.dropped.push( ...dropped );
		const kept = rewritten.flatMap( ( member ) =>
			member ? [ member ] : []
		);
		outbox.splice( index, end - index, ...kept );
		index += kept.length;
	}
	return image;
}

/**
 * Takes rows written by other people.
 *
 * @param {ClientReplica}    client Client.
 * @param {IntentEnvelope[]} rows   The rows, starting at the cursor.
 */
function receiveOthers( client, rows ) {
	const startSeq = client.cursor;
	client.log.push( ...rows );
	client.cursor += rows.length;
	// The records of set-aside edits follow the new rows.
	client.phantoms = client.phantoms.map( ( phantom ) =>
		rows.reduce( followPhantom, phantom )
	);

	const { sent } = client;
	if ( sent && sent.frozen ) {
		/*
		 * An answer for the group has arrived, and now a row by someone
		 * else. The server stores a group's rows together, so a member
		 * that is still unanswered was not stored: it is not in the
		 * document. Its answer is on its way.
		 */
		for ( const row of sent.rows ) {
			if ( sent.pending.has( row.intent.intentId ) && row.accepted ) {
				row.accepted = null;
				row.disposition = { status: 'voided', reason: 'not-stored' };
				client.phantoms.push(
					phantomAtCursor(
						client,
						row.intent,
						startSeq,
						row.intent.baseSeq
					)
				);
			}
		}
	}

	const moved =
		forecast( client ) ??
		rows.map( ( row, index ) => ( {
			seq: startSeq + index,
			intent: pinMerge( row, () =>
				serverDocAt( client, startSeq + index )
			),
		} ) );
	// Unsent edits that count on a sent edit the server will set aside.
	markDependents( client, 0, startSeq );

	for ( const row of moved ) {
		if ( row.seq < startSeq ) {
			continue;
		}
		const image = walkUnsent( client, row );
		if ( image !== null ) {
			client.unshown.push( { seq: row.seq, intent: image } );
		}
	}
}

/**
 * Drops log entries (and cached documents) the replica can never need
 * again: nothing below the sent group's position is read by a forecast,
 * nothing below the document the editor shows is read when one of its
 * edits is adjusted, and nothing below `retainFrom`. Without this the
 * tab's log copy grows for the lifetime of the session.
 *
 * @param {ClientReplica} client Client.
 */
export function trimClientLog( client ) {
	let floor = Math.min( client.cursor, client.shownSeq );
	if ( client.sent ) {
		for ( const member of client.sent.members ) {
			floor = Math.min( floor, member.baseSeq );
		}
	}
	floor = Math.min( floor, client.retainFrom ?? floor );
	if ( floor <= client.firstSeq ) {
		return;
	}
	const floorDoc = serverDocAt( client, floor );
	client.log = client.log.slice( floor - client.firstSeq );
	client.firstSeq = floor;
	client.docCache = new Map( [
		[ floor, floorDoc ],
		[ client.cursor, client.baseDoc ],
	] );
}

/**
 * Queues an edit made on the document the person sees (`client.doc`) and
 * applies it there.
 *
 * `fromEditor` says where the edit came from. An edit typed in the editor
 * is on screen already. An edit made by other code (a review decision, an
 * undo) is not: the editor shows it only after the next write, so it joins
 * the list of what the editor has not shown.
 *
 * @param {ClientReplica}  client       Client.
 * @param {IntentEnvelope} intent       Intent (authored against client.doc).
 * @param {boolean}        [fromEditor] Whether the editor shows the edit
 *                                      already.
 * @return {IntentDisposition} Local apply disposition.
 */
export function authorIntent( client, intent, fromEditor = true ) {
	client.outbox.push( intent );
	const { doc, disposition } = applyIntent( client.doc, intent );
	client.doc = doc;
	client.predictions.set( intent.intentId, disposition );
	if ( ! fromEditor ) {
		client.unshown.push( { seq: null, intent } );
	}
	return disposition;
}

/**
 * Queues edits that were made on the document the EDITOR shows, in order.
 * The editor can be behind: rows have arrived that it does not show yet.
 * Each edit is adjusted around those rows before it joins the list, so it
 * holds on the newest document like every other unsent edit.
 *
 * An edit that clashes with one of those rows is set aside by the tab
 * (see SetAsideMark). So is an edit made on top of one of the tab's own
 * set-aside edits that the editor still shows. Edits given together with
 * one `txnId` are set aside together.
 *
 * @param {ClientReplica}    client  Client.
 * @param {IntentEnvelope[]} intents The edits, each made on top of the one
 *                                   before.
 * @return {IntentEnvelope[]} The edits as they joined the list. An edit
 *                            that came to nothing is left out (see
 *                            `client.dropped`).
 */
export function authorShown( client, intents ) {
	/** @type {IntentEnvelope[]} */
	const authored = [];
	for ( const unit of groupUnits( intents ) ) {
		const unshownBefore = client.unshown;
		/** @type {IntentEnvelope[]} */
		const moved = [];
		/** @type {Array<{ intent: IntentEnvelope, reason: string }>} */
		const dropped = [];
		/** @type {SetAsideMark|null} */
		let clash = null;
		for ( const intent of unit ) {
			/** @type {IntentEnvelope|null} */
			let current = intent;
			const next = [];
			for ( let i = 0; i < client.unshown.length; i++ ) {
				const entry = client.unshown[ i ];
				if ( entry.intent === null ) {
					continue;
				}
				const { seq } = entry;
				const pair = adjustPair( current, entry.intent, () =>
					seq === null ? client.doc : serverDocAt( client, seq )
				);
				if ( pair.mine.outcome === 'escalate' ) {
					// A clash with one of the tab's own edits has no row
					// to name.
					clash =
						seq === null
							? {
									reason: 'dependent-on-escalated',
									atSeq: client.cursor,
							  }
							: { reason: pair.mine.reason, atSeq: seq };
					break;
				}
				next.push( { seq, intent: pair.theirs } );
				if ( pair.mine.outcome === 'void' ) {
					dropped.push( { intent, reason: pair.mine.reason } );
					next.push( ...client.unshown.slice( i + 1 ) );
					current = null;
					break;
				}
				current = pair.mine.intent;
			}
			if ( clash ) {
				break;
			}
			if ( current ) {
				/*
				 * Was the edit made on top of one of the tab's own
				 * set-aside edits that the editor still shows? The edit
				 * is on the newest document now, where the records of
				 * those edits are kept, so the two name the same blocks.
				 */
				const phantom = dependsOnPhantom( client.phantoms, current );
				if ( phantom ) {
					clash = {
						reason: 'dependent-on-escalated',
						atSeq: phantom.atSeq,
					};
					break;
				}
				moved.push( current );
			}
			client.unshown = next;
		}
		if ( clash ) {
			// The unit is set aside whole: the rows stay as they were, and
			// every member is kept as it was made, on the document the
			// editor showed.
			client.unshown = unshownBefore;
			for ( const intent of unit ) {
				const marked = withSetAside(
					intent,
					clash.reason,
					clash.atSeq,
					client.shownSeq
				);
				client.outbox.push( marked );
				client.phantoms.push(
					phantomAtCursor(
						client,
						marked,
						clash.atSeq,
						client.shownSeq
					)
				);
				client.predictions.set( marked.intentId, {
					status: 'escalated',
					reason: clash.reason,
				} );
				authored.push( marked );
			}
			continue;
		}
		client.dropped.push( ...dropped );
		for ( const intent of moved ) {
			const stamped = Object.freeze( {
				...intent,
				baseSeq: client.cursor,
			} );
			client.outbox.push( stamped );
			const applied = applyIntent( client.doc, stamped );
			client.doc = applied.doc;
			client.predictions.set( stamped.intentId, applied.disposition );
			authored.push( stamped );
		}
	}
	return authored;
}

/**
 * Queues edits that were worked out on the STORED document at an older
 * log position: the reverse of an edit, for undo. Each edit is moved past
 * everything since that position before it joins the list.
 *
 * - A row by someone else: the usual rules. A clash sets the edit aside
 *   (see SetAsideMark).
 * - The tab's own later rows and its unanswered edits: the edit is
 *   combined with them the way the library does, never sent to review.
 *   Undo reverses the newest edit first, so the tab's own later edits are
 *   reversed already and cancel out along the way. A rule the library has
 *   no part in (a block that edit removed, say) is passed over.
 *
 * The edits do not come from the editor, so they join the list of what it
 * has not shown. Edits given with one `txnId` are set aside together.
 *
 * @param {ClientReplica}    client  Client.
 * @param {IntentEnvelope[]} intents The edits, each made on the stored
 *                                   document at `seq`, independent of each
 *                                   other.
 * @param {number}           seq     The log position.
 * @return {IntentEnvelope[]} The edits as they joined the list. An edit
 *                            that came to nothing is left out (see
 *                            `client.dropped`).
 */
export function authorAt( client, intents, seq ) {
	const from = Math.min( Math.max( seq, client.firstSeq ), client.cursor );
	/** @type {IntentEnvelope[]} */
	const authored = [];
	for ( const unit of groupUnits( intents ) ) {
		/** @type {IntentEnvelope[]} */
		const moved = [];
		/** @type {Array<{ intent: IntentEnvelope, reason: string }>} */
		const dropped = [];
		/** @type {(SetAsideMark & { index: number })|null} */
		let clash = null;
		for ( let index = 0; index < unit.length && ! clash; index++ ) {
			/** @type {IntentEnvelope|null} */
			let current = unit[ index ];
			for ( let at = from; at < client.cursor && current; at++ ) {
				const stored = client.log[ at - client.firstSeq ];
				const getDoc = () => serverDocAt( client, at );
				const row = pinMerge( stored, getDoc );
				if ( row === null ) {
					continue;
				}
				const own = stored.actorId === client.actorId;
				const pair = adjustPair( current, row, getDoc, own );
				if ( pair.mine.outcome === 'escalate' ) {
					if ( own ) {
						continue;
					}
					clash = { reason: pair.mine.reason, atSeq: at, index };
					moved.push( current );
					break;
				}
				if ( pair.mine.outcome === 'void' ) {
					dropped.push( {
						intent: unit[ index ],
						reason: pair.mine.reason,
					} );
					current = null;
					break;
				}
				current = pair.mine.intent;
			}
			if ( clash || ! current ) {
				continue;
			}
			// The tab's unanswered edits, on top of the stored rows.
			let doc = client.baseDoc;
			/** @type {IntentEnvelope[]} */
			const pending = [];
			for ( const row of client.sent?.rows ?? [] ) {
				if (
					row.accepted &&
					client.sent?.pending.has( row.intent.intentId )
				) {
					pending.push( row.accepted );
				}
			}
			for ( const intent of client.outbox ) {
				if ( ! isSent( client, intent ) && ! intent.setAside ) {
					pending.push( intent );
				}
			}
			for ( const own of pending ) {
				const before = doc;
				const row = pinMerge( own, () => before );
				doc = applyIntent( doc, own ).doc;
				if ( row === null ) {
					continue;
				}
				const pair = adjustPair( current, row, () => before, true );
				if ( pair.mine.outcome === 'escalate' ) {
					continue;
				}
				if ( pair.mine.outcome === 'void' ) {
					dropped.push( {
						intent: unit[ index ],
						reason: pair.mine.reason,
					} );
					current = null;
					break;
				}
				current = pair.mine.intent;
			}
			if ( current ) {
				moved.push( current );
			}
		}
		if ( clash ) {
			// The unit is set aside whole. The member that clashed is
			// kept as it looked when it met the row, the others as made.
			const { reason, atSeq, index } = clash;
			unit.forEach( ( intent, i ) => {
				const marked =
					i === index
						? withSetAside( moved[ moved.length - 1 ], reason, atSeq, atSeq )
						: withSetAside( intent, reason, atSeq, from );
				client.outbox.push( marked );
				client.predictions.set( marked.intentId, {
					status: 'escalated',
					reason,
				} );
				authored.push( marked );
			} );
			continue;
		}
		client.dropped.push( ...dropped );
		for ( const intent of moved ) {
			const stamped = Object.freeze( {
				...intent,
				baseSeq: client.cursor,
			} );
			client.outbox.push( stamped );
			const applied = applyIntent( client.doc, stamped );
			client.doc = applied.doc;
			client.predictions.set( stamped.intentId, applied.disposition );
			client.unshown.push( { seq: null, intent: stamped } );
			authored.push( stamped );
		}
	}
	return authored;
}

/**
 * Notes that the editor now shows the document at a log position. With
 * the cursor, it shows the document the person should see (`client.doc`),
 * and nothing is left to show.
 *
 * @param {ClientReplica} client Client.
 * @param {number}        seq    The position.
 */
export function setShown( client, seq ) {
	const shown = Math.min( Math.max( seq, client.firstSeq ), client.cursor );
	client.shownSeq = shown;
	if ( shown >= client.cursor ) {
		client.unshown = [];
		// The editor no longer shows the tab's set-aside edits.
		client.phantoms = [];
		return;
	}
	let last = -1;
	client.unshown.forEach( ( entry, index ) => {
		if ( entry.seq !== null && entry.seq < shown ) {
			last = index;
		}
	} );
	client.unshown = client.unshown.slice( last + 1 );
	client.phantoms = client.phantoms.filter(
		( phantom ) => phantom.atSeq >= shown
	);
}

/**
 * Hands over the next group to send: every unsent edit, or the first
 * `count`. Nothing while an earlier group has no answer. The edits count
 * as sent from this call on, and are sent again unchanged when the
 * connection is lost.
 *
 * Each edit is stamped with the tab's position: its payload holds on the
 * rows the tab has seen, plus the group's earlier edits. An edit with a
 * set-aside mark keeps the position it clashed at.
 *
 * @param {ClientReplica} client  Client.
 * @param {number}        [count] How many edits to send at most.
 * @return {IntentEnvelope[]} The group, as it goes to the server.
 */
export function takeToSend( client, count = Infinity ) {
	if ( client.sent || client.outbox.length === 0 || count < 1 ) {
		return [];
	}
	const size = Math.min( count, client.outbox.length );
	const members = client.outbox.slice( 0, size ).map( ( intent ) =>
		intent.setAside
			? intent
			: Object.freeze( { ...intent, baseSeq: client.cursor } )
	);
	client.outbox.splice( 0, size, ...members );
	client.sent = {
		members,
		pending: new Set( members.map( ( member ) => member.intentId ) ),
		rows: [],
		frozen: false,
	};
	forecast( client );
	return members;
}

/**
 * Takes an unanswered edit off the list.
 *
 * @param {ClientReplica} client   Client.
 * @param {string}        intentId The edit's id.
 * @return {boolean} Whether the edit was in the list.
 */
function removePending( client, intentId ) {
	const index = client.outbox.findIndex(
		( intent ) => intent.intentId === intentId
	);
	if ( index === -1 ) {
		return false;
	}
	client.outbox.splice( index, 1 );
	const { sent } = client;
	if ( sent && sent.pending.delete( intentId ) ) {
		// An answer is in: the server has decided the whole group.
		sent.frozen = true;
		if ( sent.pending.size === 0 ) {
			client.sent = null;
		}
	}
	return true;
}

/**
 * Takes the server's answer for an edit that got no row: it was set aside
 * or thrown away. (An accepted edit is answered by its row, see
 * clientReceive.)
 *
 * @param {ClientReplica}     client      Client.
 * @param {string}            intentId    The edit's id.
 * @param {IntentDisposition} disposition The server's answer.
 * @return {boolean} Whether the edit was unanswered.
 */
export function clientSettle( client, intentId, disposition ) {
	const row = client.sent?.rows.find(
		( entry ) => entry.intent.intentId === intentId
	);
	const wasSent = client.sent?.pending.has( intentId ) ?? false;
	if ( ! removePending( client, intentId ) ) {
		return false;
	}
	if ( wasSent && row?.accepted && disposition.status !== 'applied' ) {
		/*
		 * The forecast had this edit in the document, and the server kept
		 * it out (it holds markup for approval, or refused the edit).
		 * What was typed on top of it and is not sent yet goes to review.
		 */
		client.phantoms.push(
			phantomAtCursor(
				client,
				row.intent,
				client.cursor,
				row.intent.baseSeq
			)
		);
		markDependents( client, 0, client.cursor );
	}
	refresh( client );
	return true;
}

/**
 * Takes an unanswered edit back: it is no longer sent, and no longer part
 * of the document the person sees.
 *
 * @param {ClientReplica} client   Client.
 * @param {string}        intentId The edit's id.
 * @return {boolean} Whether the edit was unanswered.
 */
export function withdrawIntent( client, intentId ) {
	if ( ! removePending( client, intentId ) ) {
		return false;
	}
	client.unshown = client.unshown.filter(
		( entry ) => entry.seq !== null || entry.intent?.intentId !== intentId
	);
	client.phantoms = client.phantoms.filter(
		( phantom ) => phantom.intentId !== intentId
	);
	refresh( client );
	return true;
}

/**
 * Builds the document and the forecast again from the lists. For an owner
 * that changed them by hand.
 *
 * @param {ClientReplica} client Client.
 */
export function replanClient( client ) {
	forecast( client );
	refresh( client );
}

/**
 * The tab's forecast for an unanswered edit: what the server will decide.
 * Exact for the sent group once the tab holds every row the server held
 * when it decided.
 *
 * @param {ClientReplica} client   Client.
 * @param {string}        intentId Intent id.
 * @return {IntentDisposition|null} Predicted disposition.
 */
export function predictedDisposition( client, intentId ) {
	return client.predictions.get( intentId ) ?? null;
}

/**
 * Takes new rows, in order — the same code path for one row or for the
 * rows of hours offline.
 *
 * A row of the tab's own sent group is the answer to that edit. Any other
 * row is someone else's: the forecast for the sent group is made again
 * with it, and the unsent edits are adjusted around it.
 *
 * @param {ClientReplica}    client   Client.
 * @param {IntentEnvelope[]} entries  New log entries, starting at client.cursor.
 * @param {number}           startSeq Log index of entries[0] (=== client.cursor).
 */
export function clientReceive( client, entries, startSeq ) {
	if ( startSeq !== client.cursor ) {
		throw new Error(
			`clientReceive: entries start at ${ startSeq }, cursor is ${ client.cursor }`
		);
	}
	const isAnswer = ( /** @type {IntentEnvelope} */ entry ) =>
		client.sent !== null && client.sent.pending.has( entry.intentId );
	let index = 0;
	while ( index < entries.length ) {
		if ( isAnswer( entries[ index ] ) ) {
			const entry = entries[ index ];
			const row = client.sent?.rows.find(
				( forecastRow ) => forecastRow.intent.intentId === entry.intentId
			);
			if ( row && ! row.accepted ) {
				// The forecast had it set aside, and it is stored after
				// all.
				client.phantoms = client.phantoms.filter(
					( phantom ) => phantom.intentId !== entry.intentId
				);
			}
			client.log.push( entry );
			client.cursor++;
			removePending( client, entry.intentId );
			index++;
			continue;
		}
		let end = index + 1;
		while ( end < entries.length && ! isAnswer( entries[ end ] ) ) {
			end++;
		}
		receiveOthers( client, entries.slice( index, end ) );
		index = end;
	}
	client.baseDoc = serverDocAt( client, client.cursor );
	refresh( client );
	trimClientLog( client );
}

/**
 * Catches the client up to the server head (adjusting pending work),
 * without sending anything. Models a poll or reconnect that receives
 * before it sends.
 *
 * @param {IntentLogServer} server Server.
 * @param {ClientReplica}   client Client.
 */
export function catchUp( server, client ) {
	clientReceive(
		client,
		server.log.slice( client.cursor - ( server.firstSeq ?? 0 ) ),
		client.cursor
	);
}

/**
 * Hands the server's answers for the sent group to the client: the rows up
 * to the head (its own accepted edits among them), then the outcome of
 * every member that got no row.
 *
 * @param {IntentLogServer} server Server.
 * @param {ClientReplica}   client Client.
 */
export function takeAnswers( server, client ) {
	catchUp( server, client );
	if ( ! client.sent ) {
		return;
	}
	for ( const member of client.sent.members ) {
		const disposition = server.dispositions.get( member.intentId );
		if ( disposition && client.sent?.pending.has( member.intentId ) ) {
			clientSettle( client, member.intentId, disposition );
		}
	}
}

/**
 * Full sync cycle with an answer that comes at once: catch up, send every
 * unsent edit as one group, check the forecast, take the answer.
 *
 * @param {IntentLogServer} server Server.
 * @param {ClientReplica}   client Client.
 * @return {FlushReportRow[]} Per-intent { intentId, predicted, actual } for the
 *                            flushed batch, for the prediction oracle.
 */
export function flushClient( server, client ) {
	if ( client.sent ) {
		// The earlier group is sent again and answered first.
		serverIngestBatch( server, client.sent.members );
		takeAnswers( server, client );
	}
	catchUp( server, client );
	const batch = takeToSend( client );
	/** @type {FlushReportRow[]} */
	const report = batch.map( ( intent ) => ( {
		intentId: intent.intentId,
		predicted: predictedDisposition( client, intent.intentId ),
	} ) );
	const dispositions = serverIngestBatch( server, batch );
	for ( let i = 0; i < report.length; i++ ) {
		report[ i ].actual = dispositions[ i ];
	}
	takeAnswers( server, client );
	return report;
}
