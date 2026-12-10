/**
 * The intent-log engine's conflict records: every held proposal of an
 * entity, assembled into the engine-neutral SyncConflict shape
 * (src/review/types.ts) with its three sides reconstructed from the
 * replica's retained log.
 *
 * ONE RECORD PER HELD UNIT, AND RECORDS NEVER OVERLAP. The engine parks
 * intents. A person reviews edits. Members of one atomic unit (a txn)
 * form one record, and units by the same author that touch the same
 * block (or the same property) fold into one record too: a typing burst
 * parks keystroke by keystroke, and the reviewer must see it as one edit
 * with one decision, not a card per keystroke.
 *
 * A RECORD COVERS ONE RUN OF SIBLING BLOCKS, from the first block the
 * members touch to the last, the blocks in between included, because an
 * accepted result replaces the run as one piece (see coveringRun() and
 * proposedBlocks()). A block the log has since SPLIT OFF one of those
 * blocks, or JOINED with one, counts as touched too (see
 * relatedBlockIds()): a peer who split "Text.Here." into "Text." and
 * "Here." while the author typed into it made the second half part of
 * the same disagreement, and a decision that replaced the first half
 * alone would leave the second half behind.
 *
 * THE THREE SIDES, all as serialized block content:
 *
 * - `base`: the run in the document at the EARLIEST member's baseSeq,
 *   the state the author started from. Null when the replica no
 *   longer holds that seq (a proposal older than the session, replayed on
 *   join). The review UI then compares proposed against current.
 * - `proposed`: the document the author saw, then the same blocks. That
 *   is the stored document the newest member was made on, with the
 *   author's own edits applied: first what the author got ACCEPTED from
 *   the same positions and the stored document does not hold yet (read
 *   back out of the retained log), then every member in authoring order.
 *   The accepted ones matter because a set-aside edit is made on the
 *   author's own view, which held them: custom HTML is set aside as a
 *   format over a placeholder character whose insertion was accepted, and
 *   the keystrokes a typing burst has set aside sit behind the ones it
 *   got through. The log holds an accepted edit in the server's adjusted
 *   form, whose positions count other people's edits the author never
 *   saw; a row the server moved carries the payload as the author sent it
 *   (`payloadAsSent`), and that form is the one replayed here. See
 *   authorsDocument(). An edit that no longer applies is skipped.
 * - `current`: the run in this client's optimistic document.
 *
 * Pure: the documents and the serializer come in through `deps`, so the
 * module runs without an editor.
 */

/**
 * Internal dependencies
 */
import { moveIntentPast, pinMerge } from './intent-log/rebase.js';
import { applyIntent } from './intent-log/reducer.js';
import type {
	EngineBlock,
	EngineDocument,
	IntentEnvelope,
} from './intent-log/engine-types';
import type { SyncConflict, SyncConflictTarget } from '../review/types';
import { propertyText } from '../review/property-text';
import type { IntentLogProposal } from './intent-log-session';

export interface ConflictDeps {
	/** This client's optimistic document. */
	getDocument: () => EngineDocument | null;
	/** The document at a log position, or null when it is not retained. */
	getDocumentAt: ( seq: number ) => EngineDocument | null;
	/**
	 * The retained log entries above a position, oldest first (empty when
	 * the position is not retained).
	 */
	getLogSince?: (
		seq: number
	) => Array< { seq: number; intent: IntentEnvelope } >;
	/**
	 * Serializes blocks of a document, by id, in the order given. The ids
	 * are top-most (no id is a descendant of another) and present.
	 */
	serializeBlocks: ( doc: EngineDocument, ids: string[] ) => string;
}

/** One record with the held proposals it stands for. */
export interface ConflictRecord {
	conflict: SyncConflict;
	/** The record's held proposals, in arrival order. */
	members: IntentLogProposal[];
	/**
	 * Every block id the members touch (present in a document or not),
	 * plus the blocks split off them or merged with them since the base.
	 */
	blockIds: string[];
	/**
	 * The blocks the record covers in the current document: the run of
	 * siblings an accepted result replaces. Empty for a property record
	 * and for a proposed insertion.
	 */
	spanIds: string[];
	/** The property the members write, for a property record. */
	property?: string;
}

