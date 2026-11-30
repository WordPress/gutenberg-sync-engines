/**
 * Internal dependencies
 */
import { serverDocAt } from './intent-log/rebase.js';
import type { EngineDocument, IntentEnvelope } from './intent-log/engine-types';
import {
	createReplica,
	INTENT_LOG_UPDATE_TYPES,
	type AuthoredEdit,
	type IntentLogProposal,
	type ReplicaState,
	type SettledDisposition,
	type StaleBaseRecovery,
} from '../replica/replica';
import { applyServerAwarenessStates } from '../awareness/awareness-sync';
import type { PresenceObject } from '../editor/gutenberg-contract';
import type {
	AwarenessState,
	EngineSessionCodec,
	EngineUpdate,
	LocalAwarenessState,
} from '../registry/types';

/*
 * The intent-log engine's session for one room: what a transport and the
 * editor code talk to. The counterpart of WP_Intent_Log_Engine on the
 * server.
 *
 * The room's state lives in the replica (src/replica/replica.ts): the
 * documents, the history, and the one list of everything the server has
 * not answered. This file adds what surrounds it: presence, the listeners,
 * and the names the transports and the editor code call.
 *
 * Wire protocol (see the server class for authority):
 * - receive `snapshot`: start the replica from a whole copy of the document;
 * - receive `intent`: an accepted edit, in the form the server stored;
 * - receive `parked`: an edit set aside for review;
 * - receive `voided`: a marker for an edit that was thrown away;
 * - send `intent` rows for local edits, which are applied here at once.
 *   They go out one group at a time: the next group waits for the answer
 *   to the one before (see src/replica/replica.ts);
 * - `dispositions` in the response are the answers, delivered AFTER the
 *   same response's rows (the transport guarantees this order), so the
 *   document never goes backwards inside one response.
 */

/**
 * Slug of the intent-log engine. Must match WP_Intent_Log_Engine::SLUG on the
 * PHP side.
 */
export const INTENT_LOG_ENGINE_SLUG = 'intent-log';

/**
 * Protocol version of the intent-log engine. Must match
 * WP_Intent_Log_Engine::PROTOCOL_VERSION on the PHP side.
 */
export const INTENT_LOG_ENGINE_PROTOCOL = 4;

export { INTENT_LOG_UPDATE_TYPES };
export type {
	IntentLogProposal,
	IntentLogResolution,
	SettledDisposition,
} from '../replica/replica';

export interface IntentLogSessionOptions {
	/** WordPress user id (the authenticated half of the actor id). */
	userId: number;

	/** Per-tab client id; minted when omitted. */
	clientId?: number;

	/**
	 * Presence surface (a y-protocols Awareness instance, constructed over a
	 * stub doc — see createAwarenessDoc). When provided, local awareness is
	 * read from it and server states are applied onto it, so the editor's
	 * collaborator UI works; when omitted, awareness passes through plain
	 * objects (tests, headless use).
	 */
	awareness?: PresenceObject;
}

/** Origin tag for awareness removals applied by this session. */
const INTENT_LOG_SESSION_ORIGIN = 'intent-log-session';

/**
 * The intent-log session: EngineSessionCodec toward the transport, plus the
 * document/intent surface the entity bridge consumes.
 */
export interface IntentLogSession extends EngineSessionCodec {
	/** The server-verifiable actor id this session authors as. */
	actorId: string;

	/** Takes one received row. The same as `receiveUpdates` with one row. */
	receiveUpdate: ( update: EngineUpdate ) => void;

	/** Where the room's replica stands (see src/replica/replica.ts). */
	getState: () => ReplicaState;

	/**
	 * Queues one edit made on the document the person sees (see
	 * `getDocument`), applies it there, and hands it to the transport.
	 * For code other than the editor: the editor shows the edit only
	 * after the next write to it. Throws before the snapshot arrives
	 * (there is no document to make the edit on).
	 */
	author: (
		type: string,
		payload: Record< string, unknown >,
		options?: { txnId?: string }
	) => IntentEnvelope;

	/**
	 * Like `author`, for several edits, each made on top of the one
	 * before. `shown` says the editor shows their content already (work
	 * that is sent again).
	 */
	authorHead: (
		intents: AuthoredEdit[],
		options?: { txnId?: string; shown?: boolean }
	) => IntentEnvelope[];

