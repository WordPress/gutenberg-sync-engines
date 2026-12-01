/**
 * Internal dependencies
 */
import {
	authorAt,
	authorIntent,
	authorShown,
	clientReceive,
	clientSettle,
	createClient,
	predictedDisposition,
	setShown,
	takeToSend,
	withdrawIntent,
} from '../engines/intent-log/client.js';
import { createIntent } from '../engines/intent-log/intents.js';
import type {
	EngineDocument,
	IntentDisposition,
	IntentEnvelope,
} from '../engines/intent-log/engine-types';
import type { EngineDisposition, EngineUpdate } from '../registry/types';

/*
 * One room's state in the browser, for the intent-log engine.
 *
 * It holds the document the server confirmed, the history it still needs,
 * the document the person sees (the confirmed one plus their unanswered
 * edits), and ONE list of everything the server has not answered yet: the
 * outgoing list. Nothing else holds unsent work. A transport asks this
 * object what to send and tells it when a connection was lost.
 *
 * Edits go out one group at a time. A group is sent, and no new edit is
 * sent until every edit of the group has its answer. The edits that wait
 * are adjusted around each row that arrives, so when their turn comes they
 * count only on rows this tab has seen (see the core's client.js).
 *
 * The states:
 *
 * - no document: before the first document, or after the room was started
 *   over.
 * - in step: a document, and no unanswered edit.
 * - waiting: a document, and at least one unanswered edit.
 * - reset waiting: the server sent a newer whole copy of the document (a
 *   reset), and an edit that was sent has no answer yet. Only that answer
 *   says whether the new copy holds the edit, so the copy is taken when the
 *   answers are in, or when RESET_WAIT_LIMIT_MS has passed.
 *
 * How edits are combined is the core's business (src/engines/intent-log/).
 * This file decides when the core's functions run and what is sent.
 */

/**
 * Wire kinds, matching WP_Intent_Log_Engine::UPDATE_TYPE_*.
 */
export const INTENT_LOG_UPDATE_TYPES = {
	INTENT: 'intent',
	PARKED: 'parked',
	RESOLVED: 'resolved',
	SNAPSHOT: 'snapshot',
	VOIDED: 'voided',
	// Client-sent only, never stored: cancels edits the server has not
	// accepted yet (undo of an edit that is still on its way).
	CANCEL: 'cancel',
} as const;

/**
 * How long a reset waits for the answers to edits that were sent. After
 * that, an edit with no answer is treated as refused and built again on
 * the new copy. If the server had stored it after all, its text is there
 * twice. That is better than losing it.
 */
export const RESET_WAIT_LIMIT_MS = 10000;

/** How many closed review items the replica remembers (see below). */
const RECENTLY_CLOSED_LIMIT = 256;

/**
 * An escalated intent parked in the proposal lane, as received. The engine
 * enriches rows with the settlement seq, a server timestamp, and a short
 * excerpt of the target field at escalation time (context for review).
 */
export interface IntentLogProposal {
	intent: IntentEnvelope;
	actorId: string;
	reason: string;
	/** Log index of the entry that settled it (planner escalations). */
	atSeq?: number;
	at?: number;
	time?: number;
	context?: { excerpt?: string };
}

/** A proposal's terminal state, as received. */
export interface IntentLogResolution {
	proposalId: string;
	resolution: 'restored' | 'dismissed';
	resolvedBy?: string;
	time?: number;
}

/**
 * An accepted edit as the server stores and relays it: the edit, plus the
 * room's position after it. The first edit of a room has 1.
 */
interface StoredIntent extends IntentEnvelope {
	seq?: number;
}

/**
 * The server's answer for an update it could read an id from. Every
 * update this replica sends has one.
 */
interface IdentifiedDisposition extends EngineDisposition {
	intentId: string;
}

/**
 * The outcome the core knows for a server answer to an edit.
 *
 * @param status The answer's status.
 * @return `applied`, `escalated`, or `voided` for anything else.
 */
function toCoreStatus(
	status: EngineDisposition[ 'status' ]
): IntentDisposition[ 'status' ] {
	if ( 'applied' === status || 'escalated' === status ) {
		return status;
	}

	return 'voided';
}

/**
 * Whether an answer names its update by id. The server answers an update
 * with no readable id by its place in the request, and this replica never
 * sends such an update.
 *
 * @param disposition The server's answer for one update.
 */
function hasIntentId(
	disposition: EngineDisposition
): disposition is IdentifiedDisposition {
	return typeof disposition.intentId === 'string';
}

/**
 * A settled outcome surfaced to disposition listeners, joined with the
 * planner's local prediction when one existed.
 */
export interface SettledDisposition extends IdentifiedDisposition {
	predicted?: IntentDisposition | null;
}

/**
 * The local effect lost when the server refuses edits because it no longer
 * holds the history they were made against (stale-base acks).
 */
export interface StaleBaseRecovery {
	/** The document without the refused edits. */
	base: EngineDocument;
	/** The same document with them. */
	target: EngineDocument;
	/** The log position to author the difference at. */
	seq: number;
}

/** The four states of a replica (see the top of this file). */
export type ReplicaState =
	| 'no-document'
	| 'in-step'
	| 'waiting'
	| 'reset-waiting';

/**
 * Where an entry of the outgoing list stands.
 *
 * - `not-sent`: no connection has carried it. The server cannot have it.
 * - `in-flight`: the current connection carried it and no answer is here.
 * - `send-again`: a connection that was lost carried it. The server may
 *   have it. Only its answer can tell.
 * - `refused`: the server refused it while a reset waits. It stays in the
 *   list, and on screen, until the reset is taken and it is built again.
 */
export type OutgoingMark = 'not-sent' | 'in-flight' | 'send-again' | 'refused';

type OutgoingKind = 'intent' | 'resolved' | 'cancel';

const textEncoder = new TextEncoder();

interface OutgoingEntry {
	kind: OutgoingKind;
	id: string;
	/**
	 * What goes to the server. An edit has none until it is sent: until
	 * then it is still adjusted around the rows that arrive, and the core
	 * holds its current form.
	 */
	update: EngineUpdate | null;
	/**
	 * An edit as the core handed it out for sending. `update` is its form
	 * when it is sent by itself. Behind another edit in a request it can
	 * go without its `baseSeq` (see `sentEditUpdate`), and that form is
	 * built for each request.
	 */
	edit?: IntentEnvelope;
	/** Byte length of the update's data. */
	dataSize: number;
	/** What the update adds to a request: its JSON form plus a comma. */
	cost: number;
	mark: OutgoingMark;
}