interface Placement {
	parentId?: string;
	index: number;
	order: number;
	ancestors: string[];
}

/**
 * Every block of a document with its parent, its index among its
 * siblings, its position in document order, and its ancestors.
 *
 * @param doc Document.
 * @return Placement by block id.
 */
function placements( doc: EngineDocument ): Map< string, Placement > {
	const map = new Map< string, Placement >();
	let order = 0;
	const walk = ( blocks: EngineBlock[], ancestors: string[] ) => {
		blocks.forEach( ( block, index ) => {
			map.set( block.syncId, {
				parentId: ancestors.at( -1 ),
				index,
				order: order++,
				ancestors,
			} );
			walk( block.children, [ ...ancestors, block.syncId ] );
		} );
	};
	walk( doc.root, [] );
	return map;
}

/**
 * The ids present in a document, top-most only (an id under another of
 * the ids is covered by it), in document order.
 *
 * @param ids Candidate ids.
 * @param doc Document.
 * @return The ids to serialize.
 */
export function topMostIds( ids: string[], doc: EngineDocument ): string[] {
	const placed = placements( doc );
	const wanted = new Set( ids );
	return ids
		.filter( ( id, position ) => {
			const placement = placed.get( id );
			if ( ! placement || ids.indexOf( id ) !== position ) {
				return false;
			}
			return ! placement.ancestors.some( ( ancestor ) =>
				wanted.has( ancestor )
			);
		} )
		.sort(
			( a, b ) =>
				( placed.get( a )?.order ?? 0 ) -
				( placed.get( b )?.order ?? 0 )
		);
}

/** A run of sibling blocks: their ids in order, and where the run starts. */
export interface BlockRun {
	ids: string[];
	/** The blocks' parent (the top level when absent). */
	parentId?: string;
	/** The first block's index among its siblings. */
	index: number;
	/**
	 * The run's blocks that are one of the given ids or hold one. The
	 * others are only in between.
	 */
	holders: Set< string >;
}

/**
 * The smallest run of sibling blocks that covers the ids present in a
 * document: from the first to the last of them, the blocks in between
 * included.
 *
 * Ids under different parents are covered at the level they meet.
 * Example: a top-level paragraph and a paragraph inside a group are
 * covered by the run from the first paragraph to the group.
 *
 * @param ids Candidate ids.
 * @param doc Document.
 * @return The run (no ids when none is present).
 */
export function coveringRun( ids: string[], doc: EngineDocument ): BlockRun {
	const present = topMostIds( ids, doc );
	if ( 0 === present.length ) {
		return { ids: [], index: 0, holders: new Set() };
	}

	const placed = placements( doc );
	// The ancestors every present id shares: the run is among the
	// children of the last of them.
	const lineages = present.map( ( id ) => placed.get( id )?.ancestors ?? [] );
	let shared = lineages[ 0 ].length;
	for ( const lineage of lineages ) {
		let depth = 0;
		while (
			depth < shared &&
			depth < lineage.length &&
			lineage[ depth ] === lineages[ 0 ][ depth ]
		) {
			depth++;
		}
		shared = depth;
	}
	const parentId = shared > 0 ? lineages[ 0 ][ shared - 1 ] : undefined;

	// Each id stands in the run as itself, or as its ancestor at that
	// level.
	const holders = new Set(
		present.map( ( id, position ) => lineages[ position ][ shared ] ?? id )
	);
	const indexes = Array.from( holders ).map(
		( id ) => placed.get( id )?.index ?? 0
	);
	const first = Math.min( ...indexes );
	const last = Math.max( ...indexes );

	const run: string[] = [];
	for ( const [ id, placement ] of placed ) {
		if (
			placement.parentId === parentId &&
			placement.index >= first &&
			placement.index <= last
		) {
			run[ placement.index - first ] = id;
		}
	}

	return { ids: run, parentId, index: first, holders };
}

