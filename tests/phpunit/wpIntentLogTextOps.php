<?php
/**
 * Frozen-vector tests for the text module PHP twin
 * (WP_Intent_Log_Text_Ops against src/engines/intent-log/text-ops.js).
 *
 * @package Gutenberg
 */

/**
 * @group collaboration
 */
class Tests_Collaboration_WpIntentLogTextOps extends WP_UnitTestCase {
	/**
	 * Loads one group of calls from the PHP-side copy of the vectors.
	 *
	 * @param string $group Group name (the JavaScript function name).
	 * @return array The calls: each holds an input and the JavaScript output.
	 */
	private static function load_cases( string $group ): array {
		$path = __DIR__ . '/test-vectors/text-ops.json';
		if ( ! file_exists( $path ) ) {
			self::fail( "Missing vector file: $path" );
		}
		$decoded = json_decode( file_get_contents( $path ), true );
		self::assertIsArray( $decoded, "Malformed vector file: $path" );
		self::assertNotEmpty( $decoded['cases'][ $group ] ?? array(), "No vectors for $group" );

		return $decoded['cases'][ $group ];
	}

	/**
	 * A short label for one call, for failure messages.
	 *
	 * @param string $group Group name.
	 * @param int    $index Call index.
	 * @param array  $input The call.
	 * @return string Label.
	 */
	private static function label( string $group, int $index, array $input ): string {
		return "$group #$index: " . wp_json_encode( $input, JSON_UNESCAPED_UNICODE );
	}

	public function test_the_vector_file_has_no_group_this_suite_skips() {
		$decoded = json_decode( file_get_contents( __DIR__ . '/test-vectors/text-ops.json' ), true );
		$this->assertSame(
			array(
				'isValid',
				'misfit',
				'apply',
				'adjust',
				'movePosition',
				'changes',
				'isInsideRemoved',
				'overlaps',
				'splitAt',
				'shift',
				'joinEdits',
				'formatChange',
			),
			array_keys( $decoded['cases'] )
		);
	}

	public function test_is_valid_matches_every_vector() {
		foreach ( self::load_cases( 'isValid' ) as $index => $case ) {
			$this->assertSame(
				$case['expected'],
				WP_Intent_Log_Text_Ops::is_valid( $case['value'] ),
				self::label( 'isValid', $index, $case )
			);
		}
	}

	public function test_misfit_matches_every_vector() {
		foreach ( self::load_cases( 'misfit' ) as $index => $case ) {
			$this->assertSame(
				$case['expected'],
				WP_Intent_Log_Text_Ops::misfit( $case['ops'], $case['text'] ),
				self::label( 'misfit', $index, $case )
			);
		}
	}

	public function test_apply_matches_every_vector() {
		foreach ( self::load_cases( 'apply' ) as $index => $case ) {
			$field   = $case['field'];
			$problem = WP_Intent_Log_Text_Ops::apply( $field, $case['ops'] );
			$label   = self::label( 'apply', $index, $case );
			$this->assertSame( $case['problem'], $problem, $label );
			$this->assertSame( $case['expected'], $field, $label );
			if ( null !== $problem ) {
				// Steps that do not fit change nothing.
				$this->assertSame( $case['field'], $field, $label );
			}
		}
	}

	public function test_adjust_matches_every_vector() {
		foreach ( self::load_cases( 'adjust' ) as $index => $case ) {
			$label = self::label( 'adjust', $index, $case );
			$this->assertSame(
				$case['theirsFirst'],
				WP_Intent_Log_Text_Ops::adjust( $case['mine'], $case['theirs'], true ),
				$label
			);
			$this->assertSame(
				$case['mineFirst'],
				WP_Intent_Log_Text_Ops::adjust( $case['mine'], $case['theirs'], false ),
				$label
			);
		}
	}

	public function test_move_position_matches_every_vector() {
		foreach ( self::load_cases( 'movePosition' ) as $index => $case ) {
			$label = self::label( 'movePosition', $index, $case );
			$this->assertSame(
				$case['stayBefore'],
				WP_Intent_Log_Text_Ops::move_position( $case['ops'], $case['index'], true ),
				$label
			);
			$this->assertSame(
				$case['moveAfter'],
				WP_Intent_Log_Text_Ops::move_position( $case['ops'], $case['index'], false ),
				$label
			);
		}
	}

	public function test_changes_and_lengths_match_every_vector() {
		foreach ( self::load_cases( 'changes' ) as $index => $case ) {
			$label = self::label( 'changes', $index, $case );
			$this->assertSame( $case['changes'], WP_Intent_Log_Text_Ops::changes( $case['ops'] ), $label );
			$this->assertSame( $case['baseLength'], WP_Intent_Log_Text_Ops::base_length( $case['ops'] ), $label );
			$this->assertSame( $case['changeLength'], WP_Intent_Log_Text_Ops::change_length( $case['ops'] ), $label );
		}
	}

