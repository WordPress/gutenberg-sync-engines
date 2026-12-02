/**
 * External dependencies
 */
import { describe, expect, it } from '@jest/globals';

/**
 * Internal dependencies
 */
import {
	applyDerivedIntents,
	blockToEngineSpec,
	deriveIntents,
	engineDocumentToBlocks,
	type BridgeBlock,
	type DerivedIntents,
} from '../../../src/engines/intent-log-bridge';
import {
	createIntentLogSession,
	INTENT_LOG_UPDATE_TYPES,
} from '../../../src/engines/intent-log-session';
import {
	createDocument,
	canonicalJson,
} from '../../../src/engines/intent-log/document.js';
import { htmlToField } from '../../../src/engines/intent-log/rich-text.js';
import {
	createServer,
	serverDocAt,
	serverIngestBatch,
} from '../../../src/engines/intent-log/rebase.js';
import type {
	EngineDocument,
	IntentEnvelope,
} from '../../../src/engines/intent-log/engine-types';

const paragraph = (
	syncId: string,
	content: string,
	extra: Record< string, unknown > = {}
): BridgeBlock => ( {
	name: 'core/paragraph',
	attributes: { ...extra, content, metadata: { syncId } },
	innerBlocks: [],
} );

function docFromBlocks( blocks: BridgeBlock[] ): EngineDocument {
	return createDocument(
		blocks.map( ( block ) => blockToEngineSpec( block ) )
	);
}

// The code editor's setting: a block without a known id may take over the
// id of a document block with the same or similar text.
const MATCH_BY_TEXT = { matchBlocksWithoutIds: true };

/**
 * The ids of the top-level blocks after the derived intents are applied.
 *
 * @param doc     The document the intents were derived against.
 * @param derived The derived intents.
 * @return The ids, in order.
 */
function resultIds( doc: EngineDocument, derived: DerivedIntents ): string[] {
	return applyDerivedIntents( doc, derived.intents ).root.map(
		( block ) => block.syncId
	);
}

