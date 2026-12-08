/**
 * External dependencies
 */
import { expect, it, jest } from '@jest/globals';

/**
 * Internal dependencies
 */
import { applyServerAwarenessStates } from '../../../src/awareness/awareness-sync';
import type { PresenceObject } from '../../../src/editor/gutenberg-contract';

it( 'keeps local presence when a roster arrives before the first poll', () => {
	const local = { collaboratorInfo: { id: 1, name: 'Editor' } };
	const departed = { collaboratorInfo: { id: 2, name: 'Departed' } };
	const peer = { collaboratorInfo: { id: 3, name: 'Peer' } };
	const states = new Map( [
		[ 1, local ],
		[ 2, departed ],
	] );
	const emit = jest.fn();
	const meta = new Map( [ [ 1, { clock: 1, lastUpdated: 123 } ] ] );
	const awareness = {
		clientID: 1,
		getStates: () => states,
		meta,
		emit,
	} as unknown as PresenceObject;

	applyServerAwarenessStates( { 3: peer }, awareness, 'advisory' );

	expect( states.get( 1 ) ).toBe( local );
	expect( meta.get( 1 ) ).toEqual( { clock: 1, lastUpdated: 123 } );
	expect( states.get( 3 ) ).toEqual( peer );
	expect( states.has( 2 ) ).toBe( false );
	expect( emit ).toHaveBeenCalledWith( 'change', [
		{ added: [], updated: [], removed: [ 2 ] },
		'advisory',
	] );
} );
