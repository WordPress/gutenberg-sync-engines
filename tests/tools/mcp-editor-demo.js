// Run on a disposable site. Each draft fixture is moved to Trash on exit.
const assert = require( 'node:assert/strict' );
const { randomUUID, randomInt } = require( 'node:crypto' );
const fs = require( 'node:fs/promises' );
const path = require( 'node:path' );
const { chromium } = require( '@playwright/test' );

const {
	WP_URL,
	AGENT_USER,
	AGENT_APP_PASSWORD,
	EDITOR_USER,
	EDITOR_PASSWORD,
	DEMO_DIR,
} = process.env;
const auth =
	'Basic ' +
	Buffer.from( AGENT_USER + ':' + AGENT_APP_PASSWORD ).toString( 'base64' );
const restRoot = new URL( '/wp-json/', WP_URL );
const fixtures = [];
let session;
let rpcId = 0;

async function request( route, method = 'GET', body, headers = {} ) {
	const response = await fetch( new URL( route, restRoot ), {
		method,
		headers: {
			Authorization: auth,
			'Content-Type': 'application/json',
			...headers,
		},
		body: body === undefined ? undefined : JSON.stringify( body ),
	} );
	const raw = await response.text();
	assert.ok(
		response.ok,
		route + ' returned ' + response.status + ': ' + raw.slice( 0, 400 )
	);
	return { data: raw ? JSON.parse( raw ) : null, headers: response.headers };
}

async function rpc( method, params ) {
	const headers = { Accept: 'application/json, text/event-stream' };
	if ( session ) {
		headers[ 'Mcp-Session-Id' ] = session;
		headers[ 'MCP-Protocol-Version' ] = '2025-11-25';
	}
	const message = { jsonrpc: '2.0', method, params };
	if ( ! method.startsWith( 'notifications/' ) ) {
		message.id = ++rpcId;
	}
	const response = await request(
		'mcp/mcp-adapter-default-server',
		'POST',
		message,
		headers
	);
	if ( method === 'initialize' ) {
		session = response.headers.get( 'mcp-session-id' );
	}
	assert.ok( ! response.data?.error, JSON.stringify( response.data?.error ) );
	return response.data?.result;
}

async function ability( parameters ) {
	const reply = await rpc( 'tools/call', {
		name: 'mcp-adapter-execute-ability',
		arguments: {
			ability_name: 'block-edits/apply-intents',
			parameters,
		},
	} );
	const result =
		reply.structuredContent ?? JSON.parse( reply.content[ 0 ].text );
	assert.ok( result.success, JSON.stringify( result ) );
	return result.data;
}

const source =
	'<!-- wp:group --><div class="wp-block-group"><!-- wp:paragraph --><p>Doors open Friday at noon.</p><!-- /wp:paragraph -->\n\n<!-- wp:paragraph --><p>Bring your <strong>ticket</strong>.</p><!-- /wp:paragraph --></div><!-- /wp:group -->';
async function createDraft( type, title ) {
	const route = 'wp/v2/' + ( type === 'post' ? 'posts' : 'pages' );
	const { data } = await request( route, 'POST', {
		title,
		content: source,
		status: 'draft',
	} );
	const item = { post_type: type, id: data.id };
	const endpoint = route + '/' + data.id;
	fixtures.push( endpoint );
	return {
		item,
		endpoint,
		saved: async () =>
			( await request( endpoint + '?context=edit' ) ).data.content.raw,
	};
}

function writer( item ) {
	const clientId = randomInt( 1, 2000000000 );
	return {
		read: () => ability( { ...item, client_id: clientId } ),
		send: ( observed, edits ) =>
			ability( {
				...item,
				generation: observed.generation,
				client_id: clientId,
				intents: edits.map( ( edit ) => ( {
					intentId: randomUUID(),
					baseSeq: observed.baseSeq,
					...edit,
				} ) ),
			} ),
	};
}