/**
 * Every block of a document, at any depth, by id.
 *
 * @param doc Document.
 * @return The blocks.
 */
function blocksById( doc: EngineDocument ): Map< string, EngineBlock > {
	const map = new Map< string, EngineBlock >();
	const walk = ( blocks: EngineBlock[] ) => {
		for ( const block of blocks ) {
			map.set( block.syncId, block );
			walk( block.children );
		}
	};
	walk( doc.root );
	return map;
}

/**
 * The blocks of a record's `proposed` side.
 *
 * The author's own blocks come from the document with the author's edits
 * applied. The blocks in between, which the author did not touch, come
 * from the current document: the author proposed nothing about them, so
 * this side must agree with the current one there. Example: the author
 * changed the first and the third paragraph from an older state, and a
 * collaborator has since rewritten the second. This side shows the
 * author's first and third paragraphs around the collaborator's second
 * one. A reviewer who takes this side whole keeps the collaborator's
 * work.
 *
 * A block in between that the current document no longer has in the
 * run (removed or moved away) is left out. A block the current run
 * gained since goes in after the block it follows there.
 *
 * @param ids         The ids the record's members touch.
 * @param proposedDoc The document with the author's edits applied.
 * @param current     The current document.
 * @return The blocks, in order.
 */
function proposedBlocks(
	ids: string[],
	proposedDoc: EngineDocument,
	current: EngineDocument
): EngineBlock[] {
	const proposedRun = coveringRun( ids, proposedDoc );
	const currentRun = coveringRun( ids, current );
	const fromProposed = blocksById( proposedDoc );
	const fromCurrent = blocksById( current );

	const blocks: EngineBlock[] = [];
	const push = ( block: EngineBlock | undefined, at = blocks.length ) => {
		if ( block ) {
			blocks.splice( at, 0, block );
		}
	};
	for ( const id of proposedRun.ids ) {
		if ( proposedRun.holders.has( id ) ) {
			push( fromProposed.get( id ) );
		} else if ( currentRun.ids.includes( id ) ) {
			push( fromCurrent.get( id ) );
		}
	}

	// What the current run gained in between since the author's state.
	let after = 0;
	for ( const id of currentRun.ids ) {
		const position = blocks.findIndex( ( block ) => block.syncId === id );
		if ( position >= 0 ) {
			after = position + 1;
			continue;
		}
		if ( currentRun.holders.has( id ) ) {
			// One of the author's own blocks: their side removes it or
			// moves it away.
			continue;
		}
		push( fromCurrent.get( id ), after );
		after++;
	}

	return blocks;
}

/**
 * The WordPress user id inside an actor id (`u<user>c<client>`).
 *
 * @param authorTabId Actor id.
 * @return The user id, or 0.
 */
function userIdOf( authorTabId: string ): number {
	return Number( /^u(\d+)/.exec( authorTabId )?.[ 1 ] ?? 0 );
}

/**
 * The block ids an intent touches: both halves of a split, both blocks
 * of a merge, the inserted block, else the block named.
 *
 * @param intent Intent.
 * @return Block ids (empty for a property write).
 */
function blockIdsOf( intent: IntentEnvelope ): string[] {
	const { payload } = intent;
	if ( 'insert_block' === intent.type ) {
		const block = payload.block as { syncId?: unknown } | undefined;
		return 'string' === typeof block?.syncId ? [ block.syncId ] : [];
	}
	let names = [ 'syncId' ];
	if ( 'split_block' === intent.type ) {
		names = [ 'syncId', 'newSyncId' ];
	} else if ( 'merge_blocks' === intent.type ) {
		names = [ 'survivorId', 'absorbedId' ];
	}
	return names
		.map( ( name ) => payload[ name ] )
		.filter( ( id ): id is string => 'string' === typeof id );
}

