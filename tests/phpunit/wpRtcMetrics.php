<?php
/**
 * Tests for the in-process metrics and their Prometheus text output.
 *
 * @package WPRealTimeCollaboration
 *
 * @group collaboration
 */
class Tests_Collaboration_WpRtcMetrics extends WP_UnitTestCase {

	public function test_renders_each_metric_type_in_the_prometheus_text_format() {
		$metrics = new WP_RTC_Metrics( 'wpvip_rtc' );
		$metrics->counter( 'messages_total', 'Messages received' );
		$metrics->counter( 'closed_total', 'Connections closed', array( 'code' ) );
		$metrics->gauge( 'active_connections', 'Open connections' );
		$metrics->histogram( 'duration_seconds', 'Time per message', array( 0.5, 0.001, 1 ), array( 'type' ) );

		$metrics->inc( 'messages_total' );
		$metrics->inc( 'messages_total', array(), 2 );
		$metrics->inc( 'closed_total', array( 'code' => '1006' ) );
		$metrics->set( 'active_connections', 3 );
		$metrics->observe( 'duration_seconds', 0.0005, array( 'type' => 'update' ) );
		$metrics->observe( 'duration_seconds', 0.25, array( 'type' => 'update' ) );
		$metrics->observe( 'duration_seconds', 7, array( 'type' => 'update' ) );

		$expected = <<<'TEXT'
# HELP wpvip_rtc_messages_total Messages received
# TYPE wpvip_rtc_messages_total counter
wpvip_rtc_messages_total 3
# HELP wpvip_rtc_closed_total Connections closed
# TYPE wpvip_rtc_closed_total counter
wpvip_rtc_closed_total{code="1006"} 1
# HELP wpvip_rtc_active_connections Open connections
# TYPE wpvip_rtc_active_connections gauge
wpvip_rtc_active_connections 3
# HELP wpvip_rtc_duration_seconds Time per message
# TYPE wpvip_rtc_duration_seconds histogram
wpvip_rtc_duration_seconds_bucket{type="update",le="0.001"} 1
wpvip_rtc_duration_seconds_bucket{type="update",le="0.5"} 2
wpvip_rtc_duration_seconds_bucket{type="update",le="1"} 2
wpvip_rtc_duration_seconds_bucket{type="update",le="+Inf"} 3
wpvip_rtc_duration_seconds_sum{type="update"} 7.2505
wpvip_rtc_duration_seconds_count{type="update"} 3

TEXT;

		$this->assertSame( $expected, $metrics->render() );
	}

	public function test_a_metric_without_labels_is_in_the_first_scrape_at_zero() {
		$metrics = new WP_RTC_Metrics();
		$metrics->counter( 'messages_total', 'Messages received' );
		$metrics->counter( 'closed_total', 'Connections closed', array( 'code' ) );
		$metrics->histogram( 'tick_seconds', 'Work per pass', array( 1 ) );

		$output = $metrics->render();

		$this->assertStringContainsString( "wp_rtc_messages_total 0\n", $output );
		$this->assertStringContainsString( "wp_rtc_tick_seconds_bucket{le=\"+Inf\"} 0\n", $output );
		$this->assertStringContainsString( "wp_rtc_tick_seconds_count 0\n", $output );
		$this->assertStringNotContainsString( 'wp_rtc_closed_total{', $output, 'A labelled metric has no series before its first value.' );
	}

	public function test_recording_never_fails_the_caller() {
		$metrics = new WP_RTC_Metrics();
		$metrics->counter( 'messages_total', 'Messages received' );
		$metrics->histogram( 'tick_seconds', 'Work per pass', array( 1 ) );

		$metrics->inc( 'not_registered' );
		$metrics->set( 'not_registered', 1 );
		$metrics->observe( 'not_registered', 1 );
		$metrics->observe( 'messages_total', 1 );
		$metrics->inc( 'tick_seconds' );
		$metrics->inc( 'messages_total', array(), -5 );
		$metrics->inc( 'messages_total', array( 'unknown_label' => 'x' ) );

		$output = $metrics->render();

		$this->assertStringContainsString( "wp_rtc_messages_total 1\n", $output, 'A counter never goes down, and an unknown label is dropped.' );
		$this->assertStringContainsString( "wp_rtc_tick_seconds_count 0\n", $output );
		$this->assertStringNotContainsString( 'not_registered', $output );
	}

