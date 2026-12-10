/**
 * Deterministic simulation harness. See SPEC.md ("Validation oracles").
 *
 * The whole system — N clients, the server, disconnections, reconnect
 * catch-up — runs in-process from a seeded PRNG. "Offline for hours" is just
 * a schedule in which a client accumulates many intents between syncs;
 * divergence depth, not wall-clock time, is the stressor. Every run is
 * exactly reproducible from its seed.
 *
 * Clients are REAL replicas (src/engines/intent-log/client.js): they apply
 * their intents optimistically, send one group at a time, adjust their
 * unsent edits around the rows that arrive, and forecast what the server
 * will decide for the group they sent. The oracles compare those forecasts
 * and the optimistic documents against the server's ground truth, so
 * convergence is checked across independently computed states, not against
 * a replay of the same log by the same code path.
 *
 * The schedule models what production does: an answer that arrives late
 * or never, a group sent again, rows that arrive a few at a time, and an
 * editor that is behind the rows its tab has received.
 *
 * No wall clocks and no ambient randomness anywhere in the simulated path:
 * intentIds, txnIds and minted syncIds all derive from the seed.
 */

import {
	allSyncIds,
	canonicalJson,
	createDocument,
	getBlock,
	locateBlock,
} from '../../../../src/engines/intent-log/document.js';
import {
	IntentTypes,
	createIntent,
} from '../../../../src/engines/intent-log/intents.js';
import {
	HOLD_REASONS,
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../../../src/engines/intent-log/rebase.js';
import {
	authorIntent,
	authorShown,
	clientReceive,
	clientSettle,
	createClient,
	flushClient,
	predictedVerdict,
	setShown,
	takeToSend,
} from '../../../../src/engines/intent-log/client.js';
import { applyIntent } from '../../../../src/engines/intent-log/reducer.js';
import { mintSyncId } from '../../../../src/engines/intent-log/sync-id.js';
import { genesisSyncId } from './genesis-sync-id.js';

/** @typedef {import('../../../../src/engines/intent-log/engine-types').EngineDocument} EngineDocument */
/** @typedef {import('../../../../src/engines/intent-log/engine-types').EngineBlock} EngineBlock */
/** @typedef {import('../../../../src/engines/intent-log/engine-types').EngineField} EngineField */
/** @typedef {import('../../../../src/engines/intent-log/engine-types').IntentEnvelope} IntentEnvelope */
/** @typedef {import('../../../../src/engines/intent-log/engine-types').IntentVerdict} IntentVerdict */
/** @typedef {import('../../../../src/engines/intent-log/engine-types').ClientReplica} ClientReplica */
/** @typedef {import('../../../../src/engines/intent-log/engine-types').IntentLogServer} IntentLogServer */

/**
 * Seeded RNG returning [0, 1).
 *
 * @typedef {() => number} Rng
 */

/** @typedef {import('./genesis-sync-id.js').GenesisRevision} Revision */

/**
 * One row of a flush's prediction report: what the replica predicted for
 * an intent versus what the server actually decided.
 *
 * @typedef {import('../../../../src/engines/intent-log/client.js').FlushReportRow} PredictionRow
 */

/**
 * The last batch a client flushed, kept for at-least-once redelivery.
 *
 * @typedef {Object} LastFlush
 * @property {IntentEnvelope[]}               batch    Intents as flushed.
 * @property {Array<IntentVerdict|undefined>} verdicts Server verdicts,
 *                                                     in flush order (the
 *                                                     report fills every
 *                                                     row's `actual`).
 */

/**
 * Result of one seeded run.
 *
 * @typedef {Object} SimulationResult
 * @property {IntentLogServer}             server         Server state after the drain.
 * @property {ClientReplica[]}             clients        Drained replicas.
 * @property {Map<string, IntentEnvelope>} authored       Every authored intent by intentId.
 * @property {EngineDocument}              finalDoc       Fresh replay of the full log.
 * @property {string[]}                    violations     Oracle violations (empty = clean run).
 * @property {Map<string, string>}         droppedLocally Edits that came to
 *                                                        nothing in their own
 *                                                        tab, with the reason.
 */

/**
 * Small, high-quality seeded PRNG (mulberry32).
 *
 * @param {number} seed Seed.
 * @return {() => number} RNG returning [0, 1).
 */
export function mulberry32( seed ) {
	/* eslint-disable no-bitwise -- Bitwise math is the PRNG algorithm. */
	let state = seed >>> 0;
	return () => {
		state = ( state + 0x6d2b79f5 ) >>> 0;
		let t = state;
		t = Math.imul( t ^ ( t >>> 15 ), t | 1 );
		t ^= t + Math.imul( t ^ ( t >>> 7 ), t | 61 );
		return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) / 4294967296;
	};
	/* eslint-enable no-bitwise */
}

/*
 * Includes multibyte BMP content (é is 2 UTF-8 bytes / 1 UTF-16 code unit;
 * CJK is 3 bytes / 1 unit) and emoji (4 bytes / 2 units, a surrogate
 * pair) so the frozen vectors pin the UTF-16 code-unit coordinate space
 * cross-language — a byte-offset PHP twin fails these. No generated edit
 * cuts a pair in two (see wholeCharacter): that is refused, and has its
 * own tests.
 */
