<?php
/**
 * Route-level tests for the intent-log sync engine over the polling
 * transport.
 *
 * @package Gutenberg
 */

/**
 * @group collaboration
 */
class Tests_Collaboration_WpIntentLogEngine extends WP_Test_REST_TestCase {
	/**
	 * Editor user ID.
	 *
	 * @var int
	 */
	protected static $editor_id;

	/**
	 * Post ID used for room targets.
	 *
	 * @var int
	 */
	protected static $post_id;

	public static function wpSetUpBeforeClass( WP_UnitTest_Factory $factory ) {
		self::$editor_id = $factory->user->create( array( 'role' => 'editor' ) );
		self::$post_id   = $factory->post->create(
			array(
				'post_author'  => self::$editor_id,
				'post_content' => "<!-- wp:paragraph -->\n<p>Hello world</p>\n<!-- /wp:paragraph -->",
			)
		);
	}

	public static function wpTearDownAfterClass() {
		self::delete_user( self::$editor_id );
		wp_delete_post( self::$post_id, true );
	}

	public function set_up() {
		parent::set_up();
		wp_set_current_user( self::$editor_id );
		add_filter( 'wp_rtc_engine_for_room', static fn() => 'intent-log' );

		global $wp_rest_server;
		$wp_rest_server = new Spy_REST_Server();
		do_action( 'rest_api_init', $wp_rest_server );
	}

	public function tear_down() {
		remove_all_filters( 'wp_rtc_engine_for_room' );
		global $wp_rest_server;
		$wp_rest_server = null;
		parent::tear_down();
	}

	private function room(): string {
		return 'postType/post:' . self::$post_id;
	}

	/**
	 * Dispatches one room request and returns the room response.
	 *
	 * The server does not send a verdict that a row of the same answer
	 * tells. `verdicts` in the returned array has one verdict per
	 * update all the same, read the way a tab reads them. What the
	 * server sent is in `sent_verdicts`, when it sent any.
	 *
	 * @param array $updates   Typed updates to send.
	 * @param array $overrides Room payload overrides.
	 * @return array|WP_REST_Response Room response array, or the full
	 *                                response object on non-200.
	 */
	private function poll( array $updates = array(), array $overrides = array() ) {
		$room = array_merge(
			array(
				'afterRowId'      => 0,
				'engine_protocol' => WP_Intent_Log_Engine::PROTOCOL_VERSION,
				'awareness'       => array( 'user' => 'test' ),
				'client_id'       => 101,
				'room'            => $this->room(),
				'updates'         => $updates,
			),
			$overrides
		);
		// A null override leaves the field out of the request.
		$room    = array_filter(
			$room,
			static function ( $value ) {
				return null !== $value;
			}
		);
		$request = new WP_REST_Request( 'POST', '/wp-rtc/v1/updates' );
		$request->set_body_params( array( 'rooms' => array( $room ) ) );
		$response = rest_get_server()->dispatch( $request );

		if ( 200 !== $response->get_status() ) {
			return $response;
		}

		$room_response = $response->get_data()['rooms'][0];
		if ( array() === $updates ) {
			return $room_response;
		}

		if ( isset( $room_response['verdicts'] ) ) {
			$room_response['sent_verdicts'] = $room_response['verdicts'];
		}
		$room_response['verdicts'] = Intent_Log_Sent_Verdicts::read( $room['updates'], $room_response );

		return $room_response;
	}

	/**
	 * Builds one intent update row.
	 *
	 * @param array $intent Intent envelope fields.
	 * @return array Typed update.
	 */
	private static function intent_update( array $intent ): array {
		return array(
			'type' => WP_Intent_Log_Engine::UPDATE_TYPE_INTENT,
			'data' => wp_json_encode(
				array_merge(
					array(
						'authorTabId' => 'client-supplied-and-ignored',
						'txnId'       => null,
					),
					$intent
				)
			),
		);
	}

	/**
	 * The deterministic syncId of the seeded paragraph.
	 */
	private static function paragraph_id(): string {
		return WP_Intent_Log_Planner::genesis_sync_id( self::$post_id, 0, array( 0 ) );
	}

	/**
	 * The payload of a text edit that makes one change in the `content`
	 * field: at `$start`, remove `$removed` units and insert `$inserted`.
	 *
	 *     self::text_edit( $id, 4, 0, 'x' );
	 *     // ops: [ { retain: 4 }, { insert: 'x' } ]
	 *
	 * @param string $sync_id  Block id.
	 * @param int    $start    Position of the change.
	 * @param int    $removed  Units removed there.
	 * @param string $inserted Text inserted there.
	 * @return array Payload of an `edit_text` intent.
	 */
	private static function text_edit( string $sync_id, int $start, int $removed, string $inserted ): array {
		return array(
			'syncId' => $sync_id,
			'field'  => 'content',
			'ops'    => WP_Intent_Log_Text_Ops::change_ops( $start, $removed, $inserted ),
		);
	}

	public function test_first_poll_returns_genesis_snapshot_from_post_content() {
		$room_response = $this->poll();

		$this->assertSame( WP_Intent_Log_Engine::UPDATE_TYPE_SNAPSHOT, $room_response['updates'][0]['type'] );
		$snapshot = json_decode( $room_response['updates'][0]['data'], true );
		$block    = $snapshot['doc']['root'][0];
		$this->assertSame( 'core/paragraph', $block['blockType'] );
		$this->assertSame( self::paragraph_id(), $block['syncId'] );
		// Attribute-form content (wrapper stripped into the internal attr),
		// matching what the client bridge captures.
		$this->assertSame( 'Hello world', $block['fields']['content']['text'] );
		$this->assertSame(
			array(
				'open'  => '<p>',
				'close' => '</p>',
			),
			$block['attrs']['_wrapper']
		);
		$this->assertArrayNotHasKey( 'verdicts', $room_response );
	}

	public function test_a_send_is_answered_with_the_verdict_and_the_head_cursor() {
		// The server stores the intent and answers with its verdict and
		// the room's head cursor.
		$insert        = self::intent_update(
			array(
				'intentId' => 'i-1',
				'baseSeq'  => 0,
				'type'     => 'edit_text',
				'payload'  => self::text_edit( self::paragraph_id(), 0, 0, 'x' ),
			)
		);
		$room_response = $this->poll( array( $insert ) );

		$this->assertSame(
			array(
				array(
					'intentId' => 'i-1',
					'status'   => 'applied',
				),
			),
			$room_response['verdicts']
		);
		$this->assertGreaterThan( 0, $room_response['lastRowId'], 'The head this write produced.' );

		// The rows are there for any reader, the author included.
		$author = $this->poll();
		$this->assertSame(
			array( WP_Intent_Log_Engine::UPDATE_TYPE_SNAPSHOT, WP_Intent_Log_Engine::UPDATE_TYPE_INTENT ),
			array_column( $author['updates'], 'type' )
		);
		$this->assertSame( $room_response['lastRowId'], $author['lastRowId'], 'The send reported the head a later read reaches.' );
		$this->assertArrayNotHasKey( 'verdicts', $author );
	}

	public function test_applied_intent_returns_verdict_and_reaches_other_clients_transformed() {
		$insert        = self::intent_update(
			array(
				'intentId' => 'i-1',
				'baseSeq'  => 0,
				'type'     => 'edit_text',
				'payload'  => self::text_edit( self::paragraph_id(), 0, 0, 'x' ),
			)
		);
		$room_response = $this->poll( array( $insert ) );

		$this->assertSame(
			array(
				array(
					'intentId' => 'i-1',
					'status'   => 'applied',
				),
			),
			$room_response['verdicts']
		);

		// A second client (and the author) receive snapshot + the intent row
		// with the server-stamped actor.
		$other = $this->poll( array(), array( 'client_id' => 202 ) );
		$types = array_column( $other['updates'], 'type' );
		$this->assertSame(
			array( WP_Intent_Log_Engine::UPDATE_TYPE_SNAPSHOT, WP_Intent_Log_Engine::UPDATE_TYPE_INTENT ),
			$types
		);
		$stored = json_decode( $other['updates'][1]['data'], true );
		$this->assertSame( 'u' . self::$editor_id . 'c101', $stored['authorTabId'] );
	}

	public function test_accepted_row_the_transform_moved_keeps_the_authored_payload() {
		$target = self::paragraph_id();
		$typed  = function ( string $id, int $offset, string $text, int $base_seq ) use ( $target ): array {
			return self::intent_update(
				array(
					'intentId' => $id,
					'baseSeq'  => $base_seq,
					'type'     => 'edit_text',
					'payload'  => self::text_edit( $target, $offset, 0, $text ),
				)
			);
		};

		// A peer inserts at the start: log 0. The author, unaware, inserts
		// further along: accepted, moved past the peer's text.
		$this->poll( array( $typed( 'p-z', 0, 'Z', 0 ) ), array( 'client_id' => 202 ) );
		$moved = $this->poll( array( $typed( 'a-x', 2, 'x', 0 ) ) );
		$this->assertSame( 'applied', $moved['verdicts'][0]['status'] );
		// A keystroke authored after observing the peer is stored as sent.
		$this->poll( array( $typed( 'a-y', 4, 'y', 2 ) ) );

		$rows = array();
		foreach ( $this->poll( array(), array( 'client_id' => 303 ) )['updates'] as $update ) {
			if ( WP_Intent_Log_Engine::UPDATE_TYPE_INTENT === $update['type'] ) {
				$decoded                      = json_decode( $update['data'], true );
				$rows[ $decoded['intentId'] ] = $decoded;
			}
		}
		$this->assertSame(
			array(
				array( 'retain' => 3 ),
				array( 'insert' => 'x' ),
			),
			$rows['a-x']['payload']['ops']
		);
		$this->assertSame(
			array(
				array( 'retain' => 2 ),
				array( 'insert' => 'x' ),
			),
			$rows['a-x']['payloadAsSent']['ops']
		);
		$this->assertArrayNotHasKey( 'payloadAsSent', $rows['p-z'] );
		$this->assertArrayNotHasKey( 'payloadAsSent', $rows['a-y'] );
	}