describe( 'intent-log bridge', () => {
	describe( 'block mapping', () => {
		it( 'round-trips blocks with syncId in metadata and content as a field', () => {
			const blocks = [
				paragraph( 'p1', 'Hello <em>there</em>', { align: 'wide' } ),
				{
					name: 'core/group',
					attributes: { metadata: { syncId: 'g1', name: 'Kept' } },
					innerBlocks: [ paragraph( 'p2', 'Nested' ) ],
				},
			];
			const doc = docFromBlocks( blocks );
			expect( doc.root[ 0 ].syncId ).toBe( 'p1' );
			// Plain-text coordinates: no tag characters in field text.
			expect( doc.root[ 0 ].fields.content ).toEqual( {
				text: 'Hello there',
				formats: [ { start: 6, end: 11, format: 'em' } ],
			} );
			expect( doc.root[ 0 ].attrs.align ).toBe( 'wide' );
			expect( doc.root[ 0 ].attrs.metadata ).toBeUndefined();
			expect( doc.root[ 1 ].attrs.metadata ).toEqual( { name: 'Kept' } );

			const back = engineDocumentToBlocks( doc );
			expect( back[ 0 ].attributes.metadata ).toEqual( {
				syncId: 'p1',
			} );
			expect( back[ 0 ].attributes.content ).toBe(
				'Hello <em>there</em>'
			);
			expect( back[ 1 ].attributes.metadata ).toEqual( {
				syncId: 'g1',
				name: 'Kept',
			} );
			expect( back[ 1 ].innerBlocks[ 0 ].attributes.metadata ).toEqual( {
				syncId: 'p2',
			} );
		} );

		it( 'converts rich-text values through the codec and mints ids for new blocks', () => {
			const spec = blockToEngineSpec( {
				name: 'core/paragraph',
				attributes: {
					content: { toHTMLString: () => 'so <em>Rich</em>' },
				},
				innerBlocks: [],
			} );
			expect( spec.fields ).toEqual( {
				content: {
					text: 'so Rich',
					formats: [ { start: 3, end: 7, format: 'em' } ],
				},
			} );
			expect( typeof spec.syncId ).toBe( 'string' );
			expect( ( spec.syncId as string ).length ).toBeGreaterThan( 8 );
		} );

		it( 'serializes rich-text values nested inside array and object attributes', () => {
			// A table keeps its cells as body[].cells[].content, each a
			// rich-text value after a parse. The engine document holds
			// plain JSON only.
			const spec = blockToEngineSpec(
				{
					name: 'core/table',
					attributes: {
						metadata: { syncId: 't1' },
						body: [
							{
								cells: [
									{
										content: { toHTMLString: () => 'A' },
										tag: 'td',
									},
								],
							},
						],
						caption: { toHTMLString: () => 'Cap' },
					},
					innerBlocks: [],
				},
				() => [ 'caption' ]
			);
			expect( spec.attrs ).toEqual( {
				body: [ { cells: [ { content: 'A', tag: 'td' } ] } ],
			} );
			expect( spec.fields ).toEqual( {
				caption: { text: 'Cap', formats: [] },
			} );
		} );
	} );

	describe( 'deriveIntents', () => {
		it( 'returns null when nothing changed', () => {
			const blocks = [ paragraph( 'p1', 'Hello' ) ];
			expect(
				deriveIntents( docFromBlocks( blocks ), blocks )
			).toBeNull();
		} );

		it( 'derives a single text intent from an edit', () => {
			const doc = docFromBlocks( [ paragraph( 'p1', 'Hello world' ) ] );
			const derived = deriveIntents( doc, [
				paragraph( 'p1', 'Hello brave world' ),
			] )!;
			expect( derived.coarseBlockCount ).toBe( 0 );
			expect( derived.intents ).toEqual( [
				{
					type: 'edit_text',
					payload: {
						syncId: 'p1',
						field: 'content',
						ops: [ { retain: 6 }, { insert: 'brave ' } ],
					},
				},
			] );
		} );

		it( 'derives attr set/remove with observed versions from the document', () => {
			const doc = docFromBlocks( [
				paragraph( 'p1', 'Hi', { align: 'wide', dropCap: true } ),
			] );
			// Simulate a prior remote write bumping the register.
			doc.root[ 0 ].attrVersions.align = 3;
			const derived = deriveIntents( doc, [
				paragraph( 'p1', 'Hi', { align: 'full' } ),
			] )!;
			expect( derived.intents ).toEqual(
				expect.arrayContaining( [
					{
						type: 'set_attr',
						payload: {
							syncId: 'p1',
							key: 'align',
							value: 'full',
							seenVersion: 3,
						},
					},
					{
						type: 'remove_attr',
						payload: {
							syncId: 'p1',
							key: 'dropCap',
							seenVersion: 0,
						},
					},
				] )
			);
			expect( derived.coarseBlockCount ).toBe( 0 );
		} );

		it( 'derives insert_block with anchors, one intent per new subtree', () => {
			const doc = docFromBlocks( [ paragraph( 'p1', 'First' ) ] );
			const derived = deriveIntents( doc, [
				paragraph( 'p1', 'First' ),
				{
					name: 'core/group',
					attributes: {},
					innerBlocks: [
						{
							name: 'core/paragraph',
							attributes: { content: 'Inside' },
							innerBlocks: [],
						},
					],
				},
			] )!;
			expect( derived.intents ).toHaveLength( 1 );
			expect( derived.intents[ 0 ].type ).toBe( 'insert_block' );
			expect( derived.intents[ 0 ].payload.parentId ).toBeNull();
			expect( derived.intents[ 0 ].payload.afterSiblingId ).toBe( 'p1' );
			const block = derived.intents[ 0 ].payload.block as {
				children: unknown[];
			};
			expect( block.children ).toHaveLength( 1 );
			expect( derived.coarseBlockCount ).toBe( 0 );
		} );

		it( 'derives a move (not remove+insert) for a reorder', () => {
			const doc = docFromBlocks( [
				paragraph( 'p1', 'A' ),
				paragraph( 'p2', 'B' ),
				paragraph( 'p3', 'C' ),
			] );
			const derived = deriveIntents( doc, [
				paragraph( 'p3', 'C' ),
				paragraph( 'p1', 'A' ),
				paragraph( 'p2', 'B' ),
			] )!;
			const types = derived.intents.map( ( intent ) => intent.type );
			expect( types ).not.toContain( 'remove_block' );
			expect( types ).not.toContain( 'insert_block' );
			expect( types ).toContain( 'move_block' );
			expect( derived.coarseBlockCount ).toBe( 0 );
		} );

		it( 'derives remove_block and transform_block', () => {
			const doc = docFromBlocks( [
				paragraph( 'p1', 'A' ),
				paragraph( 'p2', 'B' ),
			] );
			const derived = deriveIntents( doc, [
				{
					...paragraph( 'p1', 'A' ),
					name: 'core/heading',
				},
			] )!;
			expect( derived.intents ).toEqual(
				expect.arrayContaining( [
					{ type: 'remove_block', payload: { syncId: 'p2' } },
					{
						type: 'transform_block',
						payload: { syncId: 'p1', newBlockType: 'core/heading' },
					},
				] )
			);
			expect( derived.coarseBlockCount ).toBe( 0 );
		} );

		it( 'verifies combined edits (structure + attrs + text in one batch)', () => {
			const doc = docFromBlocks( [
				paragraph( 'p1', 'Alpha' ),
				paragraph( 'p2', 'Beta' ),
				paragraph( 'p3', 'Gamma' ),
			] );
			const derived = deriveIntents( doc, [
				paragraph( 'p2', 'Beta amended', { align: 'wide' } ),
				paragraph( 'p1', 'Alpha' ),
				paragraph( 'new-block', 'Fresh' ),
			] )!;
			expect( derived.coarseBlockCount ).toBe( 0 );
			expect( derived.intents.length ).toBeGreaterThanOrEqual( 4 );
		} );

		it( 'duplicate syncIds re-mint: the first occurrence keeps the identity', () => {
			// Gutenberg's split (and duplication) copies metadata.syncId to
			// the new block. The head keeps the identity; the copy re-mints
			// and inserts as a new block — never a throw, never divergence.
			const doc = docFromBlocks( [ paragraph( 'p1', 'A' ) ] );
			const derived = deriveIntents( doc, [
				paragraph( 'p1', 'A' ),
				paragraph( 'p1', 'A copy' ),
			] )!;
			expect( resultIds( doc, derived )[ 0 ] ).toBe( 'p1' );
			expect( resultIds( doc, derived )[ 1 ] ).not.toBe( 'p1' );
			expect( derived.intents ).toHaveLength( 1 );
			expect( derived.intents[ 0 ].type ).toBe( 'insert_block' );
			expect( derived.intents[ 0 ].payload.afterSiblingId ).toBe( 'p1' );
		} );

		it( 'a split with copied metadata (duplicate ids, id-carrying tree) keeps head and sibling identities', () => {
			// The durable-id shape of the split bug: ids ARE present, and
			// the split's second half carries the HEAD's id verbatim.
			const doc = docFromBlocks( [
				paragraph( 'p1', 'HelloWorld' ),
				paragraph( 'p2', 'SecondBlock' ),
			] );
			const derived = deriveIntents( doc, [
				paragraph( 'p1', 'Hello' ),
				paragraph( 'p1', 'World' ), // duplicate id from split
				paragraph( 'p2', 'SecondBlock' ),
			] )!;
			const specIds = resultIds( doc, derived );
			expect( specIds[ 0 ] ).toBe( 'p1' );
			expect( specIds[ 2 ] ).toBe( 'p2' );
			expect( specIds[ 1 ] ).not.toBe( 'p1' );
			expect( specIds[ 1 ] ).not.toBe( 'p2' );
			expect( derived.coarseBlockCount ).toBe( 0 );
		} );

		it( 'editor-stamped ids unknown to the document adopt matching document identities', () => {
			// An id stamper assigns random creation ids in the editor before
			// the server snapshot (deterministic genesis ids) arrives. The
			// content is the same; the unknown ids must reconcile onto the
			// document's identities instead of deriving remove+insert churn.
			const doc = docFromBlocks( [
				paragraph( 'genesis-1', 'Alpha' ),
				paragraph( 'genesis-2', 'Beta' ),
			] );
			const derived = deriveIntents(
				doc,
				[
					paragraph( 'stamped-a', 'Alpha' ),
					paragraph( 'stamped-b', 'Beta edited' ),
				],
				MATCH_BY_TEXT
			)!;
			expect( resultIds( doc, derived )[ 0 ] ).toBe( 'genesis-1' );
			expect( resultIds( doc, derived )[ 1 ] ).toBe( 'genesis-2' );
			expect( derived.intents.map( ( intent ) => intent.type ) ).toEqual(
				[ 'edit_text' ]
			);
		} );
	} );

	describe( 'default attribute values', () => {
		const defaults = () => ( { dropCap: false } );

		it( 'does not send a default value the document leaves out', () => {
			// The server's first copy of a post leaves default values
			// out. Blocks parsed by the editor carry them. Two tabs that
			// both sent "drop cap: off" would clash.
			const doc = docFromBlocks( [ paragraph( 'p1', 'One' ) ] );
			const derived = deriveIntents(
				doc,
				[ paragraph( 'p1', 'One more', { dropCap: false } ) ],
				{ attributeDefaults: defaults }
			)!;

			expect( derived.intents.map( ( intent ) => intent.type ) ).toEqual(
				[ 'edit_text' ]
			);
			expect( derived.coarseBlockCount ).toBe( 0 );
		} );

		it( 'finds nothing to send when only default values differ', () => {
			const doc = docFromBlocks( [ paragraph( 'p1', 'One' ) ] );

			expect(
				deriveIntents(
					doc,
					[ paragraph( 'p1', 'One', { dropCap: false } ) ],
					{ attributeDefaults: defaults }
				)
			).toBeNull();
		} );

		it( 'sends a value that is not the default, and a default the document holds another value for', () => {
			const doc = docFromBlocks( [
				paragraph( 'p1', 'One' ),
				paragraph( 'p2', 'Two', { dropCap: true } ),
			] );
			const derived = deriveIntents(
				doc,
				[
					paragraph( 'p1', 'One', { dropCap: true } ),
					paragraph( 'p2', 'Two', { dropCap: false } ),
				],
				{ attributeDefaults: defaults }
			)!;

			expect(
				derived.intents.map( ( intent ) => [
					intent.type,
					intent.payload.syncId,
					intent.payload.value,
				] )
			).toEqual( [
				[ 'set_attr', 'p1', true ],
				[ 'set_attr', 'p2', false ],
			] );
		} );
	} );

	describe( 'end to end through a session', () => {
		it( 'derived intents are valid vocabulary and converge two sessions', () => {
			const genesisBlocks = [
				paragraph( 'p1', 'Hello world' ),
				paragraph( 'p2', 'Second' ),
			];
			const initialDoc = docFromBlocks( genesisBlocks );
			const server = createServer( initialDoc );
			const snapshotRow = {
				data: JSON.stringify( { doc: initialDoc } ),
				type: INTENT_LOG_UPDATE_TYPES.SNAPSHOT,
			};

			const alice = createIntentLogSession( { userId: 1, clientId: 11 } );
			const bob = createIntentLogSession( { userId: 2, clientId: 22 } );
			alice.receiveUpdate( snapshotRow );
			bob.receiveUpdate( snapshotRow );

			// Alice's editor produces a new tree: edited text, new block,
			// reorder. The bridge derives intents; the session validates and
			// authors each one (createIntent throws on vocabulary errors).
			const derived = deriveIntents( alice.getDocument()!, [
				paragraph( 'p2', 'Second, edited' ),
				paragraph( 'p1', 'Hello brave world' ),
				{
					name: 'core/quote',
					attributes: { content: 'New quote' },
					innerBlocks: [],
				},
			] )!;
			expect( derived.coarseBlockCount ).toBe( 0 );
			for ( const intent of derived.intents ) {
				alice.author( intent.type, intent.payload );
			}
			// The transport takes the edits: they are on their way.
			const sent: IntentEnvelope[] = alice
				.takeUpdatesToSend( { maxBytes: Infinity } )
				.map( ( update ) => JSON.parse( update.data ) );
			expect( sent ).toHaveLength( derived.intents.length );

			// Wire round trip: server plans, both sessions receive rows.
			const verdicts = serverIngestBatch( server, sent );
			expect( verdicts.every( ( d ) => 'applied' === d.status ) ).toBe(
				true
			);
			for ( const entry of server.log ) {
				const row = {
					data: JSON.stringify( entry ),
					type: INTENT_LOG_UPDATE_TYPES.INTENT,
				};
				alice.receiveUpdate( row );
				bob.receiveUpdate( row );
			}

			const serverJson = canonicalJson(
				serverDocAt( server, server.log.length )
			);
			expect( canonicalJson( alice.getDocument()! ) ).toBe( serverJson );
			expect( canonicalJson( bob.getDocument()! ) ).toBe( serverJson );

			// And the converged document maps back to editor blocks.
			const back = engineDocumentToBlocks( bob.getDocument()! );
			expect( back.map( ( block ) => block.attributes.content ) ).toEqual(
				[ 'Second, edited', 'Hello brave world', 'New quote' ]
			);
		} );
	} );
} );

