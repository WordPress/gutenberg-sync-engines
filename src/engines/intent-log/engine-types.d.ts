/**
 * Shared types for the intent-log engine core.
 *
 * The core modules are JavaScript (they run under Node with no build step
 * and mirror a PHP twin), typed through JSDoc that references these shared
 * interfaces. Every module is checked by `tsc` (`checkJs`), and TypeScript
 * consumers get their types from the modules' JSDoc directly — there are no
 * hand-written per-module declarations to drift. Behavior itself is pinned
 * by the jest suites and the frozen cross-language vectors.
 */

export interface FormatSpan {
	start: number;
	end: number;
	format: string;
}

export interface EngineField {
	text: string;
	formats: FormatSpan[];
}

export interface EngineBlock {
	syncId: string;
	blockType: string;
	attrs: Record< string, unknown >;
	attrVersions: Record< string, number >;
	fields: Record< string, EngineField >;
	syncParent: string | null;
	children: EngineBlock[];
}

export interface EngineDocument {
	root: EngineBlock[];
	/** Entity properties (title, excerpt, …); absent until first write. */
	props?: Record< string, unknown >;
	propVersions?: Record< string, number >;
}

/**
 * One step of a text edit, over one field's text (see text-ops.js): keep
 * N units, insert a string, or delete N units. Positions count UTF-16
 * units.
 */
export type TextOp =
	| { retain: number; attributes?: TextAttributes }
	| { insert: string; attributes?: TextAttributes }
	| { delete: number };

/**
 * The formats of one step of a text edit, by format id. `true` turns a
 * format on. `null` turns it off, and only a keep may hold it.
 */
export type TextAttributes = Record< string, true | null >;

/**
 * The mark a tab puts on an edit it has not sent yet, when the edit
 * clashes with a row the tab already received. The server will never see
 * that clash, because the edit is sent with a position after that row. So
 * the tab decides it and says so: the server stores the edit as a review
 * item and does not combine it.
 */
export interface HeldByTabMark {
	/** Why (one of HOLD_REASONS). */
	reason: string;
	/** Log index of the row the edit clashed with. */
	clashSeq: number;
}

export interface IntentEnvelope {
	/**
	 * The parts of one edit that a split divided, one per block and field;
	 * never accepted from a client.
	 */
	payloadParts?: Record< string, unknown >[];
	/** See HeldByTabMark. Only on an edit a tab sends. */
	heldByTab?: HeldByTabMark;
	/**
	 * Only on a merge row while it is being combined, never stored: the
	 * length of the absorbed block's field (see pinMerge in rebase.js).
	 */
	absorbedLength?: number;
	/**
	 * On an accepted row the server's transform moved: the payload as the
	 * author sent it (never accepted from a client). Absent when the row
	 * holds the authored form already.
	 */
	payloadAsSent?: Record< string, unknown >;
	intentId: string;
	authorTabId: string;
	baseSeq: number;
	txnId: string | null;
	type: string;
	payload: Record< string, unknown >;
}

export interface IntentVerdict {
	status: 'applied' | 'held' | 'discarded';
	reason?: string;
}

/**
 * One of the author's own edits that is not in the document: the fields
 * it changed and the blocks it created exist only in the author's view.
 */
export interface Phantom {
	intentId: string;
	/** Frame keys the edit wrote (see frameWriteTargets). */
	writes: string[];
	/** Blocks the edit created. */
	created: string[];
	/** Log index of the row that settled it. */
	clashSeq: number;
}

/** A row after a batch's position, as it looks after the batch's edits. */
export interface MovedRow {
	/** The row's log index. */
	seq: number;
	/** The row, moved. Null when nothing is left of it. */
	intent: IntentEnvelope | null;
}

/**
 * Something the editor has not shown yet, as it applies on top of what
 * the editor shows: another person's row, or one of this tab's own edits
 * that did not come from the editor.
 */
export interface UnshownEntry {
	/** A row's log index. Null for one of the tab's own edits. */
	seq: number | null;
	intent: IntentEnvelope | null;
}

/** The group of edits a tab has sent and has no full answer for. */
export interface SentGroup {
	/** Every edit of the group, as sent. */
	members: IntentEnvelope[];
	/** Ids of the members with no answer yet. */
	pending: Set< string >;
	/** The forecast: what the server will decide for each member. */
	rows: PlanRow[];
	/**
	 * Whether an answer has arrived. The server had decided the whole
	 * group by then, so the forecast no longer changes.
	 */
	frozen: boolean;
}

