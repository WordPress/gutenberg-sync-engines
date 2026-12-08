<?php
/**
 * Tests for a writer that is not an editor tab, on the core posts route:
 * it reads the post's `collaboration` field (the content with unsaved
 * edits, and its position), saves a changed copy with `base_seq`, and
 * the server works out the edits and combines them with other people's.
 *
 * @package Gutenberg
 */

/**
 * @group collaboration
 */
class Tests_Collaboration_WpIntentLogDocumentDiff extends WP_UnitTestCase {
	/**
	 * Editor user ID.
	 *
	 * @var int
	 */
	protected static $editor_id;

	/**
	 * Subscriber user ID.
	 *
	 * @var int
	 */
	protected static $subscriber_id;

	const GENESIS_CONTENT = "<!-- wp:paragraph -->\n<p>Hello wrold, this is the first graf</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:paragraph -->\n<p>Second graf</p>\n<!-- /wp:paragraph -->";

	public static function wpSetUpBeforeClass( WP_UnitTest_Factory $factory ) {
		self::$editor_id     = $factory->user->create( array( 'role' => 'editor' ) );
		self::$subscriber_id = $factory->user->create( array( 'role' => 'subscriber' ) );
	}

	public static function wpTearDownAfterClass() {
		self::delete_user( self::$editor_id );
		self::delete_user( self::$subscriber_id );
	}

	public function set_up() {
		parent::set_up();
		wp_set_current_user( self::$editor_id );
		WP_Intent_Log_Base_Seq_Preflight::register();
		do_action( 'rest_api_init' );
	}

	/**
	 * Reads a post's `collaboration` field over REST.
	 *
	 * @param int $post_id The post.
	 * @return WP_REST_Response The response.
	 */
	private static function read_response( int $post_id ): WP_REST_Response {
		$request = new WP_REST_Request( 'GET', '/wp/v2/posts/' . $post_id );
		$request->set_query_params(
			array(
				'context' => 'edit',
				'_fields' => 'collaboration',
			)
		);
		return rest_get_server()->dispatch( $request );
	}

	/**
	 * The room's content and position, as a writer reads them.
	 *
	 * @param int $post_id The post.
	 * @return array{seq: int, content: string} The field.
	 */
	private static function read( int $post_id ): array {
		return self::read_response( $post_id )->get_data()['collaboration'];
	}

	/**
	 * Saves changed content with the position it was made from.
	 *
	 * @param int    $post_id  The post.
	 * @param int    $base_seq The position.
	 * @param string $content  The changed content.
	 * @return WP_REST_Response The response.
	 */
	private static function write_response( int $post_id, int $base_seq, string $content ): WP_REST_Response {
		$request = new WP_REST_Request( 'POST', '/wp/v2/posts/' . $post_id );
		$request->set_header( 'Content-Type', 'application/json' );
		$request->set_body(
			wp_json_encode(
				array(
					'_fields'  => 'collaboration',
					'base_seq' => $base_seq,
					'content'  => $content,
				)
			)
		);
		return rest_get_server()->dispatch( $request );
	}

	/**
	 * Saves changed content and gives the room afterwards.
	 *
	 * @param int    $post_id  The post.
	 * @param int    $base_seq The position.
	 * @param string $content  The changed content.
	 * @return array{seq: int, content: string, edits: array} The field.
	 */
	private static function write( int $post_id, int $base_seq, string $content ): array {
		$response = self::write_response( $post_id, $base_seq, $content );
		self::assertSame( 200, $response->get_status() );
		return $response->get_data()['collaboration'];
	}

	/**
	 * Creates a post and returns its id and room.
	 *
	 * @return array{int, string} Post id and room.
	 */
	private function make_room(): array {
		$post_id = self::factory()->post->create(
			array(
				'post_author'  => self::$editor_id,
				'post_content' => self::GENESIS_CONTENT,
			)
		);
		return array( $post_id, 'postType/post:' . $post_id );
	}

	/**
	 * Stores one edit as an editor tab would.
	 *
	 * @param string $room      Room.
	 * @param string $intent_id Edit id.
	 * @param int    $base_seq  The tab's position.
	 * @param string $type      Edit type.
	 * @param array  $payload   Edit payload.
	 */
	private function tab_edit( string $room, string $intent_id, int $base_seq, string $type, array $payload ): void {
		$engine = new WP_Intent_Log_Engine( new WP_RTC_Table_Storage() );
		$result = $engine->handle_updates(
			$room,
			301,
			0,
			array(
				array(
					'type' => WP_Intent_Log_Engine::UPDATE_TYPE_INTENT,
					'data' => wp_json_encode(
						array(
							'intentId' => $intent_id,
							'baseSeq'  => $base_seq,
							'type'     => $type,
							'payload'  => $payload,
						)
					),
				),
			),
			array()
		);
		$this->assertNotWPError( $result );
		$this->assertSame( 'applied', $result['dispositions'][0]['status'] );
	}