describe( 'identity adoption under splits', () => {
	it( 'REGRESSION: splitting the first of two id-less blocks does not steal the sibling identity', () => {
		// The active tab's tree carries no syncIds (write-back does not
		// stick while typing). A mid-text split turns [HelloWorld, Second]
		// into [Hello, World, Second]; blind positional adoption made
		// "World" steal Second's identity and re-minted Second — concurrent
		// edits to Second then landed under the stolen id (content
		// duplication in the field).
		const doc = docFromBlocks( [
			paragraph( 'p1', 'HelloWorld' ),
			paragraph( 'p2', 'SecondBlock' ),
		] );
		const idless = ( content: string ) => ( {
			name: 'core/paragraph',
			attributes: { content },
			innerBlocks: [],
		} );
		const derived = deriveIntents(
			doc,
			[ idless( 'Hello' ), idless( 'World' ), idless( 'SecondBlock' ) ],
			MATCH_BY_TEXT
		)!;

		expect( derived.coarseBlockCount ).toBe( 0 );
		const specIds = resultIds( doc, derived );
		// Head keeps p1 (similar text), Second keeps p2 (exact text), the
		// split's second half mints a NEW id.
		expect( specIds[ 0 ] ).toBe( 'p1' );
		expect( specIds[ 2 ] ).toBe( 'p2' );
		expect( specIds[ 1 ] ).not.toBe( 'p2' );
		expect( specIds[ 1 ] ).not.toBe( 'p1' );
		// And no destructive or content intent targets p2 (a redundant
		// identity-addressed move is tolerable; deletions/rewrites are not).
		const destructive = derived.intents
			.filter( ( intent ) => 'move_block' !== intent.type )
			.flatMap( ( intent ) => [
				intent.payload.syncId,
				( intent.payload.block as { syncId?: string } | undefined )
					?.syncId,
			] );
		expect( destructive ).not.toContain( 'p2' );
	} );

	it( 'a fully rewritten id-less block re-mints instead of adopting unrelated content', () => {
		const doc = docFromBlocks( [ paragraph( 'p1', 'HelloWorld' ) ] );
		const derived = deriveIntents(
			doc,
			[
				{
					name: 'core/paragraph',
					attributes: { content: 'zzz' },
					innerBlocks: [],
				},
			],
			MATCH_BY_TEXT
		)!;
		expect( resultIds( doc, derived )[ 0 ] ).not.toBe( 'p1' );
		expect(
			derived.intents.map( ( intent ) => intent.type ).sort()
		).toEqual( [ 'insert_block', 'remove_block' ] );
	} );
} );