/**
 * The update that carries an edit, without the fields the server can
 * fill in itself:
 *
 * - `actorId`: the server writes its own from the login and the tab.
 * - `txnId` when it is null, which is what the server takes a missing
 *   one to be.
 * - `baseSeq` when the edit before it in the same request has the same
 *   one. The server gives an edit with no `baseSeq` the one of the edit
 *   before it. The first edit of a request always states its own.
 *
 * @param intent          The edit, as the core holds it.
 * @param previousBaseSeq The `baseSeq` of the edit before it in the
 *                        request, or null when it is the first.
 * @return The update to send.
 */
function sentEditUpdate(
	intent: IntentEnvelope,
	previousBaseSeq: number | null
): EngineUpdate {
	const { intentId, actorId: _actorId, baseSeq, txnId, ...rest } = intent;
	const sent: Record< string, unknown > = { intentId };

	if ( baseSeq !== previousBaseSeq ) {
		sent.baseSeq = baseSeq;
	}

	if ( null !== txnId ) {
		sent.txnId = txnId;
	}

	return {
		data: JSON.stringify( { ...sent, ...rest } ),
		type: INTENT_LOG_UPDATE_TYPES.INTENT,
	};
}

/**
 * The update that carries an edit sent by itself, with its sizes. An edit
 * that follows another one in a request can be a little shorter than
 * this (see `sentEditUpdate`), so the sizes are never too small.
 *
 * @param intent The edit, as it goes to the server.
 * @return The update, the byte length of its data, and what it adds to a
 *         request.
 */
function editUpdate( intent: IntentEnvelope ): {
	update: EngineUpdate;
	dataSize: number;
	cost: number;
} {
	const update = sentEditUpdate( intent, null );

	return {
		update,
		dataSize: textEncoder.encode( update.data ).length,
		cost: textEncoder.encode( JSON.stringify( update ) ).length + 1,
	};
}

/**
 * How many verdicts told from a row are remembered, to not tell them a
 * second time when an answer repeats one.
 */
const TOLD_BY_ROW_LIMIT = 500;

/**
 * The answer a stored row gives to the edit it belongs to.
 *
 * @param type    The row's type.
 * @param decoded The row's content.
 * @return The answer, or null when the row is no answer to an edit.
 */
function answerInRow(
	type: string,
	decoded: Record< string, unknown >
): IdentifiedDisposition | null {
	if ( INTENT_LOG_UPDATE_TYPES.INTENT === type ) {
		if ( 'string' !== typeof decoded.intentId ) {
			return null;
		}

		return { intentId: decoded.intentId, status: 'applied' };
	}

	if ( INTENT_LOG_UPDATE_TYPES.VOIDED === type ) {
		if ( 'string' !== typeof decoded.intentId ) {
			return null;
		}

		return {
			intentId: decoded.intentId,
			status: 'voided',
			reason: String( decoded.reason ?? 'voided' ),
		};
	}

	if ( INTENT_LOG_UPDATE_TYPES.PARKED === type ) {
		const parked = decoded as Partial< IntentLogProposal >;

		if ( 'string' !== typeof parked.intent?.intentId ) {
			return null;
		}

		return {
			intentId: parked.intent.intentId,
			status: 'escalated',
			reason: parked.reason,
		};
	}

	return null;
}

/** What a replica tells its owner. Every member is called synchronously. */
export interface ReplicaEvents {
	/** The document changed, or may have. */
	change: () => void;
	/** An entry can be sent now. `dataSize` is its data's byte length. */
	workWaiting: ( dataSize: number ) => void;
	/** Accepted edits joined the history, each with its position. */
	acceptedRows: (
		rows: Array< { seq: number; entry: IntentEnvelope } >
	) => void;
	/** The server answered one update. */
	settled: ( settled: SettledDisposition ) => void;
	/** A set-aside edit arrived, from any author. */
	proposal: ( proposal: IntentLogProposal ) => void;
	/** The review list changed. */
	proposalsChange: () => void;
	/** The replica took a newer whole copy, or the room started over. */
	reset: () => void;
	/** Refused edits to build again (see StaleBaseRecovery). */
	recovery: ( recovery: StaleBaseRecovery ) => void;
}

type CoreClient = ReturnType< typeof createClient >;

/** An edit to queue: its type and payload. */
export interface AuthoredEdit {
	type: string;
	payload: Record< string, unknown >;
}

/** One room's state. See the top of this file. */
export interface Replica {
	getState: () => ReplicaState;

	/** The core's state, for reads. Null before the first document. */
	getClient: () => CoreClient | null;

	/** Takes the rows of one answer, in order. */
	receive: ( updates: EngineUpdate[] ) => void;

	/** Takes the server's answers for updates this replica sent. */
	receiveAnswers: ( answers: EngineDisposition[] ) => void;

	/** Takes the room's newest position, sent after a request stored edits. */
	receiveHeadSeq: ( seq: number ) => void;

	/** Whether a row is missing. True is given once. */
	takeRestartRequest: () => boolean;

	/** Drops everything: the room starts over from its first row. */
	restart: () => void;

	/**
	 * Queues one edit made on the document the person sees, by code
	 * other than the editor.
	 */
	author: (
		type: string,
		payload: Record< string, unknown >,
		options?: { txnId?: string }
	) => IntentEnvelope;

	/**
	 * Queues edits made on the document the person sees, by code other
	 * than the editor. Each is made on top of the one before. `shown`
	 * says the editor shows their content already.
	 */
	authorHead: (
		intents: AuthoredEdit[],
		options?: { txnId?: string; shown?: boolean }
	) => IntentEnvelope[];

	/**
	 * Queues edits that come from the editor: they were made on the
	 * document the editor shows, which can be behind (see setShownSeq).
	 * An edit that came to nothing is left out of the result, and
	 * `settled` is told.
	 */
	authorShown: (
		intents: AuthoredEdit[],
		options?: { txnId?: string }
	) => IntentEnvelope[];

	/**
	 * Queues edits worked out on the stored document at an older
	 * position (the reverse of an edit, for undo).
	 */
	authorAt: (
		intents: AuthoredEdit[],
		options: { seq: number; txnId?: string }
	) => IntentEnvelope[];

	/**
	 * Runs a function that queues several edits, and tells the transport
	 * about them once, afterwards. Edits made together (one `txnId`) must
	 * be in the list together when the transport takes what waits, or
	 * they go out in separate requests.
	 */
	together: ( work: () => void ) => void;