	/**
	 * Queues edits that come from the editor. They were made on the
	 * document the editor shows, which can be behind the one the person
	 * should see (see `setShownSeq`). Each edit is adjusted around the
	 * rows the editor has not shown before it joins the list.
	 *
	 * An edit that clashes with one of those rows is set aside by this
	 * tab: it is in the result, and `getPredictedSetAside` lists it. An
	 * edit that came to nothing (it removed text someone else removed
	 * already) is left out of the result, and the disposition listeners
	 * are told.
	 */
	authorFromEditor: (
		intents: AuthoredEdit[],
		options?: { txnId?: string }
	) => IntentEnvelope[];

	/**
	 * Queues edits worked out on the stored document at an older
	 * position: the reverse of an accepted edit, for undo. Each is moved
	 * past everything stored since, and past this tab's unanswered edits.
	 * `seq` is clamped into the history the replica still holds.
	 */
	authorAt: (
		intents: AuthoredEdit[],
		options: { seq: number; txnId?: string }
	) => IntentEnvelope[];

	/**
	 * Runs a function that queues several edits, and tells the transport
	 * about them once, afterwards. For edits that belong together (one
	 * `txnId`) and are queued by more than one call.
	 */
	together: ( work: () => void ) => void;

	/**
	 * Records the engine log position of the document the editor shows.
	 * The editor's next edit is made on that document, so the replica
	 * keeps the rows since then: the edit is adjusted around them.
	 *
	 * The value is clamped into [firstSeq, cursor] and advanced over any
	 * contiguous run of entries this session authored itself: those are
	 * already part of what the editor shows (it is where they came from).
	 */
	setShownSeq: ( seq: number ) => void;

	/**
	 * What the editor has not shown yet, in order, each as it applies on
	 * top of what the editor shows: other people's rows, and this tab's
	 * own edits that did not come from the editor. The editor's caret is
	 * moved through them when they are shown.
	 */
	getUnshown: () => IntentEnvelope[];

	/**
	 * Pins the replica's log retention at (or below) a seq the undo stack
	 * may still derive inverses from, independent of the shown seq.
	 * `null` releases the pin. The effective retention floor is the MINIMUM
	 * of the shown seq and this pin.
	 */
	setUndoRetainSeq: ( seq: number | null ) => void;

	/**
	 * The document at an absolute log position within the retained window —
	 * the "state before/after row N" an inverse-intent derivation reads.
	 * Read-only. Null pre-snapshot or below the retained floor.
	 */
	getDocumentAt: ( seq: number ) => EngineDocument | null;

	/**
	 * The retained log entries above a position, oldest first, each with
	 * the seq the document has once it applied. Empty when the position
	 * is no longer retained. Conflict review reads the author's own
	 * accepted edits out of it (see intent-log-conflicts.ts).
	 */
	getLogSince: (
		seq: number
	) => Array< { seq: number; intent: IntentEnvelope } >;

	/** The lowest absolute seq the replica's log copy is sliceable from. */
	getRetainedFloor: () => number;

	/**
	 * Subscribes to accepted rows being absorbed into the replica's log
	 * copy, with each row's absolute landing seq — the material an
	 * inverse-intent undo stack settles its units from. Fires for EVERY
	 * accepted row (own and peers').
	 */
	onAcceptedRows: (
		listener: (
			rows: Array< { seq: number; entry: IntentEnvelope } >
		) => void
	) => void;

	/** The optimistic document (acked + pending), or null pre-snapshot. */
	getDocument: () => EngineDocument | null;

	/** Server proposals and conflicts found during local stale-base recovery. */
	getProposals: () => IntentLogProposal[];

	/**
	 * Escalated intents not yet resolved (arrival order): the review list.
	 * Server proposals reconstruct from retained rows. Conflicts found
	 * during stale-base recovery remain in this tab only; there is no
	 * client persistence.
	 */
	getOpenProposals: () => IntentLogProposal[];

	/**
	 * Sends a resolution for a parked proposal. `restored` callers author
	 * the recovered content as ordinary intents FIRST — restoration is a
	 * normal edit; this only closes the proposal. Idempotent server-side.
	 * A proposal found during local recovery closes in this tab only.
	 */
	resolveProposal: (
		proposalId: string,
		resolution: 'restored' | 'dismissed'
	) => void;