describe( 'adoption edge cases', () => {
	const idless = ( content: string ): BridgeBlock => ( {
		name: 'core/paragraph',
		attributes: { content },
		innerBlocks: [],
	} );

	it( 'two empty id-less paragraphs against one empty doc block stay stable', () => {
		// Repeated Enter creates empty paragraphs with identical (empty)
		// content. Exact-content adoption must claim at most one doc
		// identity; the second mints — and repeating the derivation is
		// deterministic (no oscillation).
		const doc = docFromBlocks( [ paragraph( 'p1', '' ) ] );
		const derived = deriveIntents(
			doc,
			[ idless( '' ), idless( '' ) ],
			MATCH_BY_TEXT
		)!;
		expect( resultIds( doc, derived )[ 0 ] ).toBe( 'p1' );
		expect( resultIds( doc, derived )[ 1 ] ).not.toBe( 'p1' );
		expect( derived.intents.map( ( intent ) => intent.type ) ).toEqual( [
			'insert_block',
		] );
	} );

	it( 'split at the END (empty tail) keeps the head identity and mints the tail', () => {
		const doc = docFromBlocks( [
			paragraph( 'p1', 'HelloWorld' ),
			paragraph( 'p2', 'Second' ),
		] );
		const derived = deriveIntents(
			doc,
			[ idless( 'HelloWorld' ), idless( '' ), idless( 'Second' ) ],
			MATCH_BY_TEXT
		)!;
		const ids = resultIds( doc, derived );
		expect( ids[ 0 ] ).toBe( 'p1' );
		expect( ids[ 2 ] ).toBe( 'p2' );
		expect( ids[ 1 ] ).not.toBe( 'p1' );
		expect( ids[ 1 ] ).not.toBe( 'p2' );
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it( 'split at the START anchors identity to the surviving content', () => {
		// With no ids anywhere, identity follows CONTENT: the (empty) new
		// head mints, the tail carrying the original text keeps the
		// original identity — anchors and history stay with the words.
		const doc = docFromBlocks( [
			paragraph( 'p1', 'HelloWorld' ),
			paragraph( 'p2', 'Second' ),
		] );
		const derived = deriveIntents(
			doc,
			[ idless( '' ), idless( 'HelloWorld' ), idless( 'Second' ) ],
			MATCH_BY_TEXT
		)!;
		const ids = resultIds( doc, derived );
		expect( ids[ 1 ] ).toBe( 'p1' );
		expect( ids[ 2 ] ).toBe( 'p2' );
		expect( ids[ 0 ] ).not.toBe( 'p1' );
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it( 'derivation is idempotent: re-deriving the converged tree is a no-op', () => {
		// After any derivation, applying the intents and re-deriving with
		// the resulting specs must produce null — the fixed point that
		// prevents capture oscillation.
		const doc = docFromBlocks( [
			paragraph( 'p1', 'HelloWorld' ),
			paragraph( 'p2', 'Second' ),
		] );
		const derived = deriveIntents(
			doc,
			[ idless( 'Hello' ), idless( 'World' ), idless( 'Second' ) ],
			MATCH_BY_TEXT
		)!;
		const applied = applyDerivedIntents( doc, derived.intents );
		const echo = applied.root.map( ( block ) => ( {
			name: 'core/paragraph',
			attributes: {
				content: block.fields.content.text,
				metadata: { syncId: block.syncId },
			},
			innerBlocks: [],
		} ) );

		expect( deriveIntents( applied, echo ) ).toBeNull();
	} );
} );

describe( 'rich-text coordinate capture', () => {
	const idless = ( content: string ): BridgeBlock => ( {
		name: 'core/paragraph',
		attributes: { content },
		innerBlocks: [],
	} );

	it( 'derives split_block from the Enter-in-a-paragraph tree shape', () => {
		const doc = docFromBlocks( [ paragraph( 'p1', 'HelloWorld' ) ] );
		const derived = deriveIntents( doc, [
			paragraph( 'p1', 'Hello' ),
			idless( 'World' ),
		] )!;

		const types = derived.intents.map( ( intent ) => intent.type );
		expect( types ).toContain( 'split_block' );
		expect( types ).not.toContain( 'insert_block' );
		expect( types ).not.toContain( 'remove_block' );
		const split = derived.intents.find(
			( intent ) => 'split_block' === intent.type
		)!;
		expect( split.payload ).toMatchObject( {
			syncId: 'p1',
			field: 'content',
			offset: 5,
		} );
		// The tail's identity is the split's newSyncId — agreed before the
		// server ever sees the block.
		expect( split.payload.newSyncId ).toBe(
			resultIds( doc, derived )[ 1 ]
		);
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it.each( [ 'Hello', '' ] )(
		'keeps an ambiguous empty new paragraph separate after %s',
		( content ) => {
			const doc = docFromBlocks( [ paragraph( 'p1', content ) ] );
			const derived = deriveIntents( doc, [
				paragraph( 'p1', content ),
				idless( '' ),
			] )!;
			expect(
				derived.intents.map( ( entry ) => entry.type )
			).not.toContain( 'split_block' );
			expect( derived.intents.map( ( entry ) => entry.type ) ).toContain(
				'insert_block'
			);
		}
	);

	it( 'does not guess a split when typing was captured in the same snapshot', () => {
		const doc = docFromBlocks( [ paragraph( 'p1', 'HelloWorld' ) ] );
		const derived = deriveIntents( doc, [
			paragraph( 'p1', 'Hello!' ),
			idless( 'World' ),
		] )!;
		expect( derived.intents.map( ( entry ) => entry.type ) ).not.toContain(
			'split_block'
		);
		expect( derived.intents.map( ( entry ) => entry.type ) ).toContain(
			'insert_block'
		);
	} );

	it( 'derives merge_blocks from the Backspace-join tree shape', () => {
		const doc = docFromBlocks( [
			paragraph( 'p1', 'Hello' ),
			paragraph( 'p2', 'World' ),
		] );
		const derived = deriveIntents(
			doc,
			[ paragraph( 'p1', 'HelloWorld' ) ],
			{ removableIds: new Set( [ 'p1', 'p2' ] ) }
		)!;

		const types = derived.intents.map( ( intent ) => intent.type );
		expect( types ).toContain( 'merge_blocks' );
		expect( types ).not.toContain( 'remove_block' );
		expect( types ).not.toContain( 'edit_text' );
		const merge = derived.intents.find(
			( intent ) => 'merge_blocks' === intent.type
		)!;
		expect( merge.payload ).toEqual( {
			survivorId: 'p1',
			absorbedId: 'p2',
			field: 'content',
			joinOffset: 5,
		} );
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it( 'derives one edit with a format step for a newly bolded range, and no text change', () => {
		const doc = docFromBlocks( [ paragraph( 'p1', 'Hello World' ) ] );
		const derived = deriveIntents( doc, [
			paragraph( 'p1', 'Hello <strong>World</strong>' ),
		] )!;

		expect( derived.intents ).toEqual( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: [
						{ retain: 6 },
						{ retain: 5, attributes: { strong: true } },
					],
				},
			},
		] );
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it( 'existing spans shift through a text edit without redundant format intents', () => {
		const doc = docFromBlocks( [
			paragraph( 'p1', 'Hello <strong>World</strong>' ),
		] );
		const derived = deriveIntents( doc, [
			paragraph( 'p1', 'Hey <strong>World</strong>' ),
		] )!;

		// One rewrite: "llo" becomes "y".
		expect( derived.intents ).toEqual( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: [ { retain: 2 }, { insert: 'y' }, { delete: 3 } ],
				},
			},
		] );
		// The reducer shifts the strong span through the replacement; the
		// target agrees, so no format churn.
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it( 'unformatting derives a format step that turns the format off', () => {
		const doc = docFromBlocks( [
			paragraph( 'p1', 'Hello <em>World</em>' ),
		] );
		const derived = deriveIntents( doc, [
			paragraph( 'p1', 'Hello World' ),
		] )!;
		expect( derived.intents ).toEqual( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: [
						{ retain: 6 },
						{ retain: 5, attributes: { em: null } },
					],
				},
			},
		] );
	} );

	it( 'several format changes in one field are one edit', () => {
		// Bold moves from "Hello" to "World", and "World" becomes italic.
		const doc = docFromBlocks( [
			paragraph( 'p1', '<strong>Hello</strong> World' ),
		] );
		const derived = deriveIntents( doc, [
			paragraph( 'p1', 'Hello <strong><em>World</em></strong>' ),
		] )!;
		expect( derived.intents ).toEqual( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: [
						{ retain: 5, attributes: { strong: null } },
						{ retain: 1 },
						{ retain: 5, attributes: { em: true, strong: true } },
					],
				},
			},
		] );
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it( 'text typed inside a bold word names bold in its own step', () => {
		const doc = docFromBlocks( [
			paragraph( 'p1', 'Hello <strong>World</strong>' ),
		] );
		const derived = deriveIntents( doc, [
			paragraph( 'p1', 'Hello <strong>WoXrld</strong>' ),
		] )!;
		// One edit, and no format step after it.
		expect( derived.intents ).toEqual( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: [
						{ retain: 8 },
						{ insert: 'X', attributes: { strong: true } },
					],
				},
			},
		] );
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it( 'plain text typed into a bold word is a plain insert', () => {
		const doc = docFromBlocks( [
			paragraph( 'p1', 'Hello <strong>World</strong>' ),
		] );
		const derived = deriveIntents( doc, [
			paragraph( 'p1', 'Hello <strong>Wo</strong>X<strong>rld</strong>' ),
		] )!;
		expect( derived.intents ).toEqual( [
			{
				type: 'edit_text',
				payload: {
					syncId: 'p1',
					field: 'content',
					ops: [ { retain: 8 }, { insert: 'X' } ],
				},
			},
		] );
		expect( derived.coarseBlockCount ).toBe( 0 );
	} );

	it( 'a resolver-less field stays engine-side in both directions', () => {
		// A block whose resolver names NO rich-text attributes (e.g. an
		// image): its genesis content field must be neither captured over
		// nor serialized into an editor attribute.
		const resolver = ( blockName: string ) =>
			'core/image' === blockName ? [] : [ 'content' ];
		const doc = createDocument( [
			{
				syncId: 'img1',
				blockType: 'core/image',
				attrs: { url: 'a.png' },
				fields: {
					content: htmlToField( '<img src="a.png">' ),
				},
			},
		] );
		const back = engineDocumentToBlocks( doc, resolver );
		expect( back[ 0 ].attributes.content ).toBeUndefined();

		const derived = deriveIntents(
			doc,
			[
				{
					name: 'core/image',
					attributes: {
						url: 'b.png',
						metadata: { syncId: 'img1' },
					},
					innerBlocks: [],
				},
			],
			{ richTextFields: resolver }
		)!;
		const types = derived.intents.map( ( intent ) => intent.type );
		expect( types ).toEqual( [ 'set_attr' ] );
	} );
} );

describe( 'table capture (nested rich-text attributes)', () => {
	/**
	 * The shape of the editor's rich-text value (RichTextData): the HTML
	 * lives in a private field, so a plain key copy yields `{}`, while
	 * JSON serialization yields the HTML string.
	 */
	class RichTextLike {
		#html: string;
		constructor( html: string ) {
			this.#html = html;
		}
		toHTMLString(): string {
			return this.#html;
		}
		toJSON(): string {
			return this.#html;
		}
	}
	type Cell = { content: string | RichTextLike; tag: string };
	type Row = { cells: Cell[] };
	const html = ( value: string | RichTextLike ): string =>
		'string' === typeof value ? value : value.toHTMLString();
	// A table's rich-text attribute is its caption; the cells live inside
	// the body rows, which the resolver cannot name.
	const resolver = ( name: string ): string[] =>
		'core/table' === name ? [ 'caption' ] : [ 'content' ];
	const save = ( block: BridgeBlock ): string | null => {
		if ( 'core/table' !== block.name ) {
			return null;
		}
		const rows = ( block.attributes.body as Row[] )
			.map(
				( row ) =>
					`<tr>${ row.cells
						.map(
							( cell ) =>
								`<${ cell.tag }>${ html( cell.content ) }</${
									cell.tag
								}>`
						)
						.join( '' ) }</tr>`
			)
			.join( '' );
		return `<figure class="wp-block-table"><table><tbody>${ rows }</tbody></table></figure>`;
	};
	const table = (
		cells: ( string | RichTextLike )[][],
		caption: string | RichTextLike = ''
	): BridgeBlock => ( {
		name: 'core/table',
		attributes: {
			metadata: { syncId: 't1' },
			caption,
			body: cells.map( ( row ) => ( {
				cells: row.map( ( content ) => ( { content, tag: 'td' } ) ),
			} ) ),
		},
		innerBlocks: [],
	} );

	it( 'derives a cell change from a parsed table (the accepted merge of a table conflict)', () => {
		// The document as the session holds it: plain JSON, as it came
		// over the wire.
		const doc: EngineDocument = JSON.parse(
			JSON.stringify(
				createDocument( [
					blockToEngineSpec(
						table( [
							[ 'a', 'b' ],
							[ '', '' ],
						] ),
						resolver,
						undefined,
						undefined,
						undefined,
						save
					),
				] )
			)
		);
		// The accepted merge arrives parsed from serialized blocks, so
		// every cell's content is a rich-text object.
		const rt = ( text: string ) => new RichTextLike( text );
		const target = table(
			[
				[ rt( 'a' ), rt( 'b' ) ],
				[ rt( 'A' ), rt( 'B' ) ],
			],
			rt( '' )
		);
		const derived = deriveIntents( doc, [ target ], {
			richTextFields: resolver,
			saveMarkup: save,
		} );
		expect( derived ).not.toBeNull();
		expect( derived!.coarseBlockCount ).toBe( 0 );
		const body = derived!.intents.find(
			( intent ) =>
				'set_attr' === intent.type && 'body' === intent.payload.key
		);
		expect( body?.payload.value ).toEqual( [
			{
				cells: [
					{ content: 'a', tag: 'td' },
					{ content: 'b', tag: 'td' },
				],
			},
			{
				cells: [
					{ content: 'A', tag: 'td' },
					{ content: 'B', tag: 'td' },
				],
			},
		] );
	} );
} );
