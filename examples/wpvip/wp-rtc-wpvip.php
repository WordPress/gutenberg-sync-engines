<?php
/**
 * Plugin Name: Real-Time Collaboration on WPVIP
 * Description: Points the collaboration plugin at the sync daemon WPVIP runs for the site. Tested in vip-k8s-local; copy into a site's client-mu-plugins (see docs/wpvip.md).
 *
 * The daemon loads WordPress and validates its login cookies. The proxy
 * must forward cookies and serve the socket on the editor's site domain.
 *
 * @package gutenberg
 */

// The address browsers connect to, for example wss://example.com/_ws/.
add_filter(
	'wp_rtc_websocket_url',
	static function ( $url ) {
		// The VIP edge recognizes WebSocket upgrades under /_ws/, with
		// the trailing slash. The integration supplies the path without it.
		return defined( 'VIP_RTC_WS_URL' ) ? trailingslashit( (string) VIP_RTC_WS_URL ) : $url;
	}
);

// WP-CLI can see HTTP site URLs behind VIP's TLS proxy. Accept the HTTPS
// origins for those same configured hosts; never trust the request's host.
add_filter(
	'wp_rtc_websocket_allowed_origins',
	static function ( $origins ) {
		foreach ( $origins as $origin ) {
			if ( 0 === strpos( $origin, 'http://' ) ) {
				$origins[] = 'https://' . substr( $origin, 7 );
			}
		}
		return array_values( array_unique( $origins ) );
	}
);

// Every connection reaches the daemon from the nginx beside it, so the
// per-address limit would count the whole site as one address.
add_filter(
	'wp_rtc_websocket_max_connections_per_ip',
	static function () {
		return PHP_INT_MAX;
	}
);

// The daemon's metrics take the names of WPVIP's Node.js collaboration
// server, so the same dashboards and alerts read either server.
add_filter(
	'wp_rtc_metrics_prefix',
	static function () {
		return 'wpvip_rtc';
	}
);

// WPVIP's cache keeps key prefixes outside the runtime value cache.
// Keep this adapter in host code. Other caches use the default refresh,
// or supply their own implementation through the same filter.
add_filter(
	'wp_rtc_daemon_refresh_runtime_cache',
	static function ( $refreshed ) {
		global $wp_object_cache;

		if ( null !== $refreshed || ! is_object( $wp_object_cache ) || ! method_exists( $wp_object_cache, 'get_blog_flush_number' ) ) {
			return $refreshed;
		}
		$public = get_object_vars( $wp_object_cache );
		if ( ! array_key_exists( 'flush_number', $public ) || ! array_key_exists( 'global_flush_number', $public ) ) {
			return false;
		}
		if ( ! wp_cache_supports( 'flush_runtime' ) || ! wp_cache_flush_runtime() ) {
			return false;
		}
		$wp_object_cache->flush_number        = array();
		$wp_object_cache->global_flush_number = null;
		return true;
	}
);

// HyperDB exposes these methods for long-running scripts. Keep routing
// and connection-timeout setup in the host adapter, not in the transport.
add_action(
	'wp_rtc_daemon_starting',
	static function () {
		global $wpdb;

		if ( method_exists( $wpdb, 'send_reads_to_masters' ) ) {
			$wpdb->send_reads_to_masters();
		}
		if ( method_exists( $wpdb, 'ex_mysql_connect_timeout' ) ) {
			$wpdb->ex_mysql_connect_timeout( 2 );
		}
	}
);