	/** Subscribes to review-list changes (proposal arrived or resolved). */
	onProposalsChange: ( listener: () => void ) => void;

	/** Number of authored intents not yet settled by the server. */
	getPendingCount: () => number;

	/**
	 * The authored intents the server has not answered and that this tab
	 * expects it to set aside for review. The tab works this out itself
	 * as soon as it receives the edit they clash with, and takes them out
	 * of its document then. The server's answer, which opens the review
	 * record, comes later.
	 */
	getPredictedSetAside: () => IntentEnvelope[];

	/**
	 * Cancels a set of authored intents that are ALL still unacked —
	 * all-or-nothing (canceling half a unit would strand half an edit).
	 * The intents leave the outbox, the optimistic document replans (the
	 * canvas reverts through the normal change pipeline), and a `cancel`
	 * row chases any copies already queued on the wire: the server drops
	 * intents canceled within the same batch, and acks
	 * `cancel-too-late` when an intent was already ingested — in which
	 * case its accepted row resurrects the effect (nothing is ever
	 * half-lost). The pre-settle undo lane is the caller.
	 *
	 * @return Whether the cancellation was accepted locally (every id
	 *         was still pending).
	 */
	cancelPendingIntents: ( intentIds: string[] ) => boolean;

	/** The engine log position this session has observed (intent rows). */
	getSeq: () => number;

	/**
	 * Whether a newer whole copy of the document waits for the answers to
	 * edits that were sent (the `reset-waiting` state).
	 */
	hasDeferredReset: () => boolean;

	/** Whether the genesis snapshot has arrived. */
	isInitialized: () => boolean;

	/**
	 * The seq of the snapshot this replica (re-)bootstrapped from, or null
	 * pre-snapshot. 0 identifies the room GENESIS — a document derived from
	 * the saved post content every client parsed and rendered on load. A
	 * positive value is a compaction checkpoint, which may carry blocks a
	 * late joiner's editor has never displayed.
	 */
	getBootstrapSeq: () => number | null;

	/** Latest remote awareness states, keyed by client id. */
	getPeers: () => AwarenessState;

	/** Sets the local awareness state sent with each poll. */
	setLocalAwareness: ( state: LocalAwarenessState ) => void;

	/** Subscribes to document changes (local or remote). */
	onChange: ( listener: () => void ) => void;

	/** Subscribes to settled dispositions (the server's acks). */
	onDisposition: (
		listener: ( settled: SettledDisposition ) => void
	) => void;

	/**
	 * Recovers stale-base edits using the retained log's merged document.
	 * Both documents include remote edits and still-pending local work.
	 * The listener authors the difference between them at `seq`.
	 *
	 * Usually this runs after settlement, before a change can push the
	 * reverted document. When a horizon reset is waiting (see onReset),
	 * it runs after the reset has been applied: the two documents are
	 * then older than the checkpoint, and the difference is authored
	 * against the checkpoint.
	 */
	onStaleBaseRecovery: (
		listener: ( recovery: StaleBaseRecovery ) => void
	) => void;

	/** Subscribes to arriving proposals (escalations, any author). */
	onProposal: ( listener: ( proposal: IntentLogProposal ) => void ) => void;

	/**
	 * Subscribes to horizon resets: the server compacted history this
	 * replica never observed and re-bootstrapped it from a checkpoint.
	 * Also fires when the server restarted the room (see onRoomRestart).
	 *
	 * A horizon reset is applied only when no edit that was sent is without
	 * an answer. One that arrives earlier waits, for a limited time (see
	 * RESET_WAIT_LIMIT_MS). The session's document is then the checkpoint. The listener must bring the editor to it
	 * before the editor's next edit is authored: the rows between the old
	 * shown seq and the checkpoint are gone, so an edit made against the
	 * old view cannot be rebased over them.
	 *
	 * An edit made before the reset is not in the checkpoint, unless the
	 * server answered that it stored it. What such edits had changed is
	 * handed to the onStaleBaseRecovery listeners right after the reset.
	 */
	onReset: ( listener: () => void ) => void;