export interface ClientReplica extends LogReplica {
	authorTabId: string;
	cursor: number;
	online: boolean;
	/**
	 * Every edit the server has not answered, oldest first: the pending
	 * members of the sent group, then the edits not yet sent.
	 */
	outbox: IntentEnvelope[];
	/** The group that was sent and is not fully answered, or null. */
	sent: SentGroup | null;
	nextIntent: number;
	/**
	 * Lowest seq the log must stay sliceable from beyond what the outbox
	 * needs; null imposes nothing (see trimClientLog).
	 */
	retainFrom: number | null;
	/**
	 * The log position of the document the editor shows. Equal to the
	 * cursor when the editor is caught up.
	 */
	shownSeq: number;
	/** What the editor has not shown yet (see UnshownEntry). */
	unshown: UnshownEntry[];
	/** The tab's own edits that are not in the document (see Phantom). */
	phantoms: Phantom[];
	/**
	 * Edits that came to nothing before they were sent, with the reason.
	 * The owner takes them and tells whoever waits for an answer.
	 */
	dropped: Array< { intent: IntentEnvelope; reason: string } >;
	baseDoc: EngineDocument;
	doc: EngineDocument;
	predictions: Map< string, IntentVerdict >;
}

/** A rebased intent set aside for human review (never auto-merged). */
export interface IntentProposal {
	intent: IntentEnvelope;
	authorTabId: string;
	reason: string;
	/** Log index of the row that settled it. */
	clashSeq: number;
}

/** The planner's verdict on one intent of a batch. */
export interface PlanRow {
	intent: IntentEnvelope;
	verdict: IntentVerdict;
	accepted: IntentEnvelope | null;
	proposal: IntentProposal | null;
}

/**
 * What `serverDocAt` needs: a log prefix plus a seq → document cache. Both
 * the server and a client replica have this shape.
 */
export interface LogReplica {
	/** Engine seq of log[0] (> 0 after a checkpoint bootstrap or trim). */
	firstSeq: number;
	log: IntentEnvelope[];
	docCache: Map< number, EngineDocument >;
}

/** The in-memory reference server (the PHP twin's model). */
export interface IntentLogServer extends LogReplica {
	initialDoc: EngineDocument;
	proposals: IntentProposal[];
	verdicts: Map< string, IntentVerdict >;
	recorder?: IntentEnvelope[][];
}

/**
 * Per-family payload fields, as validated by intents.js (its
 * PAYLOAD_SCHEMAS). Payloads travel as `Record< string, unknown >` and are
 * validated per intent type at creation; the reducer and planner trust that
 * validation and read each family's fields by name through `IntentPayload`.
 */

/** The map family: block attribute registers. */
export interface AttrPayload {
	/** Target block. */
	syncId: string;
	/** Attribute name. */
	key: string;
	/** New value (set_attr only). */
	value: unknown;
	/** Register version the author saw. */
	seenVersion: number;
}

/** The entity family: document-level property registers. */
export interface PropertyPayload {
	/** Property name. */
	name: string;
	/** New value. */
	value: unknown;
	/** Register version the author saw. */
	seenVersion: number;
}

/** The structure family: block insert/remove/move/split/merge/transform. */
export interface StructurePayload {
	/** Target block (or split head). */
	syncId: string;
	/** Inserted subtree (insert_block). */
	block: import( './document.js' ).BlockSpec;
	/** Insert parent, null at the root. */
	parentId: string | null;
	/** Insert/move anchor, null = first. */
	afterSiblingId: string | null;
	/** Move destination, null = root. */
	newParentId: string | null;
	/** Split tail's id. */
	newSyncId: string;
	/** Merge survivor. */
	survivorId: string;
	/** Merge absorbed block. */
	absorbedId: string;
	/** Length of the survivor's field before the merge. */
	joinOffset: number;
	/** Transform target type. */
	newBlockType: string;
}

/** The text family: edits within one named rich-text field. */
export interface TextPayload {
	/** Target block. */
	syncId: string;
	/** Field name. */
	field: string;
	/** Split position. */
	offset: number;
	/** The steps of a text edit (edit_text). */
	ops: TextOp[];
	/** Whole replacement (set_text). */
	newText: string;
}

/**
 * Every field any intent family may carry. An intersection, not a union:
 * the core destructures a payload before switching on the intent type.
 */
export type IntentPayload = AttrPayload &
	PropertyPayload &
	StructurePayload &
	TextPayload;