const WORDS = [
	'lorem',
	'ipsum',
	'dolor',
	'café',
	'niño',
	'你好世界',
	'blöck',
	'🎉',
	'a😀b',
];
const FORMATS = [ 'bold', 'em', 'code' ];
const ATTR_KEYS = [ 'align', 'dropCap', 'fontSize' ];

/**
 * @template T
 * @param {Rng}              rng  Seeded RNG.
 * @param {ReadonlyArray<T>} list Candidates (non-empty).
 * @return {T} One element.
 */
const pick = ( rng, list ) => list[ Math.floor( rng() * list.length ) ];
/**
 * @param {Rng}    rng          Seeded RNG.
 * @param {number} maxExclusive Upper bound (exclusive).
 * @return {number} Integer in [0, maxExclusive).
 */
const randInt = ( rng, maxExclusive ) => Math.floor( rng() * maxExclusive );

/**
 * A "legacy post" genesis document: block identity minted deterministically
 * from the revision descriptor, exactly as independent clients would.
 *
 * @param {Revision} revision { postId, revisionId }.
 * @return {EngineDocument} Document.
 */
export function makeGenesisDoc( revision ) {
	/** @param {number[]} path */
	const id = ( path ) => genesisSyncId( revision, path );
	return createDocument( [
		{
			syncId: id( [ 0 ] ),
			blockType: 'core/paragraph',
			text: 'It was a dark and stormy night.',
		},
		{
			// Multi-field block: quote content plus citation, so schedules
			// exercise field-scoped conflict granularity.
			syncId: id( [ 1 ] ),
			blockType: 'core/quote',
			fields: {
				content: { text: 'The rain fell in torrents.' },
				citation: { text: 'Bulwer-Lytton' },
			},
		},
		{
			syncId: id( [ 2 ] ),
			blockType: 'core/group',
			children: [
				{
					syncId: id( [ 2, 0 ] ),
					blockType: 'core/paragraph',
					text: 'Except at occasional intervals.',
				},
				{
					syncId: id( [ 2, 1 ] ),
					blockType: 'core/paragraph',
					text: 'When it was checked by a violent gust.',
				},
			],
		},
		{
			syncId: id( [ 3 ] ),
			blockType: 'core/paragraph',
			text: 'Which swept up the streets.',
		},
	] );
}

/**
 * Creates a virtual client (a real replica; see src/engines/intent-log/client.js).
 *
 * @param {string}         authorTabId Actor id.
 * @param {EngineDocument} initialDoc  Genesis document.
 * @return {ClientReplica} Client state.
 */
export function makeClient( authorTabId, initialDoc ) {
	return createClient( authorTabId, initialDoc );
}

/**
 * Envelope fields for the client's next intent, authored at its cursor.
 *
 * @param {ClientReplica}      client  Client.
 * @param {{ txnId?: string }} [extra] Extra envelope fields (atomic group).
 * @return {{ authorTabId: string, baseSeq: number, intentId: string, txnId?: string }} Envelope.
 */
function envelopeFor( client, extra = {} ) {
	return {
		authorTabId: client.authorTabId,
		baseSeq: client.cursor,
		intentId: `${ client.authorTabId }#${ client.nextIntent++ }`,
		...extra,
	};
}

const PROPERTY_NAMES = [ 'title', 'excerpt' ];

/**
 * A position that does not cut one character (a surrogate pair) in two:
 * the position itself, or the one after it.
 *
 * @param {string} text  Text.
 * @param {number} index Candidate position.
 * @return {number} A position between two whole characters.
 */
function wholeCharacter( text, index ) {
	const before = text.charCodeAt( index - 1 );
	const after = text.charCodeAt( index );
	const cuts =
		index > 0 &&
		index < text.length &&
		before >= 0xd800 &&
		before <= 0xdbff &&
		after >= 0xdc00 &&
		after <= 0xdfff;
	return cuts ? index + 1 : index;
}

/**
 * The steps that turn one format on or off over a range.
 *
 * @param {number}  start  Range start.
 * @param {number}  end    Range end (exclusive).
 * @param {string}  format Format id.
 * @param {boolean} on     Whether the format is turned on.
 * @return {Array<Record<string, unknown>>} Steps (see text-ops.js).
 */
export function formatOps( start, end, format, on ) {
	/** @type {Array<Record<string, unknown>>} */
	const ops = [];
	if ( start > 0 ) {
		ops.push( { retain: start } );
	}
	ops.push( {
		retain: end - start,
		attributes: { [ format ]: on ? true : null },
	} );
	return ops;
}

/**
 * The steps of one change: keep `start` units, insert, remove.
 *
 * @param {number} start    Position of the change.
 * @param {number} removed  Units removed there.
 * @param {string} inserted Text inserted there.
 * @return {Array<Record<string, unknown>>} Steps.
 */
export function textOps( start, removed, inserted ) {
	/** @type {Array<Record<string, unknown>>} */
	const ops = [];
	if ( start > 0 ) {
		ops.push( { retain: start } );
	}
	if ( inserted !== '' ) {
		ops.push( { insert: inserted } );
	}
	if ( removed > 0 ) {
		ops.push( { delete: removed } );
	}
	return ops;
}

/**
 * Where a random edit is made: the document it is made on, and what
 * happens to it. By default that is the client's own document, and the
 * edit is queued there at once.
 *
 * @typedef {Object} AuthorView
 * @property {() => EngineDocument}             doc  The document.
 * @property {(intent: IntentEnvelope) => void} emit Takes the edit and
 *                                                   applies it to the
 *                                                   document.
 */