	public function test_is_inside_removed_matches_every_vector() {
		foreach ( self::load_cases( 'isInsideRemoved' ) as $index => $case ) {
			$this->assertSame(
				$case['expected'],
				WP_Intent_Log_Text_Ops::is_inside_removed( $case['ops'], $case['index'] ),
				self::label( 'isInsideRemoved', $index, $case )
			);
		}
	}

	public function test_overlaps_matches_every_vector() {
		foreach ( self::load_cases( 'overlaps' ) as $index => $case ) {
			$this->assertSame(
				$case['expected'],
				WP_Intent_Log_Text_Ops::overlaps( $case['mine'], $case['theirs'] ),
				self::label( 'overlaps', $index, $case )
			);
		}
	}

	public function test_split_at_matches_every_vector() {
		foreach ( self::load_cases( 'splitAt' ) as $index => $case ) {
			$label = self::label( 'splitAt', $index, $case );
			$this->assertSame(
				$case['insertGoesLast'],
				WP_Intent_Log_Text_Ops::split_at( $case['ops'], $case['index'], true ),
				$label
			);
			$this->assertSame(
				$case['insertGoesFirst'],
				WP_Intent_Log_Text_Ops::split_at( $case['ops'], $case['index'], false ),
				$label
			);
		}
	}

	public function test_shift_matches_every_vector() {
		foreach ( self::load_cases( 'shift' ) as $index => $case ) {
			$this->assertSame(
				$case['expected'],
				WP_Intent_Log_Text_Ops::shift( $case['ops'], $case['offset'] ),
				self::label( 'shift', $index, $case )
			);
		}
	}

	public function test_join_edits_matches_every_vector() {
		foreach ( self::load_cases( 'joinEdits' ) as $index => $case ) {
			$this->assertSame(
				$case['expected'],
				WP_Intent_Log_Text_Ops::join_edits( $case['first'], $case['second'], $case['join'] ),
				self::label( 'joinEdits', $index, $case )
			);
		}
	}

	public function test_format_change_matches_every_vector() {
		foreach ( self::load_cases( 'formatChange' ) as $index => $case ) {
			$this->assertSame(
				$case['expected'],
				WP_Intent_Log_Text_Ops::format_change( $case['before'], $case['after'] ),
				self::label( 'formatChange', $index, $case )
			);
		}
	}

	/**
	 * A range that ends inside an emoji must not damage the text when an
	 * edit is applied. JavaScript keeps the emoji whole, and so must PHP.
	 */
	public function test_apply_keeps_an_emoji_whole_when_a_range_ends_inside_it() {
		// "a🎉b" is 4 units. The bold range ends between the two halves.
		$field = array(
			'text'    => 'a🎉b',
			'formats' => array(
				array(
					'start'  => 0,
					'end'    => 2,
					'format' => 'bold',
				),
			),
		);
		$this->assertNull( WP_Intent_Log_Text_Ops::apply( $field, array( array( 'insert' => 'x' ) ) ) );
		$this->assertSame(
			array(
				'text'    => 'xa🎉b',
				'formats' => array(
					array(
						'start'  => 1,
						'end'    => 3,
						'format' => 'bold',
					),
				),
			),
			$field
		);
	}

	/**
	 * A PHP string cannot hold half of an emoji, where a JavaScript string
	 * can. A slice that cuts one in two keeps the length JavaScript gives.
	 */
	public function test_a_slice_that_cuts_an_emoji_keeps_its_length() {
		// "a🎉b" is 4 units: a, two halves of the emoji, b.
		$this->assertSame( 4, WP_Intent_Log_Text_Ops::text_length( 'a🎉b' ) );
		$this->assertSame( 'a🎉', WP_Intent_Log_Text_Ops::text_slice( 'a🎉b', 0, 3 ) );
		$this->assertSame( 'a?', WP_Intent_Log_Text_Ops::text_slice( 'a🎉b', 0, 2 ) );
		$this->assertSame( '?b', WP_Intent_Log_Text_Ops::text_slice( 'a🎉b', 2 ) );
		$this->assertSame( '', WP_Intent_Log_Text_Ops::text_slice( 'a🎉b', 9 ) );
	}

	/**
	 * Text that is not valid UTF-8 could not have come from a browser, and
	 * the library refuses it. The check on the way in must catch it first.
	 */
	public function test_steps_with_text_that_is_not_utf8_are_not_valid() {
		$this->assertFalse( WP_Intent_Log_Text_Ops::is_valid( array( array( 'insert' => "a\xFF" ) ) ) );
		// A surrogate half written as three bytes.
		$this->assertFalse( WP_Intent_Log_Text_Ops::is_valid( array( array( 'insert' => "\xED\xA0\xBD" ) ) ) );
	}
}