function replaceFriday( state ) {
	const paragraph = state.document.root[ 0 ].children[ 0 ];
	return {
		type: 'edit_text',
		payload: {
			syncId: paragraph.syncId,
			field: 'content',
			ops: [
				{ retain: paragraph.fields.content.text.indexOf( 'Friday' ) },
				{ insert: 'Saturday' },
				{ delete: 6 },
			],
		},
	};
}

async function solo( type ) {
	const { item, endpoint, saved } = await createDraft(
		type,
		'Opening hours · Agent alone'
	);
	const agent = writer( item );
	const base = await agent.read();
	const result = await agent.send( base, [ replaceFriday( base ) ] );
	assert.equal( result.dispositions[ 0 ].status, 'applied' );
	assert.equal(
		( await agent.read() ).document.root[ 0 ].children[ 0 ].fields.content
			.text,
		'Doors open Saturday at noon.'
	);
	assert.equal( await saved(), source );
	// A headless caller can explicitly save the working body through the existing WordPress route.
	const {
		data: { collaboration },
	} = await request( endpoint + '?context=edit&_fields=collaboration' );
	await request( endpoint, 'POST', {
		base_seq: collaboration.seq,
		content: collaboration.content,
	} );
	assert.match( await saved(), /Doors open Saturday at noon/ );
	assert.match( await saved(), /Bring your <strong>ticket<\/strong>/ );
	console.log(
		'Agent alone (' +
			type +
			'): native edit applied, then persisted by a separate WordPress save.'
	);
}