/**
 * Authors one pseudo-random intent (occasionally an atomic pair) against the
 * client's local view, applies it optimistically, and queues it.
 *
 * Covers the full vocabulary so the randomized sweeps exercise every merge
 * combination the matrix tests enumerate pairwise. Entity property ops are
 * opt-in: enabling them consumes extra RNG draws, so the frozen vector
 * seeds (generated without them) stay byte-identical.
 *
 * @param {ClientReplica} client                Client.
 * @param {Rng}           rng                   Seeded RNG.
 * @param {Object}        [options]             Options.
 * @param {boolean}       [options.propertyOps] Author set_property intents.
 * @param {AuthorView}    [options.view]        Where the edit is made.
 * @return {IntentEnvelope[]} The authored intents (empty if the document is empty).
 */
export function authorRandomIntent( client, rng, options = {} ) {
	const view = options.view ?? {
		doc: () => client.doc,
		emit: ( /** @type {IntentEnvelope} */ intent ) => {
			authorIntent( client, intent );
		},
	};
	const doc = view.doc();
	if ( options.propertyOps && rng() < 0.1 ) {
		const name = pick( rng, PROPERTY_NAMES );
		const propertyIntent = createIntent(
			IntentTypes.SET_PROPERTY,
			{
				name,
				value: pick( rng, WORDS ),
				seenVersion: doc.propVersions?.[ name ] ?? 0,
			},
			envelopeFor( client )
		);
		view.emit( propertyIntent );
		return [ propertyIntent ];
	}
	const ids = allSyncIds( doc );
	if ( ids.length === 0 ) {
		return [];
	}
	const syncId = pick( rng, ids );
	// Ids come from allSyncIds( doc ), so the lookup cannot miss.
	const block = /** @type {EngineBlock} */ ( getBlock( doc, syncId ) );
	const field = pick( rng, Object.keys( block.fields ) );
	const fieldText = block.fields[ field ].text;
	const textLength = fieldText.length;
	/** @param {number} index */
	const whole = ( index ) => wholeCharacter( fieldText, index );
	const roll = rng();
	/** @type {IntentEnvelope|null} */
	let intent = null;

	if ( roll < 0.24 ) {
		intent = createIntent(
			IntentTypes.EDIT_TEXT,
			{
				syncId,
				field,
				ops: textOps(
					whole( randInt( rng, textLength + 1 ) ),
					0,
					` ${ pick( rng, WORDS ) }`
				),
			},
			envelopeFor( client )
		);
	} else if ( roll < 0.35 && textLength >= 4 ) {
		const start = whole( randInt( rng, textLength - 2 ) );
		const end = whole(
			start + 1 + randInt( rng, Math.min( 5, textLength - start - 1 ) )
		);
		intent = createIntent(
			IntentTypes.EDIT_TEXT,
			{ syncId, field, ops: textOps( start, end - start, '' ) },
			envelopeFor( client )
		);
	} else if ( roll < 0.41 && textLength >= 4 ) {
		const start = whole( randInt( rng, textLength - 2 ) );
		const end = whole(
			start + 1 + randInt( rng, Math.min( 4, textLength - start - 1 ) )
		);
		intent = createIntent(
			IntentTypes.EDIT_TEXT,
			{
				syncId,
				field,
				ops: textOps( start, end - start, pick( rng, WORDS ) ),
			},
			envelopeFor( client )
		);
	} else if ( roll < 0.49 && textLength >= 4 ) {
		const start = whole( randInt( rng, textLength - 2 ) );
		const end = whole( start + 1 + randInt( rng, textLength - start - 1 ) );
		const format = pick( rng, FORMATS );
		const on = rng() < 0.8;
		intent = createIntent(
			IntentTypes.EDIT_TEXT,
			{ syncId, field, ops: formatOps( start, end, format, on ) },
			envelopeFor( client )
		);
	} else if ( roll < 0.57 ) {
		const key = pick( rng, ATTR_KEYS );
		intent = createIntent(
			IntentTypes.SET_ATTR,
			{
				syncId,
				key,
				value: pick( rng, [ 'wide', 'full', true, 'large' ] ),
				seenVersion: block.attrVersions[ key ] ?? 0,
			},
			envelopeFor( client )
		);
	} else if ( roll < 0.61 ) {
		const key = pick( rng, ATTR_KEYS );
		intent = createIntent(
			IntentTypes.REMOVE_ATTR,
			{
				syncId,
				key,
				seenVersion: block.attrVersions[ key ] ?? 0,
			},
			envelopeFor( client )
		);
	} else if ( roll < 0.69 ) {
		intent = createIntent(
			IntentTypes.INSERT_BLOCK,
			{
				block: {
					syncId: mintSyncId( rng ),
					blockType: 'core/paragraph',
				},
				parentId: null,
				afterSiblingId: pick( rng, [ null, syncId ] ),
			},
			envelopeFor( client )
		);
	} else if ( roll < 0.75 && textLength >= 2 ) {
		intent = createIntent(
			IntentTypes.SPLIT_BLOCK,
			{
				syncId,
				field,
				offset: Math.min(
					textLength,
					whole( 1 + randInt( rng, textLength - 1 ) )
				),
				newSyncId: mintSyncId( rng ),
			},
			envelopeFor( client )
		);
	} else if ( roll < 0.79 ) {
		const location =
			/** @type {NonNullable<ReturnType<typeof locateBlock>>} */ (
				locateBlock( doc, syncId )
			);
		const nextSibling = location.siblings[ location.index + 1 ];
		if ( nextSibling && nextSibling.children.length === 0 ) {
			intent = createIntent(
				IntentTypes.MERGE_BLOCKS,
				{
					survivorId: syncId,
					absorbedId: nextSibling.syncId,
					field,
					joinOffset: textLength,
				},
				envelopeFor( client )
			);
		}
	} else if ( roll < 0.84 ) {
		intent = createIntent(
			IntentTypes.TRANSFORM_BLOCK,
			{
				syncId,
				newBlockType:
					block.blockType === 'core/paragraph'
						? 'core/heading'
						: 'core/paragraph',
			},
			envelopeFor( client )
		);
	} else if ( roll < 0.9 ) {
		intent = createIntent(
			IntentTypes.MOVE_BLOCK,
			{
				syncId,
				newParentId: null,
				afterSiblingId: pick( rng, [
					null,
					...ids.filter( ( id ) => id !== syncId ),
				] ),
			},
			envelopeFor( client )
		);
	} else if ( roll < 0.94 ) {
		intent = createIntent(
			IntentTypes.REMOVE_BLOCK,
			{ syncId },
			envelopeFor( client )
		);
	} else {
		// Atomic pair across two blocks: both apply or both hold.
		const other = pick( rng, [
			syncId,
			...ids.filter( ( id ) => id !== syncId ),
		] );
		const txnId = `txn-${ client.authorTabId }-${ client.nextIntent }`;
		const first = createIntent(
			IntentTypes.EDIT_TEXT,
			{
				syncId,
				field,
				ops: textOps(
					whole( randInt( rng, textLength + 1 ) ),
					0,
					` ${ pick( rng, WORDS ) }`
				),
			},
			envelopeFor( client, { txnId } )
		);
		view.emit( first );
		const otherBlock = /** @type {EngineBlock} */ (
			getBlock( view.doc(), other )
		);
		const otherField = pick( rng, Object.keys( otherBlock.fields ) );
		const otherText = otherBlock.fields[ otherField ].text;
		const second = createIntent(
			IntentTypes.EDIT_TEXT,
			{
				syncId: other,
				field: otherField,
				ops: textOps(
					wholeCharacter(
						otherText,
						randInt( rng, otherText.length + 1 )
					),
					0,
					` ${ pick( rng, WORDS ) }`
				),
			},
			envelopeFor( client, { txnId } )
		);
		view.emit( second );
		return [ first, second ];
	}

	if ( ! intent ) {
		return [];
	}
	view.emit( intent );
	return [ intent ];
}