/**
 * The record's block ids plus the blocks the log has split off them or
 * joined with them since the base: a split's second half when its first
 * half is one of the ids, and both blocks of a merge when either is.
 * Followed through chains (a half split again), oldest first, so the
 * run the record covers follows what became of the author's blocks.
 *
 * @param ids     The ids the members touch.
 * @param baseSeq The record's base position.
 * @param deps    The log.
 * @return The ids, related ones appended in log order.
 */
function relatedBlockIds(
	ids: string[],
	baseSeq: number,
	deps: ConflictDeps
): string[] {
	if ( ! deps.getLogSince || ! Number.isFinite( baseSeq ) ) {
		return ids;
	}
	const related = [ ...ids ];
	for ( const { intent: entry } of deps.getLogSince( baseSeq ) ) {
		if ( 'split_block' !== entry.type && 'merge_blocks' !== entry.type ) {
			continue;
		}
		const pair = blockIdsOf( entry );
		if ( 2 !== pair.length ) {
			continue;
		}
		const [ first, second ] = pair;
		// A split's first half brings in the second; the second half of
		// a split that happened since the base is not one of the ids.
		// Either block of a merge brings in the other.
		const joins =
			'split_block' === entry.type
				? related.includes( first )
				: related.includes( first ) || related.includes( second );
		if ( ! joins ) {
			continue;
		}
		for ( const id of pair ) {
			if ( ! related.includes( id ) ) {
				related.push( id );
			}
		}
	}
	return related;
}

interface Draft {
	userId: number;
	kind: SyncConflict[ 'kind' ];
	members: IntentLogProposal[];
	blockIds: string[];
	property?: string;
}

/**
 * Groups held proposals into records: members of one unit together,
 * then units by the same author and of the same kind that share a block
 * or a property.
 *
 * @param open Open proposals, in arrival order.
 * @return The record drafts, in arrival order of their first member.
 */
function groupProposals( open: IntentLogProposal[] ): Draft[] {
	const units = new Map< string, IntentLogProposal[] >();
	for ( const proposal of open ) {
		const key = proposal.intent.txnId ?? proposal.intent.intentId;
		if ( ! units.has( key ) ) {
			units.set( key, [] );
		}
		units.get( key )?.push( proposal );
	}

	const drafts: Draft[] = [];
	for ( const members of units.values() ) {
		const [ first ] = members;
		const unit: Draft = {
			userId: userIdOf( first.authorTabId ),
			kind: members.some(
				( member ) => 'requires-approval' === member.reason
			)
				? 'sequestration'
				: 'merge',
			members,
			blockIds: Array.from(
				new Set(
					members.flatMap( ( member ) => blockIdsOf( member.intent ) )
				)
			),
		};
		const propertyNames = new Set(
			members
				.filter( ( member ) => 'set_property' === member.intent.type )
				.map( ( member ) => String( member.intent.payload.name ) )
		);
		if ( 0 === unit.blockIds.length && 1 === propertyNames.size ) {
			unit.property = Array.from( propertyNames )[ 0 ];
		}

		const overlapping = drafts.filter(
			( draft ) =>
				draft.userId === unit.userId &&
				draft.kind === unit.kind &&
				( ( undefined !== unit.property &&
					draft.property === unit.property ) ||
					draft.blockIds.some( ( id ) =>
						unit.blockIds.includes( id )
					) )
		);
		if ( 0 === overlapping.length ) {
			drafts.push( unit );
			continue;
		}
		// Fold into the earliest overlapping record. Records this unit
		// bridges fold in with it.
		const [ target, ...bridged ] = overlapping;
		for ( const draft of [ ...bridged, unit ] ) {
			target.members.push( ...draft.members );
			for ( const id of draft.blockIds ) {
				if ( ! target.blockIds.includes( id ) ) {
					target.blockIds.push( id );
				}
			}
			const position = drafts.indexOf( draft );
			if ( position >= 0 ) {
				drafts.splice( position, 1 );
			}
		}
	}
	return drafts;
}

