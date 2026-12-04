<?php
/**
 * Tests for the sync daemon's metrics: what it counts, and the port that
 * serves them.
 *
 * The tests talk to the daemon over real sockets and run its loop one
 * pass at a time, so a number is counted the way a scrape would see it.
 *
 * @package WPRealTimeCollaboration
 *
 * @group collaboration
 */
class Tests_Collaboration_WpWebSocketMetrics extends WP_UnitTestCase {

	protected static int $editor_id;
	protected static int $post_id;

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

	/**
	 * Registers the opaque-relay fixture engine, so a test can store
	 * plain rows a real engine would refuse.
	 *
	 * @param WP_RTC_Engine[] $engines Engines to register.
	 * @param WP_RTC_Storage  $storage Storage backend.
	 * @return WP_RTC_Engine[] Engines including the fixture.
	 */
	public static function register_fixture_engine( array $engines, WP_RTC_Storage $storage ): array {
		$engines[] = new Test_Opaque_Relay_Engine( $storage );
		return $engines;
	}

	public static function wpSetUpBeforeClass( WP_UnitTest_Factory $factory ) {
		self::$editor_id = $factory->user->create( array( 'role' => 'editor' ) );
		self::$post_id   = $factory->post->create( array( 'post_author' => self::$editor_id ) );
	}

	public static function wpTearDownAfterClass() {
		self::delete_user( self::$editor_id );
		wp_delete_post( self::$post_id, true );
	}

	public function set_up() {
		parent::set_up();
		add_filter( 'wp_rtc_engines', array( self::class, 'register_fixture_engine' ), 10, 2 );
		add_filter( 'wp_rtc_engine_for_room', static fn() => Test_Opaque_Relay_Engine::SLUG );
		// Every test socket comes from 127.0.0.1.
		add_filter( 'wp_rtc_websocket_max_connections_per_ip', static fn() => 100 );

		$this->server = $this->daemon();
	}

	public function tear_down() {
		foreach ( $this->sockets as $socket ) {
			if ( is_resource( $socket ) ) {
				fclose( $socket );
			}
		}

		parent::tear_down();
	}

	/**
	 * Builds a ready daemon that listens on two free ports, without its
	 * endless loop. Its periodic work is not due until a test says so.
	 *
	 * @return WP_WebSocket_Sync_Server The daemon.
	 */
	private function daemon(): WP_WebSocket_Sync_Server {
		$server = new WP_WebSocket_Sync_Server( new WP_RTC_HTTP_Polling_Sync_Server( new WP_RTC_Table_Storage() ), '127.0.0.1', 0 );

		foreach ( array( 'listener', 'metrics_listener' ) as $name ) {
			$listener = stream_socket_server( 'tcp://127.0.0.1:0' );
			stream_set_blocking( $listener, false );
			$this->sockets[] = $listener;
			$this->property( $server, $name, $listener );
		}

		$this->property( $server, 'running', true );
		foreach ( array( 'last_ping_at', 'last_sweep_at', 'last_room_scan_at' ) as $name ) {
			$this->property( $server, $name, microtime( true ) );
		}
		$this->invoke( $server, 'check_database' );

		return $server;
	}

	private function invoke( $target, string $method, ...$args ) {
		$reflection = new ReflectionMethod( $target, $method );
		$reflection->setAccessible( true );
		return $reflection->invoke( $target, ...$args );
	}

	private function property( $target, string $name, $value = null ) {
		$reflection = new ReflectionProperty( $target, $name );
		$reflection->setAccessible( true );
		if ( func_num_args() > 2 ) {
			$reflection->setValue( $target, $value );
		}
		return $reflection->getValue( $target );
	}

	/**
	 * Connects to one of the daemon's ports, sends a request, and lets
	 * the daemon accept the socket and read the request.
	 *
	 * @param string $listener `listener` or `metrics_listener`.
	 * @param string $request  The bytes to send.
	 * @return resource The test's end of the socket.
	 */
	private function connect( string $listener, string $request ) {
		$socket          = stream_socket_client( 'tcp://' . stream_socket_get_name( $this->property( $this->server, $listener ), false ) );
		$this->sockets[] = $socket;
		stream_set_timeout( $socket, 2 );
		fwrite( $socket, $request );

		$this->invoke( $this->server, 'poll_once' );
		$this->invoke( $this->server, 'poll_once' );

		return $socket;
	}