/**
 * Full sync cycle with an answer that comes at once: catch up, send every
 * unsent edit, take the answer. Returns the per-intent prediction report.
 *
 * @param {IntentLogServer} server Server.
 * @param {ClientReplica}   client Client.
 * @return {PredictionRow[]} { intentId, predicted, actual } per flushed intent.
 */
export function syncClient( server, client ) {
	return flushClient( server, client );
}

/**
 * A group on its way: what was sent, and what the server made of it.
 *
 * @typedef {Object} Flight
 * @property {IntentEnvelope[]} batch      The group, as sent.
 * @property {boolean}          ingested   Whether it reached the server.
 * @property {boolean}          checked    Whether the forecast was
 *                                         compared with the decision.
 * @property {number}           headBefore Rows the server held when it
 *                                         decided.
 * @property {number}           headAfter  Rows it held afterwards.
 * @property {IntentVerdict[]}  verdicts   The server's decisions.
 */

/**
 * The simulated editor of one client.
 *
 * @typedef {Object} EditorState
 * @property {boolean}        behind Whether the editor has stopped
 *                                   following the client's document.
 * @property {EngineDocument} doc    The document the editor shows.
 * @property {Flight|null}    flight The group on its way, if any.
 */

/**
 * Runs one seeded schedule.
 *
 * @param {Object}                  options               Options.
 * @param {number}                  options.seed          PRNG seed.
 * @param {number}                  [options.steps]       Schedule steps.
 * @param {number}                  [options.clientCount] Number of clients.
 * @param {number}                  [options.agentChance] Chance per step of a
 *                                                        server-agent write
 *                                                        (bot/CLI path,
 *                                                        authored at head).
 * @param {boolean}                 [options.propertyOps] Author entity
 *                                                        set_property intents
 *                                                        (opt-in: changes RNG
 *                                                        draws).
 * @param {boolean}                 [options.calm]        Leave out what
 *                                                        makes a schedule
 *                                                        rough: every answer
 *                                                        comes at once, a
 *                                                        tab is caught up
 *                                                        when it sends, rows
 *                                                        arrive all together,
 *                                                        and the editor never
 *                                                        falls behind. The
 *                                                        draws stay the same.
 * @param {IntentEnvelope[][]|null} [options.recorder]    Ingest transcript
 *                                                        recorder; every
 *                                                        serverIngestBatch
 *                                                        call is pushed onto
 *                                                        it (vector
 *                                                        generation).
 * @return {SimulationResult} { server, clients, authored, finalDoc, violations }.
 */