/**
 * A document with intents applied in order.
 *
 * @param start   The document the intents start from.
 * @param intents The intents.
 * @return The resulting document.
 */
function applyIntents(
	start: EngineDocument,
	intents: IntentEnvelope[]
): EngineDocument {
	let doc = start;
	for ( const intent of intents ) {
		try {
			const result = applyIntent( doc, intent );
			if ( 'applied' === result.verdict.status ) {
				doc = result.doc;
			}
		} catch {
			// An intent the document cannot take is skipped.
		}
	}
	return doc;
}

/**
 * An accepted log entry as its author sent it. The server's transform may
 * have moved the entry past a peer's edits (and split a range into
 * slices); against the author's own view, which never held those edits,
 * the authored payload is the one that applies.
 *
 * @param entry The log entry.
 * @return The entry in its authored form.
 */
function asAuthored( entry: IntentEnvelope ): IntentEnvelope {
	if ( ! entry.payloadAsSent ) {
		return entry;
	}
	const authored: IntentEnvelope = {
		...entry,
		payload: entry.payloadAsSent,
	};
	delete authored.payloadAsSent;
	delete authored.payloadParts;
	return authored;
}

/**
 * A set-aside edit without the mark its tab put on it. The mark tells the
 * server not to combine the edit. Here the edit is applied to a scratch
 * document.
 *
 * @param intent The edit.
 * @return The edit, unmarked.
 */
function unmarked( intent: IntentEnvelope ): IntentEnvelope {
	if ( ! intent.heldByTab ) {
		return intent;
	}
	const plain = { ...intent };
	delete plain.heldByTab;
	return plain;
}

/**
 * Moves one of the author's edits past other people's rows, the way the
 * author saw it. The edit was set aside because it clashes with one of
 * those rows. The author made the edit without that row, so the row is
 * passed over and the edit goes on from there.
 *
 * @param edit  The edit.
 * @param rows  The rows, each with its place in the log.
 * @param docAt The stored document at a position.
 * @return The edit after the rows, or null when nothing is left of it.
 */
function moveAsSeen(
	edit: IntentEnvelope,
	rows: Array< { seq: number; intent: IntentEnvelope | null } >,
	docAt: ( seq: number ) => EngineDocument
): IntentEnvelope | null {
	let current = edit;
	for ( const row of rows ) {
		const moved = moveIntentPast( current, [ row ], docAt );
		if ( 'void' === moved.outcome ) {
			return null;
		}
		if ( 'clean' === moved.outcome ) {
			current = moved.intent;
		}
	}
	return current;
}

/**
 * The document the record's author saw: the stored document the newest
 * member was made on, plus the author's own edits.
 *
 * Each set-aside edit is made on the stored document at its `baseSeq`
 * plus the author's own earlier edits. The members of one record can
 * have different positions: the server sets an edit aside as it was sent,
 * and a tab sets one aside as it looked when the clashing row arrived. So
 * every edit is first moved to the newest of those positions, past what
 * other people stored in between, with the same function the server
 * uses. A row the edit clashes with is passed over: the author never saw
 * it. Then the edits are applied in order.
 *
 * The author's own edits are the ones accepted from the same positions
 * that the stored document does not hold yet (each in the form its author
 * sent, see asAuthored()), then every member. An edit that no longer
 * applies is skipped.
 *
 * @param draft The record draft.
 * @param deps  The documents and the log.
 * @return The document, or null when the history is no longer held.
 */