	/**
	 * An HTTP request head.
	 *
	 * @param string   $path    Request path.
	 * @param string[] $headers Header lines.
	 * @return string The request bytes.
	 */
	private function request( string $path, array $headers = array() ): string {
		return "GET {$path} HTTP/1.1\r\n" . implode( "\r\n", array_merge( array( 'Host: localhost' ), $headers ) ) . "\r\n\r\n";
	}

	/**
	 * The header lines of a WebSocket upgrade by the test's editor.
	 *
	 * @param array<string, string|null> $overrides Header values by name;
	 *                                              null leaves one out.
	 * @return string[] Header lines.
	 */
	private function upgrade_headers( array $overrides = array() ): array {
		$headers = array_merge(
			array(
				'Connection'            => 'Upgrade',
				'Cookie'                => LOGGED_IN_COOKIE . '=' . rawurlencode( wp_generate_auth_cookie( self::$editor_id, time() + 3600, 'logged_in' ) ),
				'Origin'                => home_url(),
				'Sec-WebSocket-Key'     => 'dGhlIHNhbXBsZSBub25jZQ==',
				'Sec-WebSocket-Version' => '13',
				'Upgrade'               => 'websocket',
			),
			$overrides
		);

		$lines = array();
		foreach ( $headers as $name => $value ) {
			if ( null !== $value ) {
				$lines[] = $name . ': ' . $value;
			}
		}
		return $lines;
	}

	/**
	 * Opens a WebSocket as the test's editor.
	 *
	 * @return resource The test's end of the socket.
	 */
	private function open_socket() {
		$socket = $this->connect( 'listener', $this->request( '/', $this->upgrade_headers() ) );
		$this->assertStringContainsString( '101 Switching Protocols', (string) fread( $socket, 8192 ) );
		return $socket;
	}

	/**
	 * Sends one WebSocket frame, masked as a browser's are, and lets the
	 * daemon handle it.
	 *
	 * @param resource $socket  The test's end of the socket.
	 * @param int      $opcode  Frame opcode.
	 * @param string   $payload Frame payload.
	 */
	private function send_frame( $socket, int $opcode, string $payload ): void {
		$mask   = "\x11\x22\x33\x44";
		$length = strlen( $payload );
		$masked = '';
		for ( $i = 0; $i < $length; $i++ ) {
			$masked .= $payload[ $i ] ^ $mask[ $i % 4 ];
		}

		fwrite(
			$socket,
			chr( 0x80 | $opcode )
				. ( $length < 126 ? chr( 0x80 | $length ) : chr( 0x80 | 126 ) . pack( 'n', $length ) )
				. $mask . $masked
		);
		$this->invoke( $this->server, 'poll_once' );
	}

	/**
	 * Sends one sync message for one room.
	 *
	 * @param resource $socket The test's end of the socket.
	 * @param string   $room   Room identifier.
	 * @param array    $fields Room request fields to change.
	 * @return string The JSON sent.
	 */
	private function sync( $socket, string $room, array $fields = array() ): string {
		$payload = wp_json_encode(
			array(
				'type'  => 'sync',
				'rooms' => array(
					array_merge(
						array(
							'room'            => $room,
							'client_id'       => 11,
							'after'           => 0,
							'engine_protocol' => Test_Opaque_Relay_Engine::PROTOCOL_VERSION,
							'awareness'       => array( 'user' => 'test' ),
							'updates'         => array(),
						),
						$fields
					),
				),
			)
		);
		$this->send_frame( $socket, WP_WebSocket_Connection::OPCODE_TEXT, $payload );
		return $payload;
	}

	/**
	 * The value of one sample in the daemon's metrics.
	 *
	 * @param string $sample The sample's name and labels, as rendered,
	 *                       without the `server` label that every sample
	 *                       starts with.
	 * @return float|null The value, or null when the sample is absent.
	 */
	private function sample( string $sample ): ?float {
		$brace  = strpos( $sample, '{' );
		$sample = false === $brace
			? $sample . '{server="wp-wss"}'
			: substr_replace( $sample, '{server="wp-wss",', $brace, 1 );

		foreach ( explode( "\n", $this->server->render_metrics() ) as $line ) {
			if ( 0 === strpos( $line, $sample . ' ' ) ) {
				return (float) substr( $line, strlen( $sample ) + 1 );
			}
		}
		return null;
	}

