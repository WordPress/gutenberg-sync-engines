<?php
/**
 * Playground demo: two people already in a post, one of whom keeps writing.
 *
 * The blueprint copies this file into mu-plugins. It is not part of the plugin.
 *
 * @package WPRealTimeCollaboration
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

const RTC_DEMO_PEOPLE = array(
	'priya'  => 'Priya Patel',
	'marcus' => 'Marcus Lee',
);

const RTC_DEMO_LINES = array(
	'Priya: I can book the meeting room for Thursday afternoon.',
	'Priya: Marcus, could you bring the printed handouts?',
	'Priya: Lunch is sorted, sandwiches arrive at noon.',
	'Priya: Let us keep the first session to forty minutes.',
	'Priya: I will send the calendar invite once this is final.',
	'Priya: Anything missing? Add it right here.',
);

/**
 * Creates the demo people and post once, and returns the post ID.
 *
 * @return int The demo post, or 0 when it cannot be created.
 */
function rtc_demo_post_id() {
	$post_id = (int) get_option( 'rtc_demo_post' );
	if ( $post_id && get_post( $post_id ) ) {
		return $post_id;
	}

	foreach ( RTC_DEMO_PEOPLE as $login => $name ) {
		if ( ! username_exists( $login ) ) {
			wp_insert_user(
				array(
					'user_login'   => $login,
					'user_pass'    => wp_generate_password(),
					'user_email'   => $login . '@example.com',
					'display_name' => $name,
					'role'         => 'editor',
				)
			);
		}
	}

	$post_id = wp_insert_post(
		array(
			'post_title'   => 'Team offsite plan',
			'post_status'  => 'draft',
			'post_author'  => 1,
			'post_content' => "<!-- wp:paragraph -->\n<p>Here is the plan for next week. Add your notes anywhere, everyone in this post sees them as you type.</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:heading -->\n<h2 class=\"wp-block-heading\">Agenda</h2>\n<!-- /wp:heading -->\n\n<!-- wp:list -->\n<ul class=\"wp-block-list\"><!-- wp:list-item -->\n<li>Welcome and goals</li>\n<!-- /wp:list-item -->\n\n<!-- wp:list-item -->\n<li>Roadmap review</li>\n<!-- /wp:list-item -->\n\n<!-- wp:list-item -->\n<li>Planning for the next quarter</li>\n<!-- /wp:list-item --></ul>\n<!-- /wp:list -->\n\n<!-- wp:heading -->\n<h2 class=\"wp-block-heading\">Notes</h2>\n<!-- /wp:heading -->",
		)
	);
	update_option( 'rtc_demo_post', (int) $post_id );
	update_option( 'rtc_demo_lines_written', 0 );
	return (int) $post_id;
}

/**
 * Keeps both demo people present in the post, the way an open editor tab would.
 */
function rtc_demo_refresh_presence() {
	$post_id = rtc_demo_post_id();
	if ( ! $post_id || ! function_exists( 'wp_set_presence' ) || ! function_exists( 'wp_presence_post_room' ) ) {
		return;
	}
	$room = wp_presence_post_room( $post_id );
	foreach ( array_keys( RTC_DEMO_PEOPLE ) as $login ) {
		$user = get_user_by( 'login', $login );
		if ( ! $user ) {
			continue;
		}
		wp_set_presence(
			$room,
			'wp-rtc-' . ( 1000 + $user->ID ),
			array(
				'collaboratorInfo' => array(
					'id'          => $user->ID,
					'name'        => $user->display_name,
					'slug'        => $user->user_nicename,
					'avatar_urls' => rest_get_avatar_urls( $user ),
					'browserType' => 'Chrome',
					'enteredAt'   => time() * 1000,
				),
			),
			array(
				'user_id'  => $user->ID,
				'date_gmt' => gmdate( 'Y-m-d H:i:s' ),
			)
		);
	}
}

/**
 * Adds Priya's next line to the post, merged into the open editors, at most every eight seconds.
 */
function rtc_demo_write_next_line() {
	$written = (int) get_option( 'rtc_demo_lines_written' );
	if ( $written >= count( RTC_DEMO_LINES ) || get_transient( 'rtc_demo_wait' ) ) {
		return;
	}
	set_transient( 'rtc_demo_wait', 1, 8 );

	$post_id = rtc_demo_post_id();
	$priya   = get_user_by( 'login', 'priya' );
	if ( ! $post_id || ! $priya ) {
		return;
	}

	$visitor = get_current_user_id();
	wp_set_current_user( $priya->ID );

	$request = new WP_REST_Request( 'GET', '/wp/v2/posts/' . $post_id );
	$request->set_param( 'context', 'edit' );
	$request->set_param( '_fields', 'collaboration' );
	$room = rest_do_request( $request )->get_data();

	if ( isset( $room['collaboration']['seq'], $room['collaboration']['content'] ) ) {
		$line = esc_html( RTC_DEMO_LINES[ $written ] );
		wp_update_post(
			array(
				'ID'                  => $post_id,
				'post_content'        => $room['collaboration']['content'] . "\n\n<!-- wp:paragraph -->\n<p>{$line}</p>\n<!-- /wp:paragraph -->",
				'intent_log_base_seq' => (int) $room['collaboration']['seq'],
			)
		);
		update_option( 'rtc_demo_lines_written', $written + 1 );
	}

	wp_set_current_user( $visitor );
}

add_action( 'wp_loaded', 'rtc_demo_refresh_presence' );

// Priya only writes while someone has the post open, which is when the editor polls.
add_filter(
	'rest_pre_dispatch',
	static function ( $result, $server, $request ) {
		if ( '/wp-rtc/v1/updates' === $request->get_route() ) {
			rtc_demo_write_next_line();
		}
		return $result;
	},
	10,
	3
);

// `?rtc_demo` opens the demo post.
add_action(
	'admin_init',
	static function () {
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		if ( isset( $_GET['rtc_demo'] ) ) {
			wp_safe_redirect( get_edit_post_link( rtc_demo_post_id(), 'raw' ) );
			exit;
		}
	}
);