function authorsDocument(
	draft: Draft,
	deps: ConflictDeps
): EngineDocument | null {
	const baseSeqs = draft.members.map( ( member ) => member.intent.baseSeq );
	const from = Math.min( ...baseSeqs );
	if ( ! deps.getLogSince || ! Number.isFinite( from ) ) {
		return null;
	}
	const until = Math.max( ...baseSeqs );
	const stored = deps.getDocumentAt( until );
	if ( ! stored ) {
		return null;
	}
	const authorTabId = draft.members[ 0 ].authorTabId;
	const memberIds = new Set(
		draft.members.map( ( member ) => member.intent.intentId )
	);
	// Each entry's `seq` is the position after it. Its place in the log
	// is one less.
	const rows = deps
		.getLogSince( from )
		.map( ( entry ) => ( { index: entry.seq - 1, intent: entry.intent } ) );
	const siblings = rows
		.filter(
			( { index, intent } ) =>
				index >= until &&
				intent.authorTabId === authorTabId &&
				! memberIds.has( intent.intentId ) &&
				intent.baseSeq <= until &&
				blockIdsOf( intent ).some( ( id ) =>
					draft.blockIds.includes( id )
				)
		)
		.map( ( { intent } ) => asAuthored( intent ) );
	const docAt = ( seq: number ): EngineDocument =>
		deps.getDocumentAt( seq ) ?? stored;
	const others = rows
		.filter(
			( { index, intent } ) =>
				index < until && intent.authorTabId !== authorTabId
		)
		.map( ( { index, intent } ) => ( {
			seq: index,
			intent: pinMerge( intent, () => docAt( index ) ),
		} ) );
	const edits: IntentEnvelope[] = [];
	for ( const edit of [
		...siblings,
		...draft.members.map( ( member ) => unmarked( member.intent ) ),
	] ) {
		try {
			const moved = moveAsSeen(
				edit,
				others.filter( ( row ) => row.seq >= edit.baseSeq ),
				docAt
			);
			if ( moved ) {
				edits.push( moved );
			}
		} catch {
			// An edit that cannot be moved is skipped.
		}
	}
	return applyIntents( stored, edits );
}

/**
 * The run of blocks a record covers in the current document, or, for a
 * proposed insertion or a run a peer removed, where the blocks would land.
 *
 * @param draft   Record draft.
 * @param current The current document.
 * @param baseDoc The document at the record's base, or null when it is
 *                not retained.
 * @return The target.
 */
function targetOf(
	draft: Draft,
	current: EngineDocument,
	baseDoc: EngineDocument | null
): SyncConflictTarget {
	if ( undefined !== draft.property ) {
		return { type: 'property', name: draft.property };
	}
	const run = coveringRun( draft.blockIds, current );
	if ( run.ids.length ) {
		return {
			type: 'blocks',
			ids: run.ids,
			parentId: run.parentId,
			index: run.index,
			count: run.ids.length,
		};
	}
	// No block exists yet: the slot after the first insertion's anchor.
	const placed = placements( current );
	const insertion = draft.members.find(
		( member ) => 'insert_block' === member.intent.type
	);
	if ( insertion ) {
		const payload = insertion.intent.payload;
		const sibling =
			'string' === typeof payload.afterSiblingId
				? placed.get( payload.afterSiblingId )
				: undefined;
		return {
			type: 'blocks',
			parentId:
				'string' === typeof payload.parentId
					? payload.parentId
					: undefined,
			index: sibling ? sibling.index + 1 : 0,
			count: 0,
		};
	}
	// The blocks left the document after the record opened (a peer
	// removed them). An accepted result puts them back where they were,
	// so the slot is read from the base: before the nearest sibling after
	// the run that is still there, else after the nearest one before it.
	const vacated = baseDoc
		? vacatedSlot( draft.blockIds, baseDoc, current )
		: null;
	return {
		type: 'blocks',
		parentId: vacated?.parentId,
		index: vacated?.index ?? 0,
		count: 0,
	};
}

/**
 * Where a run of blocks that is gone from the current document used to
 * sit, as a slot in the current document: the run's place at the base,
 * carried over by the siblings that survived.
 *
 * @param ids     The run's block ids.
 * @param baseDoc The document the run was taken from.
 * @param current The current document.
 * @return The slot, or null when neither the parent nor a sibling survived.
 */
