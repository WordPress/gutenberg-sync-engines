/**
 * External dependencies
 */
import type { Page } from '@playwright/test';

/**
 * Internal dependencies
 */
import { test, expect } from '../config/collaboration-fixtures';

/**
 * Rooms keep changes received by the server. Work that never left the
 * browser still cannot survive a reload.
 */
const ENGINES = [ 'intent-log' ] as const;

const SAVED_PARAGRAPH =
	'<!-- wp:paragraph -->\n<p>Saved paragraph</p>\n<!-- /wp:paragraph -->';

async function typeUnsaved(
	page: Page,
	canvas: Page | ReturnType< Page[ 'frameLocator' ] >,
	text: string
) {
	const paragraph = canvas.getByRole( 'document', {
		name: 'Block: Paragraph',
	} );
	await paragraph.click();
	await page.keyboard.press( 'End' );
	await page.keyboard.type( text );
}

/**
 * Reloads with the unsaved-changes dialog accepted (Playwright dismisses
 * dialogs by default, and dismissing cancels the navigation).
 * @param page
 */
async function reloadAccepting( page: Page ) {
	page.on( 'dialog', ( dialog ) => dialog.accept() );
	await page.reload();
}

/**
 * Prevents the current page from sending edits, including during unload.
 * Requests from the reloaded page can reach the server again.
 * @param page
 */
async function blockSyncUntilReload( page: Page ) {
	let reloaded = false;
	page.on( 'framenavigated', ( frame ) => {
		if ( frame === page.mainFrame() ) {
			reloaded = true;
		}
	} );
	await page.route( /wp-rtc|autosaves/, ( route ) =>
		reloaded ? route.continue() : route.abort()
	);
}

for ( const engine of ENGINES ) {
	test.describe( `Unsaved changes (${ engine }) @engine-${ engine }`, () => {
		test( 'reloading loses work that never reached the server', async ( {
			collaborationUtils,
			editor,
			page,
			requestUtils,
		} ) => {
			const post = await requestUtils.createPost( {
				title: 'Unsaved changes: disconnected',
				status: 'draft',
				content: SAVED_PARAGRAPH,
				date_gmt: new Date().toISOString(),
			} );
			await collaborationUtils.openPost( post.id );
			await blockSyncUntilReload( page );
			await typeUnsaved( page, editor.canvas, ' plus words never saved' );
			await expect(
				editor.canvas.getByRole( 'document', {
					name: 'Block: Paragraph',
				} )
			).toHaveText( 'Saved paragraph plus words never saved' );
			await page.waitForTimeout( 1500 );

			await reloadAccepting( page );
			await collaborationUtils.waitForCollaborationReady( page );
			await expect
				.poll( async () => editor.getBlocks(), { timeout: 15000 } )
				.toMatchObject( [
					{
						name: 'core/paragraph',
						attributes: { content: 'Saved paragraph' },
					},
				] );
		} );

		test( 'a save survives reload when later work stayed in the browser', async ( {
			collaborationUtils,
			editor,
			page,
			requestUtils,
		} ) => {
			const post = await requestUtils.createPost( {
				title: 'Unsaved changes: disconnected after save',
				status: 'draft',
				content: SAVED_PARAGRAPH,
				date_gmt: new Date().toISOString(),
			} );
			await collaborationUtils.openPost( post.id );
			await typeUnsaved( page, editor.canvas, ' then saved' );
			const saved = page.waitForResponse(
				( response ) =>
					decodeURIComponent( response.url() ).includes(
						`/wp/v2/posts/${ post.id }`
					) && 'POST' === response.request().method()
			);
			await editor.saveDraft();
			await saved;

			await blockSyncUntilReload( page );
			await typeUnsaved( page, editor.canvas, ' then not saved' );
			await expect(
				editor.canvas.getByRole( 'document', {
					name: 'Block: Paragraph',
				} )
			).toHaveText( 'Saved paragraph then saved then not saved' );
			await page.waitForTimeout( 1500 );

			await reloadAccepting( page );
			await collaborationUtils.waitForCollaborationReady( page );
			await expect
				.poll( async () => editor.getBlocks(), { timeout: 15000 } )
				.toMatchObject( [
					{
						name: 'core/paragraph',
						attributes: { content: 'Saved paragraph then saved' },
					},
				] );
		} );

		test( 'reloading keeps work that reached the server', async ( {
			collaborationUtils,
			editor,
			page,
			requestUtils,
		} ) => {
			const post = await requestUtils.createPost( {
				title: 'Unsaved changes: keep',
				status: 'draft',
				content: SAVED_PARAGRAPH,
				date_gmt: new Date().toISOString(),
			} );
			await collaborationUtils.openPost( post.id );
			await typeUnsaved( page, editor.canvas, ' kept in the room' );

			// The room only holds what reached it: hide the tab so the lone
			// editor's held work is flushed (a real tab switch), then come
			// back before reloading.
			await page.evaluate( () => {
				Object.defineProperty( document, 'visibilityState', {
					configurable: true,
					get: () => 'hidden',
				} );
				document.dispatchEvent( new Event( 'visibilitychange' ) );
			} );
			await page.waitForTimeout( 2500 );
			await page.evaluate( () => {
				Object.defineProperty( document, 'visibilityState', {
					configurable: true,
					get: () => 'visible',
				} );
				document.dispatchEvent( new Event( 'visibilitychange' ) );
			} );
			await page.waitForTimeout( 1000 );

			await reloadAccepting( page );
			await collaborationUtils.waitForCollaborationReady( page );
			await expect
				.poll( async () => editor.getBlocks(), { timeout: 15000 } )
				.toMatchObject( [
					{
						name: 'core/paragraph',
						attributes: {
							content: 'Saved paragraph kept in the room',
						},
					},
				] );
		} );
	} );
}
