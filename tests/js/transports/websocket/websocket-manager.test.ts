/**
 * External dependencies
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

/**
 * WordPress dependencies
 */
import apiFetch from '@wordpress/api-fetch';
import { addFilter, removeFilter } from '@wordpress/hooks';

/**
 * Internal dependencies
 */
import {
	websocketManager,
	resetWebSocketManagerForTesting,
} from '../../../../src/transports/websocket/websocket-manager';
import type { EngineSessionCodec } from '../../../../src/registry/types';

jest.mock( '@wordpress/api-fetch' );

jest.mock( '../../../../src/transports/http-polling/polling-manager', () => ( {
	pollingManager: {
		registerRoom: jest.fn(),
		releaseRoom: jest.fn( async () => ( { cursor: 0 } ) ),
		unregisterRoom: jest.fn(),
	},
} ) );
// The mocked module (jest.mock is hoisted above the imports).
const mockPolling = (
	require( '../../../../src/transports/http-polling/polling-manager' ) as {
		pollingManager: {
			registerRoom: jest.Mock;
			releaseRoom: jest.Mock;
			unregisterRoom: jest.Mock;
		};
	}
 ).pollingManager;

// A minimal fake WebSocket capturing sends and exposing lifecycle triggers.
class FakeWebSocket {
	static instances: FakeWebSocket[] = [];
	static OPEN = 1;
	static failConstruction = false;
	public readyState = 0;
	public sent: string[] = [];
	private listeners: Record< string, ( ( e: unknown ) => void )[] > = {};

	public constructor(
		public url: string,
		public protocols?: string[]
	) {
		if ( FakeWebSocket.failConstruction ) {
			throw new Error( 'Socket unavailable' );
		}
		FakeWebSocket.instances.push( this );
	}
	public addEventListener( type: string, cb: ( e: unknown ) => void ): void {
		( this.listeners[ type ] ??= [] ).push( cb );
	}
	public send( data: string ): void {
		this.sent.push( data );
	}
	public close(): void {
		this.readyState = 3;
		this.emit( 'close', {} );
	}
	public open(): void {
		this.readyState = FakeWebSocket.OPEN;
		this.emit( 'open', {} );
	}
	public receive( data: unknown ): void {
		this.emit( 'message', { data: JSON.stringify( data ) } );
	}
	private emit( type: string, e: unknown ): void {
		( this.listeners[ type ] ?? [] ).forEach( ( cb ) => cb( e ) );
	}
}

/**
 * A stand-in session, as a transport sees one. `emitLocal` makes a local
 * edit: the update waits in the session and the transport is told.
 *
 * @param overrides Members to replace.
 */
function fakeSession(
	overrides: Partial< EngineSessionCodec > = {}
): EngineSessionCodec {
	let listener: ( ( size: number ) => void ) | null = null;
	let waiting: unknown[] = [];
	let onTheirWay: unknown[] = [];
	return {
		clientId: 101,
		engineSlug: 'intent-log',
		engineProtocol: 1,
		onWorkWaiting: ( cb: ( size: number ) => void ) => {
			listener = cb;
		},
		hasUpdatesToSend: () => waiting.length > 0,
		takeUpdatesToSend: () => {
			const taken = waiting;
			waiting = [];
			onTheirWay.push( ...taken );
			return taken;
		},
		connectionLost: jest.fn( () => {
			waiting = [ ...onTheirWay, ...waiting ];
			onTheirWay = [];
		} ),
		emitLocal: ( u: unknown ) => {
			waiting.push( u );
			listener?.( 1 );
		},
		receiveUpdates: jest.fn< ( updates: unknown[] ) => void >(),
		receiveVerdicts: jest.fn(),
		getLocalAwareness: () => ( {} ),
		applyRemoteAwareness: jest.fn(),
		destroy: jest.fn(),
		...overrides,
	} as unknown as EngineSessionCodec;
}

