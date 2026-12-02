/**
 * The intent-log conflict records: one record per held unit, overlapping
 * units folded, and the three sides rebuilt from the retained log. Runs the
 * real engine core (documents and the reducer). The serializer is a plain
 * stand-in, since block markup is the editor's business.
 */

/**
 * External dependencies
 */
import { describe, expect, it } from '@jest/globals';

/**
 * Internal dependencies
 */
import { createDocument } from '../../../src/engines/intent-log/document.js';
import {
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../../src/engines/intent-log/rebase.js';
import { applyIntent } from '../../../src/engines/intent-log/reducer.js';
import { changeOps } from '../../../src/engines/intent-log/text-ops.js';
import {
	buildConflictRecords,
	coveringRun,
	topMostIds,
	type ConflictDeps,
} from '../../../src/engines/intent-log-conflicts';
import type {
	EngineBlock,
	EngineDocument,
	IntentEnvelope,
} from '../../../src/engines/intent-log/engine-types';
import {
	createIntentLogSession,
	INTENT_LOG_UPDATE_TYPES,
	type IntentLogProposal,
	type IntentLogSession,
} from '../../../src/engines/intent-log-session';

let nextId = 0;
const intent = (
	type: string,
	payload: Record< string, unknown >,
	options: { authorTabId?: string; baseSeq?: number; txnId?: string } = {}
): IntentEnvelope => ( {
	intentId: `i${ ++nextId }`,
	authorTabId: options.authorTabId ?? 'u7c1',
	baseSeq: options.baseSeq ?? 0,
	txnId: options.txnId ?? null,
	type,
	payload,
} );

/**
 * One change to a block's content, as an edit.
 *
 * @param syncId              The block.
 * @param start               Where the change is.
 * @param removed             How much text it removes.
 * @param text                The text it adds.
 * @param options             The envelope fields that differ from the usual ones.
 * @param options.authorTabId
 * @param options.baseSeq
 * @param options.txnId
 * @return The edit.
 */
const rewrite = (
	syncId: string,
	start: number,
	removed: number,
	text: string,
	options: { authorTabId?: string; baseSeq?: number; txnId?: string } = {}
): IntentEnvelope =>
	intent(
		'edit_text',
		{ syncId, field: 'content', ops: changeOps( start, removed, text ) },
		options
	);

/**
 * Text typed into a block's content, as an edit.
 *
 * @param syncId              The block.
 * @param offset              Where the text goes.
 * @param text                The text.
 * @param options             The envelope fields that differ from the usual ones.
 * @param options.authorTabId
 * @param options.baseSeq
 * @param options.txnId
 * @return The edit.
 */
const typed = (
	syncId: string,
	offset: number,
	text: string,
	options: { authorTabId?: string; baseSeq?: number; txnId?: string } = {}
): IntentEnvelope => rewrite( syncId, offset, 0, text, options );

const held = (
	envelope: IntentEnvelope,
	reason = 'concurrent-replace-overlap'
): IntentLogProposal => ( {
	intent: envelope,
	authorTabId: envelope.authorTabId,
	reason,
} );

const findBlock = (
	blocks: EngineBlock[],
	id: string
): EngineBlock | undefined => {
	for ( const block of blocks ) {
		if ( block.syncId === id ) {
			return block;
		}
		const inner = findBlock( block.children, id );
		if ( inner ) {
			return inner;
		}
	}
	return undefined;
};

// One line per block: `<id>:<text>`, children in brackets.
const render = ( block: EngineBlock ): string =>
	`${ block.syncId }:${ block.fields.content?.text ?? '' }` +
	( block.children.length
		? `[${ block.children.map( render ).join( ',' ) }]`
		: '' );

const depsFor = (
	current: EngineDocument,
	history: Record< number, EngineDocument > = {},
	log: IntentEnvelope[] = []
): ConflictDeps => ( {
	getDocument: () => current,
	getDocumentAt: ( seq ) => history[ seq ] ?? null,
	getLogSince: ( seq ) =>
		log
			.map( ( envelope, index ) => ( {
				seq: index + 1,
				intent: envelope,
			} ) )
			.filter( ( entry ) => entry.seq > seq ),
	serializeBlocks: ( doc, ids ) =>
		ids
			.map( ( id ) => findBlock( doc.root, id ) )
			.filter( ( block ): block is EngineBlock => !! block )
			.map( render )
			.join( '|' ),
} );

// The stand-in serializer of depsFor(), for other sources of documents.
const serializeBlocks: ConflictDeps[ 'serializeBlocks' ] = ( doc, ids ) =>
	ids
		.map( ( id ) => findBlock( doc.root, id ) )
		.filter( ( block ): block is EngineBlock => !! block )
		.map( render )
		.join( '|' );

/**
 * A room on the reference server. It takes requests as the real server
 * does, and stores each accepted edit as the real server stores it: an
 * edit that was moved keeps the payload as its author sent it.
 *
 * @param initialDoc The room's first document.
 * @return The room.
 */
function makeRoom( initialDoc: EngineDocument ) {
	const server = createServer( initialDoc );
	const stored: IntentEnvelope[] = [];
	const proposals: IntentLogProposal[] = [];

	return {
		/**
		 * Takes one request from one tab.
		 *
		 * @param edits The request's edits.
		 * @return The outcome of each edit.
		 */
		send( edits: IntentEnvelope[] ): string[] {
			const sent = new Map(
				edits.map( ( edit ) => [ edit.intentId, edit ] )
			);
			const logBefore = server.log.length;
			const proposalsBefore = server.proposals.length;
			const outcomes = serverIngestBatch( server, edits );

			for ( const accepted of server.log.slice( logBefore ) ) {
				const asSent = sent.get( accepted.intentId );
				const moved =
					undefined !== asSent &&
					( JSON.stringify( asSent.payload ) !==
						JSON.stringify( accepted.payload ) ||
						undefined !== accepted.payloadParts );

				if ( moved ) {
					stored.push( {
						...accepted,
						payloadAsSent: asSent.payload,
					} );
				} else {
					stored.push( accepted );
				}
			}

			proposals.push( ...server.proposals.slice( proposalsBefore ) );

			return outcomes.map( ( outcome ) => outcome.status );
		},
		/** The stored rows, oldest first. */
		log: stored,
		/** The review items, in the order they were set aside. */
		proposals,
		/**
		 * What a tab that holds the whole history hands the review code.
		 *
		 * @return The documents, the log and the serializer.
		 */
		deps: (): ConflictDeps => ( {
			getDocument: () => serverDocAt( server, server.log.length ),
			getDocumentAt: ( seq ) => {
				if ( seq < 0 || seq > server.log.length ) {
					return null;
				}

				return serverDocAt( server, seq );
			},
			getLogSince: ( seq ) =>
				stored
					.map( ( envelope, index ) => ( {
						seq: index + 1,
						intent: envelope,
					} ) )
					.filter( ( entry ) => entry.seq > seq ),
			serializeBlocks,
		} ),
	};
}

const BASE = createDocument( [
	{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello' },
	{ syncId: 'p2', blockType: 'core/paragraph', text: 'World' },
] );

describe( 'intent-log conflict records', () => {
	it( 'rebuilds base, proposed, and current for a set-aside text edit', () => {
		// A collaborator's rewrite of the word was stored first: the
		// current document differs from the one the set-aside edit
		// started from.
		const current = applyIntent(
			BASE,
			rewrite( 'p1', 0, 5, 'Howdy', { authorTabId: 'u9c9' } )
		).doc;
		const edit = rewrite( 'p1', 0, 5, 'Hi' );

		const [ record ] = buildConflictRecords(
			[ held( edit ) ],
			depsFor( current, { 0: BASE } )
		);

		expect( record.conflict ).toEqual( {
			id: edit.intentId,
			kind: 'merge',
			authorId: 7,
			target: {
				type: 'blocks',
				ids: [ 'p1' ],
				parentId: undefined,
				index: 0,
				count: 1,
			},
			base: 'p1:Hello',
			proposed: 'p1:Hi',
			current: 'p1:Howdy',
			// What the author types on top of the set-aside edit, while
			// the editor still shows it, joins this record. So the card
			// waits for a pause.
			followsTyping: true,
		} );
	} );

	it( 'leaves base null when the replica no longer holds the base seq', () => {
		const edit = typed( 'p1', 5, '!', { baseSeq: 3 } );
		// No history: the proposal is older than the session.
		const [ record ] = buildConflictRecords(
			[ held( edit ) ],
			depsFor( BASE )
		);
		expect( record.conflict.base ).toBeNull();
		// The members then apply onto the current document.
		expect( record.conflict.proposed ).toBe( 'p1:Hello!' );
		expect( record.conflict.current ).toBe( 'p1:Hello' );
	} );

	it( 'folds a burst of held keystrokes on one block into one record', () => {
		const keystrokes = [ ' ', 'a', 'b' ].map( ( text, position ) =>
			typed( 'p1', 5 + position, text )
		);
		// The first one clashed. The others were typed on top of it.
		const records = buildConflictRecords(
			keystrokes.map( ( envelope, position ) =>
				held(
					envelope,
					0 === position
						? 'position-in-deleted-range'
						: 'dependent-on-held'
				)
			),
			depsFor( BASE, { 0: BASE } )
		);

		expect( records ).toHaveLength( 1 );
		expect( records[ 0 ].members ).toHaveLength( 3 );
		expect( records[ 0 ].conflict.id ).toBe( keystrokes[ 0 ].intentId );
		// Applied in authoring order, the burst reads as the author typed it.
		expect( records[ 0 ].conflict.proposed ).toBe( 'p1:Hello ab' );
	} );

	it( 'applies what the author got accepted from the same position before what was set aside', () => {
		// The author sent three edits in one request. The server stored
		// the first and the third and set the second aside. The second
		// was made on the author's own text, which held the first.
		const room = makeRoom( BASE );

		// Someone else rewrote the first letter before the request came.
		room.send( [ rewrite( 'p1', 0, 1, 'Ja', { authorTabId: 'u9c9' } ) ] );
		expect(
			room.send( [
				typed( 'p1', 5, ' my' ),
				rewrite( 'p1', 0, 1, 'h' ),
				// The author's edit of another block is not part of this
				// record's proposed side.
				typed( 'p2', 0, 'Y' ),
			] )
		).toEqual( [ 'applied', 'held', 'applied' ] );
		// The log holds " my" moved past the other person's letters, with
		// the payload as the author sent it.
		expect( room.log[ 1 ] ).toMatchObject( {
			payload: { ops: [ { retain: 6 }, { insert: ' my' } ] },
			payloadAsSent: { ops: [ { retain: 5 }, { insert: ' my' } ] },
		} );

		const [ record ] = buildConflictRecords( room.proposals, room.deps() );

		expect( record.conflict.base ).toBe( 'p1:Hello' );
		expect( record.conflict.proposed ).toBe( 'p1:hello my' );
		expect( record.conflict.current ).toBe( 'p1:Jaello my' );
		expect( record.blockIds ).toEqual( [ 'p1' ] );
	} );

	it( 'replays an accepted keystroke the server moved at the place its author typed it', () => {
		// "A sentence.": a peer typed "abc " at the start and turned the
		// period into "!". The author, who saw neither, typed a space
		// before the period, turned the period into "?" and typed "1"
		// behind it. The space got through, moved past the peer's text.
		// The "?" clashed and took the "1" with it. The proposed side is
		// the author's own version, so the space belongs where the author
		// put it, not where the log holds it.
		const room = makeRoom(
			createDocument( [
				{
					syncId: 'p1',
					blockType: 'core/paragraph',
					text: 'A sentence.',
				},
			] )
		);

		room.send( [ typed( 'p1', 0, 'abc ', { authorTabId: 'u9c9' } ) ] );
		room.send( [
			rewrite( 'p1', 14, 1, '!', { authorTabId: 'u9c9', baseSeq: 1 } ),
		] );
		expect(
			room.send( [
				typed( 'p1', 10, ' ' ),
				rewrite( 'p1', 11, 1, '?' ),
				typed( 'p1', 12, '1' ),
			] )
		).toEqual( [ 'applied', 'held', 'held' ] );
		expect( room.proposals.map( ( proposal ) => proposal.reason ) ).toEqual(
			[ 'concurrent-replace-overlap', 'dependent-on-held' ]
		);
		expect( room.log[ 2 ].payloadAsSent ).toEqual( {
			syncId: 'p1',
			field: 'content',
			ops: [ { retain: 10 }, { insert: ' ' } ],
		} );

		const [ record ] = buildConflictRecords( room.proposals, room.deps() );

		expect( record.members ).toHaveLength( 2 );
		expect( record.conflict.base ).toBe( 'p1:A sentence.' );
		expect( record.conflict.proposed ).toBe( 'p1:A sentence ?1' );
		// Two insertions at one place: the one stored first comes first.
		expect( record.conflict.current ).toBe( 'p1:abc A sentence! ' );
	} );

	describe( 'a record whose members were set aside at different positions', () => {
		/**
		 * Takes what a session has to send.
		 *
		 * @param session The session.
		 * @return The edits, as they go to the server.
		 */
		const takeFrom = ( session: IntentLogSession ): IntentEnvelope[] =>
			session
				.takeUpdatesToSend( { maxBytes: Infinity } )
				.map( ( update ) => JSON.parse( update.data ) );

		it( 'rebuilds the author’s side from an edit the server set aside as sent and one the tab marked later', () => {
			const first = createDocument( [
				{
					syncId: 'p1',
					blockType: 'core/paragraph',
					text: 'Hello world',
				},
			] );
			const room = makeRoom( first );
			const bob = createIntentLogSession( { userId: 7, clientId: 1 } );

			bob.receiveUpdate( {
				data: JSON.stringify( { doc: first } ),
				type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
			} );
			// Bob's editor shows the first document for the whole test.
			bob.setShownSeq( 0 );

			// Someone else puts "Oh, " at the start, then rewrites "world".
			room.send( [ typed( 'p1', 0, 'Oh, ', { authorTabId: 'u9c9' } ) ] );
			room.send( [
				rewrite( 'p1', 10, 5, 'all', {
					authorTabId: 'u9c9',
					baseSeq: 1,
				} ),
			] );

			// Bob has seen neither. He rewrites "world" too, and the edit
			// goes out. Then he types "!" behind his new word, and that
			// edit waits for the answer.
			bob.authorFromEditor( [
				{
					type: 'edit_text',
					payload: {
						syncId: 'p1',
						field: 'content',
						ops: changeOps( 6, 5, 'there' ),
					},
				},
			] );
			const sentFirst = takeFrom( bob );
			bob.authorFromEditor( [
				{
					type: 'edit_text',
					payload: {
						syncId: 'p1',
						field: 'content',
						ops: changeOps( 11, 0, '!' ),
					},
				},
			] );
			expect( takeFrom( bob ) ).toEqual( [] );

			// The server sets the rewrite aside, as it was sent.
			expect( room.send( sentFirst ) ).toEqual( [ 'held' ] );
			expect( room.proposals[ 0 ].intent ).toEqual( sentFirst[ 0 ] );

			// The rows reach Bob one at a time. The first one moves the
			// "!" along. The second one tells the tab that the rewrite
			// will be set aside, so the tab marks the "!" itself, as it
			// looks at that moment.
			room.log.forEach( ( row, index ) => {
				bob.receiveUpdate( {
					data: JSON.stringify( { ...row, seq: index + 1 } ),
					type: INTENT_LOG_UPDATE_TYPES.INTENT,
				} );
			} );
			bob.receiveUpdate( {
				data: JSON.stringify( room.proposals[ 0 ] ),
				type: INTENT_LOG_UPDATE_TYPES.HELD,
			} );

			const sentSecond = takeFrom( bob );

			expect( sentSecond ).toMatchObject( [
				{
					baseSeq: 1,
					payload: { ops: [ { retain: 15 }, { insert: '!' } ] },
					heldByTab: { reason: 'dependent-on-held', clashSeq: 1 },
				},
			] );
			expect( room.send( sentSecond ) ).toEqual( [ 'held' ] );
			bob.receiveUpdate( {
				data: JSON.stringify( room.proposals[ 1 ] ),
				type: INTENT_LOG_UPDATE_TYPES.HELD,
			} );

			// One record. Its members were made at positions 0 and 1.
			expect(
				room.proposals.map( ( proposal ) => proposal.intent.baseSeq )
			).toEqual( [ 0, 1 ] );

			// Rebuilt in Bob's tab, and in a tab that holds the whole
			// history: the same three sides.
			for ( const deps of [
				room.deps(),
				{
					getDocument: bob.getDocument,
					getDocumentAt: bob.getDocumentAt,
					getLogSince: bob.getLogSince,
					serializeBlocks,
				},
			] ) {
				const records = buildConflictRecords( room.proposals, deps );

				expect( records ).toHaveLength( 1 );
				expect( records[ 0 ].members ).toHaveLength( 2 );
				expect( records[ 0 ].conflict ).toMatchObject( {
					// The document at the earliest position.
					base: 'p1:Hello world',
					// What Bob saw, on the document at the newest position:
					// his word, and the "!" behind it.
					proposed: 'p1:Oh, Hello there!',
					current: 'p1:Oh, Hello all',
				} );
			}
		} );

		it( 'moves an earlier member past what other people stored up to the newest member’s position', () => {
			// By hand: the first member was made on "Hello world", the
			// second on the document one row later, with the first in it.
			const first = createDocument( [
				{
					syncId: 'p1',
					blockType: 'core/paragraph',
					text: 'Hello world',
				},
			] );
			const peer = typed( 'p1', 0, 'Oh, ', { authorTabId: 'u9c9' } );
			const afterPeer = applyIntent( first, peer ).doc;
			const sent = rewrite( 'p1', 6, 5, 'there' );
			const marked: IntentEnvelope = {
				...typed( 'p1', 15, '!', { baseSeq: 1 } ),
				heldByTab: { reason: 'dependent-on-held', clashSeq: 1 },
			};

			const [ record ] = buildConflictRecords(
				[ held( sent ), held( marked, 'dependent-on-held' ) ],
				depsFor( afterPeer, { 0: first, 1: afterPeer }, [ peer ] )
			);

			expect( record.conflict.base ).toBe( 'p1:Hello world' );
			expect( record.conflict.proposed ).toBe( 'p1:Oh, Hello there!' );
			expect( record.conflict.current ).toBe( 'p1:Oh, Hello world' );
		} );

		it( 'applies the members to the current document when the newest position is no longer held', () => {
			const first = createDocument( [
				{
					syncId: 'p1',
					blockType: 'core/paragraph',
					text: 'Hello world',
				},
			] );
			const sent = rewrite( 'p1', 6, 5, 'there' );
			const marked = typed( 'p1', 11, '!', { baseSeq: 1 } );

			// Only the earliest position is held. The members are then
			// applied to the current document.
			const [ record ] = buildConflictRecords(
				[ held( sent ), held( marked, 'dependent-on-held' ) ],
				depsFor( first, { 0: first } )
			);

			expect( record.conflict.base ).toBe( 'p1:Hello world' );
			expect( record.conflict.proposed ).toBe( 'p1:Hello there!' );
		} );
	} );

	it( 'rebuilds held markup whose placeholder was accepted', () => {
		// Custom HTML: the placeholder character is an ordinary insertion
		// (accepted), the markup a format over it (held for approval).
		const doc = createDocument( [
			{ syncId: 'h1', blockType: 'core/html', text: '' },
		] );
		const placeholder = typed( 'h1', 0, '\uFFFC' );
		const markup = intent( 'edit_text', {
			syncId: 'h1',
			field: 'content',
			ops: [
				{
					retain: 1,
					attributes: {
						'obj|{"html":"<script>x</script>"}': true,
					},
				},
			],
		} );
		const current = applyIntent( doc, placeholder ).doc;
		const [ record ] = buildConflictRecords(
			[ held( markup, 'requires-approval' ) ],
			{
				...depsFor( current, { 0: doc }, [ placeholder ] ),
				serializeBlocks: ( from, ids ) =>
					ids
						.map( ( id ) => findBlock( from.root, id ) )
						.map( ( block ) =>
							JSON.stringify( block?.fields.content )
						)
						.join( '|' ),
			}
		);
		expect( JSON.parse( record.conflict.base ?? '' ) ).toEqual( {
			text: '',
			formats: [],
		} );
		expect( JSON.parse( record.conflict.proposed ) ).toEqual( {
			text: '\uFFFC',
			formats: [
				{
					start: 0,
					end: 1,
					format: 'obj|{"html":"<script>x</script>"}',
				},
			],
		} );
	} );

	it( 'groups the members of one txn into one record whose target is their union', () => {
		// A split: the first paragraph loses its tail, a new paragraph
		// takes it. Both members park together.
		const txnId = 'txn-split';
		const members = [
			rewrite( 'p1', 3, 2, '', { txnId } ),
			intent(
				'insert_block',
				{
					block: {
						syncId: 'p1b',
						blockType: 'core/paragraph',
						text: 'lo',
					},
					parentId: null,
					afterSiblingId: 'p1',
				},
				{ txnId }
			),
		];
		const records = buildConflictRecords(
			members.map( ( envelope ) => held( envelope ) ),
			depsFor( BASE, { 0: BASE } )
		);

		expect( records ).toHaveLength( 1 );
		expect( records[ 0 ].blockIds ).toEqual( [ 'p1', 'p1b' ] );
		expect( records[ 0 ].conflict.base ).toBe( 'p1:Hello' );
		expect( records[ 0 ].conflict.proposed ).toBe( 'p1:Hel|p1b:lo' );
		// The new block does not exist yet: the target is the one that does.
		expect( records[ 0 ].conflict.target ).toMatchObject( {
			type: 'blocks',
			ids: [ 'p1' ],
			count: 1,
		} );
	} );

	it( 'keeps records apart by author, by kind, and by block', () => {
		const records = buildConflictRecords(
			[
				held( typed( 'p1', 0, 'A' ) ),
				held( typed( 'p1', 0, 'B', { authorTabId: 'u8c2' } ) ),
				held( typed( 'p2', 0, 'C' ) ),
				held(
					intent( 'edit_text', {
						syncId: 'p1',
						field: 'content',
						ops: [
							{
								retain: 1,
								attributes: {
									'obj|{"html":"<script>x</script>"}': true,
								},
							},
						],
					} ),
					'requires-approval'
				),
			],
			depsFor( BASE, { 0: BASE } )
		);

		expect(
			records.map( ( record ) => [
				record.conflict.authorId,
				record.conflict.kind,
				record.blockIds,
			] )
		).toEqual( [
			[ 7, 'merge', [ 'p1' ] ],
			[ 8, 'merge', [ 'p1' ] ],
			[ 7, 'merge', [ 'p2' ] ],
			[ 7, 'sequestration', [ 'p1' ] ],
		] );
	} );

	it( 'targets the slot after the anchor for a held insertion', () => {
		const insertion = intent( 'insert_block', {
			block: { syncId: 'nb', blockType: 'core/html', text: '' },
			parentId: null,
			afterSiblingId: 'p1',
		} );
		const [ record ] = buildConflictRecords(
			[ held( insertion, 'requires-approval' ) ],
			depsFor( BASE, { 0: BASE } )
		);
		expect( record.conflict.target ).toEqual( {
			type: 'blocks',
			parentId: undefined,
			index: 1,
			count: 0,
		} );
		expect( record.conflict.base ).toBe( '' );
		expect( record.conflict.proposed ).toBe( 'nb:' );
		expect( record.conflict.current ).toBe( '' );
	} );

	it( 'targets the slot a removed block used to sit in, from the base', () => {
		// A peer removed p1 after the author's edit to it was set aside.
		// An accepted result puts p1 back where it was: before p2, the
		// sibling after it that survived, not at the top of the post.
		const base = createDocument( [
			{ syncId: 'p0', blockType: 'core/paragraph', text: 'Intro' },
			{ syncId: 'p1', blockType: 'core/paragraph', text: 'Hello' },
			{ syncId: 'p2', blockType: 'core/paragraph', text: 'World' },
		] );
		const removal = intent( 'remove_block', { syncId: 'p1' } );
		const current = applyIntent(
			applyIntent( base, removal ).doc,
			intent( 'insert_block', {
				block: { syncId: 'n1', blockType: 'core/paragraph', text: '' },
				parentId: null,
				afterSiblingId: null,
			} )
		).doc;
		expect( current.root.map( ( block ) => block.syncId ) ).toEqual( [
			'n1',
			'p0',
			'p2',
		] );
		const edit = typed( 'p1', 5, '!' );

		const [ record ] = buildConflictRecords(
			[ held( edit ) ],
			depsFor( current, { 0: base } )
		);

		expect( record.conflict.target ).toEqual( {
			type: 'blocks',
			parentId: undefined,
			index: 2,
			count: 0,
		} );
		expect( record.conflict.current ).toBe( '' );
		expect( record.conflict.proposed ).toBe( 'p1:Hello!' );
		expect( record.spanIds ).toEqual( [] );

		// With every sibling after it gone, the slot is after the nearest
		// surviving one before it.
		const trimmed = applyIntent(
			current,
			intent( 'remove_block', { syncId: 'p2' } )
		).doc;
		const [ afterIntro ] = buildConflictRecords(
			[ held( edit ) ],
			depsFor( trimmed, { 0: base } )
		);
		expect( afterIntro.conflict.target ).toMatchObject( {
			parentId: undefined,
			index: 2,
		} );

		// Inside a container whose other children are gone: its first
		// child.
		const grouped = createDocument( [
			{
				syncId: 'g1',
				blockType: 'core/group',
				children: [
					{ syncId: 'c1', blockType: 'core/paragraph', text: 'One' },
				],
			},
		] );
		const emptied = applyIntent(
			grouped,
			intent( 'remove_block', { syncId: 'c1' } )
		).doc;
		const [ inGroup ] = buildConflictRecords(
			[ held( typed( 'c1', 3, '!' ) ) ],
			depsFor( emptied, { 0: grouped } )
		);
		expect( inGroup.conflict.target ).toEqual( {
			type: 'blocks',
			parentId: 'g1',
			index: 0,
			count: 0,
		} );
	} );

	it( 'describes a held property write by its three values', () => {
		const base = createDocument( [], { title: 'Draft' } );
		const current = createDocument( [], { title: 'Theirs' } );
		const write = intent( 'set_property', {
			name: 'title',
			value: 'Mine',
		} );
		const [ record ] = buildConflictRecords(
			[ held( write, 'property-conflict' ) ],
			depsFor( current, { 0: base } )
		);
		expect( record.conflict ).toMatchObject( {
			target: { type: 'property', name: 'title' },
			base: 'Draft',
			proposed: 'Mine',
			current: 'Theirs',
		} );
		expect( record.property ).toBe( 'title' );
		// A property write has no text for later typing to follow.
		expect( record.conflict.followsTyping ).toBeUndefined();
	} );

	describe( 'a record over blocks that are not neighbours', () => {
		const THREE = createDocument( [
			{ syncId: 'p1', blockType: 'core/paragraph', text: 'One' },
			{ syncId: 'p2', blockType: 'core/paragraph', text: 'Two' },
			{ syncId: 'p3', blockType: 'core/paragraph', text: 'Three' },
		] );
		const append = typed;
		// One edit by the author changes the first and the third
		// paragraph.
		const authorEdit = () => [
			append( 'p1', 3, '!', { txnId: 'txn-ends' } ),
			append( 'p3', 5, '!', { txnId: 'txn-ends' } ),
		];

		it( 'covers the block between them on every side', () => {
			const members = authorEdit();
			const [ record ] = buildConflictRecords(
				members.map( ( envelope ) => held( envelope ) ),
				depsFor( THREE, { 0: THREE } )
			);

			expect( record.conflict.base ).toBe( 'p1:One|p2:Two|p3:Three' );
			expect( record.conflict.current ).toBe( 'p1:One|p2:Two|p3:Three' );
			expect( record.conflict.proposed ).toBe(
				'p1:One!|p2:Two|p3:Three!'
			);
			expect( record.conflict.target ).toEqual( {
				type: 'blocks',
				ids: [ 'p1', 'p2', 'p3' ],
				parentId: undefined,
				index: 0,
				count: 3,
			} );
			// The edits touch two blocks. An accepted result replaces three.
			expect( record.blockIds ).toEqual( [ 'p1', 'p3' ] );
			expect( record.spanIds ).toEqual( [ 'p1', 'p2', 'p3' ] );
		} );

		it( "shows a collaborator's rewrite of the block in between on the proposed side too", () => {
			// The author started from THREE. A collaborator has since
			// rewritten the second paragraph.
			const current = applyIntent(
				THREE,
				append( 'p2', 3, ' (rewritten)', { authorTabId: 'u9c9' } )
			).doc;
			const [ record ] = buildConflictRecords(
				authorEdit().map( ( envelope ) => held( envelope ) ),
				depsFor( current, { 0: THREE } )
			);

			expect( record.conflict.base ).toBe( 'p1:One|p2:Two|p3:Three' );
			expect( record.conflict.current ).toBe(
				'p1:One|p2:Two (rewritten)|p3:Three'
			);
			// The author proposed nothing about the second paragraph, so
			// taking this side whole keeps the collaborator's text.
			expect( record.conflict.proposed ).toBe(
				'p1:One!|p2:Two (rewritten)|p3:Three!'
			);
		} );

		it( 'shows a block a collaborator added in between on the current and the proposed side', () => {
			// The author started from two paragraphs that WERE neighbours.
			const base = createDocument( [
				{ syncId: 'p1', blockType: 'core/paragraph', text: 'One' },
				{ syncId: 'p3', blockType: 'core/paragraph', text: 'Three' },
			] );
			const current = applyIntent(
				base,
				intent(
					'insert_block',
					{
						block: {
							syncId: 'px',
							blockType: 'core/paragraph',
							text: 'New',
						},
						parentId: null,
						afterSiblingId: 'p1',
					},
					{ authorTabId: 'u9c9' }
				)
			).doc;
			const [ record ] = buildConflictRecords(
				authorEdit().map( ( envelope ) => held( envelope ) ),
				depsFor( current, { 0: base } )
			);

			expect( record.conflict.base ).toBe( 'p1:One|p3:Three' );
			expect( record.conflict.current ).toBe( 'p1:One|px:New|p3:Three' );
			expect( record.conflict.proposed ).toBe(
				'p1:One!|px:New|p3:Three!'
			);
			expect( record.conflict.target ).toMatchObject( {
				ids: [ 'p1', 'px', 'p3' ],
				index: 0,
				count: 3,
			} );
		} );

		it( 'leaves a block a collaborator removed from in between off the proposed side', () => {
			const current = applyIntent(
				THREE,
				intent(
					'remove_block',
					{ syncId: 'p2' },
					{ authorTabId: 'u9c9' }
				)
			).doc;
			const [ record ] = buildConflictRecords(
				authorEdit().map( ( envelope ) => held( envelope ) ),
				depsFor( current, { 0: THREE } )
			);

			expect( record.conflict.base ).toBe( 'p1:One|p2:Two|p3:Three' );
			expect( record.conflict.current ).toBe( 'p1:One|p3:Three' );
			expect( record.conflict.proposed ).toBe( 'p1:One!|p3:Three!' );
		} );

		it( 'covers a block and a block inside a group at the level they meet', () => {
			const doc = createDocument( [
				{ syncId: 'p0', blockType: 'core/paragraph', text: 'Zero' },
				{ syncId: 'p1', blockType: 'core/paragraph', text: 'One' },
				{ syncId: 'p2', blockType: 'core/paragraph', text: 'Two' },
				{
					syncId: 'g',
					blockType: 'core/group',
					children: [
						{
							syncId: 'p3',
							blockType: 'core/paragraph',
							text: 'Three',
						},
					],
				},
			] );
			const [ record ] = buildConflictRecords(
				authorEdit().map( ( envelope ) => held( envelope ) ),
				depsFor( doc, { 0: doc } )
			);

			expect( record.conflict.current ).toBe(
				'p1:One|p2:Two|g:[p3:Three]'
			);
			expect( record.conflict.proposed ).toBe(
				'p1:One!|p2:Two|g:[p3:Three!]'
			);
			expect( record.conflict.target ).toEqual( {
				type: 'blocks',
				ids: [ 'p1', 'p2', 'g' ],
				parentId: undefined,
				index: 1,
				count: 3,
			} );
		} );

		it( 'covers blocks inside one group among the children of that group', () => {
			const doc = createDocument( [
				{
					syncId: 'g',
					blockType: 'core/group',
					children: [
						{
							syncId: 'p1',
							blockType: 'core/paragraph',
							text: 'One',
						},
						{
							syncId: 'p2',
							blockType: 'core/paragraph',
							text: 'Two',
						},
						{
							syncId: 'p3',
							blockType: 'core/paragraph',
							text: 'Three',
						},
						{
							syncId: 'p4',
							blockType: 'core/paragraph',
							text: 'Four',
						},
					],
				},
			] );

			expect( coveringRun( [ 'p3', 'p1', 'gone' ], doc ) ).toMatchObject(
				{
					ids: [ 'p1', 'p2', 'p3' ],
					parentId: 'g',
					index: 0,
				}
			);
			expect( coveringRun( [ 'p4' ], doc ) ).toMatchObject( {
				ids: [ 'p4' ],
				parentId: 'g',
				index: 3,
			} );
			expect( coveringRun( [ 'gone' ], doc ).ids ).toEqual( [] );
		} );
	} );

	describe( 'a record whose blocks the log has since split or merged', () => {
		const ONE = createDocument( [
			{ syncId: 'p1', blockType: 'core/paragraph', text: 'Text.Here.' },
		] );
		const splitP1 = ( options: { authorTabId?: string } = {} ) =>
			intent(
				'split_block',
				{
					syncId: 'p1',
					field: 'content',
					offset: 5,
					newSyncId: 'p1b',
				},
				options
			);

		it( "covers the half a collaborator split off the author's block", () => {
			// The author typed at the start of "Text.Here." while a
			// collaborator split it into "Text." and "Here.". The second
			// half is part of the disagreement, so the record covers it.
			const split = splitP1( { authorTabId: 'u9c9' } );
			const current = applyIntent( ONE, split ).doc;
			const [ record ] = buildConflictRecords(
				[ held( typed( 'p1', 0, 'Some ' ) ) ],
				depsFor( current, { 0: ONE }, [ split ] )
			);

			expect( record.conflict.base ).toBe( 'p1:Text.Here.' );
			expect( record.conflict.current ).toBe( 'p1:Text.|p1b:Here.' );
			expect( record.conflict.proposed ).toBe( 'p1:Some Text.Here.' );
			expect( record.conflict.target ).toEqual( {
				type: 'blocks',
				ids: [ 'p1', 'p1b' ],
				parentId: undefined,
				index: 0,
				count: 2,
			} );
			expect( record.blockIds ).toEqual( [ 'p1', 'p1b' ] );
			expect( record.spanIds ).toEqual( [ 'p1', 'p1b' ] );
		} );

		it( 'follows a half that was split again', () => {
			const first = splitP1( { authorTabId: 'u9c9' } );
			const second = intent(
				'split_block',
				{
					syncId: 'p1b',
					field: 'content',
					offset: 3,
					newSyncId: 'p1c',
				},
				{ authorTabId: 'u9c9', baseSeq: 1 }
			);
			const current = applyIntent(
				applyIntent( ONE, first ).doc,
				second
			).doc;
			const [ record ] = buildConflictRecords(
				[ held( typed( 'p1', 0, 'Some ' ) ) ],
				depsFor( current, { 0: ONE }, [ first, second ] )
			);

			expect( record.conflict.current ).toBe( 'p1:Text.|p1b:Her|p1c:e.' );
			expect( record.spanIds ).toEqual( [ 'p1', 'p1b', 'p1c' ] );
		} );

		it( 'shows both halves of a held split on the proposed side', () => {
			// The mirror case: the collaborator's typing was accepted and
			// the author's split was set aside.
			const peer = typed( 'p1', 0, 'Some ', { authorTabId: 'u9c9' } );
			const current = applyIntent( ONE, peer ).doc;
			const [ record ] = buildConflictRecords(
				[ held( splitP1() ) ],
				depsFor( current, { 0: ONE }, [ peer ] )
			);

			expect( record.conflict.base ).toBe( 'p1:Text.Here.' );
			expect( record.conflict.current ).toBe( 'p1:Some Text.Here.' );
			expect( record.conflict.proposed ).toBe( 'p1:Text.|p1b:Here.' );
			expect( record.conflict.target ).toMatchObject( {
				ids: [ 'p1' ],
				count: 1,
			} );
			expect( record.blockIds ).toEqual( [ 'p1', 'p1b' ] );
		} );

		it( "covers the block a collaborator merged into the author's block", () => {
			const merge = intent(
				'merge_blocks',
				{ survivorId: 'p1', absorbedId: 'p2', field: 'content' },
				{ authorTabId: 'u9c9' }
			);
			const current = applyIntent( BASE, merge ).doc;
			const [ record ] = buildConflictRecords(
				[ held( typed( 'p1', 5, '!' ) ) ],
				depsFor( current, { 0: BASE }, [ merge ] )
			);

			expect( record.conflict.base ).toBe( 'p1:Hello|p2:World' );
			expect( record.conflict.current ).toBe( 'p1:HelloWorld' );
			expect( record.conflict.proposed ).toBe( 'p1:Hello!|p2:World' );
			expect( record.blockIds ).toEqual( [ 'p1', 'p2' ] );
			expect( record.spanIds ).toEqual( [ 'p1' ] );
		} );

		it( 'leaves a split from before the base alone', () => {
			// The split is history the author already saw: its second
			// half is an unrelated neighbour.
			const split = splitP1( { authorTabId: 'u9c9' } );
			const current = applyIntent( ONE, split ).doc;
			const [ record ] = buildConflictRecords(
				[ held( typed( 'p1', 0, 'Some ', { baseSeq: 1 } ) ) ],
				depsFor( current, { 1: current }, [ split ] )
			);

			expect( record.conflict.current ).toBe( 'p1:Text.' );
			expect( record.spanIds ).toEqual( [ 'p1' ] );
		} );
	} );

	it( 'serializes only the top-most of nested targets, in document order', () => {
		const doc = createDocument( [
			{
				syncId: 'g',
				blockType: 'core/group',
				children: [
					{ syncId: 'a', blockType: 'core/paragraph', text: 'A' },
					{ syncId: 'b', blockType: 'core/paragraph', text: 'B' },
				],
			},
			{ syncId: 'c', blockType: 'core/paragraph', text: 'C' },
		] );
		expect( topMostIds( [ 'c', 'b', 'g', 'gone' ], doc ) ).toEqual( [
			'g',
			'c',
		] );
		expect( topMostIds( [ 'b', 'a' ], doc ) ).toEqual( [ 'a', 'b' ] );
	} );
} );