function vacatedSlot(
	ids: string[],
	baseDoc: EngineDocument,
	current: EngineDocument
): { parentId?: string; index: number } | null {
	const run = coveringRun( ids, baseDoc );
	if ( 0 === run.ids.length ) {
		return null;
	}
	const siblings = run.parentId
		? blocksById( baseDoc ).get( run.parentId )?.children ?? []
		: baseDoc.root;
	const placed = placements( current );
	const stillBeside = ( block: EngineBlock ) => {
		const placement = placed.get( block.syncId );
		return placement && placement.parentId === run.parentId
			? placement
			: undefined;
	};
	for ( let at = run.index + run.ids.length; at < siblings.length; at++ ) {
		const placement = stillBeside( siblings[ at ] );
		if ( placement ) {
			return { parentId: run.parentId, index: placement.index };
		}
	}
	for ( let at = run.index - 1; at >= 0; at-- ) {
		const placement = stillBeside( siblings[ at ] );
		if ( placement ) {
			return { parentId: run.parentId, index: placement.index + 1 };
		}
	}
	if ( run.parentId && placed.has( run.parentId ) ) {
		return { parentId: run.parentId, index: 0 };
	}
	return null;
}

/**
 * Assembles the open conflict records of an entity.
 *
 * @param open Open proposals, in arrival order.
 * @param deps The documents and the serializer.
 * @return The records (empty before the room snapshot arrives).
 */
export function buildConflictRecords(
	open: IntentLogProposal[],
	deps: ConflictDeps
): ConflictRecord[] {
	const current = deps.getDocument();
	if ( ! current || 0 === open.length ) {
		return [];
	}

	return groupProposals( open ).map( ( draft ) => {
		const baseSeq = Math.min(
			...draft.members.map( ( member ) => member.intent.baseSeq )
		);
		const baseDoc = Number.isFinite( baseSeq )
			? deps.getDocumentAt( baseSeq )
			: null;
		draft.blockIds = relatedBlockIds( draft.blockIds, baseSeq, deps );
		// Without the base, the members apply onto the current document
		// (which holds the author's accepted edits already): the closest
		// reading of the author's intent still available.
		const proposedDoc =
			( baseDoc ? authorsDocument( draft, deps ) : null ) ??
			applyIntents(
				current,
				draft.members.map( ( member ) => unmarked( member.intent ) )
			);

		let base: string | null = null;
		let proposed = '';
		let currentSide = '';
		if ( undefined !== draft.property ) {
			const name = draft.property;
			const last = draft.members.at( -1 );
			base = baseDoc ? propertyText( baseDoc.props?.[ name ] ) : null;
			proposed = propertyText( last?.intent.payload.value );
			currentSide = propertyText( current.props?.[ name ] );
		} else {
			if ( baseDoc ) {
				base = deps.serializeBlocks(
					baseDoc,
					coveringRun( draft.blockIds, baseDoc ).ids
				);
			}
			const proposedSide = proposedBlocks(
				draft.blockIds,
				proposedDoc,
				current
			);
			proposed = deps.serializeBlocks(
				{ root: proposedSide },
				proposedSide.map( ( block ) => block.syncId )
			);
			currentSide = deps.serializeBlocks(
				current,
				coveringRun( draft.blockIds, current ).ids
			);
		}

		const target = targetOf( draft, current, baseDoc );

		return {
			conflict: {
				id: draft.members[ 0 ].intent.intentId,
				kind: draft.kind,
				authorId: draft.userId,
				target,
				base,
				proposed,
				current: currentSide,
				// An author's later typing on top of a set-aside edit, in
				// an editor that still shows it, is set aside into this
				// record too (the author's tab marks it). A property
				// write has no text for that.
				...( 'merge' === draft.kind && undefined === draft.property
					? { followsTyping: true }
					: {} ),
			},
			members: draft.members,
			blockIds: draft.blockIds,
			spanIds: 'blocks' === target.type ? target.ids ?? [] : [],
			property: draft.property,
		};
	} );
}