	public function test_the_metrics_port_answers_a_scrape_and_nothing_else() {
		$scrape = stream_get_contents( $this->connect( 'metrics_listener', $this->request( '/metrics' ) ) );

		$this->assertStringStartsWith( 'HTTP/1.1 200 OK', $scrape );
		$this->assertStringContainsString( 'Content-Type: text/plain; version=0.0.4; charset=utf-8', $scrape );
		$this->assertStringContainsString( "# TYPE wp_rtc_active_connections gauge\nwp_rtc_active_connections{server=\"wp-wss\"} 0\n", $scrape );

		$this->assertStringStartsWith(
			'HTTP/1.1 404',
			stream_get_contents( $this->connect( 'metrics_listener', $this->request( '/health' ) ) )
		);
		$this->assertStringStartsWith(
			'HTTP/1.1 404',
			stream_get_contents( $this->connect( 'metrics_listener', $this->request( '/', $this->upgrade_headers() ) ) ),
			'A socket on the metrics port never becomes a WebSocket.'
		);
		$this->assertStringStartsWith(
			'HTTP/1.1 400',
			stream_get_contents( $this->connect( 'listener', $this->request( '/metrics' ) ) ),
			'The port the proxy forwards does not serve metrics.'
		);

		$this->assertSame( 0.0, $this->sample( 'wp_rtc_connections_opened_total' ) );
		$this->assertStringNotContainsString( 'wp_rtc_connection_failures_total{', $this->server->render_metrics(), 'A scrape or a probe is not a failed connection.' );
		$this->assertStringNotContainsString( 'wp_rtc_connections_closed_total{', $this->server->render_metrics() );
	}

	public function test_a_host_sets_the_prefix_of_every_metric_name() {
		add_filter( 'wp_rtc_metrics_prefix', static fn() => 'wpvip_rtc' );
		$this->server = $this->daemon();

		$output = $this->server->render_metrics();

		foreach ( explode( "\n", trim( $output ) ) as $line ) {
			$this->assertMatchesRegularExpression( '/^(# (HELP|TYPE) )?wpvip_rtc_/', $line );
		}
		$this->assertStringContainsString( 'wpvip_rtc_db_queries_total{', $output );
	}

	public function test_every_sample_carries_the_server_label() {
		$room   = 'postType/post:' . self::$post_id;
		$socket = $this->open_socket();
		$this->sync( $socket, $room );
		$this->send_frame( $socket, WP_WebSocket_Connection::OPCODE_CLOSE, pack( 'n', 1000 ) );
		stream_get_contents( $this->connect( 'listener', $this->request( '/', $this->upgrade_headers( array( 'Cookie' => null ) ) ) ) );

		$output = $this->server->render_metrics();

		foreach ( explode( "\n", trim( $output ) ) as $line ) {
			if ( '#' !== $line[0] ) {
				$this->assertMatchesRegularExpression( '/^wp_rtc_[a-z_]+\{server="wp-wss"[,}]/', $line );
			}
		}

		// An unlabelled metric, a labelled one and a histogram.
		$this->assertStringContainsString( "wp_rtc_connections_opened_total{server=\"wp-wss\"} 1\n", $output );
		$this->assertStringContainsString( "wp_rtc_connection_failures_total{server=\"wp-wss\",reason=\"missing_cookie\"} 1\n", $output );
		$this->assertStringContainsString( "wp_rtc_connections_closed_total{server=\"wp-wss\",code=\"1000\"} 1\n", $output );
		$this->assertStringContainsString( "wp_rtc_peak_rooms_per_connection_bucket{server=\"wp-wss\",le=\"1\"} 1\n", $output );
		$this->assertStringContainsString( 'wp_rtc_message_duration_seconds_count{server="wp-wss",type="subscribe",room_kind="postType/post",is_collection="false"} 1' . "\n", $output );
	}