export function runSimulation( {
	seed,
	steps = 200,
	clientCount = 3,
	agentChance = 0.02,
	propertyOps = false,
	recorder = null,
	calm = false,
} ) {
	const rng = mulberry32( seed );
	const revision = { postId: 10, revisionId: 100 };
	const initialDoc = makeGenesisDoc( revision );
	const server = createServer( initialDoc );
	if ( recorder ) {
		server.recorder = recorder;
	}
	const clients = Array.from( { length: clientCount }, ( _, i ) =>
		makeClient( `actor-${ i }`, initialDoc )
	);
	const agent = makeClient( 'agent', initialDoc );
	/** @type {Map<string, IntentEnvelope>} */
	const authored = new Map();
	/** @type {string[]} */
	const violations = [];
	// Edits that came to nothing in their own tab, before they were sent.
	/** @type {Map<string, string>} */
	const droppedLocally = new Map();
	/** @type {Map<ClientReplica, EditorState>} */
	const editors = new Map(
		clients.map( ( client ) => [
			client,
			{ behind: false, doc: client.doc, flight: null },
		] )
	);
	/** @param {ClientReplica} client */
	const editorOf = ( client ) =>
		/** @type {EditorState} */ ( editors.get( client ) );

	/** @param {ClientReplica} client */
	const noteDropped = ( client ) => {
		for ( const { intent, reason } of client.dropped ) {
			droppedLocally.set( intent.intentId, reason );
		}
		client.dropped = [];
	};

	/**
	 * The editor shows the client's document.
	 *
	 * @param {ClientReplica} client
	 */
	const show = ( client ) => {
		setShown( client, client.cursor );
		editorOf( client ).doc = client.doc;
	};

	/**
	 * Compares the client's forecast for its sent group with what the
	 * server decided. Called when the client holds exactly the rows the
	 * server held when it decided.
	 *
	 * @param {ClientReplica} client
	 * @param {Flight}        flight
	 */
	const checkForecast = ( client, flight ) => {
		flight.checked = true;
		flight.batch.forEach( ( intent, index ) => {
			const predicted = JSON.stringify(
				predictedVerdict( client, intent.intentId )
			);
			const actual = JSON.stringify( flight.verdicts[ index ] );
			if ( predicted !== actual ) {
				violations.push(
					`${ intent.intentId }: predicted ${ predicted }, server said ${ actual }`
				);
			}
		} );
	};

	/**
	 * Hands the client the rows up to a position, and the answers that
	 * are due by then.
	 *
	 * @param {ClientReplica} client
	 * @param {number}        upTo
	 */
	const deliver = ( client, upTo ) => {
		const editor = editorOf( client );
		/** @param {number} position */
		const receiveTo = ( position ) => {
			if ( position > client.cursor ) {
				clientReceive(
					client,
					server.log.slice( client.cursor, position ),
					client.cursor
				);
			}
		};
		const { flight } = editor;
		if (
			flight?.ingested &&
			! flight.checked &&
			upTo >= flight.headBefore
		) {
			receiveTo( flight.headBefore );
			checkForecast( client, flight );
		}
		receiveTo( upTo );
		if ( flight?.ingested && client.cursor >= flight.headAfter ) {
			// Every row of the group is here. The members that got no
			// row are answered now.
			flight.batch.forEach( ( intent, index ) => {
				clientSettle(
					client,
					intent.intentId,
					flight.verdicts[ index ]
				);
			} );
			editor.flight = null;
		}
		noteDropped( client );
		if ( ! editor.behind ) {
			show( client );
		}
	};

	/**
	 * The group on its way reaches the server (again, when it was there
	 * before).
	 *
	 * @param {ClientReplica} client
	 */
	const arrive = ( client ) => {
		const flight = /** @type {Flight} */ ( editorOf( client ).flight );
		const headBefore = server.log.length;
		const verdicts = serverIngestBatch( server, flight.batch );
		if ( flight.ingested ) {
			// At-least-once transport: the server must answer a repeat
			// the same way and store nothing.
			if ( server.log.length !== headBefore ) {
				violations.push(
					`${ client.authorTabId }: redelivery grew the log`
				);
			}
			if (
				JSON.stringify( verdicts ) !== JSON.stringify( flight.verdicts )
			) {
				violations.push(
					`${ client.authorTabId }: redelivery changed verdicts`
				);
			}
			return;
		}
		flight.ingested = true;
		flight.headBefore = headBefore;
		flight.headAfter = server.log.length;
		flight.verdicts = verdicts;
		if ( client.cursor === headBefore ) {
			checkForecast( client, flight );
		}
	};

	/**
	 * The client sends its unsent edits as one group.
	 *
	 * @param {ClientReplica} client
	 * @param {boolean}       reaches Whether the request reaches the server.
	 */
	const send = ( client, reaches ) => {
		const batch = takeToSend( client );
		if ( batch.length === 0 ) {
			return;
		}
		editorOf( client ).flight = {
			batch,
			ingested: false,
			checked: false,
			headBefore: 0,
			headAfter: 0,
			verdicts: [],
		};
		if ( reaches ) {
			arrive( client );
		}
	};

	for ( let step = 0; step < steps; step++ ) {
		if ( rng() < agentChance ) {
			// Server agents author at head through the same ingest path.
			agent.cursor = server.log.length;
			agent.doc = serverDocAt( server, server.log.length );
			const ids = allSyncIds( agent.doc );
			if ( ids.length > 0 ) {
				const targetId = pick( rng, ids );
				const targetBlock = /** @type {EngineBlock} */ (
					getBlock( agent.doc, targetId )
				);
				const intent = createIntent(
					IntentTypes.SET_TEXT,
					{
						syncId: targetId,
						field: pick( rng, Object.keys( targetBlock.fields ) ),
						newText: `Rewritten by agent (${ step }).`,
						seenVersion: 0,
					},
					envelopeFor( agent )
				);
				authored.set( intent.intentId, intent );
				serverIngestBatch( server, [ intent ] );
			}
			continue;
		}

		const client = pick( rng, clients );
		const editor = editorOf( client );
		const action = rng();
		if ( action < 0.05 ) {
			client.online = ! client.online;
		} else if ( action < 0.09 ) {
			// The editor stops following the client's document, or
			// catches up with it.
			editor.behind = ! calm && ! editor.behind;
			if ( ! editor.behind ) {
				show( client );
			}
		} else if ( action < 0.2 && client.online ) {
			// Receive without sending, a few rows or all of them.
			const waiting = server.log.length - client.cursor;
			if ( waiting > 0 ) {
				const some =
					rng() < 0.5 ? waiting : 1 + randInt( rng, waiting );
				deliver( client, client.cursor + ( calm ? waiting : some ) );
			}
		} else if ( action < 0.32 && client.online ) {
			if ( editor.flight ) {
				// The group is sent again: its request or its answer
				// was lost.
				arrive( client );
				if ( rng() < 0.7 ) {
					deliver( client, server.log.length );
				}
			} else {
				// Usually a tab is caught up when it sends. Sometimes
				// rows are still on their way to it.
				const [ caughtUp, reaches, answered ] = [
					rng() < 0.7,
					rng() < 0.85,
					rng() < 0.6,
				];
				if ( caughtUp || calm ) {
					deliver( client, server.log.length );
				}
				send( client, reaches || calm );
				if (
					editorOf( client ).flight?.ingested &&
					( answered || calm )
				) {
					deliver( client, server.log.length );
				}
			}
		} else if ( editor.behind ) {
			// Typing in an editor that is behind: the edit is made on
			// the document the editor shows.
			/** @type {IntentEnvelope[]} */
			const made = [];
			authorRandomIntent( client, rng, {
				propertyOps,
				view: {
					doc: () => editor.doc,
					emit: ( intent ) => {
						made.push( intent );
						editor.doc = applyIntent( editor.doc, intent ).doc;
					},
				},
			} );
			for ( const intent of made ) {
				authored.set( intent.intentId, intent );
			}
			authorShown( client, made );
			noteDropped( client );
		} else {
			for ( const intent of authorRandomIntent( client, rng, {
				propertyOps,
			} ) ) {
				authored.set( intent.intentId, intent );
			}
			editor.doc = client.doc;
		}
	}

	// Drain: everyone reconnects and syncs until quiescent.
	for ( const client of clients ) {
		client.online = true;
		editorOf( client ).behind = false;
		show( client );
	}
	for ( let round = 0; round < 20; round++ ) {
		let busy = false;
		for ( const client of clients ) {
			if ( editorOf( client ).flight ) {
				arrive( client );
			}
			deliver( client, server.log.length );
			if ( client.outbox.length > 0 ) {
				busy = true;
				send( client, true );
				deliver( client, server.log.length );
			}
		}
		if ( ! busy ) {
			break;
		}
	}
	for ( const client of clients ) {
		deliver( client, server.log.length );
		if ( client.outbox.length > 0 || client.sent ) {
			violations.push( `${ client.authorTabId }: edits left unanswered` );
		}
	}

	const finalDoc = serverDocAt( server, server.log.length );
	violations.push(
		...checkOracles( server, clients, authored, finalDoc, droppedLocally )
	);
	return { server, clients, authored, finalDoc, violations, droppedLocally };
}