	/** Takes back edits that have no answer. All of them, or none. */
	cancel: ( intentIds: string[] ) => boolean;

	resolveProposal: (
		proposalId: string,
		resolution: 'restored' | 'dismissed'
	) => void;

	/**
	 * The updates to send now, oldest first, within a size budget. They
	 * count as in flight from this call on.
	 */
	takeToSend: ( limit: { maxBytes: number } ) => EngineUpdate[];

	/** Whether `takeToSend` would return anything. */
	hasWorkToSend: () => boolean;

	/**
	 * Everything the server has not answered, as it would be sent now.
	 * For telling the person what is lost when the room is given up.
	 */
	getUnansweredUpdates: () => EngineUpdate[];

	/**
	 * The connection that carried the in-flight updates is gone. They are
	 * sent again on the next one.
	 */
	connectionLost: () => void;

	/** The outgoing list, for tests and the inspector. */
	getOutgoing: () => Array< {
		kind: OutgoingKind;
		id: string;
		mark: OutgoingMark;
	} >;

	/** The edits the server has not answered. */
	getUnansweredCount: () => number;

	/** The unanswered edits this replica expects to be set aside. */
	getPredictedSetAside: () => IntentEnvelope[];

	/**
	 * How often an edit that was given up after the reset limit turned
	 * out to be stored by the server, so its text may be there twice.
	 */
	getDoubledAfterResetCount: () => number;

	setShownSeq: ( seq: number ) => void;
	setUndoRetainSeq: ( seq: number | null ) => void;
	getBootstrapSeq: () => number | null;
	getProposals: () => IntentLogProposal[];
	getOpenProposals: () => IntentLogProposal[];

	/** Stops the reset timer. */
	destroy: () => void;
}

/**
 * Creates one room's replica.
 *
 * @param actorId The actor id this tab's edits carry.
 * @param events  What the replica tells its owner.
 * @return The replica.
 */
