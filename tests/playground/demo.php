<?php
/**
 * Playground demo: a Presence Scene puts two people in a post, and they write into it while it is open.
 *
 * The blueprint copies this file and `scenes/` into mu-plugins, beside Presence API's scene demo helper. It is not part of the plugin.
 *
 * @package WPRealTimeCollaboration
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

add_filter(
	'wp_presence_scene_libraries',
	static function ( $folders ) {
		$folders[] = __DIR__ . '/rtc-playground-scenes';
		return $folders;
	}
);

add_filter(
	'wp_presence_scene_steps',
	static function ( $steps ) {
		$steps['typeLive'] = array(
			'callback' => 'rtc_demo_type_live',
			'fields'   => array( 'post', 'text' ),
			'label'    => '%1$s types into %2$s while it is open',
		);
		return $steps;
	}
);

add_action( 'wp_presence_scene_actor_beat', 'rtc_demo_keep_present', 10, 2 );

/**
 * Adds a paragraph to the open post through the merge a server-side writer uses (docs/protocol.md).
 *
 * @param WP_Presence_Scene_Actor $actor  The actor, who is the current user.
 * @param array                   $fields The post ID and the text.
 *
 * @throws RuntimeException When the post has no room to merge with, or the save fails.
 */
function rtc_demo_type_live( $actor, array $fields ) {
	$request = new WP_REST_Request( 'GET', '/wp/v2/posts/' . $fields['post'] );
	$request->set_param( 'context', 'edit' );
	$request->set_param( '_fields', 'collaboration' );
	$room = rest_do_request( $request )->get_data();

	if ( ! isset( $room['collaboration']['seq'], $room['collaboration']['content'] ) ) {
		throw new RuntimeException( 'The post has no room to merge with.' );
	}

	$text   = esc_html( $fields['text'] );
	$result = wp_update_post(
		array(
			'ID'                  => $fields['post'],
			'post_content'        => $room['collaboration']['content'] . "\n\n<!-- wp:paragraph -->\n<p>{$text}</p>\n<!-- /wp:paragraph -->",
			'intent_log_base_seq' => (int) $room['collaboration']['seq'],
		),
		true
	);

	if ( is_wp_error( $result ) ) {
		throw new RuntimeException( esc_html( $result->get_error_message() ) );
	}
}

/**
 * Sends the presence state an open editor tab sends, on each Heartbeat of an actor who has a post open.
 *
 * @param WP_Presence_Scene_Actor $actor  The actor, who is the current user.
 * @param array                   $client The screen and post they have open.
 */
function rtc_demo_keep_present( $actor, array $client ) {
	if ( ! $client['post'] ) {
		return;
	}

	$room   = wp_presence_post_room( $client['post'] );
	$engine = ( new WP_RTC_Engine_Registry( wp_rtc_get_storage() ) )->get_engine_for_room( $room );
	$user   = wp_get_current_user();
	if ( ! $engine ) {
		return;
	}

	$request = new WP_REST_Request( 'POST', '/wp-rtc/v1/updates' );
	$request->set_body_params(
		array(
			'rooms' => array(
				array(
					'room'            => $room,
					'client_id'       => 1000 + $user->ID,
					'after'           => 0,
					'engine'          => $engine->get_slug(),
					'engine_protocol' => $engine->get_protocol_version(),
					'awareness'       => array(
						'collaboratorInfo' => array(
							'id'          => $user->ID,
							'name'        => $user->display_name,
							'slug'        => $user->user_nicename,
							'avatar_urls' => rest_get_avatar_urls( $user ),
							'browserType' => 'Chrome',
							'enteredAt'   => strtotime( $user->user_registered . ' UTC' ) * 1000,
						),
					),
					'updates'         => array(),
				),
			),
		)
	);
	rest_do_request( $request );
}