/**
 * The text after a list of steps, worked out here with plain string
 * operations: independent of the reducer and of the Delta library.
 *
 * @param {string}                         text Text before.
 * @param {Array<Record<string, unknown>>} ops  Steps.
 * @return {string|null} Text after, or null when the steps do not fit.
 */
function textAfterOps( text, ops ) {
	let at = 0;
	let out = '';
	for ( const op of ops ) {
		if ( typeof op.insert === 'string' ) {
			out += op.insert;
			continue;
		}
		const length = Number( op.retain ?? op.delete );
		if ( at + length > text.length ) {
			return null;
		}
		if ( op.retain !== undefined ) {
			out += text.slice( at, at + length );
		}
		at += length;
	}
	return out + text.slice( at );
}

/**
 * Whether a field shows the format changes of the steps applied to it:
 * every unit of a step that turns a format on has it, and no unit of a
 * step that turns one off has it.
 *
 * @param {EngineField}                    field Field after the steps.
 * @param {Array<Record<string, unknown>>} ops   The steps.
 * @return {boolean} Whether it does.
 */
function formatStepsShow( field, ops ) {
	let at = 0;
	for ( const op of ops ) {
		if ( op.delete !== undefined ) {
			continue;
		}
		const length =
			typeof op.insert === 'string'
				? op.insert.length
				: Number( op.retain );
		const attributes = /** @type {Record<string, unknown>} */ (
			op.attributes ?? {}
		);
		for ( const [ format, value ] of Object.entries( attributes ) ) {
			for ( let unit = at; unit < at + length; unit++ ) {
				const has = field.formats.some(
					( span ) =>
						span.format === format &&
						span.start <= unit &&
						unit < span.end
				);
				if ( has !== ( value === true ) ) {
					return false;
				}
			}
		}
		at += length;
	}
	return true;
}