	/**
	 * Called by a transport that gives the room up for good while updates
	 * are still unsent (the person lost the right to edit, or a limit was
	 * reached). The updates will never reach the server. The listeners
	 * registered with onDiscard tell the person.
	 */
	onUpdatesDiscarded: () => void;

	/** Subscribes to unsent-update discards (see onUpdatesDiscarded). */
	onDiscard: ( listener: ( updates: EngineUpdate[] ) => void ) => void;

	/**
	 * Transport hook: the server restarted the room (its generation
	 * changed), so every row this replica holds is gone. The replica is
	 * dropped and the reset listeners fire, with `isInitialized()` false
	 * until the fresh genesis that follows re-bootstraps it. Always
	 * re-bootstraps: what the editor shows is the durable local state, and
	 * the listener sends the work in it that the new room lacks (see
	 * src/editor/provider.ts).
	 */
	onRoomRestart: () => 'rebootstrap';
}

/**
 * Mints a session clientId in [1, 2^31 - 1], a positive signed 32-bit
 * integer like a Yjs clientID, drawn from crypto randomness so that tabs
 * sharing a site never share an id in practice.
 *
 * @return A fresh clientId.
 */
export function randomClientId(): number {
	const [ word ] = globalThis.crypto.getRandomValues( new Uint32Array( 1 ) );
	return ( word % ( 2 ** 31 - 1 ) ) + 1;
}

/**
 * Creates an intent-log session.
 *
 * @param options Session options.
 * @return The session.
 */
