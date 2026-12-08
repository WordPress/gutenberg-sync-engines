<?php
/**
 * Plugin Name: Collaborative Editing via MCP (Example)
 * Description: Access the WordPress collaboration working copy through MCP.
 * Requires at least: 7.0
 * Requires PHP: 7.4
 * Requires Plugins: wp-real-time-collaboration
 * License: GPL-2.0-or-later
 *
 * @package WPRealTimeCollaboration
 */

namespace WP_RTC\Examples\BlockEdits;

defined( 'ABSPATH' ) || exit;

add_action(
	'wp_abilities_api_init',
	static function () {
		wp_register_ability(
			'block-edits/apply-intents',
			array(
				'label'               => 'Read or edit a collaborative post',
				'description'         => 'Omit intents to read the live block tree, syncIds, versions and baseSeq. Send native RTC v4 intents to edit the working copy. Check each disposition. Saving the post is a separate WordPress action.',
				'category'            => 'site',
				'input_schema'        => array(
					'type'                 => 'object',
					'additionalProperties' => false,
					'required'             => array( 'post_type', 'id', 'client_id' ),
					'properties'           => array(
						'post_type'  => array(
							'type' => 'string',
							'enum' => array( 'post', 'page' ),
						),
						'id'         => array(
							'type'    => 'integer',
							'minimum' => 1,
						),
						'client_id'  => array(
							'type'        => 'integer',
							'minimum'     => 1,
							'description' => 'Choose a unique positive ID for this writer session and reuse it.',
						),
						'generation' => array(
							'type'        => 'string',
							'description' => 'Echo the generation from the read to detect a room reset.',
						),
						'intents'    => array(
							'type'  => 'array',
							'items' => array(
								'type'        => 'object',
								'required'    => array( 'intentId', 'baseSeq', 'type', 'payload' ),
								'properties'  => array(
									'intentId' => array(
										'type'      => 'string',
										'minLength' => 1,
									),
									'baseSeq'  => array(
										'type'    => 'integer',
										'minimum' => 0,
									),
									'type'     => array(
										'type'        => 'string',
										'description' => 'RTC v4: edit_text, format_text, replace_attr_content, set_attr, remove_attr, set_property, insert_block, remove_block, move_block, split_block, merge_blocks, transform_block.',
									),
									'payload'  => array( 'type' => 'object' ),
								),
								'description' => 'Native v4 envelope. Use a fresh intentId per edit and reuse it on retry. For edit_text, payload takes syncId, field and UTF-16 delta ops. Optional txnId groups consecutive intents.',
							),
						),
					),
				),
				'output_schema'       => array( 'type' => 'object' ),
				'permission_callback' => static function ( $input = null ) {
					return current_user_can( 'edit_posts' ) && ( empty( $input ) ||
					( get_post_type( $input['id'] ) === $input['post_type'] && current_user_can( 'edit_post', $input['id'] ) ) );
				},
				'execute_callback'    => __NAMESPACE__ . '\\apply_intents',
				'meta'                => array(
					'show_in_rest' => true,
					'mcp'          => array( 'public' => true ),
				),
			)
		);
	}
);

/**
 * Reads the current working copy or submits a batch of edits to the RTC route.
 *
 * @since n.e.x.t
 *
 * @param array $input Post, client ID and optional intents.
 * @return array|\WP_Error Working document, edit results or an error.
 */
function apply_intents( $input ) {
	if ( ! function_exists( 'wp_rtc_is_collaboration_enabled' ) || ! wp_rtc_is_collaboration_enabled() ) {
		return new \WP_Error( 'rtc_disabled', 'Enable real-time collaboration first.', array( 'status' => 503 ) );
	}
	$room    = 'postType/' . $input['post_type'] . ':' . $input['id'];
	$storage = wp_rtc_get_storage();
	// Refresh the storage cursor without fetching historical rows.
	$storage->get_updates_after_cursor( $room, PHP_INT_MAX );
	$cursor = $storage->get_cursor( $room );
	if ( isset( $input['generation'] ) ) {
		$transport = new \WP_RTC_HTTP_Polling_Sync_Server( $storage );
		if ( $input['generation'] !== $transport->room_generation( $room, $cursor ) ) {
			return new \WP_Error( 'rtc_room_reset', 'Read the new room before sending edits.', array( 'status' => 409 ) );
		}
	}

	$updates = array();
	foreach ( $input['intents'] ?? array() as $intent ) {
		$updates[] = array(
			'type' => 'intent',
			'data' => wp_json_encode( $intent ),
		);
	}
	// RTC checks the post type, editor permissions, client ID and engine protocol for both reads and writes.
	$request = new \WP_REST_Request( 'POST', '/wp-rtc/v1/updates' );
	$request->set_header( 'Content-Type', 'application/json' );
	$request->set_body(
		wp_json_encode(
			array(
				'rooms' => array(
					array(
						'room'            => $room,
						'client_id'       => $input['client_id'],
						'after'           => $cursor,
						'engine'          => 'intent-log',
						'engine_protocol' => 4,
						'awareness'       => null,
						'updates'         => $updates,
					),
				),
			)
		)
	);
	$response = rest_do_request( $request );
	if ( $response->is_error() ) {
		return $response->as_error();
	}
	$result = $response->get_data()['rooms'][0];
	if ( $updates ) {
		if ( count( $result['dispositions'] ?? array() ) !== count( $updates ) ) {
			return new \WP_Error( 'rtc_incomplete_reply', 'Retry the same batch with the original intent IDs.', array( 'status' => 502 ) );
		}
		return array_intersect_key( $result, array_flip( array( 'dispositions', 'seq', 'generation' ) ) );
	}

	$engine = ( new \WP_RTC_Engine_Registry( $storage ) )->get_engine_for_room( $room );
	$seq    = $engine->head_seq( $room );
	$doc    = null === $seq ? null : $engine->document_at( $room, $seq );
	if ( null === $doc ) {
		return new \WP_Error( 'rtc_read_failed', 'Could not load the working copy. Retry the read.', array( 'status' => 503 ) );
	}
	return array(
		'baseSeq'    => $seq,
		'generation' => $result['generation'] ?? null,
		'document'   => $doc,
	);
}