/**
 * Mechanical intention check for one applied log entry: the documented
 * effect of its (transformed) payload must be visible in the document at its
 * log position. This is the "applied (effect verifiable)" half of the
 * accounting oracle.
 *
 * @param {EngineDocument} before Document before the entry.
 * @param {EngineDocument} after  Document after the entry.
 * @param {IntentEnvelope} entry  Applied log entry.
 * @return {string|null} A violation description, or null.
 */
export function verifyEffect( before, after, entry ) {
	if ( entry.payloadParts ) {
		// Each part touches its own block and field, so each is checked
		// by itself.
		for ( const payload of entry.payloadParts ) {
			const violation = verifyEffect( before, after, {
				...entry,
				payloadParts: undefined,
				payload,
			} );
			if ( violation ) {
				return violation;
			}
		}
		return null;
	}

	// Payload fields are read per intent type below; the envelope only
	// promises an open record, so the checks index it loosely.
	/** @type {{ type: string, payload: Record<string, any> }} */
	const { type, payload } = entry;
	/** @param {string} what */
	const fail = ( what ) => `${ entry.intentId } (${ type }): ${ what }`;
	/** @param {string} id */
	const blockBefore = ( id ) => getBlock( before, id );
	/** @param {string} id */
	const blockAfter = ( id ) => getBlock( after, id );
	/** @type {EngineField} */
	const emptyField = { text: '', formats: [] };
	/**
	 * @param {EngineBlock|null} block Block, or null when it is gone.
	 * @return {EngineField} Its target field, or an empty field.
	 */
	const fieldOf = ( block ) => block?.fields[ payload.field ] ?? emptyField;

	switch ( type ) {
		case IntentTypes.SET_ATTR: {
			const block = blockAfter( payload.syncId );
			if (
				! block ||
				JSON.stringify( block.attrs[ payload.key ] ) !==
					JSON.stringify( payload.value )
			) {
				return fail( 'attribute value not set' );
			}
			return null;
		}
		case IntentTypes.SET_PROPERTY: {
			if (
				JSON.stringify( after.props?.[ payload.name ] ) !==
				JSON.stringify( payload.value )
			) {
				return fail( 'property value not set' );
			}
			if (
				( after.propVersions?.[ payload.name ] ?? 0 ) !==
				( before.propVersions?.[ payload.name ] ?? 0 ) + 1
			) {
				return fail( 'property version not bumped' );
			}
			return null;
		}
		case IntentTypes.REMOVE_ATTR: {
			const block = blockAfter( payload.syncId );
			if ( ! block || payload.key in block.attrs ) {
				return fail( 'attribute still present' );
			}
			return null;
		}
		case IntentTypes.INSERT_BLOCK: {
			const location = locateBlock( after, payload.block.syncId );
			if ( ! location || location.parentId !== payload.parentId ) {
				return fail( 'inserted block missing or misparented' );
			}
			return null;
		}
		case IntentTypes.REMOVE_BLOCK: {
			if ( blockAfter( payload.syncId ) ) {
				return fail( 'removed block still present' );
			}
			return null;
		}
		case IntentTypes.MOVE_BLOCK: {
			const location = locateBlock( after, payload.syncId );
			if ( ! location || location.parentId !== payload.newParentId ) {
				return fail( 'moved block missing or misparented' );
			}
			return null;
		}
		case IntentTypes.SPLIT_BLOCK: {
			const sourceField = fieldOf( blockBefore( payload.syncId ) );
			const head = blockAfter( payload.syncId );
			const tail = blockAfter( payload.newSyncId );
			if ( ! head || ! tail ) {
				return fail( 'split halves missing' );
			}
			const offset = Math.min( payload.offset, sourceField.text.length );
			if (
				fieldOf( head ).text !== sourceField.text.slice( 0, offset ) ||
				fieldOf( tail ).text !== sourceField.text.slice( offset )
			) {
				return fail( 'split halves do not partition the field text' );
			}
			// The head keeps its other fields whole.
			// Both halves exist after the split, so the source did before it.
			const sourceBlock = /** @type {EngineBlock} */ (
				blockBefore( payload.syncId )
			);
			for ( const [ name, sourceOther ] of Object.entries(
				sourceBlock.fields
			) ) {
				if ( name === payload.field ) {
					continue;
				}
				if ( head.fields[ name ]?.text !== sourceOther.text ) {
					return fail(
						`split disturbed unrelated field "${ name }"`
					);
				}
			}
			return null;
		}
		case IntentTypes.MERGE_BLOCKS: {
			const survivorFieldBefore = fieldOf(
				blockBefore( payload.survivorId )
			);
			const absorbedFieldBefore = fieldOf(
				blockBefore( payload.absorbedId )
			);
			const survivor = blockAfter( payload.survivorId );
			if (
				! survivor ||
				blockAfter( payload.absorbedId ) ||
				fieldOf( survivor ).text !==
					survivorFieldBefore.text + absorbedFieldBefore.text
			) {
				return fail( 'merge did not concatenate the field exactly' );
			}
			return null;
		}
		case IntentTypes.TRANSFORM_BLOCK: {
			const block = blockAfter( payload.syncId );
			if ( ! block || block.blockType !== payload.newBlockType ) {
				return fail( 'block type not transformed' );
			}
			return null;
		}
		case IntentTypes.EDIT_TEXT: {
			const source = fieldOf( blockBefore( payload.syncId ) );
			const field = fieldOf( blockAfter( payload.syncId ) );
			const expected = textAfterOps( source.text, payload.ops );
			if ( expected === null ) {
				return fail( 'steps reach past the end of the text' );
			}
			if ( field.text !== expected ) {
				return fail( 'text steps not applied in place' );
			}
			return formatStepsShow( field, payload.ops )
				? null
				: fail( 'format steps not applied in place' );
		}
		case IntentTypes.SET_TEXT: {
			const block = blockAfter( payload.syncId );
			const field = fieldOf( block );
			if (
				! block ||
				field.text !== payload.newText ||
				field.formats.length !== 0
			) {
				return fail( 'field content not replaced wholesale' );
			}
			return null;
		}
		default:
			return fail( 'unknown intent type in log' );
	}
}