	public function test_a_connection_is_counted_from_its_opening_to_its_close() {
		$room   = 'postType/post:' . self::$post_id;
		$socket = $this->open_socket();

		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connections_opened_total' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_active_connections' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_active_collaborators' ) );
		$this->assertSame( 0.0, $this->sample( 'wp_rtc_active_room_connections' ) );

		$first  = $this->sync( $socket, $room );
		$second = $this->sync(
			$socket,
			$room,
			array(
				'updates' => array(
					array(
						'type' => 'update',
						'data' => 'a-row',
					),
				),
			)
		);
		$third  = $this->sync( $socket, $room );

		$this->assertSame( 3.0, $this->sample( 'wp_rtc_messages_total' ) );
		$this->assertSame( (float) strlen( $first . $second . $third ), $this->sample( 'wp_rtc_message_bytes_total' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_active_room_connections' ) );
		foreach ( array( 'subscribe', 'update', 'awareness' ) as $type ) {
			$this->assertSame(
				1.0,
				$this->sample( 'wp_rtc_message_duration_seconds_count{type="' . $type . '",room_kind="postType/post",is_collection="false"}' ),
				$type
			);
		}

		// A close frame with the code 1000.
		$this->send_frame( $socket, WP_WebSocket_Connection::OPCODE_CLOSE, pack( 'n', 1000 ) );

		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connections_closed_total{code="1000"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_room_connections_closed_total{reason="physical_connection_close"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connection_duration_seconds_count' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_peak_rooms_per_connection_bucket{le="1"}' ) );
		$this->assertSame( 0.0, $this->sample( 'wp_rtc_peak_rooms_per_connection_bucket{le="0"}' ) );
		$this->assertSame( 0.0, $this->sample( 'wp_rtc_active_connections' ) );
		$this->assertSame( 0.0, $this->sample( 'wp_rtc_active_room_connections' ) );
	}

	public function test_leaving_a_room_and_a_refused_room_are_counted_by_reason() {
		$socket  = $this->open_socket();
		$room    = 'postType/post:' . self::$post_id;
		$missing = 'postType/post:' . ( self::$post_id + 100000 );

		$this->sync( $socket, $room );
		$this->sync( $socket, $room, array( 'awareness' => null ) );
		$this->sync( $socket, $missing );
		$this->send_frame( $socket, WP_WebSocket_Connection::OPCODE_TEXT, 'not json' );

		$this->assertSame( 1.0, $this->sample( 'wp_rtc_room_connections_closed_total{reason="client_unsubscribe"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_room_connections_closed_total{reason="authorization_rejected"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_message_duration_seconds_count{type="unsubscribe",room_kind="postType/post",is_collection="false"}' ) );
		$this->assertSame(
			1.0,
			$this->sample( 'wp_rtc_message_duration_seconds_count{type="subscribe",room_kind="other",is_collection="false"}' ),
			'A refused room is not counted as a room of its kind.'
		);
		$this->assertSame( 4.0, $this->sample( 'wp_rtc_messages_total' ) );
		$this->assertSame( 0.0, $this->sample( 'wp_rtc_active_room_connections' ) );

		// The peer ends without a close frame.
		fclose( $socket );
		$this->invoke( $this->server, 'poll_once' );

		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connections_closed_total{code="1006"}' ) );
		$this->assertNull( $this->sample( 'wp_rtc_room_connections_closed_total{reason="physical_connection_close"}' ), 'The socket had left its only room.' );
	}

	public function test_a_close_code_outside_the_standard_ones_is_one_label() {
		foreach ( array( 4001, 4999, 0 ) as $code ) {
			$this->send_frame( $this->open_socket(), WP_WebSocket_Connection::OPCODE_CLOSE, pack( 'n', $code ) );
		}
		$this->send_frame( $this->open_socket(), WP_WebSocket_Connection::OPCODE_CLOSE, '' );

		$this->assertSame( 3.0, $this->sample( 'wp_rtc_connections_closed_total{code="other"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connections_closed_total{code="1005"}' ), 'A close frame without a code.' );
	}

	public function test_a_refused_handshake_is_counted_by_reason() {
		$refuse = function ( array $overrides ): string {
			return (string) stream_get_contents( $this->connect( 'listener', $this->request( '/', $this->upgrade_headers( $overrides ) ) ) );
		};

		$this->assertStringStartsWith( 'HTTP/1.1 403', $refuse( array( 'Cookie' => null ) ) );
		$this->assertStringStartsWith( 'HTTP/1.1 403', $refuse( array( 'Cookie' => 'other=1' ) ) );
		$this->assertStringStartsWith( 'HTTP/1.1 403', $refuse( array( 'Cookie' => LOGGED_IN_COOKIE . '=tampered' ) ) );
		$this->assertStringStartsWith( 'HTTP/1.1 403', $refuse( array( 'Origin' => 'https://foreign.example' ) ) );

		$subscriber = self::factory()->user->create( array( 'role' => 'subscriber' ) );
		$this->assertStringStartsWith(
			'HTTP/1.1 403',
			$refuse( array( 'Cookie' => LOGGED_IN_COOKIE . '=' . rawurlencode( wp_generate_auth_cookie( $subscriber, time() + 3600, 'logged_in' ) ) ) )
		);

		add_filter( 'wp_rtc_websocket_max_connections', '__return_zero' );
		$this->assertStringStartsWith( 'HTTP/1.1 503', $refuse( array() ) );
		remove_filter( 'wp_rtc_websocket_max_connections', '__return_zero' );

		$this->property( $this->server, 'database_ready', false );
		$this->assertStringStartsWith( 'HTTP/1.1 503', $refuse( array() ) );

		$this->assertSame( 2.0, $this->sample( 'wp_rtc_connection_failures_total{reason="missing_cookie"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connection_failures_total{reason="invalid_cookie"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connection_failures_total{reason="origin_not_allowed"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connection_failures_total{reason="cannot_edit"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connection_failures_total{reason="connection_limit_exceeded"}' ) );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connection_failures_total{reason="not_ready"}' ) );
		$this->assertSame( 0.0, $this->sample( 'wp_rtc_connections_opened_total' ) );
		$this->assertStringNotContainsString( 'wp_rtc_connections_closed_total{', $this->server->render_metrics(), 'A socket that never opened is not a closed connection.' );
	}

	public function test_a_socket_refused_before_its_request_is_read_is_not_a_failed_websocket() {
		add_filter( 'wp_rtc_websocket_max_connections', '__return_zero' );

		// Fill every place the daemon keeps for sockets that have not
		// finished their request.
		$reserve = ( new ReflectionClassConstant( WP_WebSocket_Sync_Server::class, 'HANDSHAKE_RESERVE' ) )->getValue();
		for ( $i = 0; $i < $reserve; $i++ ) {
			$this->connect( 'listener', 'GET ' );
		}
		$this->assertCount( $reserve, $this->property( $this->server, 'clients' ) );

		$probe           = stream_socket_client( 'tcp://' . stream_socket_get_name( $this->property( $this->server, 'listener' ), false ) );
		$this->sockets[] = $probe;
		stream_set_timeout( $probe, 2 );
		fwrite( $probe, $this->request( '/health' ) );
		$this->invoke( $this->server, 'poll_once' );

		$this->assertCount( $reserve, $this->property( $this->server, 'clients' ), 'The daemon closed the socket without reading it.' );
		$this->assertStringNotContainsString( 'wp_rtc_connection_failures_total{', $this->server->render_metrics(), 'The request can be a health check.' );
	}

	public function test_a_request_is_timed_when_a_later_one_in_its_message_closes_the_socket() {
		$room   = 'postType/post:' . self::$post_id;
		$socket = $this->open_socket();
		$this->sync( $socket, $room );

		$request = array(
			'room'            => $room,
			'client_id'       => 11,
			'after'           => 0,
			'engine_protocol' => Test_Opaque_Relay_Engine::PROTOCOL_VERSION,
			'awareness'       => array( 'user' => 'test' ),
			'updates'         => array(),
		);
		$this->send_frame(
			$socket,
			WP_WebSocket_Connection::OPCODE_TEXT,
			wp_json_encode(
				array(
					'type'  => 'sync',
					'rooms' => array( $request, array_merge( $request, array( 'client_id' => 22 ) ) ),
				)
			)
		);

		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connections_closed_total{code="1008"}' ), 'The second request changed the client id.' );
		$this->assertSame(
			1.0,
			$this->sample( 'wp_rtc_message_duration_seconds_count{type="awareness",room_kind="postType/post",is_collection="false"}' ),
			'The request before the one that closed the socket.'
		);
		$this->assertSame(
			1.0,
			$this->sample( 'wp_rtc_message_duration_seconds_count{type="awareness",room_kind="other",is_collection="false"}' ),
			'The request that closed the socket.'
		);
	}

	public function test_the_limit_for_one_address_has_its_own_reason() {
		$this->open_socket();
		add_filter( 'wp_rtc_websocket_max_connections_per_ip', static fn() => 1, 20 );

		$this->connect( 'listener', $this->request( '/', $this->upgrade_headers() ) );

		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connection_failures_total{reason="ip_limit_exceeded"}' ) );
	}

	public function test_a_socket_the_daemon_closes_is_counted_with_the_code_it_sent() {
		$this->open_socket();
		WP_Session_Tokens::get_instance( self::$editor_id )->destroy_all();
		$this->invoke( $this->server, 'revalidate_clients' );

		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connections_closed_total{code="1008"}' ), 'The session ended.' );

		$socket = $this->open_socket();
		$this->sync( $socket, 'postType/post:' . self::$post_id );
		add_filter( 'wp_rtc_daemon_database_ready', '__return_false' );
		$this->property( $this->server, 'database_checked_at', 0.0 );
		$this->invoke( $this->server, 'tick' );

		$this->assertSame( 1.0, $this->sample( 'wp_rtc_connections_closed_total{code="1013"}' ), 'The database went away.' );
		$this->assertSame( 1.0, $this->sample( 'wp_rtc_room_connections_closed_total{reason="physical_connection_close"}' ) );
		$this->assertSame( 0.0, $this->sample( 'wp_rtc_active_connections' ) );
	}

	public function test_work_time_is_split_by_task_and_adds_up_to_the_busy_time() {
		$room = 'postType/post:' . self::$post_id;
		$one  = $this->open_socket();
		$two  = $this->open_socket();
		$this->sync( $one, $room );
		$this->sync( $two, $room, array( 'client_id' => 22 ) );

		// A row stored by a web request, for the room scan to find.
		( new WP_RTC_HTTP_Polling_Sync_Server( new WP_RTC_Table_Storage() ) )->process_room_request(
			array(
				'room'            => $room,
				'client_id'       => 33,
				'after'           => 0,
				'engine_protocol' => Test_Opaque_Relay_Engine::PROTOCOL_VERSION,
				'updates'         => array(
					array(
						'type' => 'update',
						'data' => 'from-http',
					),
				),
			)
		);
		$this->property( $this->server, 'last_room_scan_at', 0.0 );
		$this->property( $this->server, 'last_sweep_at', 0.0 );
		$this->send_frame( $one, WP_WebSocket_Connection::OPCODE_CLOSE, pack( 'n', 1001 ) );

		$by_task = array();
		foreach ( array( 'handshake', 'message', 'broadcast', 'room_scan', 'sweep', 'disconnect', 'other' ) as $task ) {
			$by_task[ $task ] = $this->sample( 'wp_rtc_work_seconds_total{task="' . $task . '"}' );
			$this->assertGreaterThan( 0.0, $by_task[ $task ], $task );
		}

		$busy = $this->sample( 'wp_rtc_loop_busy_seconds_total' );
		$this->assertGreaterThan( 0.0, $busy );
		$this->assertEqualsWithDelta( $busy, array_sum( $by_task ), 0.000001 );

		// Two passes for each handshake, one for each frame.
		$this->assertSame( 7.0, $this->sample( 'wp_rtc_loop_tick_duration_seconds_count' ) );
		$this->assertEqualsWithDelta( $busy, $this->sample( 'wp_rtc_loop_tick_duration_seconds_sum' ), 0.000001 );
	}

	public function test_the_query_count_follows_the_database() {
		global $wpdb;

		$before = $this->sample( 'wp_rtc_db_queries_total' );
		$wpdb->query( 'SELECT 1' );
		$wpdb->query( 'SELECT 1' );

		$this->assertSame( $before + 2, $this->sample( 'wp_rtc_db_queries_total' ) );
		$this->assertSame( (float) $wpdb->num_queries, $this->sample( 'wp_rtc_db_queries_total' ) );
	}

	/**
	 * @dataProvider data_rooms
	 *
	 * @param string $room          Room identifier.
	 * @param string $room_kind     Expected `room_kind` label.
	 * @param string $is_collection Expected `is_collection` label.
	 */
	public function test_a_room_is_labelled_with_a_kind_from_a_fixed_list( string $room, string $room_kind, string $is_collection ) {
		$this->assertSame(
			array(
				'is_collection' => $is_collection,
				'room_kind'     => $room_kind,
			),
			WP_WebSocket_Sync_Server::room_metric_labels( $room )
		);
	}

	public function data_rooms(): array {
		return array(
			array( 'postType/post:42', 'postType/post', 'false' ),
			array( 'postType/post', 'postType/post', 'true' ),
			array( 'postType/wp_block', 'postType/other', 'true' ),
			array( 'postType/my-type:42', 'postType/other', 'false' ),
			array( 'taxonomy/category', 'taxonomy/category', 'true' ),
			array( 'taxonomy/post_tag:3', 'taxonomy/post_tag', 'false' ),
			array( 'taxonomy/genre:3', 'taxonomy/other', 'false' ),
			array( 'root/comment', 'root/comment', 'true' ),
			array( 'root/site:1', 'root/other', 'false' ),
			// A logged-in user chooses the text of a room name.
			array( 'x/random:1', 'other', 'false' ),
			array( 'x/random', 'other', 'false' ),
			array( 'postType/constructor:1', 'postType/other', 'false' ),
			array( 'post:1', 'other', 'false' ),
			array( 'postType/post/extra:1', 'other', 'false' ),
			array( '', 'other', 'false' ),
		);
	}
}