describe( 'websocket manager', () => {
	afterEach( () => {
		removeFilter(
			'sync.pollingProvider.maxClientsPerRoom',
			'test/session-limit'
		);
		resetWebSocketManagerForTesting();
		FakeWebSocket.instances = [];
		FakeWebSocket.failConstruction = false;
		delete (
			window as Window & {
				_wpCollaborationTransportConfig?: unknown;
			}
		 )._wpCollaborationTransportConfig;
		( apiFetch as unknown as jest.Mock ).mockReset();
		mockPolling.registerRoom.mockClear();
		mockPolling.releaseRoom.mockClear();
		mockPolling.releaseRoom.mockImplementation( async () => ( {
			cursor: 0,
		} ) );
		mockPolling.unregisterRoom.mockClear();
	} );

	const setup = () => {
		(
			window as Window & {
				_wpCollaborationTransportConfig?: unknown;
			}
		 )._wpCollaborationTransportConfig = {
			websocket: { url: 'ws://localhost:8787' },
		};
		( window as unknown as { WebSocket: unknown } ).WebSocket =
			FakeWebSocket as unknown;
	};

	it( 'connects directly to the announced URL and sends the initial sync', async () => {
		setup();
		const session = fakeSession();
		const onStatusChange = jest.fn();

		websocketManager.registerRoom( {
			room: 'postType/post:1',
			session,
			onStatusChange,
		} );
		// No REST request is needed before the socket can open.
		expect( apiFetch ).not.toHaveBeenCalled();
		await Promise.resolve();
		await Promise.resolve();

		const ws = FakeWebSocket.instances[ 0 ];
		expect( ws ).toBeDefined();
		expect( ws.url ).toBe( 'ws://localhost:8787' );
		expect( ws.protocols ).toEqual( [ 'wp-rtc' ] );

		ws.open();
		expect( onStatusChange ).toHaveBeenCalledWith( {
			status: 'connected',
		} );
		// The initial sync frame carries the room, cursor, and engine stamp.
		const frame = JSON.parse( ws.sent[ 0 ] );
		expect( frame.type ).toBe( 'sync' );
		expect( frame.rooms[ 0 ] ).toMatchObject( {
			room: 'postType/post:1',
			afterRowId: 0,
			client_id: 101,
			engine: 'intent-log',
		} );
	} );

	it( 'retries a rejected edit through polling without losing its payload', async () => {
		setup();
		const session = fakeSession();
		websocketManager.registerRoom( {
			room: 'postType/post:1',
			session,
			onStatusChange: jest.fn(),
		} );
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeWebSocket.instances[ 0 ];
		ws.open();
		(
			session as unknown as { emitLocal: ( update: unknown ) => void }
		 ).emitLocal( { type: 'update', data: 'pending' } );
		ws.receive( { type: 'error', code: 'rest_sync_room_busy', rooms: [] } );
		expect( ws.readyState ).toBe( 3 );
		expect( session.connectionLost ).toHaveBeenCalledTimes( 1 );
		expect( mockPolling.registerRoom ).toHaveBeenCalledTimes( 1 );
		expect( session.takeUpdatesToSend( { maxBytes: Infinity } ) ).toEqual( [
			{ type: 'update', data: 'pending' },
		] );
	} );

	it.each( [
		[ 0, 500 ],
		[ 0.8, 900 ],
	] )( 'spreads reconnects using random %s', async ( random, delay ) => {
		jest.useFakeTimers();
		const sample = jest.spyOn( Math, 'random' ).mockReturnValue( random );
		try {
			setup();
			websocketManager.registerRoom( {
				room: 'postType/post:1',
				session: fakeSession(),
				onStatusChange: jest.fn(),
			} );
			await Promise.resolve();
			await Promise.resolve();
			const ws = FakeWebSocket.instances[ 0 ];
			ws.open();
			ws.close();
			await jest.advanceTimersByTimeAsync( delay - 1 );
			expect( FakeWebSocket.instances ).toHaveLength( 1 );
			await jest.advanceTimersByTimeAsync( 1 );
			expect( FakeWebSocket.instances ).toHaveLength( 2 );
		} finally {
			sample.mockRestore();
			resetWebSocketManagerForTesting();
			jest.useRealTimers();
		}
	} );

	it.each( [ 5, 6 ] )(
		'checks the initial total of %i WebSocket peers',
		async ( peers ) => {
			setup();
			const session = fakeSession();
			const onStatusChange = jest.fn();
			websocketManager.registerRoom( {
				room: 'postType/post:1',
				session,
				onStatusChange,
			} );
			await Promise.resolve();
			await Promise.resolve();
			const ws = FakeWebSocket.instances[ 0 ];
			ws.open();
			onStatusChange.mockClear();
			ws.receive( {
				type: 'sync',
				rooms: [
					{
						room: 'postType/post:1',
						// Include our own client 101 in the total.
						awareness: Object.fromEntries(
							Array.from( { length: peers }, ( _, i ) => [
								101 + i,
								{},
							] )
						),
						updates: [ { type: 'intent', data: 'AAAA' } ],
						lastRowId: 1,
					},
				],
			} );
			if ( peers === 6 ) {
				expect( onStatusChange ).toHaveBeenCalledWith( {
					status: 'disconnected',
					error: expect.objectContaining( {
						code: 'connection-limit-exceeded',
					} ),
				} );
				expect( session.receiveUpdates ).not.toHaveBeenCalled();
				expect( session.destroy ).toHaveBeenCalledTimes( 1 );
				expect( ws.readyState ).toBe( 3 );
				expect( mockPolling.registerRoom ).not.toHaveBeenCalled();
			} else {
				expect( onStatusChange ).not.toHaveBeenCalled();
				expect( session.receiveUpdates ).toHaveBeenCalledTimes( 1 );
			}
		}
	);

	it( 'keeps the session-limit override available to benchmarks', async () => {
		setup();
		addFilter(
			'sync.pollingProvider.maxClientsPerRoom',
			'test/session-limit',
			() => 16
		);
		const session = fakeSession();
		const onStatusChange = jest.fn();
		websocketManager.registerRoom( {
			room: 'postType/post:1',
			session,
			onStatusChange,
		} );
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeWebSocket.instances[ 0 ];
		ws.open();
		onStatusChange.mockClear();
		ws.receive( {
			type: 'sync',
			rooms: [
				{
					room: 'postType/post:1',
					awareness: Object.fromEntries(
						Array.from( { length: 16 }, ( _, i ) => [
							101 + i,
							{},
						] )
					),
					updates: [],
					lastRowId: 1,
				},
			],
		} );
		expect( onStatusChange ).not.toHaveBeenCalled();
		expect( session.applyRemoteAwareness ).toHaveBeenCalledTimes( 1 );
	} );

	it( 'checks only the primary room and does not evict an admitted editor', async () => {
		setup();
		const onStatusChange = jest.fn();
		for ( const room of [ 'postType/post:1', 'taxonomy/category' ] ) {
			websocketManager.registerRoom( {
				room,
				session: fakeSession(),
				onStatusChange,
			} );
		}
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeWebSocket.instances[ 0 ];
		ws.open();
		onStatusChange.mockClear();
		const response = ( room: string, peers: number ) => ( {
			room,
			awareness: Object.fromEntries(
				Array.from( { length: peers }, ( _, i ) => [ 101 + i, {} ] )
			),
			updates: [],
			lastRowId: 1,
		} );
		ws.receive( {
			type: 'sync',
			rooms: [
				response( 'taxonomy/category', 6 ),
				response( 'postType/post:1', 5 ),
			],
		} );
		ws.receive( {
			type: 'sync',
			rooms: [ response( 'postType/post:1', 6 ) ],
		} );
		expect( onStatusChange ).not.toHaveBeenCalled();
		expect( ws.readyState ).toBe( FakeWebSocket.OPEN );
	} );

	it( 'feeds pushed updates to the codec and advances the cursor', async () => {
		setup();
		const receiveUpdates = jest.fn< ( updates: unknown[] ) => void >();
		const session = fakeSession( {
			receiveUpdates,
		} as Partial< EngineSessionCodec > );

		websocketManager.registerRoom( {
			room: 'postType/post:1',
			session,
			onStatusChange: jest.fn(),
		} );
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeWebSocket.instances[ 0 ];
		ws.open();
		ws.sent = [];

		// The server pushes a peer's update.
		ws.receive( {
			type: 'sync',
			rooms: [
				{
					room: 'postType/post:1',
					awareness: { 2: {} },
					updates: [ { type: 'intent', data: 'AAAA' } ],
					lastRowId: 7,
				},
			],
		} );

		expect( receiveUpdates ).toHaveBeenCalledWith( [
			{
				type: 'intent',
				data: 'AAAA',
			},
		] );
		expect( session.applyRemoteAwareness ).toHaveBeenCalledWith( {
			2: {},
		} );

		// The next outgoing frame carries the advanced cursor.
		(
			session as unknown as { emitLocal: ( u: unknown ) => void }
		 ).emitLocal( { type: 'intent', data: 'BBBB' } );
		const frame = JSON.parse( ws.sent.at( -1 ) as string );
		expect( frame.rooms[ 0 ].afterRowId ).toBe( 7 );
		expect( frame.rooms[ 0 ].updates ).toEqual( [
			{ type: 'intent', data: 'BBBB' },
		] );
	} );

	it( "stamps this tab's presence token on its post's room frames", async () => {
		setup();
		( window as { _wpRtcSettings?: unknown } )._wpRtcSettings = {
			advisory: { room: 'postType/post:1', token: 'tab-token' },
		};
		try {
			websocketManager.registerRoom( {
				room: 'postType/post:1',
				session: fakeSession(),
				onStatusChange: jest.fn(),
			} );
			await Promise.resolve();
			await Promise.resolve();
			const ws = FakeWebSocket.instances[ 0 ];
			ws.open();
			const frame = JSON.parse( ws.sent[ 0 ] );
			expect( frame.rooms[ 0 ].presence_token ).toBe( 'tab-token' );
		} finally {
			delete ( window as { _wpRtcSettings?: unknown } )._wpRtcSettings;
		}
	} );

	it( 'closes the socket when the last room unregisters', async () => {
		setup();
		websocketManager.registerRoom( {
			room: 'postType/post:1',
			session: fakeSession(),
			onStatusChange: jest.fn(),
		} );
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeWebSocket.instances[ 0 ];
		ws.open();

		websocketManager.unregisterRoom( 'postType/post:1' );
		expect( ws.readyState ).toBe( 3 );
	} );

	describe( 'preferred transport: short polling is the fallback', () => {
		it( 'on a site with no daemon address: polls without trying the socket', async () => {
			setup();
			// The server prints an empty address when none is set.
			(
				window as Window & {
					_wpCollaborationTransportConfig?: unknown;
				}
			 )._wpCollaborationTransportConfig = {
				websocket: { url: '' },
			};
			const session = fakeSession();
			const onStatusChange = jest.fn();
			websocketManager.registerRoom( {
				room: 'postType/post:1',
				session,
				onStatusChange,
			} );
			await Promise.resolve();
			await Promise.resolve();

			expect( mockPolling.registerRoom ).toHaveBeenCalledTimes( 1 );
			expect(
				mockPolling.registerRoom.mock.calls[ 0 ][ 0 ]
			).toMatchObject( { room: 'postType/post:1', session } );

			// Not now, and not later: there is nothing to try again.
			jest.useFakeTimers();
			try {
				jest.advanceTimersByTime( 120000 );
			} finally {
				jest.useRealTimers();
			}
			expect( apiFetch ).not.toHaveBeenCalled();
			expect( FakeWebSocket.instances ).toHaveLength( 0 );
			expect( onStatusChange ).not.toHaveBeenCalledWith( {
				status: 'connecting',
			} );

			websocketManager.unregisterRoom( 'postType/post:1' );
		} );

		it( 'parks the room with short polling when the WebSocket constructor fails', async () => {
			setup();
			FakeWebSocket.failConstruction = true;
			const session = fakeSession();
			const onStatusChange = jest.fn();
			websocketManager.registerRoom( {
				room: 'postType/post:1',
				session,
				onStatusChange,
			} );
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			expect( mockPolling.registerRoom ).toHaveBeenCalledTimes( 1 );
			expect(
				mockPolling.registerRoom.mock.calls[ 0 ][ 0 ]
			).toMatchObject( {
				room: 'postType/post:1',
				session,
				onStatusChange,
				initialCursor: 0,
			} );
			// Polling reports the status from here; the socket says nothing.
			expect( onStatusChange ).not.toHaveBeenCalledWith( {
				status: 'disconnected',
			} );
			expect( FakeWebSocket.instances ).toHaveLength( 0 );
		} );

		it( 'parks at the socket cursor on close, reclaims at the polling cursor on reopen, and sends again what the dead socket carried', async () => {
			jest.useFakeTimers();
			try {
				setup();
				const session = fakeSession();
				const emitLocal = (
					session as unknown as {
						emitLocal: ( u: unknown ) => void;
					}
				 ).emitLocal;
				websocketManager.registerRoom( {
					room: 'postType/post:1',
					session,
					onStatusChange: jest.fn(),
				} );
				await Promise.resolve();
				await Promise.resolve();
				const ws = FakeWebSocket.instances[ 0 ];
				ws.open();
				ws.receive( {
					type: 'sync',
					rooms: [
						{
							room: 'postType/post:1',
							awareness: {},
							updates: [],
							lastRowId: 7,
						},
					],
				} );

				// An edit goes out on the socket. No answer comes back.
				emitLocal( { type: 'update', data: 'QQ==' } );
				expect(
					JSON.parse( ws.sent[ ws.sent.length - 1 ] ).rooms[ 0 ]
						.updates
				).toEqual( [ { type: 'update', data: 'QQ==' } ] );

				// The daemon drops: polling takes over at cursor 7, and
				// the session is told before polling gets the room, so
				// the edit is the session's to hand out again.
				ws.close();
				expect( session.connectionLost ).toHaveBeenCalledTimes( 1 );
				expect( mockPolling.registerRoom ).toHaveBeenCalledTimes( 1 );
				expect(
					mockPolling.registerRoom.mock.calls[ 0 ][ 0 ]
				).toMatchObject( { initialCursor: 7 } );
				expect( session.hasUpdatesToSend() ).toBe( true );
				// The polling manager makes itself the one that hears of
				// new work (the fake keeps the last listener): the socket
				// no longer does.
				const pollingBinding = jest.fn();
				session.onWorkWaiting( pollingBinding );
				emitLocal( { type: 'update', data: 'AA==' } );
				expect( pollingBinding ).toHaveBeenCalledTimes( 1 );

				// Reconnect succeeds: polling reached cursor 12 and sent
				// neither update. Both ride the first frame.
				mockPolling.releaseRoom.mockResolvedValueOnce( {
					cursor: 12,
				} as never );
				await jest.advanceTimersByTimeAsync( 1000 );
				await Promise.resolve();
				await Promise.resolve();
				const ws2 = FakeWebSocket.instances[ 1 ];
				expect( ws2 ).toBeDefined();
				ws2.open();
				// The reclaim awaits the polling manager's release.
				await jest.advanceTimersByTimeAsync( 0 );
				expect( mockPolling.releaseRoom ).toHaveBeenCalledWith(
					'postType/post:1'
				);
				const frame = JSON.parse( ws2.sent[ 0 ] );
				expect( frame.rooms[ 0 ] ).toMatchObject( {
					room: 'postType/post:1',
					afterRowId: 12,
					updates: [
						{ type: 'update', data: 'QQ==' },
						{ type: 'update', data: 'AA==' },
					],
				} );

				// Local updates go to the socket again.
				emitLocal( { type: 'update', data: 'Yg==' } );
				expect( pollingBinding ).toHaveBeenCalledTimes( 1 );
				expect(
					JSON.parse( ws2.sent[ 1 ] ).rooms[ 0 ].updates
				).toEqual( [ { type: 'update', data: 'Yg==' } ] );
			} finally {
				jest.useRealTimers();
			}
		} );

		it( 'hands a room back to polling when the socket dies while the reclaim is waiting', async () => {
			jest.useFakeTimers();
			try {
				setup();
				const session = fakeSession();
				websocketManager.registerRoom( {
					room: 'postType/post:1',
					session,
					onStatusChange: jest.fn(),
				} );
				await Promise.resolve();
				await Promise.resolve();
				const ws = FakeWebSocket.instances[ 0 ];
				ws.open();
				ws.close(); // Held at cursor 0.
				expect( mockPolling.registerRoom ).toHaveBeenCalledTimes( 1 );

				// Reconnect opens, but the release is slow and the socket
				// drops again before it resolves.
				let release!: ( v: unknown ) => void;
				mockPolling.releaseRoom.mockImplementationOnce(
					() =>
						new Promise( ( resolve ) => {
							release = resolve;
						} )
				);
				await jest.advanceTimersByTimeAsync( 1000 );
				const ws2 = FakeWebSocket.instances[ 1 ];
				ws2.open();
				await jest.advanceTimersByTimeAsync( 0 );
				ws2.close();
				release( { cursor: 6 } );
				await jest.advanceTimersByTimeAsync( 0 );

				// Not bound to the dead socket: back with polling, at the
				// cursor polling reached.
				expect( mockPolling.registerRoom ).toHaveBeenCalledTimes( 2 );
				expect(
					mockPolling.registerRoom.mock.calls[ 1 ][ 0 ]
				).toMatchObject( { initialCursor: 6 } );
				expect( ws2.sent ).toHaveLength( 0 );
			} finally {
				jest.useRealTimers();
			}
		} );

		it( 'parks the rooms after 5 s when a connection attempt hangs, and reclaims them if it opens later', async () => {
			jest.useFakeTimers();
			try {
				setup();
				const session = fakeSession();
				websocketManager.registerRoom( {
					room: 'postType/post:1',
					session,
					onStatusChange: jest.fn(),
				} );
				await Promise.resolve();
				await Promise.resolve();
				const ws = FakeWebSocket.instances[ 0 ];
				expect( ws ).toBeDefined();
				// The socket neither opens nor closes.
				await jest.advanceTimersByTimeAsync( 4999 );
				expect( mockPolling.registerRoom ).not.toHaveBeenCalled();
				await jest.advanceTimersByTimeAsync( 1 );
				expect( mockPolling.registerRoom ).toHaveBeenCalledTimes( 1 );
				expect(
					mockPolling.registerRoom.mock.calls[ 0 ][ 0 ]
				).toMatchObject( {
					room: 'postType/post:1',
					initialCursor: 0,
				} );

				// The attempt finally succeeds: the room comes back.
				mockPolling.releaseRoom.mockResolvedValueOnce( {
					cursor: 4,
				} as never );
				ws.open();
				await jest.advanceTimersByTimeAsync( 0 );
				expect( mockPolling.releaseRoom ).toHaveBeenCalledWith(
					'postType/post:1'
				);
				expect( JSON.parse( ws.sent[ 0 ] ).rooms[ 0 ] ).toMatchObject( {
					afterRowId: 4,
				} );
			} finally {
				jest.useRealTimers();
			}
		} );

		it( "hands a held room's teardown to the polling manager", async () => {
			setup();
			FakeWebSocket.failConstruction = true;
			const session = fakeSession();
			websocketManager.registerRoom( {
				room: 'postType/post:1',
				session,
				onStatusChange: jest.fn(),
			} );
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			websocketManager.unregisterRoom( 'postType/post:1' );
			expect( mockPolling.unregisterRoom ).toHaveBeenCalledWith(
				'postType/post:1'
			);
			expect( session.destroy ).not.toHaveBeenCalled();
		} );
	} );

	it( 'a changed room generation asks for the room again from cursor 0 and skips the frame rows', async () => {
		setup();
		const session = fakeSession() as EngineSessionCodec & {
			onRoomRestart: jest.Mock;
		};
		session.onRoomRestart = jest.fn( () => 'rebootstrap' );
		websocketManager.registerRoom( {
			room: 'postType/post:1',
			session,
			onStatusChange: jest.fn(),
		} );
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeWebSocket.instances[ 0 ];
		ws.open();

		const row = { type: 'update', data: 'AQ==' };
		ws.receive( {
			type: 'sync',
			rooms: [
				{
					room: 'postType/post:1',
					awareness: {},
					updates: [ row ],
					lastRowId: 7,
					roomResetId: 'g1',
				},
			],
		} );
		expect( session.receiveUpdates ).toHaveBeenCalledWith( [ row ] );

		const sentBefore = ws.sent.length;
		const genesis = { type: 'snapshot', data: 'Ag==' };
		ws.receive( {
			type: 'sync',
			rooms: [
				{
					room: 'postType/post:1',
					awareness: {},
					updates: [ genesis ],
					lastRowId: 12,
					roomResetId: 'g2',
				},
			],
		} );
		expect( session.onRoomRestart ).toHaveBeenCalledWith( [ genesis ] );
		expect( session.receiveUpdates ).not.toHaveBeenCalledWith( [
			genesis,
		] );
		expect( ws.sent.length ).toBe( sentBefore + 1 );
		const frame = JSON.parse( ws.sent[ ws.sent.length - 1 ] );
		expect( frame.rooms[ 0 ].afterRowId ).toBe( 0 );
		expect( frame.rooms[ 0 ].updates ).toEqual( [] );
	} );

	it( 'a session that missed a row gets the room again from cursor 0', async () => {
		setup();
		const session = fakeSession() as EngineSessionCodec & {
			onRoomRestart: jest.Mock;
			receiveHeadSeq: jest.Mock;
			takeRestartRequest: jest.Mock;
		};
		session.onRoomRestart = jest.fn( () => 'rebootstrap' );
		session.receiveHeadSeq = jest.fn();
		session.takeRestartRequest = jest.fn( () => true );
		websocketManager.registerRoom( {
			room: 'postType/post:1',
			session,
			onStatusChange: jest.fn(),
		} );
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeWebSocket.instances[ 0 ];
		ws.open();

		const sentBefore = ws.sent.length;
		ws.receive( {
			type: 'sync',
			rooms: [
				{
					room: 'postType/post:1',
					awareness: {},
					updates: [ { type: 'update', data: 'AQ==' } ],
					lastRowId: 7,
					roomResetId: 'g1',
					headSeq: 3,
				},
			],
		} );

		expect( session.receiveHeadSeq ).toHaveBeenCalledWith( 3 );
		expect( session.onRoomRestart ).toHaveBeenCalledTimes( 1 );
		expect( ws.sent.length ).toBe( sentBefore + 1 );
		const frame = JSON.parse( ws.sent[ ws.sent.length - 1 ] );
		expect( frame.rooms[ 0 ].afterRowId ).toBe( 0 );
	} );

	it( 'a session that declines to rejoin after a room restart is disconnected', async () => {
		setup();
		const session = fakeSession() as EngineSessionCodec & {
			onRoomRestart: jest.Mock;
		};
		session.onRoomRestart = jest.fn( () => 'disconnect' );
		const onStatusChange = jest.fn();
		websocketManager.registerRoom( {
			room: 'postType/post:1',
			session,
			onStatusChange,
		} );
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeWebSocket.instances[ 0 ];
		ws.open();
		const frame = ( generation: string ) => ( {
			type: 'sync',
			rooms: [
				{
					room: 'postType/post:1',
					awareness: {},
					updates: [],
					lastRowId: 1,
					roomResetId: generation,
				},
			],
		} );
		ws.receive( frame( 'g1' ) );
		ws.receive( frame( 'g2' ) );
		expect( onStatusChange ).toHaveBeenLastCalledWith( {
			status: 'disconnected',
			error: expect.objectContaining( {
				message: expect.stringContaining( 'restarted' ),
			} ),
		} );
		expect( session.destroy ).toHaveBeenCalled();
	} );
} );