export function createReplica(
	actorId: string,
	events: ReplicaEvents
): Replica {
	let client: CoreClient | null = null;
	let bootstrapSeq: number | null = null;
	let outgoing: OutgoingEntry[] = [];

	/*
	 * Whether an editor has said what it shows (see setShownSeq). A room
	 * without an editor shows nothing late, so everything counts as
	 * shown.
	 */
	let editorAttached = false;
	// Whether a group of edits was sent and not fully answered, when the
	// core was last looked at (see afterCore).
	let wasGroupOpen = false;
	// Calls of `together` that are running, and the size of the largest
	// update they have kept from the transport so far.
	let togetherDepth = 0;
	let heldAnnouncement: number | null = null;
	/*
	 * The undo history's retention pin, kept apart from shownSeq: neither
	 * can make the replica drop rows the other still needs.
	 */
	let undoRetainSeq: number | null = null;

	/*
	 * The review items that are open, and the ones this tab decided and
	 * the server has not confirmed yet (`resolvedIds`). An item leaves
	 * the list when its decision is confirmed.
	 */
	let proposals: IntentLogProposal[] = [];
	// Conflicts found while building refused edits again exist only in
	// this tab. The server no longer holds what they clash with.
	const localProposalIds = new Set< string >();
	const resolvedIds = new Set< string >();
	/*
	 * The items closed last, newest at the end. A transport can deliver a
	 * row twice within a short window, and the row of an item that was
	 * closed must not open it again. Only that window needs covering, so
	 * the memory is short.
	 */
	let recentlyClosed: string[] = [];

	/*
	 * A reset that waits for answers, the rows that arrived behind it, and
	 * the timer that ends the wait.
	 */
	let waitingReset: {
		update: EngineUpdate;
		seq: number;
		kept: EngineUpdate[];
		timer: ReturnType< typeof setTimeout >;
	} | null = null;

	// Set when a stored row turns out to be missing.
	let restartWanted = false;

	// What refused edits had changed, to hand over once the rows of the
	// current answer are in.
	let recoveries: Array< {
		base: EngineDocument;
		target: EngineDocument;
		proposals: IntentLogProposal[];
	} > = [];

	// Edits given up when the reset limit passed (see RESET_WAIT_LIMIT_MS).
	let givenUp = new Set< string >();
	/**
	 * The verdicts this replica told its owner from a row, by edit id.
	 * The server sends no answer for those. When one comes anyway and
	 * says the same, the owner is not told twice.
	 */
	const toldByRow = new Map< string, EngineDisposition[ 'status' ] >();
	/**
	 * Rows that arrived behind a waiting reset and are the server's
	 * answer to an edit this tab sent. They are taken as answers when the
	 * rows of the call are done (see `receive`).
	 */
	let rowAnswers: IdentifiedDisposition[] = [];
	let doubledAfterReset = 0;

	const findEntry = (
		kind: OutgoingKind,
		id: string
	): OutgoingEntry | undefined =>
		outgoing.find( ( entry ) => entry.kind === kind && entry.id === id );

	/**
	 * Takes an entry off the outgoing list.
	 *
	 * @param kind The entry's kind.
	 * @param id   The entry's id.
	 * @return Whether the entry was in the list.
	 */
	const removeEntry = ( kind: OutgoingKind, id: string ): boolean => {
		const before = outgoing.length;

		outgoing = outgoing.filter(
			( entry ) => ! ( entry.kind === kind && entry.id === id )
		);

		return outgoing.length !== before;
	};

	/**
	 * Adds an entry to the outgoing list as not sent, and says so, unless
	 * a reset waits: nothing new is sent then.
	 *
	 * @param entry The entry.
	 */
	const addEntry = (
		entry: Pick<
			OutgoingEntry,
			'kind' | 'id' | 'update' | 'dataSize' | 'cost'
		>
	): void => {
		outgoing.push( { ...entry, mark: 'not-sent' } );

		if ( ! waitingReset ) {
			announceWork( entry.dataSize );
		}
	};

	/**
	 * Says that work can be sent. While a call of `together` runs, it
	 * says so once, when the call is over. A transport takes what waits
	 * the moment it hears of it, and edits made together must be there
	 * together by then.
	 *
	 * @param dataSize The byte length of the waiting update's data.
	 */
	function announceWork( dataSize: number ): void {
		if ( togetherDepth > 0 ) {
			heldAnnouncement = Math.max( heldAnnouncement ?? 0, dataSize );

			return;
		}

		events.workWaiting( dataSize );
	}

	/**
	 * Runs a function that queues work, and tells the transport about
	 * that work once, afterwards.
	 *
	 * @param work The function.
	 */
	function together( work: () => void ): void {
		togetherDepth++;

		try {
			work();
		} finally {
			togetherDepth--;

			if ( 0 === togetherDepth && null !== heldAnnouncement ) {
				const dataSize = heldAnnouncement;

				heldAnnouncement = null;
				events.workWaiting( dataSize );
			}
		}
	}

	/**
	 * Adds an edit to the outgoing list.
	 *
	 * @param intent The edit.
	 */
	const addEdit = ( intent: IntentEnvelope ): void => {
		const { dataSize, cost } = editUpdate( intent );

		addEntry( {
			kind: 'intent',
			id: intent.intentId,
			update: null,
			dataSize,
			cost,
		} );
	};

	/**
	 * Adds a review decision or a cancellation to the outgoing list.
	 *
	 * @param kind  The entry's kind.
	 * @param id    The entry's id.
	 * @param type  The update's wire kind.
	 * @param value The update's content.
	 */
	const addMessage = (
		kind: OutgoingKind,
		id: string,
		type: string,
		value: object
	): void => {
		const update: EngineUpdate = { data: JSON.stringify( value ), type };

		addEntry( {
			kind,
			id,
			update,
			dataSize: textEncoder.encode( update.data ).length,
			cost: textEncoder.encode( JSON.stringify( update ) ).length + 1,
		} );
	};

	/**
	 * Brings the outgoing list in step with the core after it changed:
	 * an edit the core no longer holds is answered, and leaves the list.
	 * An edit that came to nothing before it was sent gets its answer
	 * here, because the server will never see it.
	 *
	 * Also says when the next group can go out: the answer to the group
	 * before it is in.
	 */
	const afterCore = (): void => {
		if ( ! client ) {
			return;
		}

		const unanswered = new Set(
			client.outbox.map( ( intent ) => intent.intentId )
		);
		const dropped = client.dropped;

		client.dropped = [];
		outgoing = outgoing.filter(
			( entry ) => 'intent' !== entry.kind || unanswered.has( entry.id )
		);

		for ( const { intent, reason } of dropped ) {
			events.settled( {
				intentId: intent.intentId,
				status: 'voided',
				reason,
				predicted: null,
			} );
		}

		if ( ! editorAttached ) {
			setShown( client, client.cursor );
		}

		const groupOpen = ! mayOpenGroup();

		if ( wasGroupOpen && ! groupOpen ) {
			const next = outgoing.find(
				( entry ) =>
					'intent' === entry.kind && 'not-sent' === entry.mark
			);

			if ( next ) {
				announceWork( next.dataSize );
			}
		}

		wasGroupOpen = groupOpen;
	};

	/**
	 * Tells the owner the verdict a row gave to one of this tab's edits.
	 *
	 * @param verdict   The verdict.
	 * @param predicted What this replica expected, read before the row
	 *                  was taken.
	 */
	const tellFromRow = (
		verdict: IdentifiedDisposition,
		predicted: IntentDisposition | null
	): void => {
		toldByRow.set( verdict.intentId, verdict.status );

		// Only the newest ones can still get an answer.
		if ( toldByRow.size > TOLD_BY_ROW_LIMIT ) {
			const [ oldest ] = toldByRow.keys();

			toldByRow.delete( oldest );
		}

		events.settled( { ...verdict, predicted } );
	};

	/**
	 * Whether a new group of edits may go out: the group before it is
	 * answered, no reset waits, and no cancellation is on its way. The
	 * answer to a cancellation says whether the server had stored the
	 * edit after all, and the next group must be made on top of that.
	 */
	function mayOpenGroup(): boolean {
		return (
			null !== client &&
			null === client.sent &&
			! waitingReset &&
			! outgoing.some( ( entry ) => 'cancel' === entry.kind )
		);
	}

	/**
	 * Whether an edit that was sent has no answer yet.
	 */
	const awaitsAnswers = (): boolean =>
		outgoing.some(
			( entry ) =>
				'intent' === entry.kind &&
				( 'in-flight' === entry.mark || 'send-again' === entry.mark )
		);

	/**
	 * Clamps a shown seq into the range edits can be made at, and skips
	 * the run of own entries above it: those are already part of what the
	 * editor shows.
	 *
	 * @param seq Candidate shown seq.
	 * @return The seq to record.
	 */
	const resolveShownSeq = ( seq: number ): number => {
		if ( ! client ) {
			return seq;
		}

		let resolved = Math.min(
			Math.max( seq, client.firstSeq ),
			client.cursor
		);

		while (
			resolved < client.cursor &&
			client.log[ resolved - client.firstSeq ]?.actorId === actorId
		) {
			resolved++;
		}

		return resolved;
	};

	/**
	 * Works out how much history the core must keep beyond what it needs
	 * itself (the core keeps the rows since the document the editor shows):
	 * back to the undo history's pin, and to the base of every open review
	 * item (review rebuilds what the author started from).
	 */
	const applyRetention = (): void => {
		if ( ! client ) {
			return;
		}

		let floor = undoRetainSeq ?? Infinity;

		for ( const proposal of proposals ) {
			if ( resolvedIds.has( proposal.intent.intentId ) ) {
				continue;
			}

			const baseSeq = Number( proposal.intent.baseSeq );

			if ( Number.isFinite( baseSeq ) && baseSeq >= client.firstSeq ) {
				floor = Math.min( floor, baseSeq );
			}
		}

		if ( Number.isFinite( floor ) ) {
			client.retainFrom = floor;
		} else {
			client.retainFrom = null;
		}
	};

	/**
	 * Takes a decided review item off the list for good.
	 *
	 * @param proposalId The item's id.
	 * @return Whether the item was still listed as open.
	 */
	const closeProposal = ( proposalId: string ): boolean => {
		const wasOpen =
			! resolvedIds.has( proposalId ) &&
			proposals.some(
				( proposal ) => proposal.intent.intentId === proposalId
			);

		proposals = proposals.filter(
			( proposal ) => proposal.intent.intentId !== proposalId
		);
		resolvedIds.delete( proposalId );
		localProposalIds.delete( proposalId );
		recentlyClosed = [
			...recentlyClosed.filter( ( id ) => id !== proposalId ),
			proposalId,
		].slice( -RECENTLY_CLOSED_LIMIT );

		return wasOpen;
	};

	const notifyProposalsChange = (): void => {
		// An opened or closed item moves the retention floor.
		applyRetention();
		events.proposalsChange();
	};

	/**
	 * Starts the core state from a whole copy of the document.
	 *
	 * @param doc The document.
	 * @param seq Its position in the room's history.
	 */
	const bootstrap = ( doc: EngineDocument, seq: number ): void => {
		bootstrapSeq = seq;
		client = createClient( actorId, doc, seq );
		wasGroupOpen = false;
		applyRetention();
	};

	/**
	 * The review items the tab expects for its unanswered edits: the
	 * ones the server will set aside, and the ones the tab set aside
	 * itself. They are not in the document the person sees.
	 *
	 * @param only When given, only these edits are looked at.
	 * @return The items.
	 */
	const expectedProposals = ( only?: Set< string > ): IntentLogProposal[] => {
		if ( ! client ) {
			return [];
		}

		const found: IntentLogProposal[] = [];
		const wanted = ( intentId: string ): boolean =>
			! only || only.has( intentId );

		for ( const row of client.sent?.rows ?? [] ) {
			if (
				row.proposal &&
				client.sent?.pending.has( row.intent.intentId ) &&
				wanted( row.intent.intentId )
			) {
				found.push( row.proposal );
			}
		}

		for ( const intent of client.outbox ) {
			if (
				intent.setAside &&
				! client.sent?.pending.has( intent.intentId ) &&
				wanted( intent.intentId )
			) {
				found.push( {
					intent,
					actorId,
					reason: intent.setAside.reason,
					atSeq: intent.setAside.atSeq,
				} );
			}
		}

		return found;
	};

	/**
	 * Takes a reset: a whole copy of the document that is newer than the
	 * history this replica holds. Every unanswered edit was made against
	 * the old history, which the server no longer has, so each is taken
	 * off the list and what it had changed is noted for rebuilding.
	 *
	 * @param doc The new copy.
	 * @param seq Its position in the room's history.
	 */
	const takeReset = ( doc: EngineDocument, seq: number ): void => {
		const old = client;

		if ( old && old.outbox.length > 0 ) {
			recoveries.push( {
				base: old.baseDoc,
				// The document the person saw holds what the edits had
				// changed.
				target: old.doc,
				// An edit that clashes with a row this tab already had
				// is not in the target. It becomes a review item here.
				proposals: expectedProposals(),
			} );
			outgoing = outgoing.filter( ( entry ) => 'intent' !== entry.kind );
		}

		bootstrap( doc, seq );
		events.reset();
		events.change();
	};

	/**
	 * Hands over what refused edits had changed, once the rows of the
	 * current answer are in. The owner sends the difference as new edits.
	 */
	const finishRecoveries = (): void => {
		if ( 0 === recoveries.length ) {
			return;
		}

		const pending = recoveries;

		recoveries = [];

		// A missing row means the room starts over. The owner then sends
		// what the editor shows, which includes these edits.
		if ( ! client || restartWanted || waitingReset ) {
			return;
		}

		const seq = client.cursor;
		let listChanged = false;

		for ( const recovery of pending ) {
			events.recovery( {
				base: recovery.base,
				target: recovery.target,
				seq,
			} );

			for ( const proposal of recovery.proposals ) {
				localProposalIds.add( proposal.intent.intentId );
				proposals.push( proposal );
				events.proposal( proposal );
				listChanged = true;
			}
		}

		if ( listChanged ) {
			notifyProposalsChange();
		}

		events.change();
	};

	/**
	 * Applies rows in order. A run of edit rows goes to the core in one
	 * call, so the person's unanswered edits are planned again once per
	 * run, not once per row.
	 *
	 * @param updates The rows.
	 */
	const applyRows = ( updates: EngineUpdate[] ): void => {
		let run: StoredIntent[] = [];

		const flushRun = (): void => {
			if ( ! client || 0 === run.length ) {
				return;
			}

			const current = client;
			const entries = run;
			const startSeq = current.cursor;
			// This tab's own edits among the rows. Their row is the
			// server's answer.
			const unanswered = new Set(
				current.outbox.map( ( intent ) => intent.intentId )
			);
			const own = entries
				.filter( ( entry ) => unanswered.has( entry.intentId ) )
				.map( ( entry ) => ( {
					intentId: entry.intentId,
					predicted: predictedDisposition( current, entry.intentId ),
				} ) );

			run = [];
			clientReceive( current, entries, startSeq );
			afterCore();
			events.acceptedRows(
				entries.map( ( entry, index ) => ( {
					seq: startSeq + index,
					entry,
				} ) )
			);

			for ( const { intentId, predicted } of own ) {
				tellFromRow( { intentId, status: 'applied' }, predicted );
			}

			events.change();
		};

		for ( const update of updates ) {
			// A row is missing. Nothing more is applied until the room
			// starts over.
			if ( restartWanted ) {
				break;
			}

			const decoded = JSON.parse( update.data );

			if ( waitingReset ) {
				const seq = Number( decoded.seq ?? 0 );

				if (
					INTENT_LOG_UPDATE_TYPES.SNAPSHOT === update.type &&
					seq > waitingReset.seq
				) {
					// A newer copy replaces the one that waits, and the
					// rows before it.
					waitingReset.update = update;
					waitingReset.seq = seq;
					waitingReset.kept = [];
				} else {
					// Everything behind a waiting reset stays in order
					// behind it.
					waitingReset.kept.push( update );

					// The reset waits for the answers to the edits this
					// tab sent, and such a row is one.
					const answer = answerInRow( update.type, decoded );

					if (
						answer &&
						outgoing.some(
							( entry ) =>
								'intent' === entry.kind &&
								entry.id === answer.intentId &&
								( 'in-flight' === entry.mark ||
									'send-again' === entry.mark )
						)
					) {
						rowAnswers.push( answer );
					}
				}

				continue;
			}

			if ( INTENT_LOG_UPDATE_TYPES.INTENT !== update.type ) {
				flushRun();
			}

			switch ( update.type ) {
				case INTENT_LOG_UPDATE_TYPES.SNAPSHOT: {
					const seq = Number( decoded.seq ?? 0 );
					const doc: EngineDocument = decoded.doc;

					if ( ! client ) {
						// The first copy wins. The room's first document
						// has seq 0, a later whole copy has its position.
						bootstrap( doc, seq );
						events.change();
						break;
					}

					// A copy at or below the position is a repeat.
					if ( seq <= client.cursor ) {
						break;
					}

					if ( awaitsAnswers() ) {
						waitingReset = {
							update,
							seq,
							kept: [],
							timer: setTimeout(
								endResetWait,
								RESET_WAIT_LIMIT_MS
							),
						};
						break;
					}

					takeReset( doc, seq );
					break;
				}

				case INTENT_LOG_UPDATE_TYPES.INTENT: {
					if ( ! client ) {
						throw new Error(
							'Received an intent before the room snapshot.'
						);
					}

					const intent: StoredIntent = decoded;

					/*
					 * The server stores each edit with the room's position
					 * after it, so the next row must carry the position
					 * this replica has, plus one. A lower number is a row
					 * it has already. A higher one means a row never
					 * arrived: applying this one would put it, and every
					 * edit after it, at the wrong position.
					 */
					const position = client.cursor + run.length;

					if ( typeof intent.seq === 'number' ) {
						if ( intent.seq <= position ) {
							break;
						}

						if ( intent.seq > position + 1 ) {
							restartWanted = true;
							break;
						}
					} else if (
						[ ...client.log, ...run ].some(
							( entry ) => entry.intentId === intent.intentId
						)
					) {
						// Only a hand-written row has no number. One that
						// is in the history already is a repeat.
						break;
					}

					if ( givenUp.delete( intent.intentId ) ) {
						noteDoubled( intent.intentId );
					}

					// The row is the answer too, when the answer was lost:
					// the core takes its own edit off the list.
					run.push( intent );
					break;
				}

				case INTENT_LOG_UPDATE_TYPES.PARKED: {
					const proposal: IntentLogProposal = decoded;

					// A row delivered twice must not list the item twice,
					// or open an item again that was closed.
					if (
						recentlyClosed.includes( proposal.intent.intentId ) ||
						proposals.some(
							( existing ) =>
								existing.intent.intentId ===
								proposal.intent.intentId
						)
					) {
						break;
					}

					// For one of this tab's own edits, the row is the
					// answer.
					if ( client ) {
						const { intentId } = proposal.intent;
						const predicted = predictedDisposition(
							client,
							intentId
						);
						const wasUnanswered = clientSettle( client, intentId, {
							status: 'escalated',
							reason: proposal.reason,
						} );

						afterCore();

						if ( wasUnanswered ) {
							tellFromRow(
								{
									intentId,
									status: 'escalated',
									reason: proposal.reason,
								},
								predicted
							);
						}
					}

					proposals.push( proposal );
					events.proposal( proposal );
					notifyProposalsChange();
					events.change();
					break;
				}

				case INTENT_LOG_UPDATE_TYPES.RESOLVED: {
					const resolution: IntentLogResolution = decoded;

					removeEntry( 'resolved', resolution.proposalId );

					// Confirmed by the server: the item is done with.
					if ( closeProposal( resolution.proposalId ) ) {
						notifyProposalsChange();
					} else {
						applyRetention();
					}

					break;
				}

				case INTENT_LOG_UPDATE_TYPES.VOIDED: {
					// Another tab's marker, or this tab's own. For its
					// own edit, the row is the answer.
					if ( client ) {
						const intentId = String( decoded.intentId );
						const reason = String( decoded.reason ?? 'voided' );
						const predicted = predictedDisposition(
							client,
							intentId
						);

						if (
							clientSettle( client, intentId, {
								status: 'voided',
								reason,
							} )
						) {
							afterCore();
							tellFromRow(
								{ intentId, status: 'voided', reason },
								predicted
							);
							events.change();
						}
					}

					break;
				}

				default:
					throw new Error(
						`Unknown intent-log update type: ${ update.type }`
					);
			}
		}

		flushRun();
	};

	/**
	 * Notes that an edit given up after the reset limit was stored by the
	 * server after all. Its text was built again, so it may be there twice.
	 *
	 * @param intentId The edit's id.
	 */
	function noteDoubled( intentId: string ): void {
		doubledAfterReset++;
		// eslint-disable-next-line no-console
		console.warn(
			'[wp-real-time-collaboration] An edit was sent again after a reset, and the server had stored it already. Its text may be there twice.',
			intentId
		);
	}

	/**
	 * Takes the reset that waits, then the rows kept behind it.
	 */
	function releaseReset(): void {
		if ( ! waitingReset ) {
			return;
		}

		const { update, seq, kept, timer } = waitingReset;

		clearTimeout( timer );
		waitingReset = null;

		if ( client && seq > client.cursor ) {
			takeReset( JSON.parse( update.data ).doc, seq );
		}

		applyRows( kept );
		finishRecoveries();

		// What was held back during the wait can go out now.
		for ( const entry of outgoing ) {
			if ( 'not-sent' === entry.mark ) {
				events.workWaiting( entry.dataSize );
			}
		}
	}

	/**
	 * The reset limit passed. Edits that were sent and have no answer are
	 * given up: they are built again like refused ones.
	 */
	function endResetWait(): void {
		if ( ! waitingReset ) {
			return;
		}

		for ( const entry of outgoing ) {
			if (
				'intent' === entry.kind &&
				( 'in-flight' === entry.mark || 'send-again' === entry.mark )
			) {
				givenUp.add( entry.id );
			}
		}

		releaseReset();
	}

	const replica: Replica = {
		getState: () => {
			if ( ! client ) {
				return 'no-document';
			}

			if ( waitingReset ) {
				return 'reset-waiting';
			}

			if ( outgoing.some( ( entry ) => 'intent' === entry.kind ) ) {
				return 'waiting';
			}

			return 'in-step';
		},

		getClient: () => client,

		receive: ( updates ) => {
			try {
				applyRows( updates );
			} finally {
				finishRecoveries();
			}

			if ( rowAnswers.length > 0 ) {
				const answers = rowAnswers;

				rowAnswers = [];
				replica.receiveAnswers( answers );
			}
		},

		receiveAnswers: ( answers ) => {
			const dispositions = answers.filter( hasIntentId );
			const isStale = ( entry: IdentifiedDisposition ) =>
				'voided' === entry.status && 'stale-base' === entry.reason;
			/*
			 * Edits the server refused because it no longer has the
			 * history they were made on, or because they were sent before
			 * the answer to the edits before them was in. This replica
			 * still knows what they had changed, so they are built again
			 * (see below).
			 */
			const staleIds = new Set< string >();

			if ( client && ! waitingReset ) {
				const unanswered = new Set(
					client.outbox.map( ( intent ) => intent.intentId )
				);

				for ( const disposition of dispositions ) {
					if (
						isStale( disposition ) &&
						unanswered.has( disposition.intentId )
					) {
						staleIds.add( disposition.intentId );
					}
				}
			}

			for ( const disposition of dispositions ) {
				const { intentId, status } = disposition;

				if ( 'refused' === status || 'resolved' === status ) {
					removeEntry( 'resolved', intentId );
				}

				if ( 'refused' === status ) {
					/*
					 * The answer to a review decision this tab sent: the
					 * person may not decide that item. The decision was
					 * taken as made when it was sent, so the item is open
					 * again here, as it is on the server.
					 */
					if ( resolvedIds.delete( intentId ) ) {
						notifyProposalsChange();
					}

					continue;
				}

				if ( 'resolved' === status ) {
					// Confirmed by the server: the item is done with.
					if ( closeProposal( intentId ) ) {
						notifyProposalsChange();
					}
				}

				removeEntry( 'cancel', intentId );

				if ( 'applied' === status && givenUp.delete( intentId ) ) {
					noteDoubled( intentId );
				}

				/*
				 * The rows that came before this answer usually settled
				 * the edit already, and the prediction is then null. A tab
				 * that made an edit while behind can also predict wrongly.
				 */
				const predicted = client
					? predictedDisposition( client, intentId )
					: null;
				const entry = findEntry( 'intent', intentId );

				if ( waitingReset && entry && isStale( disposition ) ) {
					// It stays on screen until the reset is taken.
					entry.mark = 'refused';
				} else if ( client && ! staleIds.has( intentId ) ) {
					clientSettle( client, intentId, {
						status: toCoreStatus( status ),
						reason: disposition.reason,
					} );
				}

				// A row may have told the owner this verdict already.
				const told = toldByRow.get( intentId );

				toldByRow.delete( intentId );

				if ( told !== status ) {
					events.settled( { ...disposition, predicted } );
				}
			}

			if ( client && staleIds.size > 0 ) {
				/*
				 * The document the person sees still holds what the
				 * refused edits had changed, and what was typed on top
				 * of them. All of it is taken off the list and built
				 * again as new edits on the newest document. Outcomes
				 * the same answer gave to other edits are left out: an
				 * edit the server set aside must not be sent again
				 * silently.
				 */
				const target = client.doc;
				const expected = expectedProposals();

				for ( const intent of [ ...client.outbox ] ) {
					withdrawIntent( client, intent.intentId );
				}

				recoveries.push( {
					base: client.doc,
					target,
					proposals: expected,
				} );
			}

			afterCore();
			events.change();
			finishRecoveries();

			if ( waitingReset && ! awaitsAnswers() ) {
				releaseReset();
			}
		},

		receiveHeadSeq: ( seq ) => {
			// The rows of that answer came first, so a replica that is
			// still behind is missing one.
			if ( client && ! waitingReset && seq > client.cursor ) {
				restartWanted = true;
			}
		},

		takeRestartRequest: () => {
			const wanted = restartWanted;

			restartWanted = false;

			return wanted;
		},

		restart: () => {
			if ( waitingReset ) {
				clearTimeout( waitingReset.timer );
			}

			restartWanted = false;
			client = null;
			bootstrapSeq = null;
			wasGroupOpen = false;
			waitingReset = null;
			recoveries = [];
			outgoing = [];
			givenUp = new Set();
			// The new room sends its own review items. One that exists
			// in this tab only stays: no row will bring it back.
			proposals = proposals.filter( ( proposal ) =>
				localProposalIds.has( proposal.intent.intentId )
			);
			for ( const id of resolvedIds ) {
				if ( ! localProposalIds.has( id ) ) {
					resolvedIds.delete( id );
				}
			}
			recentlyClosed = [];
			events.reset();
			events.change();
		},

		author: ( type, payload, options = {} ) => {
			const [ intent ] = replica.authorHead(
				[ { type, payload } ],
				options
			);

			return intent;
		},

		authorHead: ( intents, options = {} ) => {
			if ( ! client ) {
				throw new Error(
					'Cannot author intents before the room snapshot arrives.'
				);
			}

			const current = client;
			let authored: IntentEnvelope[] = [];

			together( () => {
				authored = intents.map( ( entry ) => {
					const intent = createIntent( entry.type, entry.payload, {
						actorId,
						baseSeq: current.cursor,
						txnId: options.txnId,
					} );

					// Usually the editor has yet to show this edit.
					authorIntent( current, intent, true === options.shown );
					addEdit( intent );

					return intent;
				} );

				if ( authored.length > 0 ) {
					afterCore();
					events.change();
				}
			} );

			return authored;
		},

		authorShown: ( intents, options = {} ) => {
			if ( ! client ) {
				throw new Error(
					'Cannot author intents before the room snapshot arrives.'
				);
			}

			if ( 0 === intents.length ) {
				return [];
			}

			const current = client;
			const authored = authorShown(
				current,
				intents.map( ( entry ) =>
					createIntent( entry.type, entry.payload, {
						actorId,
						baseSeq: current.shownSeq,
						txnId: options.txnId,
					} )
				)
			);

			together( () => {
				authored.forEach( addEdit );
				afterCore();
				events.change();
			} );

			return authored;
		},

		authorAt: ( intents, options ) => {
			if ( ! client ) {
				throw new Error(
					'Cannot author intents before the room snapshot arrives.'
				);
			}

			if ( 0 === intents.length ) {
				return [];
			}

			const current = client;
			// The position the edits were worked out at, within the
			// history the replica still holds.
			const seq = Math.min(
				Math.max( options.seq, current.firstSeq ),
				current.cursor
			);
			const authored = authorAt(
				current,
				intents.map( ( entry ) =>
					createIntent( entry.type, entry.payload, {
						actorId,
						baseSeq: seq,
						txnId: options.txnId,
					} )
				),
				seq
			);

			together( () => {
				authored.forEach( addEdit );
				afterCore();
				events.change();
			} );

			return authored;
		},

		together,

		cancel: ( intentIds ) => {
			// While a reset waits, the outcome of every edit is open.
			if ( ! client || 0 === intentIds.length || waitingReset ) {
				return false;
			}

			const entries = intentIds.map( ( id ) =>
				findEntry( 'intent', id )
			);

			if ( entries.some( ( entry ) => ! entry ) ) {
				// Partly answered: not cancelable.
				return false;
			}

			const neverSent = entries.flatMap( ( entry ) =>
				entry && 'not-sent' === entry.mark ? [ entry.id ] : []
			);

			for ( const id of intentIds ) {
				withdrawIntent( client, id );
			}

			if ( neverSent.length < intentIds.length ) {
				// Some are on their way. A cancellation follows them.
				addMessage(
					'cancel',
					`cancel-${ intentIds[ 0 ] }`,
					INTENT_LOG_UPDATE_TYPES.CANCEL,
					{ cancelId: `cancel-${ intentIds[ 0 ] }`, intentIds }
				);
			}

			afterCore();

			// An edit that was never sent gets no answer from the server.
			// This is its answer.
			for ( const intentId of neverSent ) {
				events.settled( {
					intentId,
					status: 'voided',
					reason: 'canceled',
					predicted: null,
				} );
			}

			events.change();

			return true;
		},

		resolveProposal: ( proposalId, resolution ) => {
			// An item that exists in this tab only closes here only, and
			// nobody else will confirm it.
			if ( localProposalIds.has( proposalId ) ) {
				if ( closeProposal( proposalId ) ) {
					notifyProposalsChange();
				}

				return;
			}

			addMessage(
				'resolved',
				proposalId,
				INTENT_LOG_UPDATE_TYPES.RESOLVED,
				{ proposalId, resolution }
			);

			// The list shrinks at once. The server's row or answer
			// confirms it.
			if ( ! resolvedIds.has( proposalId ) ) {
				resolvedIds.add( proposalId );
				notifyProposalsChange();
			}
		},

		takeToSend: ( { maxBytes } ) => {
			const updates: EngineUpdate[] = [];
			const taken: OutgoingEntry[] = [];
			let used = 0;

			if ( ! client ) {
				return updates;
			}

			const current = client;
			// A new group of edits goes out only when the group before
			// it is answered.
			const groupMayOpen = mayOpenGroup();
			const group: OutgoingEntry[] = [];
			let groupClosed = false;

			for ( const entry of outgoing ) {
				if ( 'in-flight' === entry.mark || 'refused' === entry.mark ) {
					continue;
				}

				// While a reset waits, only what the server may hold
				// already is sent, to get its answer.
				if ( waitingReset && 'send-again' !== entry.mark ) {
					continue;
				}

				const isNewEdit =
					'intent' === entry.kind && 'not-sent' === entry.mark;

				if ( isNewEdit && ( ! groupMayOpen || groupClosed ) ) {
					continue;
				}

				if ( used + entry.cost > maxBytes ) {
					if ( isNewEdit ) {
						// The rest of the edits wait for the next group.
						// Review decisions and cancellations behind them
						// may still fit.
						groupClosed = true;
						continue;
					}

					break;
				}

				used += entry.cost;

				if ( isNewEdit ) {
					group.push( entry );
					continue;
				}

				entry.mark = 'in-flight';
				taken.push( entry );
			}

			if ( groupClosed && group.length > 0 ) {
				/*
				 * The size limit cut the group short. Edits made
				 * together (one `txnId`) apply together or not at all,
				 * and the server sees that only when they arrive in one
				 * request. So the cut moves back to the start of the unit
				 * it fell in, unless nothing would be left to send.
				 */
				const edits = current.outbox;
				let size = group.length;

				while (
					size > 0 &&
					size < edits.length &&
					null !== edits[ size ].txnId &&
					edits[ size ].txnId === edits[ size - 1 ].txnId
				) {
					size--;
				}

				if ( size > 0 ) {
					for ( const entry of group.splice( size ) ) {
						used -= entry.cost;
					}
				}
			}

			if ( group.length > 0 ) {
				// The core stamps each edit with this tab's position.
				const members = takeToSend( current, group.length );

				members.forEach( ( member, index ) => {
					const entry = group[ index ];
					const sized = editUpdate( member );

					entry.update = sized.update;
					entry.edit = member;
					entry.dataSize = sized.dataSize;
					entry.cost = sized.cost;
					entry.mark = 'in-flight';
					taken.push( entry );
				} );

				wasGroupOpen = true;
			}

			// An edit states its `baseSeq` only where it differs from the
			// edit before it in this request.
			let previousBaseSeq: number | null = null;

			for ( const entry of taken ) {
				if ( ! entry.update ) {
					continue;
				}

				if ( ! entry.edit ) {
					updates.push( entry.update );
					continue;
				}

				if ( entry.edit.baseSeq === previousBaseSeq ) {
					updates.push(
						sentEditUpdate( entry.edit, previousBaseSeq )
					);
				} else {
					updates.push( entry.update );
				}

				previousBaseSeq = entry.edit.baseSeq;
			}

			return updates;
		},

		hasWorkToSend: () =>
			null !== client &&
			outgoing.some( ( entry ) => {
				if ( 'send-again' === entry.mark ) {
					return true;
				}

				if ( waitingReset || 'not-sent' !== entry.mark ) {
					return false;
				}

				// A new edit waits for the answer to the group before it.
				return 'intent' !== entry.kind || mayOpenGroup();
			} ),

		getUnansweredUpdates: () => {
			if ( ! client ) {
				return [];
			}

			const edits = new Map(
				client.outbox.map( ( intent ) => [ intent.intentId, intent ] )
			);

			return outgoing.flatMap( ( entry ) => {
				if ( entry.update ) {
					return [ entry.update ];
				}

				const intent = edits.get( entry.id );

				if ( ! intent ) {
					return [];
				}

				return [ editUpdate( intent ).update ];
			} );
		},

		connectionLost: () => {
			for ( const entry of outgoing ) {
				if ( 'in-flight' === entry.mark ) {
					entry.mark = 'send-again';
					events.workWaiting( entry.dataSize );
				}
			}
		},

		getOutgoing: () =>
			outgoing.map( ( { kind, id, mark } ) => ( { kind, id, mark } ) ),

		getUnansweredCount: () => client?.outbox.length ?? 0,

		getPredictedSetAside: () => {
			if ( ! client ) {
				return [];
			}

			const { predictions } = client;

			return client.outbox.filter(
				( intent ) =>
					'escalated' === predictions.get( intent.intentId )?.status
			);
		},

		getDoubledAfterResetCount: () => doubledAfterReset,

		setShownSeq: ( seq ) => {
			editorAttached = true;

			if ( client ) {
				setShown( client, resolveShownSeq( seq ) );
			}

			applyRetention();
		},

		setUndoRetainSeq: ( seq ) => {
			undoRetainSeq = seq;
			applyRetention();
		},

		getBootstrapSeq: () => bootstrapSeq,
		getProposals: () => [ ...proposals ],
		getOpenProposals: () =>
			proposals.filter(
				( proposal ) => ! resolvedIds.has( proposal.intent.intentId )
			),

		destroy: () => {
			if ( waitingReset ) {
				clearTimeout( waitingReset.timer );
			}
		},
	};

	return replica;
}
