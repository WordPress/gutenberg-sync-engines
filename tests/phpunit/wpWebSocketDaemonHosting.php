<?php
/**
 * Tests for one daemon: retained edits, fresh permissions, bounded work,
 * host cache adapters, and independent readiness and liveness checks.
 *
 * @package gutenberg
 * @subpackage Collaboration
 *
 * @group collaboration
 */
class Tests_Collaboration_WpWebSocketDaemonHosting extends WP_UnitTestCase {

	protected static int $editor_id;
	protected static int $post_id;

	/**
	 * Recording connections by test name.
	 *
	 * @var array<string, WP_WebSocket_Connection>
	 */
	private $connections = array();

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
		wp_set_current_user( self::$editor_id );
	}

	/**
	 * Builds a daemon with a fresh storage object.
	 *
	 * @return WP_WebSocket_Sync_Server The daemon.
	 */
	private function daemon(): WP_WebSocket_Sync_Server {
		return new WP_WebSocket_Sync_Server( new WP_RTC_HTTP_Polling_Sync_Server( new WP_RTC_Table_Storage() ), '127.0.0.1', 0 );
	}

	/**
	 * Adds an authenticated socket to a daemon; every text frame the
	 * daemon sends it is recorded.
	 *
	 * @param WP_WebSocket_Sync_Server $server The daemon.
	 * @param string                   $name   A name for the socket.
	 * @param int                      $key    Client key.
	 */
	private function add_socket( WP_WebSocket_Sync_Server $server, string $name, int $key ): void {
		$conn = new class() extends WP_WebSocket_Connection {
			/**
			 * Captured text frames.
			 *
			 * @var string[]
			 */
			public $sent        = array();
			public bool $closed = false;

			// phpcs:ignore Generic.CodeAnalysis.UselessOverridingMethod.Found -- No network socket in this test.
			public function __construct() {
			}

			public function is_open(): bool {
				return ! $this->closed;
			}

			public function has_pending_writes(): bool {
				return false;
			}

			public function send_text( string $payload ): void {
				$this->sent[] = $payload;
			}

			public function send_ping( string $payload = '' ): void {
			}

			public function send_close( int $code = 1000, string $reason = '' ): void {
			}

			public function close(): void {
				$this->closed = true;
			}
		};

		$this->connections[ $name ] = $conn;
		$clients                    = new ReflectionProperty( WP_WebSocket_Sync_Server::class, 'clients' );
		$clients->setAccessible( true );
		$all         = $clients->getValue( $server );
		$all[ $key ] = array(
			'closing'       => false,
			'conn'          => $conn,
			'connected_at'  => microtime( true ),
			'cookie'        => wp_generate_auth_cookie( self::$editor_id, time() + 3600, 'logged_in' ),
			'ip'            => '127.0.0.1',
			'last_seen'     => microtime( true ),
			'message_times' => array(),
			'rooms'         => array(),
			'user_id'       => self::$editor_id,
		);
		$clients->setValue( $server, $all );
	}

	/**
	 * Sends one sync message from a socket.
	 *
	 * @param WP_WebSocket_Sync_Server $server    The daemon.
	 * @param int                      $key       Client key.
	 * @param int                      $client_id The tab's client id.
	 * @param string[]                 $rows      Row payloads to store.
	 */
	private function sync( WP_WebSocket_Sync_Server $server, int $key, int $client_id, array $rows = array() ): void {
		$updates = array();
		foreach ( $rows as $data ) {
			$updates[] = array(
				'data' => $data,
				'type' => 'update',
			);
		}

		$method = new ReflectionMethod( WP_WebSocket_Sync_Server::class, 'handle_message' );
		$method->setAccessible( true );
		$method->invoke(
			$server,
			$key,
			wp_json_encode(
				array(
					'type'  => 'sync',
					'rooms' => array(
						array(
							'room'            => 'postType/post:' . self::$post_id,
							'client_id'       => $client_id,
							'after'           => 0,
							'engine_protocol' => Test_Opaque_Relay_Engine::PROTOCOL_VERSION,
							'awareness'       => array( 'user' => 'test' ),
							'presence_token'  => 'hosting-test-' . $client_id,
							'updates'         => $updates,
						),
					),
				)
			)
		);
	}

	/**
	 * Runs one pass of a daemon's periodic work with the room scan due
	 * and the awareness sweep (which re-checks cookies these fake
	 * sockets do not have) not due.
	 *
	 * @param WP_WebSocket_Sync_Server $server The daemon.
	 */
	private function tick( WP_WebSocket_Sync_Server $server ): void {
		foreach ( array(
			'last_room_scan_at' => 0.0,
			'last_sweep_at'     => microtime( true ),
			'last_ping_at'      => microtime( true ),
		) as $name => $value ) {
			$property = new ReflectionProperty( WP_WebSocket_Sync_Server::class, $name );
			$property->setAccessible( true );
			$property->setValue( $server, $value );
		}
		$tick = new ReflectionMethod( WP_WebSocket_Sync_Server::class, 'tick' );
		$tick->setAccessible( true );
		$tick->invoke( $server );
	}

	/**
	 * The row payloads a socket received since the last call.
	 *
	 * @param string $name The socket's name.
	 * @return string[] Row payloads, in order.
	 */
	private function take_rows( string $name ): array {
		$rows = array();
		foreach ( $this->connections[ $name ]->sent as $raw ) {
			$frame = json_decode( $raw, true );
			foreach ( $frame['rooms'] ?? array() as $room ) {
				foreach ( $room['updates'] ?? array() as $update ) {
					$rows[] = $update['data'];
				}
			}
		}
		$this->connections[ $name ]->sent = array();
		return $rows;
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

	public function test_a_row_stored_by_an_http_request_reaches_the_socket() {
		$server = $this->daemon();
		$this->add_socket( $server, 'a', 1 );
		$this->sync( $server, 1, 11 );
		$this->take_rows( 'a' );
		$http = new WP_RTC_HTTP_Polling_Sync_Server( new WP_RTC_Table_Storage() );
		$http->process_room_request(
			array(
				'room'            => 'postType/post:' . self::$post_id,
				'client_id'       => 22,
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
		$this->tick( $server );
		$this->assertSame( array( 'from-http' ), $this->take_rows( 'a' ) );
	}

	public function test_shutdown_and_rejoin_keep_unsaved_rows() {
		$server = $this->daemon();
		$this->add_socket( $server, 'a', 1 );
		$this->sync( $server, 1, 11, array( 'unsaved' ) );
		$this->invoke( $server, 'disconnect', 1 );
		$this->add_socket( $server, 'b', 2 );
		$this->sync( $server, 2, 22 );
		$this->assertSame( array( 'unsaved' ), $this->take_rows( 'b' ) );
		add_action(
			'wp_rtc_daemon_starting',
			static function () use ( $server ) {
				$server->stop();
			}
		);
		$this->assertTrue( $server->run() );
		$this->assertTrue( $this->connections['b']->closed );
		$this->assertNotEmpty( ( new WP_RTC_Table_Storage() )->get_updates_after_cursor( 'postType/post:' . self::$post_id, 0 ) );
		$this->assertSame( 5.0, apply_filters( 'wp_rtc_room_lock_wait_seconds', 5.0, 'test' ), 'The daemon removes its lock-wait override.' );
	}

	public function test_cache_refresh_uses_the_host_adapter_and_fails_closed() {
		$server = $this->daemon();
		wp_cache_set( 'runtime-only', 'stale', 'wp_rtc_test' );
		$this->assertTrue( $this->invoke( $server, 'refresh_object_cache' ) );
		$this->assertFalse( wp_cache_get( 'runtime-only', 'wp_rtc_test' ) );
		add_filter( 'wp_rtc_daemon_refresh_runtime_cache', '__return_false' );
		$this->assertFalse( $this->invoke( $server, 'refresh_object_cache' ) );
	}

	public function test_revoking_the_current_users_role_closes_the_socket() {
		$server = $this->daemon();
		$this->add_socket( $server, 'a', 1 );
		wp_set_current_user( 0 );
		wp_set_current_user( self::$editor_id );
		$this->assertTrue( current_user_can( 'edit_posts' ) );
		( new WP_User( self::$editor_id ) )->set_role( 'subscriber' );
		$this->invoke( $server, 'refresh_object_cache' );
		$this->invoke( $server, 'revalidate_clients' );
		$this->assertTrue( $this->connections['a']->closed );
	}

	public function test_revoking_the_wordpress_session_closes_the_socket() {
		$server = $this->daemon();
		$this->add_socket( $server, 'a', 1 );
		$this->invoke( $server, 'revalidate_clients' );
		$this->assertFalse( $this->connections['a']->closed );
		WP_Session_Tokens::get_instance( self::$editor_id )->destroy_all();
		$this->invoke( $server, 'refresh_object_cache' );
		$this->invoke( $server, 'revalidate_clients' );
		$this->assertTrue( $this->connections['a']->closed );
	}

	public function test_room_permission_is_rechecked_for_subscribed_sockets() {
		$server = $this->daemon();
		$this->add_socket( $server, 'a', 1 );
		$this->sync( $server, 1, 11 );
		add_filter(
			'map_meta_cap',
			static function ( $caps, $cap ) {
				return 'edit_post' === $cap ? array( 'do_not_allow' ) : $caps;
			},
			10,
			2
		);
		$this->invoke( $server, 'revalidate_clients' );
		$this->assertTrue( $this->connections['a']->closed );
	}

	public function test_a_database_failure_closes_sockets_and_readiness_recovers() {
		$server = $this->daemon();
		$this->property( $server, 'running', true );
		$this->add_socket( $server, 'a', 1 );
		add_filter( 'wp_rtc_daemon_database_ready', '__return_false' );
		$this->tick( $server );
		$this->assertTrue( $this->connections['a']->closed );
		$this->assertFalse( $this->invoke( $server, 'is_ready' ) );
		remove_filter( 'wp_rtc_daemon_database_ready', '__return_false' );
		$this->invoke( $server, 'check_database' );
		$this->assertTrue( $this->invoke( $server, 'is_ready' ) );
		$this->property( $server, 'database_checked_at', microtime( true ) - 11 );
		$this->assertFalse( $this->invoke( $server, 'is_ready' ), 'A stale success is not readiness.' );
		$server->stop();
		$this->invoke( $server, 'check_database' );
		$this->assertFalse( $this->invoke( $server, 'is_ready' ), 'A stopped daemon is not ready.' );
	}

	public function test_the_daemon_does_not_wait_for_a_busy_room_lock() {
		$server = $this->daemon();
		$name   = WP_RTC_Room_Lock::name_for_room( 'postType/post:' . self::$post_id );
		$token  = WP_RTC_Room_Lock::acquire( $name );
		$this->assertIsString( $token );
		add_action(
			'wp_rtc_daemon_starting',
			function () use ( $server, $name ) {
				$started = microtime( true );
				$result  = WP_RTC_Room_Lock::acquire( $name, 5.0 );
				$this->assertWPError( $result );
				$this->assertSame( 'rest_sync_room_busy', $result->get_error_code() );
				$this->assertLessThan( 0.5, microtime( true ) - $started );
				$server->stop();
			}
		);
		try {
			$this->assertTrue( $server->run() );
		} finally {
			WP_RTC_Room_Lock::release( $name, $token );
		}
	}

	public function test_the_daemon_never_calls_the_flush_that_empties_a_shared_cache() {
		$source = file_get_contents( dirname( __DIR__, 2 ) . '/includes/transports/websocket/class-wp-websocket-sync-server.php' );
		$code   = implode(
			'',
			array_map(
				static function ( $token ) {
					return is_array( $token ) && in_array( $token[0], array( T_COMMENT, T_DOC_COMMENT ), true ) ? '' : ( is_array( $token ) ? $token[1] : $token );
				},
				token_get_all( $source )
			)
		);

		// Under WordPress's built-in cache the two calls do the same, so
		// only the source can show which one the daemon makes.
		$this->assertStringNotContainsString( 'wp_cache_flush(', $code );
	}

	public function test_the_daemon_stops_by_itself_at_its_maximum_lifetime() {
		$server  = $this->daemon();
		$running = new ReflectionProperty( WP_WebSocket_Sync_Server::class, 'running' );
		$running->setAccessible( true );
		$started = new ReflectionProperty( WP_WebSocket_Sync_Server::class, 'started_at' );
		$started->setAccessible( true );

		$running->setValue( $server, true );
		$started->setValue( $server, microtime( true ) - 100 );

		$this->tick( $server );
		$this->assertTrue( $running->getValue( $server ), 'No limit by default.' );

		$server->set_max_lifetime( 200 );
		$this->assertGreaterThanOrEqual( 180, $this->property( $server, 'max_lifetime' ) );
		$this->assertLessThanOrEqual( 200, $this->property( $server, 'max_lifetime' ) );
		$this->tick( $server );
		$this->assertTrue( $running->getValue( $server ), 'Still inside its lifetime.' );

		$server->set_max_lifetime( 60 );
		$this->tick( $server );
		$this->assertFalse( $running->getValue( $server ) );
	}

	/**
	 * @dataProvider data_health_paths
	 *
	 * @param string $path The request path.
	 * @param bool   $ready Whether storage is ready.
	 * @param int    $status Expected HTTP status.
	 */
	public function test_the_daemon_answers_the_alive_and_the_ready_check( string $path, bool $ready, int $status ) {
		$server = $this->daemon();
		$this->property( $server, 'running', true );
		$this->invoke( $server, 'check_database' );
		$this->property( $server, 'database_ready', $ready );
		$conn = new class() extends WP_WebSocket_Connection {
			public array $response = array();
			public string $path    = '';
			// phpcs:ignore Generic.CodeAnalysis.UselessOverridingMethod.Found -- No network socket in this test.
			public function __construct() {}
			public function parse_handshake_request() {
				return array(
					'headers' => array(),
					'method'  => 'GET',
					'path'    => $this->path,
					'query'   => array(),
				);
			}
			public function has_pending_writes(): bool {
				return false;
			}
			public function send_http_response( int $status_code, string $reason, string $body = '', string $content_type = 'text/plain' ): void {
				$this->response = array( $status_code, $body );
			}
			public function close(): void {
			}
		};

		$conn->path = $path;
		$clients    = new ReflectionProperty( $server, 'clients' );
		$clients->setAccessible( true );
		$clients->setValue(
			$server,
			array(
				1 => array(
					'closing' => false,
					'conn'    => $conn,
					'ip'      => '127.0.0.1',
					'request' => null,
					'rooms'   => array(),
					'user_id' => 0,
				),
			)
		);
		$handle = new ReflectionMethod( $server, 'handle_handshake' );
		$handle->setAccessible( true );
		$handle->invoke( $server, 1 );

		$this->assertSame( array( $status, 200 === $status ? 'OK' : 'Not ready' ), $conn->response );
	}

	public function data_health_paths(): array {
		return array(
			'alive'                     => array( '/health', true, 200 ),
			'ready'                     => array( '/ready', true, 200 ),
			'storage failed, alive'     => array( '/health', false, 200 ),
			'storage failed, not ready' => array( '/ready', false, 503 ),
		);
	}
}