export function createIntentLogSession(
	options: IntentLogSessionOptions
): IntentLogSession {
	const clientId = options.clientId ?? randomClientId();
	const actorId = `u${ options.userId }c${ clientId }`;

	let workWaitingListener: ( ( dataSize: number ) => void ) | null = null;
	let localAwareness: LocalAwarenessState = {};
	let peers: AwarenessState = {};
	const proposalsChangeListeners = new Set< () => void >();
	const changeListeners = new Set< () => void >();
	const dispositionListeners = new Set<
		( settled: SettledDisposition ) => void
	>();
	const staleBaseRecoveryListeners = new Set<
		( recovery: StaleBaseRecovery ) => void
	>();
	const proposalListeners = new Set<
		( proposal: IntentLogProposal ) => void
	>();
	const resetListeners = new Set< () => void >();
	const discardListeners = new Set< ( updates: EngineUpdate[] ) => void >();
	const acceptedRowListeners = new Set<
		( rows: Array< { seq: number; entry: IntentEnvelope } > ) => void
	>();

	const replica = createReplica( actorId, {
		change: () => changeListeners.forEach( ( listener ) => listener() ),
		workWaiting: ( dataSize ) => workWaitingListener?.( dataSize ),
		acceptedRows: ( rows ) =>
			acceptedRowListeners.forEach( ( listener ) => listener( rows ) ),
		settled: ( settled ) =>
			dispositionListeners.forEach( ( listener ) => listener( settled ) ),
		proposal: ( proposal ) =>
			proposalListeners.forEach( ( listener ) => listener( proposal ) ),
		proposalsChange: () =>
			proposalsChangeListeners.forEach( ( listener ) => listener() ),
		reset: () => resetListeners.forEach( ( listener ) => listener() ),
		recovery: ( recovery ) =>
			staleBaseRecoveryListeners.forEach( ( listener ) =>
				listener( recovery )
			),
	} );

	const session: IntentLogSession = {
		actorId,
		clientId,
		engineSlug: INTENT_LOG_ENGINE_SLUG,
		engineProtocol: INTENT_LOG_ENGINE_PROTOCOL,

		// ---- What a transport calls ----

		receiveUpdate: ( update ) => {
			replica.receive( [ update ] );
		},

		receiveUpdates: ( updates ) => {
			replica.receive( updates );
		},

		receiveDispositions: ( answers ) => {
			replica.receiveAnswers( answers );
		},

		receiveHeadSeq: ( seq ) => {
			replica.receiveHeadSeq( seq );
		},

		takeRestartRequest: () => replica.takeRestartRequest(),

		takeUpdatesToSend: ( limit ) => replica.takeToSend( limit ),

		hasUpdatesToSend: () => replica.hasWorkToSend(),

		connectionLost: () => {
			replica.connectionLost();
		},

		onWorkWaiting: ( listener ) => {
			workWaitingListener = listener;
		},

		getLocalAwareness: () => {
			if ( options.awareness ) {
				return options.awareness.getLocalState() ?? {};
			}

			return localAwareness;
		},

		applyRemoteAwareness: ( state ) => {
			peers = state;

			if ( options.awareness ) {
				applyServerAwarenessStates(
					state,
					options.awareness,
					INTENT_LOG_SESSION_ORIGIN
				);
			}
		},

		destroy: () => {
			replica.destroy();
			workWaitingListener = null;
			changeListeners.clear();
			dispositionListeners.clear();
			proposalListeners.clear();
			resetListeners.clear();
			discardListeners.clear();
			proposalsChangeListeners.clear();
			acceptedRowListeners.clear();
		},

		onUpdatesDiscarded: () => {
			const updates = replica.getUnansweredUpdates();

			discardListeners.forEach( ( listener ) => listener( updates ) );
		},

		onRoomRestart: () => {
			replica.restart();

			return 'rebootstrap';
		},

		// ---- What the editor code calls ----

		author: ( type, payload, authorOptions = {} ) =>
			replica.author( type, payload, authorOptions ),

		authorHead: ( intents, authorOptions ) =>
			replica.authorHead( intents, authorOptions ),

		authorFromEditor: ( intents, authorOptions ) =>
			replica.authorShown( intents, authorOptions ),

		authorAt: ( intents, authorOptions ) =>
			replica.authorAt( intents, authorOptions ),

		together: ( work ) => {
			replica.together( work );
		},

		setShownSeq: ( seq ) => {
			replica.setShownSeq( seq );
		},

		getUnshown: () =>
			( replica.getClient()?.unshown ?? [] ).flatMap( ( entry ) => {
				if ( entry.intent ) {
					return [ entry.intent ];
				}

				return [];
			} ),

		setUndoRetainSeq: ( seq ) => {
			replica.setUndoRetainSeq( seq );
		},

		getDocumentAt: ( seq ) => {
			const client = replica.getClient();

			if ( ! client || seq < client.firstSeq || seq > client.cursor ) {
				return null;
			}

			return serverDocAt( client, seq );
		},

		getLogSince: ( seq ) => {
			const client = replica.getClient();

			if ( ! client || seq < client.firstSeq ) {
				return [];
			}

			return client.log
				.slice( seq - client.firstSeq )
				.map( ( intent, offset ) => ( {
					seq: seq + offset + 1,
					intent,
				} ) );
		},

		getRetainedFloor: () => replica.getClient()?.firstSeq ?? 0,

		onAcceptedRows: ( listener ) => {
			acceptedRowListeners.add( listener );
		},

		getDocument: () => replica.getClient()?.doc ?? null,
		getProposals: () => replica.getProposals(),
		getOpenProposals: () => replica.getOpenProposals(),
		resolveProposal: ( proposalId, resolution ) => {
			replica.resolveProposal( proposalId, resolution );
		},
		onProposalsChange: ( listener ) => {
			proposalsChangeListeners.add( listener );
		},
		getPendingCount: () => replica.getUnansweredCount(),
		getPredictedSetAside: () => replica.getPredictedSetAside(),
		cancelPendingIntents: ( intentIds ) => replica.cancel( intentIds ),
		getSeq: () => replica.getClient()?.cursor ?? 0,
		getState: () => replica.getState(),
		isInitialized: () => null !== replica.getClient(),
		getBootstrapSeq: () => replica.getBootstrapSeq(),
		getPeers: () => peers,
		setLocalAwareness: ( state ) => {
			localAwareness = state;
		},
		onChange: ( listener ) => {
			changeListeners.add( listener );
		},
		onDisposition: ( listener ) => {
			dispositionListeners.add( listener );
		},
		onStaleBaseRecovery: ( listener ) => {
			staleBaseRecoveryListeners.add( listener );
		},
		onProposal: ( listener ) => {
			proposalListeners.add( listener );
		},
		onReset: ( listener ) => {
			resetListeners.add( listener );
		},
		onDiscard: ( listener ) => {
			discardListeners.add( listener );
		},

		hasDeferredReset: () => 'reset-waiting' === replica.getState(),
	};

	return session;
}