/**
 * The oracles. Empty array = the run upholds every checked property.
 * (Prediction and idempotency are checked inline during the run; this
 * covers the end-state properties.)
 *
 * @param {IntentLogServer}             server    Server.
 * @param {ClientReplica[]}             clients   Clients (drained).
 * @param {Map<string, IntentEnvelope>} authored  All authored intents by intentId.
 * @param {EngineDocument}              finalDoc  Fresh replay of the full log.
 * @param {Map<string, string>}         [dropped] Edits that came to nothing
 *                                                in their own tab before
 *                                                they were sent, with the
 *                                                reason.
 * @return {string[]} Violations.
 */
export function checkOracles(
	server,
	clients,
	authored,
	finalDoc,
	dropped = new Map()
) {
	/** @type {string[]} */
	const violations = [];
	const finalJson = canonicalJson( finalDoc );

	// Convergence: every drained replica — acked AND optimistic state —
	// equals the fresh replay.
	for ( const client of clients ) {
		if ( client.cursor !== server.log.length ) {
			violations.push( `${ client.authorTabId }: cursor behind head` );
		}
		if ( canonicalJson( client.baseDoc ) !== finalJson ) {
			violations.push( `${ client.authorTabId }: acked state diverged` );
		}
		if ( canonicalJson( client.doc ) !== finalJson ) {
			violations.push(
				`${ client.authorTabId }: optimistic state diverged`
			);
		}
	}

	// Intent accounting: every authored intent has a terminal verdict;
	// escalations are present in the proposal lane.
	const heldEditIds = new Set(
		server.proposals.map( ( proposal ) => proposal.intent.intentId )
	);
	for ( const [ intentId ] of authored ) {
		const verdict = server.verdicts.get( intentId );
		if ( ! verdict ) {
			// The tab's own answer counts: the edit had nothing left to
			// do by the time it could be sent.
			if ( ! dropped.has( intentId ) ) {
				violations.push( `${ intentId }: no verdict (work lost)` );
			}
			continue;
		}
		if ( ! [ 'applied', 'discarded', 'held' ].includes( verdict.status ) ) {
			violations.push( `${ intentId }: bad status` );
		}
		if ( verdict.status === 'held' && ! heldEditIds.has( intentId ) ) {
			violations.push( `${ intentId }: held but not in proposals` );
		}
		if ( verdict.status === 'discarded' && ! verdict.reason ) {
			violations.push( `${ intentId }: discarded without reason` );
		}
	}

	// Escalation soundness: every escalation carries a reason from the
	// documented rule set.
	for ( const proposal of server.proposals ) {
		if ( ! HOLD_REASONS.has( proposal.reason ) ) {
			violations.push(
				`${ proposal.intent.intentId }: unknown escalation reason "${ proposal.reason }"`
			);
		}
	}

	// Effect verification: every applied log entry's documented effect is
	// visible at its log position ("applied" means verifiably applied).
	for ( let seq = 0; seq < server.log.length; seq++ ) {
		const entry = server.log[ seq ];
		const verdict = server.verdicts.get( entry.intentId );
		if ( verdict?.status !== 'applied' ) {
			continue;
		}
		const problem = verifyEffect(
			serverDocAt( server, seq ),
			serverDocAt( server, seq + 1 ),
			entry
		);
		if ( problem ) {
			violations.push( problem );
		}
	}

	// Attribution: every log entry and proposal carries its author.
	for ( const entry of server.log ) {
		const source = authored.get( entry.intentId );
		if ( ! source || source.authorTabId !== entry.authorTabId ) {
			violations.push( `${ entry.intentId }: attribution mismatch` );
		}
	}
	for ( const proposal of server.proposals ) {
		const source = authored.get( proposal.intent.intentId );
		if ( ! source || source.authorTabId !== proposal.authorTabId ) {
			violations.push(
				`${ proposal.intent.intentId }: proposal attribution mismatch`
			);
		}
	}

	return violations;
}