async function nativeVocabulary() {
	const definition = await rpc( 'tools/call', {
		name: 'mcp-adapter-get-ability-info',
		arguments: { ability_name: 'block-edits/apply-intents' },
	} );
	const info =
		definition.structuredContent ??
		JSON.parse( definition.content[ 0 ].text );
	assert.deepEqual( info.input_schema.properties.intents.items.required, [
		'intentId',
		'baseSeq',
		'type',
		'payload',
	] );
	const { item, saved } = await createDraft(
		'post',
		'Native RTC vocabulary'
	);
	const { read, send } = writer( item );
	let state = await read();
	const [ group ] = state.document.root;
	const [ paragraph ] = group.children;
	const field = { syncId: paragraph.syncId, field: 'content' };
	const added = randomUUID();
	const tail = randomUUID();
	const first = [
		{
			type: 'edit_text',
			payload: {
				...field,
				ops: [ { retain: 11 }, { insert: 'Saturday' }, { delete: 6 } ],
			},
		},
		{
			type: 'format_text',
			payload: { ...field, start: 0, end: 5, format: 'strong', on: true },
		},
		{
			type: 'set_attr',
			payload: {
				syncId: paragraph.syncId,
				key: 'align',
				value: 'right',
				observedVersion: 0,
			},
		},
		{
			type: 'set_property',
			payload: {
				name: 'title',
				value: 'Shared title',
				observedVersion: state.document.propVersions?.title ?? 0,
			},
		},
		{
			type: 'insert_block',
			payload: {
				parentId: group.syncId,
				afterSiblingId: paragraph.syncId,
				block: {
					syncId: added,
					blockType: 'core/paragraph',
					text: 'New paragraph',
				},
			},
		},
	].map( ( edit ) => ( { ...edit, intentId: randomUUID() } ) );
	const receipt = await send( state, first );
	assert.deepEqual(
		receipt.dispositions,
		first.map( ( edit ) => ( {
			intentId: edit.intentId,
			status: 'applied',
		} ) )
	);
	assert.deepEqual(
		( await send( state, first ) ).dispositions,
		receipt.dispositions
	);
	state = await read();
	const edited = state.document.root[ 0 ].children[ 0 ];
	assert.equal( edited.fields.content.text, 'Doors open Saturday at noon.' );
	assert.equal( edited.attrs.align, 'right' );
	assert.equal( edited.fields.content.formats[ 0 ].format, 'strong' );
	assert.equal( state.document.props.title, 'Shared title' );
	assert.equal( state.document.root[ 0 ].children[ 1 ].syncId, added );

	const structural = await send( state, [
		{
			type: 'remove_attr',
			payload: {
				syncId: paragraph.syncId,
				key: 'align',
				observedVersion: edited.attrVersions.align,
			},
		},
		{
			type: 'move_block',
			payload: {
				syncId: added,
				newParentId: null,
				afterSiblingId: group.syncId,
			},
		},
		{
			type: 'split_block',
			payload: { ...field, offset: 5, newSyncId: tail },
		},
		{
			type: 'merge_blocks',
			payload: {
				survivorId: paragraph.syncId,
				absorbedId: tail,
				field: 'content',
				joinOffset: 5,
			},
		},
		{
			type: 'transform_block',
			payload: { syncId: added, newBlockType: 'core/heading' },
		},
		{
			type: 'replace_attr_content',
			payload: {
				syncId: added,
				field: 'content',
				newText: 'Opening times',
				observedVersion: 0,
			},
		},
	] );
	assert.ok(
		structural.dispositions.every( ( row ) => row.status === 'applied' ),
		JSON.stringify( structural )
	);
	state = await read();
	const moved = state.document.root[ 1 ];
	assert.equal( moved.syncId, added );
	assert.equal( moved.blockType, 'core/heading' );
	assert.equal( moved.fields.content.text, 'Opening times' );
	assert.equal(
		state.document.root[ 0 ].children[ 0 ].fields.content.text,
		edited.fields.content.text
	);
	assert.equal(
		state.document.root[ 0 ].children[ 0 ].attrs.align,
		undefined
	);
	assert.ok(
		! state.document.root[ 0 ].children.some( ( b ) => b.syncId === tail )
	);
	assert.equal(
		(
			await send( state, [
				{ type: 'remove_block', payload: { syncId: added } },
			] )
		).dispositions[ 0 ].status,
		'applied'
	);
	assert.ok(
		! ( await read() ).document.root.some( ( b ) => b.syncId === added )
	);
	assert.equal( await saved(), source );
	state = await read();
	const missingTarget = await send( state, [
		{
			type: 'edit_text',
			payload: {
				syncId: randomUUID(),
				field: 'content',
				ops: [ { insert: 'Hello' } ],
			},
		},
	] );
	assert.equal( missingTarget.dispositions[ 0 ].status, 'voided' );
	assert.equal( missingTarget.dispositions[ 0 ].reason, 'missing-target' );

	// A second writer rewrites the same word. Coupling an independent title change with
	// the overlapping rewrite in a txnId should send both agent edits to review.
	state = await read();
	const competing = writer( item );
	const rewrite = ( word ) => ( {
		type: 'edit_text',
		payload: {
			...field,
			ops: [ { retain: 11 }, { insert: word }, { delete: 8 } ],
		},
	} );
	assert.equal(
		( await competing.send( state, [ rewrite( 'Sunday' ) ] ) )
			.dispositions[ 0 ].status,
		'applied'
	);
	const txnId = randomUUID();
	const conflict = await send( state, [
		{ ...rewrite( 'Monday' ), txnId },
		{
			type: 'set_property',
			txnId,
			payload: {
				name: 'title',
				value: 'Held title',
				observedVersion: state.document.propVersions?.title,
			},
		},
	] );
	assert.deepEqual(
		conflict.dispositions.map( ( d ) => d.status ),
		[ 'escalated', 'escalated' ]
	);
	assert.equal( ( await read() ).document.props.title, 'Shared title' );
	console.log(
		'All 12 intent types applied through MCP. Retries were deduplicated and a conflicting transaction was held for review.'
	);
}