	/**
	 * The syncId of each top-level block in serialized content.
	 *
	 * @param string $content Serialized blocks.
	 * @return string[] The ids.
	 */
	private static function ids_in( string $content ): array {
		$ids = array();
		foreach ( parse_blocks( $content ) as $block ) {
			if ( ! empty( $block['blockName'] ) ) {
				$ids[] = $block['attrs']['metadata']['syncId'] ?? null;
			}
		}
		return $ids;
	}

	/**
	 * The edit types of a write's answer.
	 *
	 * @param array $result Answer of write().
	 * @return string[] `type:status` for each edit.
	 */
	private static function summary( array $result ): array {
		return array_map(
			static function ( array $edit ): string {
				return $edit['type'] . ':' . ( $edit['status'] ?? 'none' );
			},
			$result['edits']
		);
	}

	public function test_text_ops_keep_the_words_that_did_not_change() {
		$this->assertSame(
			array(
				array( 'retain' => 9 ),
				array( 'insert' => ' brown' ),
			),
			WP_Intent_Log_Document_Diff::text_ops( 'The quick fox', 'The quick brown fox' )
		);
		$this->assertSame(
			array(
				array( 'retain' => 6 ),
				array( 'insert' => 'world' ),
				array( 'delete' => 5 ),
				array( 'retain' => 14 ),
				array( 'insert' => 'paragraph' ),
				array( 'delete' => 4 ),
			),
			WP_Intent_Log_Document_Diff::text_ops( 'Hello wrold, this is the graf', 'Hello world, this is the paragraph' )
		);
		$this->assertSame( array(), WP_Intent_Log_Document_Diff::text_ops( 'same', 'same' ) );
	}

	/**
	 * @dataProvider data_texts
	 *
	 * @param string $from Text before.
	 * @param string $to   Text after.
	 */
	public function test_text_ops_turn_one_text_into_the_other( string $from, string $to ) {
		$ops   = WP_Intent_Log_Document_Diff::text_ops( $from, $to );
		$field = array(
			'text'    => $from,
			'formats' => array(),
		);
		$this->assertTrue( WP_Intent_Log_Text_Ops::is_valid( $ops ) );
		$this->assertNull( WP_Intent_Log_Text_Ops::apply( $field, $ops ) );
		$this->assertSame( $to, $field['text'] );
	}

	public function data_texts(): array {
		return array(
			'empty to text'       => array( '', 'New text' ),
			'text to empty'       => array( 'Old text', '' ),
			'emoji'               => array( 'I 👍 this plan', 'I really 👍🎉 this plan!' ),
			'line breaks'         => array( "one\ntwo\nthree", "one\n2\nthree\nfour" ),
			'several places'      => array( 'a b c d e f g', 'a X c d Y f' ),
			'everything replaced' => array( 'completely different', 'nothing alike here' ),
		);
	}

	public function test_read_gives_the_content_with_block_ids_and_its_position() {
		list( $post_id, $room ) = $this->make_room();

		$read = self::read( $post_id );

		$this->assertNotWPError( $read );
		$this->assertSame( 0, $read['seq'] );
		$this->assertStringContainsString( 'Hello wrold', $read['content'] );
		$this->assertSame(
			array(
				WP_Intent_Log_Planner::genesis_sync_id( $post_id, 0, array( 0 ) ),
				WP_Intent_Log_Planner::genesis_sync_id( $post_id, 0, array( 1 ) ),
			),
			self::ids_in( $read['content'] )
		);
	}