	public function test_conflicting_intent_escalates_into_a_delivered_proposal() {
		$target = self::paragraph_id();
		$this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'a-1',
						'baseSeq'  => 0,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => $target,
							'key'         => 'align',
							'value'       => 'wide',
							'seenVersion' => 0,
						),
					)
				),
			)
		);
		// A second client writes the same register from the same baseSeq.
		$room_response = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'b-1',
						'baseSeq'  => 0,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => $target,
							'key'         => 'align',
							'value'       => 'full',
							'seenVersion' => 0,
						),
					)
				),
			),
			array( 'client_id' => 202 )
		);

		$this->assertSame( 'held', $room_response['verdicts'][0]['status'] );
		$this->assertSame( 'attr-conflict', $room_response['verdicts'][0]['reason'] );

		$catchup   = $this->poll( array(), array( 'client_id' => 303 ) );
		$proposals = array_values(
			array_filter(
				$catchup['updates'],
				static function ( $update ) {
					return WP_Intent_Log_Engine::UPDATE_TYPE_HELD === $update['type'];
				}
			)
		);
		$this->assertCount( 1, $proposals );
		$proposal = json_decode( $proposals[0]['data'], true );
		$this->assertSame( 'b-1', $proposal['intent']['intentId'] );
		$this->assertSame( 'u' . self::$editor_id . 'c202', $proposal['authorTabId'] );
	}

	/**
	 * Builds one text edit row of the seeded paragraph.
	 *
	 * @param string     $id        Edit id.
	 * @param int        $offset    Where the text goes.
	 * @param string     $text      Inserted text.
	 * @param int        $base_seq  The position the edit was made at.
	 * @param array|null $held_by_tab The tab's own set-aside mark, if any.
	 * @return array Typed update.
	 */
	private static function typed( string $id, int $offset, string $text, int $base_seq, ?array $held_by_tab = null ): array {
		$intent = array(
			'intentId' => $id,
			'baseSeq'  => $base_seq,
			'type'     => 'edit_text',
			'payload'  => self::text_edit( self::paragraph_id(), $offset, 0, $text ),
		);
		if ( null !== $held_by_tab ) {
			$intent['heldByTab'] = $held_by_tab;
		}
		return self::intent_update( $intent );
	}

	/**
	 * The review items stored in the room, as a new tab receives them.
	 *
	 * @return array[] Decoded `held` rows.
	 */
	private function review_items(): array {
		$items = array();
		foreach ( $this->poll( array(), array( 'client_id' => 303 ) )['updates'] as $update ) {
			if ( WP_Intent_Log_Engine::UPDATE_TYPE_HELD === $update['type'] ) {
				$items[] = json_decode( $update['data'], true );
			}
		}
		return $items;
	}

	/**
	 * A typist types on while a peer's edit of the same paragraph is on
	 * its way. The typist's letters were made on the typist's own earlier
	 * letters and without the peer's text. Each letter is placed around the
	 * peer's text, and none goes to review.
	 */
	public function test_letters_typed_before_a_peers_edit_arrived_are_placed_and_none_goes_to_review() {
		// The typist writes "ki" at the start: log 0 and 1.
		$this->poll( array( self::typed( 't-k', 0, 'k', 0 ) ) );
		$this->poll( array( self::typed( 't-i', 1, 'i', 1 ) ) );
		// A peer inserts at the start too, unaware: log 2. The typist's
		// letters were accepted first, so the peer's text goes after them.
		$this->poll( array( self::typed( 'p-z', 0, 'Z', 0 ) ), array( 'client_id' => 202 ) );

		// The typist has not seen the peer. "l" was typed after "ki", and
		// "o" after "l": one request, both made at position 2.
		$answer = $this->poll( array( self::typed( 't-l', 2, 'l', 2 ), self::typed( 't-o', 3, 'o', 2 ) ) );
		$this->assertSame( array( 'applied', 'applied' ), array_column( $answer['verdicts'], 'status' ) );
		$this->assertSame( array(), $this->review_items() );

		// Two inserts at one place keep the order the server took them in.
		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->assertStringContainsString( '<p>kiZloHello world</p>', (string) $engine->materialize( $this->room() ) );
	}

	/**
	 * A tab sends one group of edits, waits for the answer, and only then
	 * sends the next. An edit that names a position with a row of its own
	 * sender after it was sent too early: its positions would count that
	 * row twice. It is refused as `stale-base`, with no stored marker, and
	 * the tab works the edit out again from what its editor shows.
	 */
	public function test_an_edit_sent_before_the_answer_to_the_senders_earlier_edit_is_refused_as_stale_base() {
		$this->poll( array( self::typed( 'h-a', 0, 'a', 0 ) ) );

		// Made at position 0 again, with the sender's own row after it.
		$early   = self::typed( 'h-b', 1, 'b', 0 );
		$refusal = array(
			'intentId' => 'h-b',
			'status'   => 'discarded',
			'reason'   => 'stale-base',
		);
		$first   = $this->poll( array( $early ) );
		$this->assertSame( array( $refusal ), $first['verdicts'] );

		// Sent again, it is refused again, and nothing was stored for it.
		$second = $this->poll( array( $early ) );
		$this->assertSame( array( $refusal ), $second['verdicts'] );
		$this->assertSame( $first['total_updates'], $second['total_updates'] );
		foreach ( $second['updates'] as $update ) {
			$this->assertStringNotContainsString( 'h-b', $update['data'] );
		}

		// Another tab may still name that position: the row after it is
		// not its own.
		$peer = $this->poll( array( self::typed( 'p-c', 0, 'c', 0 ) ), array( 'client_id' => 202 ) );
		$this->assertSame( 'applied', $peer['verdicts'][0]['status'] );

		// Made after the answer, the sender's next edit is taken.
		$next = $this->poll( array( self::typed( 'h-d', 1, 'd', 2 ) ) );
		$this->assertSame( 'applied', $next['verdicts'][0]['status'] );
	}

	/**
	 * A tab had typed inside a word and had not sent it when a peer's
	 * deletion of that word arrived. The server will never see that clash,
	 * because the edit is sent with a position after the deletion. So the
	 * tab marks the edit, and the letters typed on top of it while the
	 * editor still showed it. The server stores them as review items and
	 * does not combine them. It keeps no memory of them for later requests.
	 */
	public function test_edits_the_tab_marked_itself_are_stored_for_review_and_not_combined() {
		// The typist's first letter: log 0. "AHello world".
		$this->poll( array( self::typed( 't-a', 0, 'A', 0 ) ) );
		// A peer deletes "ello" (1 to 5 before the typist's letter): log 1.
		$deleted = self::intent_update(
			array(
				'intentId' => 'p-del',
				'baseSeq'  => 1,
				'type'     => 'edit_text',
				'payload'  => self::text_edit( self::paragraph_id(), 2, 4, '' ),
			)
		);
		$this->poll( array( $deleted ), array( 'client_id' => 202 ) );

		$answer = $this->poll(
			array(
				// Typed inside "ello" before the deletion arrived.
				self::typed(
					't-x',
					4,
					'X',
					1,
					array(
						'reason'   => 'position-in-deleted-range',
						'clashSeq' => 1,
					)
				),
				// Typed on top of it while the editor still showed it.
				self::typed(
					't-y',
					5,
					'Y',
					1,
					array(
						'reason'   => 'dependent-on-held',
						'clashSeq' => 1,
					)
				),
				// Typed after the editor showed the text without them.
				self::typed( 't-b', 0, 'B', 2 ),
			)
		);
		$this->assertSame(
			array(
				array(
					'intentId' => 't-x',
					'status'   => 'held',
					'reason'   => 'position-in-deleted-range',
				),
				array(
					'intentId' => 't-y',
					'status'   => 'held',
					'reason'   => 'dependent-on-held',
				),
				array(
					'intentId' => 't-b',
					'status'   => 'applied',
				),
			),
			$answer['verdicts']
		);

		// Each review item holds the edit as its author sent it, the reason
		// and the row the tab named.
		$items = $this->review_items();
		$this->assertSame( array( 't-x', 't-y' ), array_column( array_column( $items, 'intent' ), 'intentId' ) );
		$this->assertSame( array( 'position-in-deleted-range', 'dependent-on-held' ), array_column( $items, 'reason' ) );
		$this->assertSame( array( 1, 1 ), array_column( $items, 'clashSeq' ) );
		$this->assertSame(
			array(
				array( 'retain' => 4 ),
				array( 'insert' => 'X' ),
			),
			$items[0]['intent']['payload']['ops']
		);

		// Neither marked letter is in the document.
		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->assertStringContainsString( '<p>BAH world</p>', (string) $engine->materialize( $this->room() ) );

		// The next request starts clean: nothing of the set-aside letters
		// is remembered against the typist.
		$next = $this->poll( array( self::typed( 't-c', 1, 'C', 3 ) ) );
		$this->assertSame( 'applied', $next['verdicts'][0]['status'] );
	}

	/**
	 * A tab can only use the mark to keep its own edit out of the document.
	 * A mark that names the tab's own row, or a row that is not there, is
	 * refused. So is a mark of the wrong shape. The refusal is stored, so
	 * the same edit sent again gets the same answer.
	 */
	public function test_a_set_aside_mark_that_cannot_be_taken_is_refused_and_the_refusal_is_stored() {
		// The typist: log 0. A peer: log 1.
		$this->poll( array( self::typed( 't-a', 0, 'A', 0 ) ) );
		$this->poll( array( self::typed( 'p-z', 0, 'Z', 1 ) ), array( 'client_id' => 202 ) );

		$marked  = static function ( string $id, $mark ): array {
			return self::intent_update(
				array(
					'intentId'  => $id,
					'baseSeq'   => 0,
					'type'      => 'edit_text',
					'payload'   => self::text_edit( self::paragraph_id(), 1, 0, 'C' ),
					'heldByTab' => $mark,
				)
			);
		};
		$updates = array(
			// The tab's own row.
			$marked(
				'm-own',
				array(
					'reason'   => 'position-in-deleted-range',
					'clashSeq' => 0,
				)
			),
			// A row that is not there.
			$marked(
				'm-missing',
				array(
					'reason'   => 'position-in-deleted-range',
					'clashSeq' => 99,
				)
			),
			// A reason that is not one.
			$marked(
				'm-reason',
				array(
					'reason'   => 'because',
					'clashSeq' => 1,
				)
			),
			// A reason the planner never gives.
			$marked(
				'm-approval',
				array(
					'reason'   => WP_Intent_Log_Engine::HOLD_REQUIRES_APPROVAL,
					'clashSeq' => 1,
				)
			),
			// An extra member.
			$marked(
				'm-extra',
				array(
					'reason'   => 'position-in-deleted-range',
					'clashSeq' => 1,
					'extra'    => true,
				)
			),
			// A position that is not a whole number, zero or more.
			$marked(
				'm-negative',
				array(
					'reason'   => 'position-in-deleted-range',
					'clashSeq' => -1,
				)
			),
			// Not a mark at all.
			$marked( 'm-true', true ),
			$marked( 'm-null', null ),
		);
		$ids = array( 'm-own', 'm-missing', 'm-reason', 'm-approval', 'm-extra', 'm-negative', 'm-true', 'm-null' );

		$first = $this->poll( $updates );
		$this->assertSame( $ids, array_column( $first['verdicts'], 'intentId' ) );
		$this->assertSame( array_fill( 0, count( $ids ), 'discarded' ), array_column( $first['verdicts'], 'status' ) );
		$this->assertSame( array_fill( 0, count( $ids ), 'invalid-payload' ), array_column( $first['verdicts'], 'reason' ) );
		$this->assertSame( array(), $this->review_items() );

		// Each refusal is stored as a marker.
		$discarded = array();
		foreach ( $this->poll( array(), array( 'client_id' => 303 ) )['updates'] as $update ) {
			if ( WP_Intent_Log_Engine::UPDATE_TYPE_DISCARDED === $update['type'] ) {
				$discarded[] = json_decode( $update['data'], true )['intentId'];
			}
		}
		$this->assertEqualSets( $ids, $discarded );

		// Sent again, each gets the same answer and nothing more is stored.
		$second = $this->poll( $updates );
		$this->assertSame( $first['verdicts'], $second['verdicts'] );
		$this->assertSame( $first['total_updates'], $second['total_updates'] );

		// A mark that names the peer's row is taken.
		$taken = $this->poll(
			array(
				$marked(
					'm-good',
					array(
						'reason'   => 'position-in-deleted-range',
						'clashSeq' => 1,
					)
				),
			)
		);
		$this->assertSame( 'held', $taken['verdicts'][0]['status'] );
		$this->assertSame( 'position-in-deleted-range', $taken['verdicts'][0]['reason'] );
	}

	/**
	 * The sender receives the rows after its position with the answer,
	 * its own among them. A verdict that a row stored by the same request
	 * tells is not sent a second time. One that no such row tells is
	 * sent: an edit that is sent again (its row is from an earlier
	 * request), and an edit that is refused without a row.
	 */
	public function test_a_verdict_is_sent_only_when_no_row_of_the_same_request_tells_it() {
		$edit  = self::typed( 'once-1', 0, 'a', 0 );
		$first = $this->poll( array( $edit ) );

		$this->assertArrayNotHasKey( 'sent_verdicts', $first, 'The stored edit is the answer.' );
		$stored = array();
		foreach ( $first['updates'] as $row ) {
			if ( WP_Intent_Log_Engine::UPDATE_TYPE_INTENT === $row['type'] ) {
				$stored[] = json_decode( $row['data'], true )['intentId'];
			}
		}
		$this->assertSame( array( 'once-1' ), $stored );

		// Sent again, as after a lost connection. Nothing new is stored,
		// so the verdict is sent.
		$again = $this->poll( array( $edit ), array( 'afterRowId' => $first['lastRowId'] ) );
		$this->assertSame(
			array(
				array(
					'intentId' => 'once-1',
					'status'   => 'applied',
				),
			),
			$again['sent_verdicts']
		);
		$this->assertSame( array(), $again['updates'] );

		// Refused without a row, in one request with an edit that is stored.
		$mixed = $this->poll(
			array( self::typed( 'once-2', 1, 'b', 1 ), self::typed( 'once-3', 2, 'c', 0 ) ),
			array( 'afterRowId' => $first['lastRowId'] )
		);
		$this->assertSame(
			array(
				array(
					'intentId' => 'once-3',
					'status'   => 'discarded',
					'reason'   => 'stale-base',
				),
			),
			$mixed['sent_verdicts']
		);
		$this->assertSame( array( 'applied', 'discarded' ), array_column( $mixed['verdicts'], 'status' ) );
	}

	public function test_redelivered_intent_settles_identically_without_growing_the_log() {
		$delete = self::intent_update(
			array(
				'intentId' => 'd-1',
				'baseSeq'  => 0,
				'type'     => 'edit_text',
				'payload'  => self::text_edit( self::paragraph_id(), 0, 3, '' ),
			)
		);
		$first  = $this->poll( array( $delete ) );
		$this->assertSame( 'applied', $first['verdicts'][0]['status'] );
		$total = $first['total_updates'];

		$second = $this->poll( array( $delete ) );
		$this->assertSame( $first['verdicts'], $second['verdicts'] );
		$this->assertSame( $total, $second['total_updates'] );
	}

	public function test_voided_verdict_is_persistent_across_redelivery() {
		$target = self::paragraph_id();
		$this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'r-1',
						'baseSeq'  => 0,
						'type'     => 'remove_block',
						'payload'  => array( 'syncId' => $target ),
					)
				),
			)
		);
		// Another client's concurrent remove of the same block discards clean.
		$void  = self::intent_update(
			array(
				'intentId' => 'r-2',
				'baseSeq'  => 0,
				'type'     => 'remove_block',
				'payload'  => array( 'syncId' => $target ),
			)
		);
		$first = $this->poll( array( $void ), array( 'client_id' => 202 ) );
		$this->assertSame( 'discarded', $first['verdicts'][0]['status'] );
		$this->assertSame( 'already-removed', $first['verdicts'][0]['reason'] );

		$second = $this->poll( array( $void ), array( 'client_id' => 202 ) );
		$this->assertSame( $first['verdicts'], $second['verdicts'] );
	}

	public function test_old_protocol_is_refused_before_reading_rows() {
		$this->assertErrorResponse( 'rest_sync_engine_mismatch', $this->poll( array(), array( 'engine_protocol' => WP_Intent_Log_Engine::PROTOCOL_VERSION - 1 ) ), 409 );
		$this->assertIsArray( $this->poll( array(), array( 'engine_protocol' => WP_Intent_Log_Engine::PROTOCOL_VERSION ) ) );
	}

	public function test_request_with_no_protocol_version_is_refused() {
		// A tab that names no version cannot be told apart from an old one.
		$refused = $this->poll( array(), array( 'engine_protocol' => null ) );

		$this->assertErrorResponse( 'rest_sync_engine_mismatch', $refused, 409 );
		$this->assertSame( WP_Intent_Log_Engine::PROTOCOL_VERSION, $refused->get_data()['data']['engine_protocol'] );
	}

	/**
	 * The steps that turn one format on over a range of a text.
	 *
	 *     self::format_steps( 1, 4, 'bold' );
	 *     // [ { retain: 1 }, { retain: 3, attributes: { bold: true } } ]
	 *
	 * @param int       $start  Range start.
	 * @param int       $end    Range end (exclusive).
	 * @param string    $format Format id.
	 * @param bool|null $value  True turns the format on, null turns it off.
	 * @return array Steps of an `edit_text` intent.
	 */
	private static function format_steps( int $start, int $end, string $format, $value = true ): array {
		$ops = array();
		if ( $start > 0 ) {
			$ops[] = array( 'retain' => $start );
		}
		$ops[] = array(
			'retain'     => $end - $start,
			'attributes' => array( $format => $value ),
		);
		return $ops;
	}

	/**
	 * A format change a tab sends in parts, one per block.
	 *
	 * @param string  $id       Edit id.
	 * @param int     $base_seq The position the edit holds at.
	 * @param array[] $parts    The parts: each an edit_text payload.
	 * @return array Typed update.
	 */
	private static function format_in_parts( string $id, int $base_seq, array $parts ): array {
		return self::intent_update(
			array(
				'intentId'     => $id,
				'baseSeq'      => $base_seq,
				'type'         => 'edit_text',
				'payload'      => array(
					'syncId' => self::paragraph_id(),
					'field'  => 'content',
					'ops'    => self::format_steps( 1, 4, 'bold' ),
				),
				'payloadParts' => $parts,
			)
		);
	}

	public function test_an_edit_a_tab_sends_in_parts_is_applied_to_each_block() {
		// Someone splits the paragraph after its second letter.
		$split = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'peer-split',
						'baseSeq'  => 0,
						'type'     => 'split_block',
						'payload'  => array(
							'syncId'    => self::paragraph_id(),
							'field'     => 'content',
							'offset'    => 2,
							'newSyncId' => 'peer-tail',
						),
					)
				),
			),
			array( 'client_id' => 202 )
		);
		$this->assertSame( 'applied', $split['verdicts'][0]['status'] );

		/*
		 * A tab had made letters 1 to 4 bold and had not sent that yet
		 * when the split arrived. It adjusted its edit around the split:
		 * one part for each block. It sends the edit that way.
		 */
		$result = $this->poll(
			array(
				self::format_in_parts(
					'bold-in-parts',
					1,
					array(
						array(
							'syncId' => self::paragraph_id(),
							'field'  => 'content',
							'ops'    => self::format_steps( 1, 2, 'bold' ),
						),
						array(
							'syncId' => 'peer-tail',
							'field'  => 'content',
							'ops'    => self::format_steps( 0, 2, 'bold' ),
						),
					)
				),
			)
		);
		$this->assertSame( 'applied', $result['verdicts'][0]['status'] );

		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$doc    = $engine->document_at( $this->room(), 2 );
		$spans  = array();
		foreach ( $doc['root'] as $block ) {
			$spans[ $block['syncId'] ] = $block['fields']['content']['formats'];
		}
		$this->assertSame(
			array(
				array(
					'start'  => 1,
					'end'    => 2,
					'format' => 'bold',
				),
			),
			$spans[ self::paragraph_id() ]
		);
		$this->assertSame(
			array(
				array(
					'start'  => 0,
					'end'    => 2,
					'format' => 'bold',
				),
			),
			$spans['peer-tail']
		);
	}

	public function test_parts_a_tab_sends_are_refused_when_they_cannot_be_used() {
		$part = array(
			'syncId' => self::paragraph_id(),
			'field'  => 'content',
			'ops'    => self::format_steps( 0, 1, 'bold' ),
		);

		$result = $this->poll(
			array(
				// No parts at all.
				self::format_in_parts( 'no-parts', 0, array() ),
				// One part is not an edit in parts.
				self::format_in_parts( 'one-part', 0, array( $part ) ),
				// A part that is not a payload of the edit's type.
				self::format_in_parts( 'bad-part', 0, array( $part, array( 'syncId' => 'x' ) ) ),
			)
		);

		foreach ( $result['verdicts'] as $verdict ) {
			$this->assertSame( 'discarded', $verdict['status'] );
			$this->assertSame( 'invalid-payload', $verdict['reason'] );
		}
		$this->assertCount( 3, $result['verdicts'] );
	}

	/**
	 * The check for markup that needs approval reads every part of an
	 * edit, not only the payload the edit names.
	 */
	public function test_a_part_with_protected_markup_holds_the_edit_for_approval() {
		$this->revoke_unfiltered_html();
		$split = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'peer-split',
						'baseSeq'  => 0,
						'type'     => 'split_block',
						'payload'  => array(
							'syncId'    => self::paragraph_id(),
							'field'     => 'content',
							'offset'    => 2,
							'newSyncId' => 'peer-tail',
						),
					)
				),
			),
			array( 'client_id' => 202 )
		);
		$this->assertSame( 'applied', $split['verdicts'][0]['status'] );

		$result = $this->poll(
			array(
				self::format_in_parts(
					'script-in-a-part',
					1,
					array(
						array(
							'syncId' => self::paragraph_id(),
							'field'  => 'content',
							'ops'    => self::format_steps( 1, 2, 'bold' ),
						),
						array(
							'syncId' => 'peer-tail',
							'field'  => 'content',
							'ops'    => self::format_steps( 0, 2, 'obj|{"html":"<script>x</script>"}' ),
						),
					)
				),
			)
		);
		$this->assertSame(
			array(
				'intentId' => 'script-in-a-part',
				'status'   => 'held',
				'reason'   => WP_Intent_Log_Engine::HOLD_REQUIRES_APPROVAL,
			),
			$result['verdicts'][0]
		);
	}

	public function test_malformed_intent_and_server_emitted_types_are_rejected() {
		$bad_type = $this->poll(
			array(
				array(
					'type' => WP_Intent_Log_Engine::UPDATE_TYPE_SNAPSHOT,
					'data' => wp_json_encode( array( 'doc' => array( 'root' => array() ) ) ),
				),
			)
		);
		// A row of a type only the server writes is refused by itself, by
		// its place in the request. The request is still answered.
		$this->assertSame(
			array(
				array(
					'row'    => 0,
					'status' => 'discarded',
					'reason' => 'invalid-type',
				),
			),
			$bad_type['verdicts']
		);

		// A malformed envelope discards PER-INTENT (a request-level 400 would
		// let one bad row starve every valid edit in the batch and wedge
		// the author's outbox in a permanent retry loop).
		$malformed = $this->poll(
			array(
				array(
					'type' => WP_Intent_Log_Engine::UPDATE_TYPE_INTENT,
					'data' => wp_json_encode( array( 'intentId' => 'x' ) ),
				),
			)
		);
		$this->assertSame(
			array(
				'intentId' => 'x',
				'status'   => 'discarded',
				'reason'   => 'invalid-payload',
			),
			$malformed['verdicts'][0]
		);

		// baseSeq beyond the log head is malformed, not a crash.
		$future = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'f-1',
						'baseSeq'  => 99,
						'type'     => 'remove_block',
						'payload'  => array( 'syncId' => self::paragraph_id() ),
					)
				),
			)
		);
		$this->assertSame( 'invalid-payload', $future['verdicts'][0]['reason'] );

		// A valid intent in the SAME batch as a malformed one still lands.
		$mixed    = $this->poll(
			array(
				array(
					'type' => WP_Intent_Log_Engine::UPDATE_TYPE_INTENT,
					'data' => wp_json_encode( array( 'intentId' => 'bad-1' ) ),
				),
				self::intent_update(
					array(
						'intentId' => 'good-1',
						'baseSeq'  => 0,
						'type'     => 'edit_text',
						'payload'  => self::text_edit( self::paragraph_id(), 0, 0, 'still lands ' ),
					)
				),
			)
		);
		$statuses = array_column( $mixed['verdicts'], 'status', 'intentId' );
		$this->assertSame( 'discarded', $statuses['bad-1'] );
		$this->assertSame( 'applied', $statuses['good-1'] );
	}

	public function test_payload_schema_violations_void_per_intent_not_500() {
		// Unknown vocabulary type.
		$unknown = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'v-1',
						'baseSeq'  => 0,
						'type'     => 'teleport_block',
						'payload'  => array( 'syncId' => self::paragraph_id() ),
					)
				),
			)
		);
		$this->assertSame( 'invalid-payload', $unknown['verdicts'][0]['reason'] );

		// Known type, wrong-typed field (a length must be a whole number
		// above zero). Pre-validation this fataled inside typed planner code.
		$wrong_type = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'v-2',
						'baseSeq'  => 0,
						'type'     => 'edit_text',
						'payload'  => array(
							'syncId' => self::paragraph_id(),
							'field'  => 'content',
							'ops'    => array(
								array( 'retain' => 'NaN' ),
								array( 'insert' => 'x' ),
							),
						),
					)
				),
			)
		);
		$this->assertSame( 'invalid-payload', $wrong_type['verdicts'][0]['reason'] );

		// Missing required field.
		$missing = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'v-3',
						'baseSeq'  => 0,
						'type'     => 'edit_text',
						'payload'  => array(
							'syncId' => self::paragraph_id(),
							'field'  => 'content',
						),
					)
				),
			)
		);
		$this->assertSame( 'invalid-payload', $missing['verdicts'][0]['reason'] );

		// Steps that are not in the one form the library writes: a keep at
		// the end, and an insert after the delete it replaces.
		foreach (
			array(
				'v-ops-1' => array( array( 'insert' => 'x' ), array( 'retain' => 2 ) ),
				'v-ops-2' => array( array( 'delete' => 1 ), array( 'insert' => 'x' ) ),
				'v-ops-3' => array(),
			) as $id => $ops
		) {
			$steps = $this->poll(
				array(
					self::intent_update(
						array(
							'intentId' => $id,
							'baseSeq'  => 0,
							'type'     => 'edit_text',
							'payload'  => array(
								'syncId' => self::paragraph_id(),
								'field'  => 'content',
								'ops'    => $ops,
							),
						)
					),
				)
			);
			$this->assertSame( 'invalid-payload', $steps['verdicts'][0]['reason'], $id );
		}

		// The three text edits of protocol 3 are no longer edit types.
		$removed = array(
			'insert_text'  => array(
				'syncId' => self::paragraph_id(),
				'field'  => 'content',
				'offset' => 0,
				'text'   => 'x',
			),
			'delete_text'  => array(
				'syncId'      => self::paragraph_id(),
				'field'       => 'content',
				'start'       => 0,
				'end'         => 2,
				'removedText' => 'He',
			),
			'replace_text' => array(
				'syncId'      => self::paragraph_id(),
				'field'       => 'content',
				'start'       => 0,
				'end'         => 2,
				'removedText' => 'He',
				'text'        => 'x',
			),
		);
		foreach ( $removed as $type => $payload ) {
			$old = $this->poll(
				array(
					self::intent_update(
						array(
							'intentId' => 'v-old-' . $type,
							'baseSeq'  => 0,
							'type'     => $type,
							'payload'  => $payload,
						)
					),
				)
			);
			$this->assertSame( 'discarded', $old['verdicts'][0]['status'], $type );
			$this->assertSame( 'invalid-payload', $old['verdicts'][0]['reason'], $type );
		}

		// A syncId containing `::` would silently break the frame-key
		// algebra (frame keys are `syncId::field`).
		$frame_breaker = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'v-4',
						'baseSeq'  => 0,
						'type'     => 'insert_block',
						'payload'  => array(
							'block'          => array(
								'syncId'    => 'evil::content',
								'blockType' => 'core/paragraph',
							),
							'parentId'       => null,
							'afterSiblingId' => null,
						),
					)
				),
			)
		);
		$this->assertSame( 'invalid-payload', $frame_breaker['verdicts'][0]['reason'] );

		// Extraneous payload fields are rejected (closed vocabulary).
		$extraneous = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'v-5',
						'baseSeq'  => 0,
						'type'     => 'remove_block',
						'payload'  => array(
							'syncId' => self::paragraph_id(),
							'sneaky' => true,
						),
					)
				),
			)
		);
		$this->assertSame(
			'invalid-payload',
			$extraneous['verdicts'][0]['reason']
		);
	}

	/**
	 * Sends N applied single-character inserts from one client.
	 *
	 * @param int $count     How many intents.
	 * @param int $base_seq  Engine seq the first intent observes.
	 * @param int $client_id Sending client.
	 */
	private function type_intents( int $count, int $base_seq, int $client_id = 101 ): void {
		for ( $i = 0; $i < $count; $i++ ) {
			$response = $this->poll(
				array(
					self::intent_update(
						array(
							'intentId' => "type-{$client_id}-" . ( $base_seq + $i ),
							'baseSeq'  => $base_seq + $i,
							'type'     => 'edit_text',
							'payload'  => self::text_edit( self::paragraph_id(), 0, 0, 'x' ),
						)
					),
				),
				array( 'client_id' => $client_id )
			);
			$this->assertSame( 'applied', $response['verdicts'][0]['status'], "intent at seq {$base_seq}+{$i}" );
		}
	}

	public function test_text_slices_survive_checkpoint_and_fresh_bootstrap() {
		$interval = static function () {
			return 3;
		};
		add_filter( 'wp_rtc_intent_log_checkpoint_interval', $interval );
		try {
			$this->poll();
			$target = self::paragraph_id();
			$this->poll(
				array(
					self::intent_update(
						array(
							'intentId' => 'split-for-checkpoint',
							'baseSeq'  => 0,
							'type'     => 'split_block',
							'payload'  => array(
								'syncId'    => $target,
								'field'     => 'content',
								'offset'    => 5,
								'newSyncId' => 'checkpoint-tail',
							),
						)
					),
				)
			);
			$result = $this->poll(
				array(
					self::intent_update(
						array(
							'intentId' => 'format-for-checkpoint',
							'baseSeq'  => 0,
							'type'     => 'edit_text',
							'payload'  => array(
								'syncId' => $target,
								'field'  => 'content',
								'ops'    => self::format_steps( 3, 8, 'bold' ),
							),
						)
					),
				),
				array( 'client_id' => 202 )
			);
			$this->assertSame( 'applied', $result['verdicts'][0]['status'] );
			$this->type_intents( 7, 2 );
			$join     = $this->poll( array(), array( 'client_id' => 303 ) );
			$snapshot = json_decode( $join['updates'][0]['data'], true );
			$this->assertNotEmpty( $snapshot['checkpoint'] );
			$this->assertGreaterThan( 2, $snapshot['seq'] );
			$head = WP_Intent_Log_Document::get_block( $snapshot['doc'], $target );
			$tail = WP_Intent_Log_Document::get_block( $snapshot['doc'], 'checkpoint-tail' );
			$span = $head['fields']['content']['formats'][0];
			$this->assertSame( 2, $span['end'] - $span['start'] );
			$this->assertSame(
				array(
					array(
						'start'  => 0,
						'end'    => 3,
						'format' => 'bold',
					),
				),
				$tail['fields']['content']['formats']
			);
			$this->assertStringNotContainsString( 'payloadParts', wp_json_encode( $snapshot['doc'] ) );
		} finally {
			remove_filter( 'wp_rtc_intent_log_checkpoint_interval', $interval );
		}
	}

	public function test_checkpoints_bound_history_preserve_proposals_and_reset_stale_clients() {
		$interval = static function () {
			return 3;
		};
		add_filter( 'wp_rtc_intent_log_checkpoint_interval', $interval );

		try {
			// An early escalation parks a proposal (pre-floor content that
			// must survive compaction).
			$this->poll(); // Genesis.
			$target = self::paragraph_id();
			$this->poll(
				array(
					self::intent_update(
						array(
							'intentId' => 'early-a',
							'baseSeq'  => 0,
							'type'     => 'set_attr',
							'payload'  => array(
								'syncId'      => $target,
								'key'         => 'align',
								'value'       => 'wide',
								'seenVersion' => 0,
							),
						)
					),
				)
			);
			$held = $this->poll(
				array(
					self::intent_update(
						array(
							'intentId' => 'early-b',
							'baseSeq'  => 0,
							'type'     => 'set_attr',
							'payload'  => array(
								'syncId'      => $target,
								'key'         => 'align',
								'value'       => 'full',
								'seenVersion' => 0,
							),
						)
					),
				),
				array( 'client_id' => 202 )
			);
			$this->assertSame( 'held', $held['verdicts'][0]['status'] );

			// Cross the interval twice: two checkpoints, one trim.
			$this->type_intents( 4, 1 );
			$this->type_intents( 4, 5 );

			// A fresh joiner bootstraps from a CHECKPOINT, not genesis.
			$join  = $this->poll( array(), array( 'client_id' => 303 ) );
			$types = array_column( $join['updates'], 'type' );
			$first = json_decode( $join['updates'][0]['data'], true );
			$this->assertSame( WP_Intent_Log_Engine::UPDATE_TYPE_SNAPSHOT, $join['updates'][0]['type'] );
			$this->assertNotEmpty( $first['checkpoint'] );
			$this->assertGreaterThan( 0, $first['seq'] );

			// The held proposal SURVIVED the trim.
			$proposals = array();
			foreach ( $join['updates'] as $update ) {
				if ( WP_Intent_Log_Engine::UPDATE_TYPE_HELD === $update['type'] ) {
					$proposals[] = json_decode( $update['data'], true );
				}
			}
			$this->assertCount( 1, $proposals );
			$this->assertSame( 'early-b', $proposals[0]['intent']['intentId'] );

			// History is bounded: far fewer rows than the 11+ ever written.
			$this->assertLessThan( 11, count( $join['updates'] ) );

			// A STALE cursor (below the trim floor) receives the retained
			// checkpoint as its first row — the reset bootstrap.
			$stale = $this->poll(
				array(),
				array(
					'client_id'       => 404,
					'afterRowId'      => 1,
					'engine_protocol' => WP_Intent_Log_Engine::PROTOCOL_VERSION,
				)
			);
			$this->assertSame( WP_Intent_Log_Engine::UPDATE_TYPE_SNAPSHOT, $stale['updates'][0]['type'] );
			$reset = json_decode( $stale['updates'][0]['data'], true );
			$this->assertNotEmpty( $reset['checkpoint'] );

			// An intent authored below the retention horizon settles as a
			// stale void instead of failing the request or mis-rebasing.
			$stale_write = $this->poll(
				array(
					self::intent_update(
						array(
							'intentId' => 'stale-1',
							'baseSeq'  => 0,
							'type'     => 'edit_text',
							'payload'  => self::text_edit( $target, 0, 0, 'late' ),
						)
					),
				),
				array( 'client_id' => 404 )
			);
			$this->assertSame(
				array(
					'intentId' => 'stale-1',
					'status'   => 'discarded',
					'reason'   => 'stale-base',
				),
				$stale_write['verdicts'][0]
			);
		} finally {
			remove_filter( 'wp_rtc_intent_log_checkpoint_interval', $interval );
		}
	}

	/**
	 * Holds one attr conflict and returns the losing intent id.
	 *
	 * @param string $suffix   Unique id suffix.
	 * @param int    $base_seq The room's newest position. Both writers saw
	 *                         it, and neither saw the other's write.
	 * @return string The held proposal id.
	 */
	private function escalate_attr_conflict( string $suffix, int $base_seq = 0 ): string {
		$target = self::paragraph_id();
		$this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => "win-$suffix",
						'baseSeq'  => $base_seq,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => $target,
							'key'         => "k$suffix",
							'value'       => 'a',
							'seenVersion' => 0,
						),
					)
				),
			)
		);
		$response = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => "lose-$suffix",
						'baseSeq'  => $base_seq,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => $target,
							'key'         => "k$suffix",
							'value'       => 'b',
							'seenVersion' => 0,
						),
					)
				),
			),
			array( 'client_id' => 202 )
		);
		$this->assertSame( 'held', $response['verdicts'][0]['status'] );
		return "lose-$suffix";
	}

	/**
	 * Builds one decision update row.
	 *
	 * @param string $held_edit_id Proposal id.
	 * @param string $decision  restored|dismissed.
	 * @return array Typed update.
	 */
	private static function decision_update( string $held_edit_id, string $decision ): array {
		return array(
			'type' => WP_Intent_Log_Engine::UPDATE_TYPE_DECIDED,
			'data' => wp_json_encode(
				array(
					'heldEditId' => $held_edit_id,
					'decision'   => $decision,
				)
			),
		);
	}

	public function test_proposals_carry_review_context_and_resolve_idempotently() {
		$held_edit_id = $this->escalate_attr_conflict( '1' );

		// The held row carries review context: settlement seq, server
		// time, and a content excerpt of the target block.
		$catchup   = $this->poll( array(), array( 'client_id' => 303 ) );
		$proposals = array_values(
			array_filter(
				$catchup['updates'],
				static function ( $update ) {
					return WP_Intent_Log_Engine::UPDATE_TYPE_HELD === $update['type'];
				}
			)
		);
		$this->assertCount( 1, $proposals );
		$proposal = json_decode( $proposals[0]['data'], true );
		$this->assertSame( $held_edit_id, $proposal['intent']['intentId'] );
		$this->assertArrayHasKey( 'heldAtSeq', $proposal );
		$this->assertArrayHasKey( 'heldAtTime', $proposal );
		$this->assertSame( 'Hello world', $proposal['context']['excerpt'] );

		// Resolving appends ONE row, stamped server-side, acked as resolved.
		$resolve = $this->poll(
			array( self::decision_update( $held_edit_id, 'dismissed' ) ),
			array( 'client_id' => 303 )
		);
		$this->assertSame(
			array(
				'intentId' => $held_edit_id,
				'status'   => 'decided',
			),
			$resolve['verdicts'][0]
		);
		$after     = $this->poll( array(), array( 'client_id' => 404 ) );
		$decisions = array_values(
			array_filter(
				$after['updates'],
				static function ( $update ) {
					return WP_Intent_Log_Engine::UPDATE_TYPE_DECIDED === $update['type'];
				}
			)
		);
		$this->assertCount( 1, $decisions );
		$decision = json_decode( $decisions[0]['data'], true );
		$this->assertSame( 'dismissed', $decision['decision'] );
		$this->assertSame( 'u' . self::$editor_id . 'c303', $decision['decidedBy'] );

		// Idempotent: re-resolving (or resolving an unknown id) acks
		// without growing the row count.
		$total    = $after['total_updates'];
		$again    = $this->poll(
			array(
				self::decision_update( $held_edit_id, 'accepted' ),
				self::decision_update( 'never-existed', 'dismissed' ),
			),
			array( 'client_id' => 303 )
		);
		$statuses = array_column( $again['verdicts'], 'status' );
		$this->assertSame( array( 'decided', 'decided' ), $statuses );
		$this->assertSame( $total, $again['total_updates'] );
	}

	public function test_compaction_drops_resolved_proposals_and_keeps_open_ones() {
		$interval = static function () {
			return 3;
		};
		add_filter( 'wp_rtc_intent_log_checkpoint_interval', $interval );

		try {
			$this->poll(); // Genesis.
			$kept_id     = $this->escalate_attr_conflict( 'kept' );
			$resolved_id = $this->escalate_attr_conflict( 'done', 1 );
			$this->poll(
				array( self::decision_update( $resolved_id, 'dismissed' ) ),
				array( 'client_id' => 505 )
			);

			// Cross the interval twice: checkpoint + trim.
			$this->type_intents( 4, 2 );
			$this->type_intents( 4, 6 );

			$join          = $this->poll( array(), array( 'client_id' => 606 ) );
			$held_edit_ids = array();
			foreach ( $join['updates'] as $update ) {
				if ( WP_Intent_Log_Engine::UPDATE_TYPE_HELD === $update['type'] ) {
					$decoded         = json_decode( $update['data'], true );
					$held_edit_ids[] = $decoded['intent']['intentId'];
				}
			}
			// The open proposal survives compaction; the resolved pair aged
			// out with the trim.
			$this->assertContains( $kept_id, $held_edit_ids );
			$this->assertNotContains( $resolved_id, $held_edit_ids );
		} finally {
			remove_filter( 'wp_rtc_intent_log_checkpoint_interval', $interval );
		}
	}

	public function test_debug_envelope_is_opt_in_and_gated() {
		$intent = static function ( string $id, int $base_seq = 0 ) {
			return self::intent_update(
				array(
					'intentId' => $id,
					'baseSeq'  => $base_seq,
					'type'     => 'edit_text',
					'payload'  => self::text_edit( self::paragraph_id(), 0, 0, 'x' ),
				)
			);
		};

		// Opt-in without the site gate: no envelope.
		$deny = static function () {
			return false;
		};
		add_filter( 'wp_rtc_debug_enabled', $deny );
		$response = $this->poll( array( $intent( 'dbg-1' ) ), array( 'debug' => true ) );
		$this->assertArrayNotHasKey( '_debug', $response );
		remove_filter( 'wp_rtc_debug_enabled', $deny );

		// Gate open + opt-in: engine facts attached.
		$allow = static function () {
			return true;
		};
		add_filter( 'wp_rtc_debug_enabled', $allow );
		try {
			// Made after the answer to the first: its position is 1.
			$response = $this->poll( array( $intent( 'dbg-2', 1 ) ), array( 'debug' => true ) );
			$this->assertArrayHasKey( '_debug', $response );
			$debug = $response['_debug'];
			$this->assertSame( 1, $debug['plan']['applied'] );
			$this->assertSame( 0, $debug['plan']['held'] );
			$this->assertFalse( $debug['checkpoint'] );
			$this->assertArrayHasKey( 'lock_wait_ms', $debug );
			$this->assertArrayHasKey( 'head_seq', $debug );
			$this->assertArrayHasKey( 'rows_returned', $debug );
			$this->assertArrayHasKey( 'total_rows', $debug );

			// Gate open but no opt-in: still no envelope.
			$response = $this->poll( array(), array( 'client_id' => 202 ) );
			$this->assertArrayNotHasKey( '_debug', $response );
		} finally {
			remove_filter( 'wp_rtc_debug_enabled', $allow );
		}
	}

	public function test_genesis_stamps_engine_lineage_on_a_read_poll() {
		// A pure READ initializes the room (genesis snapshot row). That
		// server-initiated first write must stamp the engine lineage, or a
		// site-level engine flip would let another engine append rows into
		// this room (the lineage check passes on null).
		$this->poll();

		$storage = new WP_RTC_Table_Storage();
		$this->assertSame(
			WP_Intent_Log_Engine::SLUG,
			$storage->get_room_engine( $this->room() )
		);
	}

	public function test_room_lineage_fences_an_engine_flip_with_409() {
		/*
		 * Write under intent-log, then flip the site to another engine.
		 * The plugin ships intent-log alone, so the other engine is the
		 * opaque-relay TEST FIXTURE.
		 */
		add_filter(
			'wp_rtc_engines',
			static function ( array $engines, WP_RTC_Storage $storage ): array {
				$engines[] = new Test_Opaque_Relay_Engine( $storage );
				return $engines;
			},
			10,
			2
		);
		$this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'l-1',
						'baseSeq'  => 0,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => self::paragraph_id(),
							'key'         => 'align',
							'value'       => 'wide',
							'seenVersion' => 0,
						),
					)
				),
			)
		);
		add_filter( 'wp_rtc_engine_for_room', static fn() => Test_Opaque_Relay_Engine::SLUG );

		// The routes were built in set_up(), before the fixture engine was
		// registered. Build them again so the server knows the engine.
		global $wp_rest_server;
		$wp_rest_server = new Spy_REST_Server();
		do_action( 'rest_api_init', $wp_rest_server );

		$response = $this->poll(
			array(
				array(
					'type' => Test_Opaque_Relay_Engine::UPDATE_TYPE_UPDATE,
					'data' => base64_encode( 'opaque-bytes' ),
				),
			)
		);
		$this->assertErrorResponse( 'rest_sync_engine_mismatch', $response, 409 );
	}

	public function test_materialize_nests_children_inside_their_wrapper() {
		/*
		 * REGRESSION (fuzzer: nested group + save + reload rendered invalid
		 * recovery blocks): innerContent interleaves fragments with one null
		 * per child AT ITS POSITION. The wrapper used to serialize as a
		 * single open+close fragment, pushing every child OUTSIDE its
		 * wrapper element; the block validator rejected the markup on the
		 * next parse.
		 */
		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'nest-1',
						'baseSeq'  => 0,
						'type'     => 'insert_block',
						'payload'  => array(
							'block'          => array(
								'syncId'    => 'group-1',
								'blockType' => 'core/group',
								'attrs'     => array(
									'_wrapper' => array(
										'open'  => '<div class="wp-block-group">',
										'close' => '</div>',
									),
								),
								'children'  => array(
									array(
										'syncId'    => 'child-1',
										'blockType' => 'core/paragraph',
										'text'      => 'Inside',
										'attrs'     => array(
											'_wrapper' => array(
												'open'  => '<p>',
												'close' => '</p>',
											),
										),
									),
								),
							),
							'parentId'       => null,
							'afterSiblingId' => null,
						),
					)
				),
			)
		);

		$content = (string) $engine->materialize( $this->room() );

		$open  = strpos( $content, '<div class="wp-block-group">' );
		$child = strpos( $content, '<p>Inside</p>' );
		$close = strpos( $content, '</div>', (int) $open );
		$this->assertNotFalse( $open, 'group wrapper must open' );
		$this->assertNotFalse( $child, 'child must materialize' );
		$this->assertNotFalse( $close, 'group wrapper must close' );
		$this->assertLessThan( $child, $open, 'wrapper opens before the child' );
		$this->assertGreaterThan( $child, $close, 'child must sit INSIDE the wrapper element' );
	}

	public function test_materialize_round_trips_content_with_sync_ids() {
		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'm-1',
						'baseSeq'  => 0,
						'type'     => 'insert_block',
						'payload'  => array(
							'block'          => array(
								'syncId'    => 'fresh-block',
								'blockType' => 'core/paragraph',
								// Codec model: plain text + spans; the
								// wrapper element rides the internal attr.
								'text'      => 'Appended boldly',
								'formats'   => array(
									array(
										'start'  => 9,
										'end'    => 15,
										'format' => 'strong',
									),
								),
								'attrs'     => array(
									'_wrapper' => array(
										'open'  => '<p>',
										'close' => '</p>',
									),
								),
							),
							'parentId'       => null,
							'afterSiblingId' => self::paragraph_id(),
						),
					)
				),
			)
		);

		$content = $engine->materialize( $this->room() );
		$this->assertStringContainsString( '<p>Hello world</p>', $content );
		// Formats serialize back to markup through the codec.
		$this->assertStringContainsString( '<p>Appended <strong>boldly</strong></p>', $content );
		// Serialized attributes write `--` as \u002d\u002d, and an id can hold one.
		$this->assertStringContainsString( str_replace( '--', '\u002d\u002d', self::paragraph_id() ), $content );
		$this->assertStringContainsString( 'fresh-block', $content );
		$this->assertStringContainsString( 'wp:paragraph', $content );

		// The materialized content re-parses into the same document.
		$reparsed = parse_blocks( $content );
		$this->assertCount( 2, array_values( array_filter( array_column( $reparsed, 'blockName' ) ) ) );
	}

	/**
	 * Held rows currently in the room feed, decoded.
	 *
	 * @param int $client_id Polling client.
	 * @return array Decoded proposal payloads.
	 */
	private function proposal_rows( int $client_id = 909 ): array {
		$catchup = $this->poll( array(), array( 'client_id' => $client_id ) );
		$rows    = array();
		foreach ( $catchup['updates'] as $update ) {
			if ( WP_Intent_Log_Engine::UPDATE_TYPE_HELD === $update['type'] ) {
				$rows[] = json_decode( $update['data'], true );
			}
		}
		return $rows;
	}

	/**
	 * An edit_text intent update that puts the given format on "Hello".
	 *
	 * @param string $intent_id Intent id.
	 * @param string $format    Span format id.
	 * @return array Typed update.
	 */
	private static function format_intent( string $intent_id, string $format ): array {
		return self::intent_update(
			array(
				'intentId' => $intent_id,
				'baseSeq'  => 0,
				'type'     => 'edit_text',
				'payload'  => array(
					'syncId' => self::paragraph_id(),
					'field'  => 'content',
					'ops'    => self::format_steps( 0, 5, $format ),
				),
			)
		);
	}

	/**
	 * An edit_text intent update that types "x" inside "Hello", with the
	 * given format on the typed letter.
	 *
	 * @param string $intent_id Intent id.
	 * @param string $format    Span format id.
	 * @return array Typed update.
	 */
	private static function typing_with_format_intent( string $intent_id, string $format ): array {
		return self::intent_update(
			array(
				'intentId' => $intent_id,
				'baseSeq'  => 1,
				'type'     => 'edit_text',
				'payload'  => array(
					'syncId' => self::paragraph_id(),
					'field'  => 'content',
					'ops'    => array(
						array( 'retain' => 2 ),
						array(
							'insert'     => 'x',
							'attributes' => array( $format => true ),
						),
					),
				),
			)
		);
	}

	/**
	 * A link format that needs `unfiltered_html`: the filter for ordinary
	 * authors removes its `onclick`.
	 *
	 * @var string
	 */
	const PROTECTED_LINK = 'a|{"href":"https://example.com/","onclick":"x()"}';

	/**
	 * Revokes unfiltered_html from the current user via map_meta_cap
	 * (deterministic across single site and multisite; the test framework
	 * restores hooks between tests).
	 */
	private function revoke_unfiltered_html() {
		add_filter(
			'map_meta_cap',
			static function ( $caps, $cap ) {
				return 'unfiltered_html' === $cap ? array( 'do_not_allow' ) : $caps;
			},
			10,
			2
		);
		$this->assertFalse( current_user_can( 'unfiltered_html' ) );
	}

	/**
	 * Grants unfiltered_html to the current user (multisite normally
	 * reserves it for super admins).
	 */
	private function grant_unfiltered_html() {
		add_filter(
			'map_meta_cap',
			static function ( $caps, $cap ) {
				return 'unfiltered_html' === $cap ? array( 'exist' ) : $caps;
			},
			10,
			2
		);
		$this->assertTrue( current_user_can( 'unfiltered_html' ) );
	}

	/**
	 * An insert_block intent whose spec smuggles verbatim HTML through an
	 * object span.
	 *
	 * @param string $intent_id Intent id.
	 * @param string $html      The embedded fragment.
	 * @param string $txn_id    Optional unit id.
	 * @return array Typed update.
	 */
	private static function object_block_intent( string $intent_id, string $html, ?string $txn_id = null ): array {
		return self::intent_update(
			array(
				'intentId' => $intent_id,
				'txnId'    => $txn_id,
				'baseSeq'  => 0,
				'type'     => 'insert_block',
				'payload'  => array(
					'block'          => array(
						'syncId'    => 'kses-nb',
						'blockType' => 'core/paragraph',
						'fields'    => array(
							'content' => array(
								'text'    => "\u{FFFC}",
								'formats' => array(
									array(
										'start'  => 0,
										'end'    => 1,
										'format' => 'obj|' . wp_json_encode( array( 'html' => $html ), JSON_UNESCAPED_SLASHES ),
									),
								),
							),
						),
					),
					'parentId'       => null,
					'afterSiblingId' => self::paragraph_id(),
				),
			)
		);
	}

	public function test_protected_markup_from_filtered_author_parks_for_approval() {
		$this->revoke_unfiltered_html();

		$response = $this->poll(
			array( self::object_block_intent( 'kses-1', '<script>alert(1)</script>' ) )
		);
		$this->assertSame(
			array(
				'intentId' => 'kses-1',
				'status'   => 'held',
				'reason'   => WP_Intent_Log_Engine::HOLD_REQUIRES_APPROVAL,
			),
			$response['verdicts'][0]
		);

		// The held proposal is delivered like any other, with the reason,
		// server-side attribution, and review context.
		$proposals = $this->proposal_rows();
		$this->assertCount( 1, $proposals );
		$this->assertSame( 'requires-approval', $proposals[0]['reason'] );
		$this->assertSame( 'u' . self::$editor_id . 'c101', $proposals[0]['authorTabId'] );
		$this->assertArrayHasKey( 'heldAtSeq', $proposals[0] );
		$this->assertArrayHasKey( 'heldAtTime', $proposals[0] );

		// Nothing reached the document.
		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->assertStringNotContainsString( '<script>', (string) $engine->materialize( $this->room() ) );

		// Redelivery acks identically without a second held row.
		$again = $this->poll(
			array( self::object_block_intent( 'kses-1', '<script>alert(1)</script>' ) )
		);
		$this->assertSame( 'held', $again['verdicts'][0]['status'] );
		$this->assertCount( 1, $this->proposal_rows( 910 ) );

		// The proposal resolves like any other (a discard here).
		$resolve = $this->poll( array( self::decision_update( 'kses-1', 'dismissed' ) ) );
		$this->assertSame( 'decided', $resolve['verdicts'][0]['status'] );
	}

	public function test_benign_formats_from_filtered_author_apply() {
		$this->revoke_unfiltered_html();

		$response = $this->poll(
			array( self::format_intent( 'kses-ok', 'a|{"href":"https://example.com/"}' ) )
		);
		$this->assertSame( 'applied', $response['verdicts'][0]['status'] );

		$engine  = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$content = $engine->materialize( $this->room() );
		$this->assertStringContainsString( '<a href="https://example.com/">Hello</a>', $content );
	}

	public function test_a_protected_format_on_kept_text_from_filtered_author_is_held() {
		$this->revoke_unfiltered_html();

		$response = $this->poll( array( self::format_intent( 'kses-keep', self::PROTECTED_LINK ) ) );
		$this->assertSame(
			array(
				'intentId' => 'kses-keep',
				'status'   => 'held',
				'reason'   => WP_Intent_Log_Engine::HOLD_REQUIRES_APPROVAL,
			),
			$response['verdicts'][0]
		);

		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->assertStringNotContainsString( 'onclick', (string) $engine->materialize( $this->room() ) );
	}

	public function test_typing_inside_protected_markup_as_filtered_author_is_held() {
		// An author who may publish any markup puts the link on "Hello".
		$this->grant_unfiltered_html();
		$applied = $this->poll( array( self::format_intent( 'kses-link', self::PROTECTED_LINK ) ) );
		$this->assertSame( 'applied', $applied['verdicts'][0]['status'] );

		// Another author types inside the link. The typed letter carries
		// the protected format, so it is held, although the field has that
		// format already.
		$this->revoke_unfiltered_html();
		$typed = $this->poll( array( self::typing_with_format_intent( 'kses-type', self::PROTECTED_LINK ) ) );
		$this->assertSame(
			array(
				'intentId' => 'kses-type',
				'status'   => 'held',
				'reason'   => WP_Intent_Log_Engine::HOLD_REQUIRES_APPROVAL,
			),
			$typed['verdicts'][0]
		);

		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$block  = WP_Intent_Log_Document::get_block( $engine->document_at( $this->room(), 1 ), self::paragraph_id() );
		$this->assertSame( 'Hello world', $block['fields']['content']['text'] );
	}

	public function test_typing_inside_ordinary_markup_as_filtered_author_applies() {
		$this->revoke_unfiltered_html();
		$applied = $this->poll( array( self::format_intent( 'kses-strong', 'strong' ) ) );
		$this->assertSame( 'applied', $applied['verdicts'][0]['status'] );

		$typed = $this->poll( array( self::typing_with_format_intent( 'kses-type', 'strong' ) ) );
		$this->assertSame( 'applied', $typed['verdicts'][0]['status'] );

		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->assertStringContainsString( '<strong>Hexllo</strong> world', (string) $engine->materialize( $this->room() ) );
	}

	public function test_typing_inside_protected_markup_as_privileged_author_applies() {
		$this->grant_unfiltered_html();
		$applied = $this->poll( array( self::format_intent( 'kses-link', self::PROTECTED_LINK ) ) );
		$this->assertSame( 'applied', $applied['verdicts'][0]['status'] );

		$typed = $this->poll( array( self::typing_with_format_intent( 'kses-type', self::PROTECTED_LINK ) ) );
		$this->assertSame( 'applied', $typed['verdicts'][0]['status'] );

		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$block  = WP_Intent_Log_Document::get_block( $engine->document_at( $this->room(), 2 ), self::paragraph_id() );
		$this->assertSame(
			array(
				'text'    => 'Hexllo world',
				'formats' => array(
					array(
						'start'  => 0,
						'end'    => 6,
						'format' => self::PROTECTED_LINK,
					),
				),
			),
			$block['fields']['content']
		);
	}

	public function test_removing_protected_markup_as_filtered_author_parks_for_approval() {
		// A privileged author lands a block whose markup rides an object
		// span over the placeholder character (the custom HTML block shape).
		$this->grant_unfiltered_html();
		$applied = $this->poll(
			array( self::object_block_intent( 'kses-app', '<script>alert(1)</script>' ) )
		);
		$this->assertSame( 'applied', $applied['verdicts'][0]['status'] );

		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->assertStringContainsString( '<script>alert(1)</script>', (string) $engine->materialize( $this->room() ) );

		/*
		 * A filtered author's attempt to REMOVE the protected format parks
		 * instead of applying. This is the off half of a filtered author's
		 * format replacement (a custom HTML block edit turns one off and one on):
		 * letting it apply would strip the approved markup out of the
		 * canonical document without review while the on half parks.
		 */
		$this->revoke_unfiltered_html();
		$protected = 'obj|' . wp_json_encode( array( 'html' => '<script>alert(1)</script>' ), JSON_UNESCAPED_SLASHES );
		$off       = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-off',
						'baseSeq'  => 1,
						'type'     => 'edit_text',
						'payload'  => array(
							'syncId' => 'kses-nb',
							'field'  => 'content',
							'ops'    => self::format_steps( 0, 1, $protected, null ),
						),
					)
				),
			)
		);
		$this->assertSame(
			array(
				'intentId' => 'kses-off',
				'status'   => 'held',
				'reason'   => WP_Intent_Log_Engine::HOLD_REQUIRES_APPROVAL,
			),
			$off['verdicts'][0]
		);

		// The approved markup is still in the canonical document.
		$this->assertStringContainsString( '<script>alert(1)</script>', (string) $engine->materialize( $this->room() ) );
	}

	/**
	 * A set_property intent (entity property register write).
	 *
	 * @param string $intent_id Intent id.
	 * @param string $name      Property name.
	 * @param mixed  $value     Property value.
	 * @return array Typed update.
	 */
	private static function property_intent( string $intent_id, string $name, $value ): array {
		return self::intent_update(
			array(
				'intentId' => $intent_id,
				'baseSeq'  => 0,
				'type'     => 'set_property',
				'payload'  => array(
					'name'        => $name,
					'value'       => $value,
					'seenVersion' => 0,
				),
			)
		);
	}

	public function test_protected_markup_in_a_property_value_parks_for_approval() {
		$this->revoke_unfiltered_html();

		$response = $this->poll(
			array(
				self::property_intent(
					'kses-prop',
					'title',
					'Title <script>alert(1)</script>'
				),
			)
		);
		$this->assertSame(
			array(
				'intentId' => 'kses-prop',
				'status'   => 'held',
				'reason'   => WP_Intent_Log_Engine::HOLD_REQUIRES_APPROVAL,
			),
			$response['verdicts'][0]
		);
	}

	public function test_benign_property_values_from_filtered_author_apply() {
		$this->revoke_unfiltered_html();

		$response = $this->poll(
			array(
				self::property_intent( 'prop-ok-1', 'title', 'Hello <em>world</em>' ),
				self::property_intent( 'prop-ok-2', 'sticky', true ),
				self::property_intent( 'prop-ok-3', 'featured_media', 42 ),
				// Meta registers: object values pass through the same lane;
				// benign string leaves apply.
				self::property_intent(
					'prop-ok-4',
					'meta.settings',
					array(
						'color' => 'red',
						'sizes' => array( 1, 2 ),
					)
				),
			)
		);
		$statuses = wp_list_pluck( $response['verdicts'], 'status' );
		$this->assertSame( array( 'applied', 'applied', 'applied', 'applied' ), $statuses );
	}

	public function test_protected_markup_inside_a_meta_object_value_parks_for_approval() {
		$this->revoke_unfiltered_html();

		$response = $this->poll(
			array(
				self::property_intent(
					'kses-meta-obj',
					'meta.widget',
					array( 'inner' => '<script>alert(1)</script>' )
				),
			)
		);
		$this->assertSame( 'held', $response['verdicts'][0]['status'] );
		$this->assertSame(
			WP_Intent_Log_Engine::HOLD_REQUIRES_APPROVAL,
			$response['verdicts'][0]['reason']
		);
	}

	public function test_plain_text_markup_is_entity_encoded_and_applies() {
		$this->revoke_unfiltered_html();

		$response = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-text',
						'baseSeq'  => 0,
						'type'     => 'edit_text',
						'payload'  => self::text_edit( self::paragraph_id(), 0, 0, '<script>x</script> ' ),
					)
				),
			)
		);
		$this->assertSame( 'applied', $response['verdicts'][0]['status'] );

		$engine  = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$content = $engine->materialize( $this->room() );
		$this->assertStringNotContainsString( '<script>', $content );
		$this->assertStringContainsString( '&lt;script&gt;', $content );
	}

	public function test_protected_insert_block_parks_its_whole_unit() {
		$this->revoke_unfiltered_html();

		$response = $this->poll(
			array(
				self::object_block_intent( 'kses-b1', '<script>x</script>', 'kses-txn' ),
				self::intent_update(
					array(
						'intentId' => 'kses-b2',
						'txnId'    => 'kses-txn',
						'baseSeq'  => 0,
						'type'     => 'edit_text',
						'payload'  => self::text_edit( 'kses-nb', 1, 0, ' benign tail' ),
					)
				),
			)
		);

		// The WHOLE unit parks: the benign member depends on the held
		// block existing, so applying it alone would be meaningless.
		$reasons = array_column( $response['verdicts'], 'reason' );
		$this->assertSame( array( 'requires-approval', 'requires-approval' ), $reasons );
		$this->assertCount( 2, $this->proposal_rows() );

		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->assertStringNotContainsString( 'kses-nb', (string) $engine->materialize( $this->room() ) );
	}

	public function test_wrapper_attr_injection_parks_for_approval() {
		$this->revoke_unfiltered_html();

		$response = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-w1',
						'baseSeq'  => 0,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => self::paragraph_id(),
							'key'         => '_wrapper',
							'value'       => array(
								'open'  => '<script>',
								'close' => '</script>',
							),
							'seenVersion' => 0,
						),
					)
				),
			)
		);
		$this->assertSame( 'held', $response['verdicts'][0]['status'] );
		$this->assertSame( 'requires-approval', $response['verdicts'][0]['reason'] );

		// A benign wrapper (the codec's own shape for wrapped blocks) is
		// fine.
		$benign = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-w2',
						'baseSeq'  => 0,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => self::paragraph_id(),
							'key'         => '_wrapper',
							'value'       => array(
								'open'  => '<pre class="wp-block-code">',
								'close' => '</pre>',
							),
							'seenVersion' => 0,
						),
					)
				),
			)
		);
		$this->assertSame( 'applied', $benign['verdicts'][0]['status'] );
	}

	public function test_unfiltered_html_users_author_protected_markup_directly() {
		$this->grant_unfiltered_html();

		$response = $this->poll(
			array( self::object_block_intent( 'kses-priv', '<script>x</script>' ) )
		);
		$this->assertSame( 'applied', $response['verdicts'][0]['status'] );

		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$this->assertStringContainsString( '<script>x</script>', (string) $engine->materialize( $this->room() ) );
	}

	public function test_raw_attr_markup_parks_for_approval_core_html_shape() {
		$this->revoke_unfiltered_html();

		// A Custom HTML block travels the ATTR lane, not the codec field
		// lane (its content attribute has no html/rich-text source): the
		// script rides insert_block attrs and would be re-emitted as raw
		// markup by the block's save() in every collaborator's editor.
		$response = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-raw1',
						'baseSeq'  => 0,
						'type'     => 'insert_block',
						'payload'  => array(
							'block'          => array(
								'syncId'    => 'kses-raw-nb',
								'blockType' => 'core/html',
								'attrs'     => array(
									'content' => '<script>alert(1)</script>',
								),
							),
							'parentId'       => null,
							'afterSiblingId' => self::paragraph_id(),
						),
					)
				),
			)
		);
		$this->assertSame( 'held', $response['verdicts'][0]['status'] );
		$this->assertSame( 'requires-approval', $response['verdicts'][0]['reason'] );

		// Editing an existing block's raw attr is gated the same way.
		$set_attr = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-raw2',
						'baseSeq'  => 0,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => self::paragraph_id(),
							'key'         => 'content',
							'value'       => '<script>alert(2)</script>',
							'seenVersion' => 0,
						),
					)
				),
			)
		);
		$this->assertSame( 'held', $set_attr['verdicts'][0]['status'] );
		$this->assertSame( 'requires-approval', $set_attr['verdicts'][0]['reason'] );

		// Benign attr strings — including kses-allowed markup and nested
		// values — still apply for filtered users.
		$benign = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-raw3',
						'baseSeq'  => 0,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => self::paragraph_id(),
							'key'         => 'metadata',
							'value'       => array(
								'name'    => 'My block',
								'caption' => '<em>fine</em>',
							),
							'seenVersion' => 0,
						),
					)
				),
			)
		);
		$this->assertSame( 'applied', $benign['verdicts'][0]['status'] );
	}

	public function test_attr_value_transitions_are_judged_whole_not_as_deltas() {
		$this->revoke_unfiltered_html();

		// A "near-script" is kses-clean text: it applies for anyone.
		$near = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-t1',
						'baseSeq'  => 0,
						'type'     => 'insert_block',
						'payload'  => array(
							'block'          => array(
								'syncId'    => 'kses-t-nb',
								'blockType' => 'core/html',
								'attrs'     => array(
									'content' => '[script]alert(1);[/script]',
								),
							),
							'parentId'       => null,
							'afterSiblingId' => self::paragraph_id(),
						),
					)
				),
			)
		);
		$this->assertSame( 'applied', $near['verdicts'][0]['status'] );

		/*
		 * Another (filtered) user swaps the square brackets for angle
		 * brackets. Attr writes are register writes carrying the COMPLETE
		 * new value — there is no delta lane for attrs — so the edit is
		 * judged on its full bytes and parks, even though every prior
		 * state of the attr was benign.
		 */
		$swapped = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-t2',
						'baseSeq'  => 1,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => 'kses-t-nb',
							'key'         => 'content',
							'value'       => '<script>alert(1);</script>',
							'seenVersion' => 0,
						),
					)
				),
			),
			array( 'client_id' => 202 )
		);
		$this->assertSame( 'held', $swapped['verdicts'][0]['status'] );
		$this->assertSame( 'requires-approval', $swapped['verdicts'][0]['reason'] );

		// The document still holds the benign value.
		$engine  = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$content = (string) $engine->materialize( $this->room() );
		$this->assertStringContainsString( '[script]alert(1);[/script]', $content );
		$this->assertStringNotContainsString( '<script>alert(1);</script>', $content );

		// Even a PARTIAL bracket swap parks: kses alters incomplete
		// tag-like fragments too, and any alteration means protected.
		$partial = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'kses-t3',
						'baseSeq'  => 1,
						'type'     => 'set_attr',
						'payload'  => array(
							'syncId'      => 'kses-t-nb',
							'key'         => 'content',
							'value'       => '<script]alert(1);[/script]',
							'seenVersion' => 0,
						),
					)
				),
			),
			array( 'client_id' => 303 )
		);
		$this->assertSame( 'held', $partial['verdicts'][0]['status'] );
	}

	public function test_classic_content_syncs_as_freeform_and_materializes_bare() {
		// A post mixing a block with a CLASSIC (comment-less) run.
		$post_id = self::factory()->post->create(
			array(
				'post_author'  => self::$editor_id,
				'post_content' => "<!-- wp:paragraph -->\n<p>Block one</p>\n<!-- /wp:paragraph -->\n\n<div>classic <strong>legacy</strong> run</div>",
			)
		);
		$room    = 'postType/post:' . $post_id;

		// Genesis carries the classic run as a core/freeform spec with a
		// content field (previously it was silently dropped).
		$response = $this->poll( array(), array( 'room' => $room ) );
		$snapshot = json_decode( $response['updates'][0]['data'], true );
		$types    = array_column( $snapshot['doc']['root'], 'blockType' );
		$this->assertSame( array( 'core/paragraph', 'core/freeform' ), $types );
		$freeform = $snapshot['doc']['root'][1];
		$this->assertArrayNotHasKey( '_wrapper', $freeform['attrs'] );
		$this->assertNotSame( '', $freeform['fields']['content']['text'] );

		// Materialize emits the classic run BARE: no comment delimiters,
		// content byte-preserved.
		$engine  = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$content = (string) $engine->materialize( $room );
		$this->assertStringContainsString( '<div>classic <strong>legacy</strong> run</div>', $content );
		$this->assertStringNotContainsString( 'wp:freeform', $content );
		$this->assertStringContainsString( 'wp:paragraph', $content );

		// The materialized content re-parses into the same shapes.
		$reparsed = array_values(
			array_filter(
				parse_blocks( $content ),
				static function ( $block ) {
					return '' !== trim( $block['innerHTML'] );
				}
			)
		);
		$this->assertCount( 2, $reparsed );
		$this->assertNull( $reparsed[1]['blockName'] );

		wp_delete_post( $post_id, true );
	}

	public function test_block_names_outside_the_grammar_are_voided_for_everyone() {
		// Block names materialize into comment delimiters unescaped; a
		// crafted name could close the comment and inject markup.
		$insert = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'name-1',
						'baseSeq'  => 0,
						'type'     => 'insert_block',
						'payload'  => array(
							'block'          => array(
								'syncId'    => 'name-nb',
								'blockType' => 'core/x --><script>',
							),
							'parentId'       => null,
							'afterSiblingId' => null,
						),
					)
				),
			)
		);
		$this->assertSame( 'invalid-payload', $insert['verdicts'][0]['reason'] );

		$transform = $this->poll(
			array(
				self::intent_update(
					array(
						'intentId' => 'name-2',
						'baseSeq'  => 0,
						'type'     => 'transform_block',
						'payload'  => array(
							'syncId'       => self::paragraph_id(),
							'newBlockType' => 'evil -->',
						),
					)
				),
			)
		);
		$this->assertSame( 'invalid-payload', $transform['verdicts'][0]['reason'] );
	}
}
