<?php
/**
 * Tests for the sync daemon's handling of a connection whose peer is gone.
 *
 * A write to such a peer fails and closes the stream right there, wherever
 * the write happened. The daemon's next pass handed that closed stream to
 * stream_select(), which throws a TypeError on it: the daemon exited and
 * every websocket user lost their connection. Found by the
 * websocket fuzzer, which crashed the daemon on every sweep.
 *
 * @package Gutenberg
 *
 * @group collaboration
 */
class Tests_Collaboration_WpWebSocketClosedStream extends WP_UnitTestCase {

	/**
	 * @var WP_WebSocket_Sync_Server
	 */
	private $server;

	/**
	 * Every socket the test opened, closed in tear_down().
	 *
	 * @var resource[]
	 */
	private $sockets = array();

	public function set_up() {
		parent::set_up();

		$this->server = new WP_WebSocket_Sync_Server(
			new WP_RTC_HTTP_Polling_Sync_Server( new WP_RTC_Table_Storage() )
		);

		// A real listener on a free port, so a loop pass has one to watch.
		$listener = stream_socket_server( 'tcp://127.0.0.1:0' );
		stream_set_blocking( $listener, false );
		$this->sockets[] = $listener;
		$this->set_property( 'listener', $listener );
	}

	public function tear_down() {
		foreach ( $this->sockets as $socket ) {
			if ( is_resource( $socket ) ) {
				fclose( $socket );
			}
		}

		parent::tear_down();
	}

	private function set_property( string $name, $value ): void {
		$property = new ReflectionProperty( WP_WebSocket_Sync_Server::class, $name );
		$property->setAccessible( true );
		$property->setValue( $this->server, $value );
	}

	private function clients(): array {
		$property = new ReflectionProperty( WP_WebSocket_Sync_Server::class, 'clients' );
		$property->setAccessible( true );
		return $property->getValue( $this->server );
	}

	/**
	 * Adds an open connection whose browser has already gone away: its end
	 * of the socket pair is closed, so the next write to it fails.
	 *
	 * @param array $advisory The client's advisory subscriptions.
	 * @return WP_WebSocket_Connection The connection.
	 */
	private function add_departed_client( array $advisory = array() ): WP_WebSocket_Connection {
		$pair = stream_socket_pair( STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP );
		fclose( $pair[1] );
		$this->sockets[] = $pair[0];

		$conn      = new WP_WebSocket_Connection( $pair[0] );
		$mark_open = new ReflectionMethod( WP_RTC_Connection::class, 'mark_open' );
		$mark_open->setAccessible( true );
		$mark_open->invoke( $conn );

		$clients                   = $this->clients();
		$clients[ (int) $pair[0] ] = array(
			'advisory'      => $advisory,
			'closing'       => false,
			'conn'          => $conn,
			'connected_at'  => microtime( true ),
			'cookie'        => '',
			'ip'            => '127.0.0.1',
			'last_seen'     => microtime( true ),
			'message_times' => array(),
			'rooms'         => array(),
			'user_id'       => 0,
		);
		$this->set_property( 'clients', $clients );

		return $conn;
	}

	private function poll_once(): void {
		$method = new ReflectionMethod( WP_WebSocket_Sync_Server::class, 'poll_once' );
		$method->setAccessible( true );
		$method->invoke( $this->server );
	}

	public function test_a_failed_write_drops_the_client_instead_of_ending_the_daemon() {
		$conn = $this->add_departed_client();

		// A send from anywhere in the daemon, e.g. a room broadcast.
		$conn->send_text( '{"type":"sync"}' );
		$this->assertTrue( $conn->is_closed(), 'The failed write closes the stream.' );

		$this->poll_once();

		$this->assertSame( array(), $this->clients() );
	}

	public function test_a_failed_write_while_dropping_a_client_drops_that_client_too() {
		$follow = static function ( int $client_id ): array {
			return array(
				'room' => array(
					'client_id'      => $client_id,
					'cursor'         => 0,
					'presence'       => null,
					'presence_token' => '',
				),
			);
		};

		// Both browsers followed the same room and are gone. The one added
		// FIRST is still marked open; the second one's failed write has
		// already closed it. Dropping the second sends the first the new
		// roster, that write fails too, and the first must go in the same
		// pass, or the next stream_select() meets its closed stream.
		$first  = $this->add_departed_client( $follow( 1 ) );
		$second = $this->add_departed_client( $follow( 2 ) );
		$second->send_text( '{"type":"sync"}' );
		$this->assertFalse( $first->is_closed() );
		$this->assertTrue( $second->is_closed() );

		$this->poll_once();

		$this->assertTrue( $first->is_closed(), 'The roster write to the first client failed.' );
		$this->assertSame( array(), $this->clients() );
	}
	public function test_a_slow_reader_cannot_accumulate_unbounded_output() {
		$pair          = stream_socket_pair( STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP );
		$this->sockets = array_merge( $this->sockets, $pair );
		$conn          = new WP_WebSocket_Connection( $pair[0] );
		$payload       = str_repeat( 'x', 1024 * 1024 );
		for ( $i = 0; $i < 16; ++$i ) {
			if ( $conn->is_closed() ) {
				break;
			}
			$conn->send_text( $payload );
		}
		$this->assertTrue( $conn->is_closed(), 'Close the socket when its output cannot drain.' );
		$this->assertFalse( $conn->has_pending_writes(), 'Release the buffered bytes.' );
	}
	public function test_health_probe_is_accepted_when_all_editing_slots_are_used() {
		add_filter( 'wp_rtc_websocket_max_connections', static fn() => 1 );
		add_filter( 'wp_rtc_websocket_max_connections_per_ip', static fn() => 1 );
		$this->add_departed_client(); // Still open on the server; occupies its one slot.
		$listener = new ReflectionProperty( $this->server, 'listener' );
		$listener->setAccessible( true );
		$address         = stream_socket_get_name( $listener->getValue( $this->server ), false );
		$probe           = stream_socket_client( 'tcp://' . $address );
		$this->sockets[] = $probe;
		stream_set_timeout( $probe, 1 );
		fwrite( $probe, "GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n" );
		$accept = new ReflectionMethod( $this->server, 'accept_connection' );
		$accept->setAccessible( true );
		$accept->invoke( $this->server );
		$clients = $this->clients();
		$this->assertCount( 2, $clients, 'A reserved socket admits the probe.' );
		$key  = array_key_last( $clients );
		$read = new ReflectionMethod( $this->server, 'handle_readable' );
		$read->setAccessible( true );
		$read->invoke( $this->server, $key );
		$this->assertStringContainsString( '200 OK', stream_get_contents( $probe ) );
		$this->assertCount( 1, $this->clients(), 'The probe releases its slot.' );
	}
}