async function withEditor( browser ) {
	const { item, saved } = await createDraft(
		'page',
		'Opening hours · Shared draft'
	);
	const tab = await browser.newPage( {
		viewport: { width: 1100, height: 730 },
	} );
	await tab.goto( new URL( '/wp-login.php', WP_URL ).href );
	await tab.locator( '#user_login' ).fill( EDITOR_USER );
	await tab.locator( '#user_pass' ).fill( EDITOR_PASSWORD );
	await Promise.all( [
		tab.waitForURL( '**/wp-admin/**' ),
		tab.locator( '#wp-submit' ).click(),
	] );
	await tab.goto(
		new URL( '/wp-admin/post.php?post=' + item.id + '&action=edit', WP_URL )
			.href
	);
	await tab.waitForFunction(
		() =>
			window.wp?.data?.select( 'core/block-editor' )?.getBlocks()
				?.length > 0
	);
	// Dismiss Gutenberg's onboarding preference for this test user's session.
	await tab.evaluate( () =>
		wp.data
			.dispatch( 'core/preferences' )
			.set( 'core/edit-post', 'welcomeGuide', false )
	);
	const canvas = tab.frameLocator( 'iframe[name="editor-canvas"]' );
	const paragraph = canvas
		.locator( '[data-type="core/paragraph"]' )
		.filter( { hasText: 'at noon.' } );
	await paragraph.waitFor();
	const agent = writer( item );
	const base = await agent.read();
	// Use a real keystroke in the same paragraph after the agent has obtained its version.
	await paragraph.click();
	await tab.keyboard.press( 'Home' );
	for ( let i = 0; i < 'Doors '.length; i++ ) {
		await tab.keyboard.press( 'ArrowRight' );
	}
	await tab.keyboard.type( 'now ' );
	await tab.waitForFunction( () =>
		wp.data
			.select( 'core/block-editor' )
			.getBlocks()[ 0 ]
			?.innerBlocks[ 0 ]?.attributes.content.toString()
			.includes( 'Doors now open Friday' )
	);
	await waitUntil( async () =>
		(
			await agent.read()
		).document.root[ 0 ].children[ 0 ].fields.content.text.includes(
			'Doors now open Friday'
		)
	);
	const result = await agent.send( base, [ replaceFriday( base ) ] );
	assert.equal( result.dispositions[ 0 ].status, 'applied' );
	await waitUntil( async () =>
		( await paragraph.innerText() ).includes(
			'Doors now open Saturday at noon.'
		)
	);
	assert.equal( await saved(), source );
	if ( DEMO_DIR ) {
		await tab.screenshot( {
			path: path.join( DEMO_DIR, 'editor-native.png' ),
		} );
	}
	console.log(
		'Gutenberg shows both edits. The agent changed Friday to Saturday and the editor inserted “now”.'
	);
}

async function waitUntil( predicate ) {
	for ( let attempt = 0; attempt < 45; attempt++ ) {
		if ( await predicate() ) {
			return;
		}
		await new Promise( ( resolve ) => setTimeout( resolve, 1000 ) );
	}
	assert.fail( 'Timed out waiting for the live edit.' );
}

async function main() {
	await rpc( 'initialize', {
		protocolVersion: '2025-11-25',
		capabilities: {},
		clientInfo: { name: 'block-edit-demo', version: '1' },
	} );
	await rpc( 'notifications/initialized', {} );
	const browser = await chromium.launch();
	try {
		if ( DEMO_DIR ) {
			await fs.mkdir( DEMO_DIR, { recursive: true } );
		}
		await solo( 'page' );
		await solo( 'post' );
		await nativeVocabulary();
		await withEditor( browser );
	} finally {
		await browser.close();
		for ( const route of fixtures ) {
			await request( route, 'DELETE' );
		}
		await request( 'mcp/mcp-adapter-default-server', 'DELETE', undefined, {
			'Mcp-Session-Id': session,
		} );
	}
}
main().catch( ( error ) => {
	console.error( error );
	process.exitCode = 1;
} );
