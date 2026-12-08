<?php
/**
 * WordPress cookie and Origin authentication for the PHP daemon.
 *
 * @package Gutenberg
 * @group collaboration
 */
class Tests_WebSocket_Authentication extends WP_UnitTestCase {
	private int $editor_id;
	private WP_WebSocket_Sync_Server $server;

	public function set_up() {
		parent::set_up();
		$this->editor_id = self::factory()->user->create( array( 'role' => 'editor' ) );
		$this->server    = new WP_WebSocket_Sync_Server( new WP_RTC_HTTP_Polling_Sync_Server( new WP_RTC_Table_Storage() ) );
		wp_set_current_user( $this->editor_id );
	}

	private function cookie( ?int $user_id = null ): string {
		return wp_generate_auth_cookie( $user_id ?? $this->editor_id, time() + 3600, 'logged_in' );
	}

	private function authenticate( string $cookie, array $headers = array() ) {
		$method = new ReflectionMethod( $this->server, 'authenticate_handshake' );
		$method->setAccessible( true );
		return $method->invoke(
			$this->server,
			array(
				'headers' => array_merge(
					array(
						'cookie' => '' !== $cookie ? LOGGED_IN_COOKIE . '=' . $cookie : '',
						'origin' => home_url(),
					),
					$headers
				),
			)
		);
	}

	public function test_accepts_a_wordpress_cookie_and_exact_origin_without_a_token() {
		$cookie   = $this->cookie();
		$expected = array(
			'cookie'  => $cookie,
			'user_id' => $this->editor_id,
		);
		$this->assertSame( $expected, $this->authenticate( $cookie ) );
		$this->assertSame( $expected, $this->authenticate( $cookie ), 'The session can open another socket without a token request.' );
	}

	public function test_requires_a_valid_cookie() {
		foreach ( array( '', 'invalid-cookie', $this->cookie() . 'tampered' ) as $cookie ) {
			$result = $this->authenticate( $cookie );
			$this->assertWPError( $result );
			$this->assertSame( 'websocket_invalid_cookie', $result->get_error_code() );
		}
	}

	public function test_origin_must_match_exactly_even_with_a_valid_cookie() {
		$origin = home_url();
		$cookie = $this->cookie();
		foreach ( array( null, '', 'null', '*', 'https://foreign.example', $origin . '.evil.example', $origin . ':1234', $origin . '/path', $origin . ' https://foreign.example' ) as $bad_origin ) {
			$result = $this->authenticate( $cookie, array( 'origin' => $bad_origin ) );
			$this->assertWPError( $result );
			$this->assertSame( 'websocket_bad_origin', $result->get_error_code() );
		}
		$other_scheme = str_starts_with( $origin, 'http:' ) ? str_replace( 'http:', 'https:', $origin ) : str_replace( 'https:', 'http:', $origin );
		$this->assertWPError( $this->authenticate( $cookie, array( 'origin' => $other_scheme ) ) );
	}

	public function test_refuses_a_revoked_wordpress_session() {
		$cookie = $this->cookie();
		WP_Session_Tokens::get_instance( $this->editor_id )->destroy_all();
		$result = $this->authenticate( $cookie );
		$this->assertSame( 'websocket_invalid_cookie', $result->get_error_code() );
	}

	public function test_refuses_an_expired_wordpress_session() {
		$cookie = wp_generate_auth_cookie( $this->editor_id, time() - 7200, 'logged_in' );
		$result = $this->authenticate( $cookie );
		$this->assertSame( 'websocket_invalid_cookie', $result->get_error_code() );
	}

	public function test_checks_the_cookie_users_edit_permission() {
		$subscriber = self::factory()->user->create( array( 'role' => 'subscriber' ) );
		$result     = $this->authenticate( $this->cookie( $subscriber ) );
		$this->assertSame( 'rest_cannot_edit', $result->get_error_code() );
		$this->assertIsArray( $this->authenticate( $this->cookie() ) );
		( new WP_User( $this->editor_id ) )->set_role( 'subscriber' );
		$result = $this->authenticate( $this->cookie() );
		$this->assertSame( 'rest_cannot_edit', $result->get_error_code() );
	}
}