	public function test_label_values_and_help_are_escaped() {
		$metrics = new WP_RTC_Metrics();
		$metrics->counter( 'errors_total', "Line one\nline two \\ end", array( 'reason' ) );
		$metrics->inc( 'errors_total', array( 'reason' => "a\"b\\c\nd" ) );

		$output = $metrics->render();

		$this->assertStringContainsString( '# HELP wp_rtc_errors_total Line one\nline two \\\\ end' . "\n", $output );
		$this->assertStringContainsString( 'wp_rtc_errors_total{reason="a\"b\\\\c\nd"} 1' . "\n", $output );
	}

	/**
	 * @dataProvider data_prefixes
	 *
	 * @param string $prefix   The prefix given.
	 * @param string $expected The prefix used.
	 */
	public function test_a_prefix_that_is_not_a_metric_name_is_replaced( string $prefix, string $expected ) {
		$metrics = new WP_RTC_Metrics( $prefix );
		$metrics->counter( 'messages_total', 'Messages received' );

		$this->assertStringContainsString( "\n" . $expected . "_messages_total 0\n", $metrics->render() );
	}

	public function data_prefixes(): array {
		return array(
			'a host prefix'          => array( 'wpvip_rtc', 'wpvip_rtc' ),
			'with the joining mark'  => array( 'wpvip_rtc_', 'wpvip_rtc' ),
			'empty'                  => array( '', 'wp_rtc' ),
			'starts with a digit'    => array( '9lives', 'wp_rtc' ),
			'has a space'            => array( 'wp rtc', 'wp_rtc' ),
			'has a label block'      => array( 'x{a="b"}', 'wp_rtc' ),
			'has a line break'       => array( "wp\nrtc", 'wp_rtc' ),
			'ends with a line break' => array( "wp_rtc_x\n", 'wp_rtc' ),
		);
	}

	public function test_constant_labels_come_first_on_every_sample() {
		$metrics = new WP_RTC_Metrics(
			'wp_rtc',
			array(
				'server'  => 'wp-wss',
				'site'    => 'a"b',
				'bad-one' => 'x',
				'le'      => 'x',
				'__name'  => 'x',
			)
		);
		$metrics->counter( 'messages_total', 'Messages received' );
		$metrics->counter( 'closed_total', 'Connections closed', array( 'server', 'code' ) );
		$metrics->histogram( 'tick_seconds', 'Time per pass', array( 1 ), array( 'task' ) );

		$metrics->inc( 'messages_total' );
		$metrics->inc(
			'closed_total',
			array(
				'code'   => '1006',
				'server' => 'other',
			)
		);
		$metrics->observe( 'tick_seconds', 0.5, array( 'task' => 'sweep' ) );

		$this->assertSame(
			<<<'TEXT'
# HELP wp_rtc_messages_total Messages received
# TYPE wp_rtc_messages_total counter
wp_rtc_messages_total{server="wp-wss",site="a\"b"} 1
# HELP wp_rtc_closed_total Connections closed
# TYPE wp_rtc_closed_total counter
wp_rtc_closed_total{server="wp-wss",site="a\"b",code="1006"} 1
# HELP wp_rtc_tick_seconds Time per pass
# TYPE wp_rtc_tick_seconds histogram
wp_rtc_tick_seconds_bucket{server="wp-wss",site="a\"b",task="sweep",le="1"} 1
wp_rtc_tick_seconds_bucket{server="wp-wss",site="a\"b",task="sweep",le="+Inf"} 1
wp_rtc_tick_seconds_sum{server="wp-wss",site="a\"b",task="sweep"} 0.5
wp_rtc_tick_seconds_count{server="wp-wss",site="a\"b",task="sweep"} 1

TEXT,
			$metrics->render()
		);
	}

	public function test_numbers_are_written_without_an_exponent() {
		$metrics = new WP_RTC_Metrics();
		$metrics->counter( 'busy_seconds_total', 'Seconds of work' );
		$metrics->gauge( 'big', 'A large whole number' );

		$metrics->inc( 'busy_seconds_total', array(), 0.000012345 );
		$metrics->set( 'big', 123456789012 );

		$output = $metrics->render();

		$this->assertStringContainsString( "wp_rtc_busy_seconds_total 0.000012345\n", $output );
		$this->assertStringContainsString( "wp_rtc_big 123456789012\n", $output );
	}
}