	public function test_write_merges_with_typing_in_the_same_paragraph() {
		list( $post_id, $room ) = $this->make_room();
		$read                   = self::read( $post_id );
		$ids                    = self::ids_in( $read['content'] );

		// A person types at the end of paragraph 1 after the writer read it.
		$this->tab_edit(
			$room,
			'tab-1',
			0,
			'edit_text',
			array(
				'syncId' => $ids[0],
				'field'  => 'content',
				'ops'    => array(
					array( 'retain' => 35 ),
					array( 'insert' => ', typed by a person' ),
				),
			)
		);

		// The writer fixes a word at the start of the same paragraph.
		$result = self::write(
			$post_id,
			$read['seq'],
			str_replace( 'wrold', 'world', $read['content'] )
		);

		$this->assertNotWPError( $result );
		$this->assertSame( array( 'edit_text:applied' ), self::summary( $result ) );
		$this->assertSame( 2, $result['seq'] );
		$this->assertStringContainsString( '<p>Hello world, this is the first graf, typed by a person</p>', $result['content'] );
	}

	public function test_a_block_without_an_id_is_inserted_and_its_neighbours_stay() {
		list( $post_id, $room ) = $this->make_room();
		$read                   = self::read( $post_id );
		$ids                    = self::ids_in( $read['content'] );
		$blocks                 = explode( "\n\n", $read['content'] );

		$result = self::write(
			$post_id,
			$read['seq'],
			$blocks[0] . "\n\n<!-- wp:paragraph -->\n<p>Added by the writer</p>\n<!-- /wp:paragraph -->\n\n" . $blocks[1]
		);

		$this->assertNotWPError( $result );
		$this->assertSame( array( 'insert_block:applied' ), self::summary( $result ) );
		$after = self::ids_in( $result['content'] );
		$this->assertCount( 3, $after );
		$this->assertSame( $ids[0], $after[0] );
		$this->assertSame( $ids[1], $after[2] );
		$this->assertNotContains( $after[1], $ids, 'The new block must get a name of its own.' );
		$this->assertStringContainsString( '<p>Added by the writer</p>', $result['content'] );
	}

	public function test_removed_and_moved_blocks() {
		list( $post_id, $room ) = $this->make_room();
		$read                   = self::read( $post_id );
		$blocks                 = explode( "\n\n", $read['content'] );

		$swapped = self::write( $post_id, $read['seq'], $blocks[1] . "\n\n" . $blocks[0] );
		$this->assertSame( array( 'move_block:applied' ), self::summary( $swapped ) );
		$this->assertSame( array_reverse( self::ids_in( $read['content'] ) ), self::ids_in( $swapped['content'] ) );

		$removed = self::write( $post_id, $swapped['seq'], $blocks[0] );
		$this->assertSame( array( 'remove_block:applied' ), self::summary( $removed ) );
		$this->assertStringNotContainsString( 'Second graf', $removed['content'] );
	}

	public function test_a_format_the_writer_adds_is_turned_on() {
		list( $post_id, $room ) = $this->make_room();
		$read                   = self::read( $post_id );

		$result = self::write(
			$post_id,
			$read['seq'],
			str_replace( 'Second graf', 'Second <strong>bold</strong> graf', $read['content'] )
		);

		$this->assertSame( array( 'edit_text:applied', 'format_text:applied' ), self::summary( $result ) );
		$this->assertStringContainsString( '<p>Second <strong>bold</strong> graf</p>', $result['content'] );

		// Taking the format away again turns it off.
		$plain = self::write(
			$post_id,
			$result['seq'],
			str_replace( '<strong>bold</strong>', 'bold', $result['content'] )
		);
		$this->assertSame( array( 'format_text:applied' ), self::summary( $plain ) );
		$this->assertStringContainsString( '<p>Second bold graf</p>', $plain['content'] );
	}

	public function test_a_second_write_from_the_same_base_is_combined_not_refused() {
		list( $post_id, $room ) = $this->make_room();
		$read                   = self::read( $post_id );

		$first  = self::write( $post_id, 0, str_replace( 'wrold', 'world', $read['content'] ) );
		$second = self::write( $post_id, 0, str_replace( 'Second graf', 'Second paragraph', $read['content'] ) );

		$this->assertSame( array( 'edit_text:applied' ), self::summary( $first ) );
		$this->assertSame( array( 'edit_text:applied' ), self::summary( $second ) );
		$this->assertStringContainsString( 'Hello world', $second['content'] );
		$this->assertStringContainsString( 'Second paragraph', $second['content'] );
	}

	public function test_the_same_write_sent_twice_changes_nothing_the_second_time() {
		list( $post_id, $room ) = $this->make_room();
		$read                   = self::read( $post_id );
		$changed                = str_replace( 'Second graf', 'Second graf, longer', $read['content'] );

		$first  = self::write( $post_id, 0, $changed );
		$second = self::write( $post_id, 0, $changed );

		$this->assertSame( $first['seq'], $second['seq'] );
		$this->assertSame( $first['content'], $second['content'] );
	}

	public function test_a_rewrite_of_text_a_person_rewrote_is_held_for_review() {
		list( $post_id, $room ) = $this->make_room();
		$read                   = self::read( $post_id );
		$ids                    = self::ids_in( $read['content'] );

		// A person rewrites "wrold" first.
		$this->tab_edit(
			$room,
			'tab-1',
			0,
			'edit_text',
			array(
				'syncId' => $ids[0],
				'field'  => 'content',
				'ops'    => array(
					array( 'retain' => 6 ),
					array( 'insert' => 'planet' ),
					array( 'delete' => 5 ),
				),
			)
		);

		$result = self::write( $post_id, 0, str_replace( 'wrold', 'world', $read['content'] ) );

		$this->assertSame( array( 'edit_text:escalated' ), self::summary( $result ) );
		$this->assertStringContainsString( 'Hello planet', $result['content'], 'The person\'s text stays.' );
	}

	public function test_the_save_stores_the_merged_content_in_the_post() {
		list( $post_id, $room ) = $this->make_room();
		$read                   = self::read( $post_id );
		$ids                    = self::ids_in( $read['content'] );

		$this->tab_edit(
			$room,
			'tab-1',
			0,
			'edit_text',
			array(
				'syncId' => $ids[1],
				'field'  => 'content',
				'ops'    => array(
					array( 'retain' => 11 ),
					array( 'insert' => ', not saved yet' ),
				),
			)
		);
		$result = self::write( $post_id, 0, str_replace( 'wrold', 'world', $read['content'] ) );

		$saved = get_post( $post_id )->post_content;
		$this->assertSame( $result['content'], $saved );
		$this->assertStringContainsString( 'Hello world', $saved );
		$this->assertStringContainsString( 'Second graf, not saved yet', $saved, 'The save carries the other person\'s unsaved edit.' );
	}

	public function test_a_post_nobody_has_open_can_be_read_and_saved() {
		$post_id = self::factory()->post->create(
			array(
				'post_author'  => self::$editor_id,
				'post_content' => self::GENESIS_CONTENT,
			)
		);

		$read = self::read( $post_id );
		$this->assertSame( 0, $read['seq'] );

		$result = self::write( $post_id, $read['seq'], str_replace( 'wrold', 'world', $read['content'] ) );
		$this->assertSame( array( 'edit_text:applied' ), self::summary( $result ) );
		$this->assertStringContainsString( 'Hello world', get_post( $post_id )->post_content );
	}

	public function test_a_base_the_room_does_not_have_is_refused_with_a_reason() {
		list( $post_id ) = $this->make_room();
		$read            = self::read( $post_id );
		$before          = get_post( $post_id )->post_content;

		$response = self::write_response( $post_id, 99, str_replace( 'wrold', 'world', $read['content'] ) );

		$this->assertSame( 409, $response->get_status() );
		$this->assertSame( 'intent_log_base_seq_stale', $response->get_data()['code'] );
		$this->assertSame( $before, get_post( $post_id )->post_content );
	}

	public function test_the_field_is_left_out_unless_it_is_asked_for() {
		list( $post_id ) = $this->make_room();

		$request = new WP_REST_Request( 'GET', '/wp/v2/posts/' . $post_id );
		$request->set_query_params( array( 'context' => 'edit' ) );
		$data = rest_get_server()->dispatch( $request )->get_data();
		$this->assertNull( $data['collaboration'] );

		// A reader who may not edit the post gets no field at all.
		wp_set_current_user( self::$subscriber_id );
		$this->assertSame( 403, self::read_response( $post_id )->get_status() );
	}

	public function test_a_save_without_base_seq_is_an_ordinary_save() {
		list( $post_id ) = $this->make_room();

		$request = new WP_REST_Request( 'POST', '/wp/v2/posts/' . $post_id );
		$request->set_header( 'Content-Type', 'application/json' );
		$request->set_body( wp_json_encode( array( 'content' => '<!-- wp:paragraph --><p>Plain save</p><!-- /wp:paragraph -->' ) ) );
		$this->assertSame( 200, rest_get_server()->dispatch( $request )->get_status() );

		$this->assertSame( 0, self::read( $post_id )['seq'], 'The room got no edit.' );
		$this->assertStringContainsString( 'Plain save', get_post( $post_id )->post_content );
	}
}
