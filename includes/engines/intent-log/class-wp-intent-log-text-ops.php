<?php
/**
 * WP_Intent_Log_Text_Ops class
 *
 * @package gutenberg
 */

use Automattic\Delta\Delta;
use Automattic\Delta\EncodingException;
use Automattic\Delta\Utf16;

if ( ! class_exists( 'WP_Intent_Log_Text_Ops' ) ) {

	/**
	 * Text edits as Delta steps: the PHP twin of
	 * `src/engines/intent-log/text-ops.js`.
	 *
	 * This is the only class that uses the Delta library
	 * (`includes/lib/delta-php/`). A text edit is a list of steps over one
	 * field's text: keep N units, insert a string, delete N units. Positions
	 * count UTF-16 units, the way JavaScript counts a string.
	 *
	 *     // "The quick fox": add "brown " before "fox".
	 *     array( array( 'retain' => 10 ), array( 'insert' => 'brown ' ) )
	 *
	 *     // Select "quick" and type "fast" (a rewrite).
	 *     array( array( 'retain' => 4 ), array( 'insert' => 'fast' ), array( 'delete' => 5 ) )
	 *
	 * Steps travel as PHP arrays, the shape `json_decode( $json, true )`
	 * gives. The library works with objects, so this class converts on the
	 * way in and on the way out.
	 *
	 * Both languages must give the same result for the same input. The
	 * shared vectors in `tests/phpunit/test-vectors/text-ops.json` are the
	 * contract.
	 *
	 * @since n.e.x.t
	 * @access private
	 */
	class WP_Intent_Log_Text_Ops {
		/**
		 * The largest whole number JavaScript holds exactly
		 * (`Number.MAX_SAFE_INTEGER`).
		 *
		 * @since n.e.x.t
		 * @var int
		 */
		const MAX_SAFE_INTEGER = 9007199254740991;

		/**
		 * Length of a text in UTF-16 units. Same as `text.length` in
		 * JavaScript: an emoji counts as 2.
		 *
		 * @since n.e.x.t
		 *
		 * @param string $text UTF-8 text.
		 * @return int Length in UTF-16 units.
		 */
		public static function text_length( string $text ): int {
			if ( '' === $text ) {
				return 0;
			}
			if ( self::is_one_byte_text( $text ) ) {
				return strlen( $text );
			}
			return Utf16::length( $text );
		}

		/**
		 * Whether every character of a text takes one byte. Then a position
		 * in UTF-16 units is the same as a position in bytes, and PHP's own
		 * string functions give the answer at once. Most text is like this.
		 *
		 * @since n.e.x.t
		 *
		 * @param string $text UTF-8 text.
		 * @return bool Whether the text is plain ASCII.
		 */
		private static function is_one_byte_text( string $text ): bool {
			return 1 !== preg_match( '/[\x80-\xFF]/', $text );
		}

		/**
		 * Part of a text, by UTF-16 positions. Same as `text.slice( start,
		 * end )` in JavaScript for positions that are zero or more.
		 *
		 * A PHP string cannot hold half of an emoji. When a cut falls inside
		 * one, the half is replaced with "?", so the part keeps the length
		 * JavaScript gives it.
		 *
		 * @since n.e.x.t
		 *
		 * @param string   $text  UTF-8 text.
		 * @param int      $start Start position.
		 * @param int|null $end   End position (exclusive), or null for the end.
		 * @return string The part of the text.
		 */
		public static function text_slice( string $text, int $start, ?int $end = null ): string {
			if ( '' === $text ) {
				return '';
			}
			$one_byte = self::is_one_byte_text( $text );
			if ( $one_byte ) {
				$length = strlen( $text );
			} else {
				$length = Utf16::length( $text );
			}
			if ( null === $end || $end > $length ) {
				$end = $length;
			}
			$start = max( 0, $start );
			if ( $end <= $start ) {
				return '';
			}
			if ( $one_byte ) {
				return substr( $text, $start, $end - $start );
			}
			if ( ! self::has_pairs( $text ) ) {
				return Utf16::substr( $text, $start, $end - $start );
			}
			$prefix = '';
			$suffix = '';
			if ( self::cuts_character( $text, $start ) ) {
				$prefix = '?';
				++$start;
			}
			if ( self::cuts_character( $text, $end ) ) {
				$suffix = '?';
				--$end;
			}
			return $prefix . Utf16::substr( $text, $start, $end - $start ) . $suffix;
		}

		/**
		 * Whether a text holds only whole characters. A PHP string cannot
		 * hold half of a surrogate pair, so this checks that the text is
		 * valid UTF-8.
		 *
		 * @since n.e.x.t
		 *
		 * @param string $text Text.
		 * @return bool Whether the text is well formed.
		 */
		public static function is_well_formed( string $text ): bool {
			return Utf16::isValid( $text );
		}

		/**
		 * Whether a text has a character that is two UTF-16 units long (a
		 * surrogate pair in JavaScript, four bytes in UTF-8). Only such a
		 * character can be cut in two.
		 *
		 * @since n.e.x.t
		 *
		 * @param string $text UTF-8 text.
		 * @return bool Whether the text has such a character.
		 */
		private static function has_pairs( string $text ): bool {
			return strlen( $text ) !== strcspn( $text, "\xF0\xF1\xF2\xF3\xF4" );
		}

		/**
		 * Whether a position cuts one character (a surrogate pair) in two.
		 *
		 * @since n.e.x.t
		 *
		 * @param string $text  UTF-8 text.
		 * @param int    $index Position in UTF-16 units.
		 * @return bool Whether the position is inside a pair.
		 */
		private static function cuts_character( string $text, int $index ): bool {
			if ( $index <= 0 ) {
				return false;
			}
			try {
				// The library refuses a position between the two halves.
				Utf16::byteOffset( $text, $index );
			} catch ( EncodingException $e ) {
				return true;
			}
			return false;
		}

		/**
		 * Whether a value is a whole number above zero.
		 *
		 * @since n.e.x.t
		 *
		 * @param mixed $value Candidate length.
		 * @return bool Whether it is a length.
		 */
		private static function is_length( $value ): bool {
			return is_int( $value ) && $value > 0 && $value <= self::MAX_SAFE_INTEGER;
		}

		/**
		 * Whether a value is a well-formed list of steps, in the one form
		 * the library itself writes: no empty step, no two steps of the same
		 * kind in a row, an insert before the delete it replaces, and no
		 * keep at the end. Says nothing about a text: see misfit().
		 *
		 * @since n.e.x.t
		 *
		 * @param mixed $ops Candidate steps.
		 * @return bool Whether the steps are well formed.
		 */
		public static function is_valid( $ops ): bool {
			if ( ! is_array( $ops ) || 0 === count( $ops ) ) {
				return false;
			}
			// A JSON list decodes to keys 0, 1, 2 and so on. Anything else
			// was a JSON object.
			if ( array_keys( $ops ) !== range( 0, count( $ops ) - 1 ) ) {
				return false;
			}
			$previous = '';
			foreach ( $ops as $op ) {
				if ( ! is_array( $op ) || 1 !== count( $op ) ) {
					return false;
				}
				$kind = key( $op );
				if ( 'insert' === $kind ) {
					if ( ! is_string( $op['insert'] ) || '' === $op['insert'] || ! self::is_well_formed( $op['insert'] ) ) {
						return false;
					}
				} elseif ( 'retain' === $kind || 'delete' === $kind ) {
					if ( ! self::is_length( $op[ $kind ] ) ) {
						return false;
					}
				} else {
					return false;
				}
				if ( $kind === $previous || ( 'delete' === $previous && 'insert' === $kind ) ) {
					return false;
				}
				$previous = $kind;
			}
			return 'retain' !== $previous;
		}

		/**
		 * Why the steps cannot be applied to a text, or null when they can.
		 *
		 * @since n.e.x.t
		 *
		 * @param array  $ops  Steps.
		 * @param string $text The text they would be applied to.
		 * @return string|null 'out-of-range', 'splits-character', or null.
		 */
		public static function misfit( array $ops, string $text ): ?string {
			$text_length = self::text_length( $text );
			$has_pairs   = self::has_pairs( $text );
			$at          = 0;
			foreach ( $ops as $op ) {
				if ( array_key_exists( 'insert', $op ) ) {
					if ( $has_pairs && self::cuts_character( $text, $at ) ) {
						return 'splits-character';
					}
					continue;
				}
				$is_delete = array_key_exists( 'delete', $op );
				if ( $is_delete ) {
					$length = $op['delete'];
				} else {
					$length = $op['retain'];
				}
				if ( $at + $length > $text_length ) {
					return 'out-of-range';
				}
				if (
					$is_delete &&
					$has_pairs &&
					( self::cuts_character( $text, $at ) || self::cuts_character( $text, $at + $length ) )
				) {
					return 'splits-character';
				}
				$at += $length;
			}
			return null;
		}

		/**
		 * Shifts format ranges to account for `$length` units inserted at
		 * `$offset`.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $formats Ranges (by reference).
		 * @param int   $offset  Insert position.
		 * @param int   $length  Inserted length.
		 */
		public static function shift_formats_for_insert( array &$formats, int $offset, int $length ): void {
			foreach ( $formats as &$span ) {
				if ( $offset <= $span['start'] ) {
					$span['start'] += $length;
					$span['end']   += $length;
				} elseif ( $offset < $span['end'] ) {
					$span['end'] += $length;
				}
			}
			unset( $span );
		}

		/**
		 * Shifts format ranges to account for a removed range. Ranges that
		 * end up empty are dropped.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $formats Ranges.
		 * @param int   $start   Removed range start.
		 * @param int   $end     Removed range end (exclusive).
		 * @return array The ranges that are left.
		 */
		public static function shift_formats_for_delete( array $formats, int $start, int $end ): array {
			$removed = $end - $start;
			$adjust  = static function ( int $position ) use ( $start, $end, $removed ): int {
				if ( $position <= $start ) {
					return $position;
				}
				if ( $position >= $end ) {
					return $position - $removed;
				}
				return $start;
			};
			$result  = array();
			foreach ( $formats as $span ) {
				$span['start'] = $adjust( $span['start'] );
				$span['end']   = $adjust( $span['end'] );
				if ( $span['end'] > $span['start'] ) {
					$result[] = $span;
				}
			}

			return $result;
		}

		/**
		 * Removes a range from a field: its text and its format ranges.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $field Field (by reference).
		 * @param int   $start Range start.
		 * @param int   $end   Range end (exclusive).
		 */
		public static function apply_text_delete( array &$field, int $start, int $end ): void {
			$field['text']    = self::text_slice( $field['text'], 0, $start ) . self::text_slice( $field['text'], $end );
			$field['formats'] = self::shift_formats_for_delete( $field['formats'], $start, $end );
		}

		/**
		 * Inserts text into a field: its text and its format ranges.
		 *
		 * @since n.e.x.t
		 *
		 * @param array  $field  Field (by reference).
		 * @param int    $offset Insert position.
		 * @param string $text   Inserted text.
		 */
		public static function apply_text_insert( array &$field, int $offset, string $text ): void {
			$field['text'] = self::text_slice( $field['text'], 0, $offset ) . $text . self::text_slice( $field['text'], $offset );
			self::shift_formats_for_insert( $field['formats'], $offset, self::text_length( $text ) );
		}

		/**
		 * Applies steps to a field: its text and its format ranges.
		 *
		 * A rewrite removes first and inserts second. The library writes it
		 * the other way round, and that order would make text that replaces
		 * the end of a bold word come out bold.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $field Field (by reference). Changed only when the
		 *                     steps fit.
		 * @param array $ops   Steps.
		 * @return string|null Why nothing was applied ('out-of-range' or
		 *                     'splits-character'), or null.
		 */
		public static function apply( array &$field, array $ops ): ?string {
			$problem = self::misfit( $ops, $field['text'] );
			if ( null !== $problem ) {
				return $problem;
			}
			$ops   = array_values( $ops );
			$count = count( $ops );
			$at    = 0;
			for ( $i = 0; $i < $count; $i++ ) {
				$op = $ops[ $i ];
				if ( array_key_exists( 'retain', $op ) ) {
					$at += $op['retain'];
				} elseif ( array_key_exists( 'insert', $op ) ) {
					$next = $ops[ $i + 1 ] ?? null;
					if ( null !== $next && array_key_exists( 'delete', $next ) ) {
						self::apply_text_delete( $field, $at, $at + $next['delete'] );
						++$i;
					}
					self::apply_text_insert( $field, $at, $op['insert'] );
					$at += self::text_length( $op['insert'] );
				} else {
					self::apply_text_delete( $field, $at, $at + $op['delete'] );
				}
			}
			return null;
		}

		/**
		 * The library's steps as PHP arrays. The library hands back objects.
		 *
		 * @since n.e.x.t
		 *
		 * @param Delta $delta A Delta.
		 * @return array Steps.
		 */
		private static function to_steps( Delta $delta ): array {
			$steps = array();
			foreach ( $delta->ops as $op ) {
				$steps[] = get_object_vars( $op );
			}
			return $steps;
		}

		/**
		 * Moves one edit around another edit made on the same text at the
		 * same time: returns `$mine` as it applies after `$theirs`.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $mine         The edit to move.
		 * @param array $theirs       The edit it moves around.
		 * @param bool  $theirs_first Who wins when both insert at one place:
		 *                            true puts their text first.
		 * @return array The moved edit. Empty when nothing is left of it.
		 */
		public static function adjust( array $mine, array $theirs, bool $theirs_first ): array {
			$theirs_delta = new Delta( array_values( $theirs ) );
			return self::to_steps( $theirs_delta->transform( new Delta( array_values( $mine ) ), $theirs_first ) );
		}

		/**
		 * Moves a position through an edit: a caret, a split point, or one
		 * end of a format range. A position inside removed text lands where
		 * the removed text began.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $ops         The edit.
		 * @param int   $index       The position, in the text before the edit.
		 * @param bool  $stay_before When the edit inserts exactly at the
		 *                           position: true keeps the position in front
		 *                           of the new text.
		 * @return int The position in the text after the edit.
		 */
		public static function move_position( array $ops, int $index, bool $stay_before ): int {
			$delta = new Delta( array_values( $ops ) );
			return $delta->transformPosition( $index, $stay_before );
		}

		/**
		 * The changes of an edit, in positions of the text before it. An
		 * insert has `start === end`. A delete has no text. A rewrite has
		 * both.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $ops Steps.
		 * @return array Changes, left to right. Each is array( 'start' =>
		 *               int, 'end' => int, 'text' => string ).
		 */
		public static function changes( array $ops ): array {
			$ops   = array_values( $ops );
			$count = count( $ops );
			$list  = array();
			$at    = 0;
			for ( $i = 0; $i < $count; $i++ ) {
				$op = $ops[ $i ];
				if ( array_key_exists( 'retain', $op ) ) {
					$at += $op['retain'];
				} elseif ( array_key_exists( 'insert', $op ) ) {
					$next = $ops[ $i + 1 ] ?? null;
					if ( null !== $next && array_key_exists( 'delete', $next ) ) {
						$list[] = array(
							'start' => $at,
							'end'   => $at + $next['delete'],
							'text'  => $op['insert'],
						);
						$at    += $next['delete'];
						++$i;
					} else {
						$list[] = array(
							'start' => $at,
							'end'   => $at,
							'text'  => $op['insert'],
						);
					}
				} else {
					$list[] = array(
						'start' => $at,
						'end'   => $at + $op['delete'],
						'text'  => '',
					);
					$at    += $op['delete'];
				}
			}
			return $list;
		}

		/**
		 * The steps of one change: keep `$start` units, insert, remove.
		 *
		 *     // "The quick fox": select "quick" and type "fast".
		 *     WP_Intent_Log_Text_Ops::change_ops( 4, 5, 'fast' );
		 *     // array( array( 'retain' => 4 ), array( 'insert' => 'fast' ), array( 'delete' => 5 ) )
		 *
		 * @since n.e.x.t
		 *
		 * @param int    $start    Position of the change.
		 * @param int    $removed  Units removed there.
		 * @param string $inserted Text inserted there.
		 * @return array Steps. Empty when the change does nothing.
		 */
		public static function change_ops( int $start, int $removed, string $inserted ): array {
			$ops = array();
			if ( $removed <= 0 && '' === $inserted ) {
				return $ops;
			}
			if ( $start > 0 ) {
				$ops[] = array( 'retain' => $start );
			}
			if ( '' !== $inserted ) {
				$ops[] = array( 'insert' => $inserted );
			}
			if ( $removed > 0 ) {
				$ops[] = array( 'delete' => $removed );
			}
			return $ops;
		}

		/**
		 * How many units of the text an edit reads: everything up to the
		 * end of its last change.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $ops Steps.
		 * @return int Length.
		 */
		public static function base_length( array $ops ): int {
			$length = 0;
			foreach ( $ops as $op ) {
				if ( array_key_exists( 'retain', $op ) ) {
					$length += $op['retain'];
				} elseif ( array_key_exists( 'delete', $op ) ) {
					$length += $op['delete'];
				}
			}
			return $length;
		}

		/**
		 * How much longer (or shorter, when negative) an edit makes the
		 * text.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $ops Steps.
		 * @return int Inserted units minus removed units.
		 */
		public static function change_length( array $ops ): int {
			$change = 0;
			foreach ( $ops as $op ) {
				if ( array_key_exists( 'insert', $op ) ) {
					$change += self::text_length( $op['insert'] );
				} elseif ( array_key_exists( 'delete', $op ) ) {
					$change -= $op['delete'];
				}
			}
			return $change;
		}

		/**
		 * Whether a position lies strictly inside text an edit removes.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $ops   The edit.
		 * @param int   $index The position, in the text before the edit.
		 * @return bool Whether the position is inside a removed range.
		 */
		public static function is_inside_removed( array $ops, int $index ): bool {
			foreach ( self::changes( $ops ) as $change ) {
				if ( $change['start'] < $index && $index < $change['end'] ) {
					return true;
				}
			}
			return false;
		}

		/**
		 * Whether two edits made on the same text at the same time must go
		 * to review, and why. Overlap is measured on the text both started
		 * from.
		 *
		 * - My insert strictly inside a range they removed.
		 * - Their insert strictly inside a range I remove.
		 * - Two ranges that share text, when either side also inserts (a
		 *   rewrite).
		 *
		 * Touching at an edge is not overlap, and two inserts at one place
		 * are not. Two plain deletes that share text merge: both people
		 * wanted that text gone.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $mine   The edit being decided.
		 * @param array $theirs The edit the server accepted first.
		 * @return string|null 'position-in-deleted-range',
		 *                     'concurrent-insert-in-range',
		 *                     'concurrent-replace-overlap', or null when the
		 *                     edits combine.
		 */
		public static function overlaps( array $mine, array $theirs ): ?string {
			$their_changes = self::changes( $theirs );
			foreach ( self::changes( $mine ) as $a ) {
				$a_is_insert = $a['start'] === $a['end'];
				foreach ( $their_changes as $b ) {
					$b_is_insert = $b['start'] === $b['end'];
					if ( $a_is_insert && $b_is_insert ) {
						continue;
					}
					if ( $a_is_insert ) {
						if ( $b['start'] < $a['start'] && $a['start'] < $b['end'] ) {
							return 'position-in-deleted-range';
						}
						continue;
					}
					if ( $b_is_insert ) {
						if ( $a['start'] < $b['start'] && $b['start'] < $a['end'] ) {
							return 'concurrent-insert-in-range';
						}
						continue;
					}
					if (
						$a['start'] < $b['end'] &&
						$b['start'] < $a['end'] &&
						( '' !== $a['text'] || '' !== $b['text'] )
					) {
						return 'concurrent-replace-overlap';
					}
				}
			}
			return null;
		}

		/**
		 * Cuts an edit at a position where the text is split into two
		 * blocks.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $ops                     The edit.
		 * @param int   $index                   The cut, in the text before
		 *                                       the edit.
		 * @param bool  $insert_at_cut_goes_last Where an insert exactly at
		 *                                       the cut goes: true puts it in
		 *                                       the second part.
		 * @return array array( 'before' => steps for the first block,
		 *               'after' => steps for the second (positions count from
		 *               the cut), 'crosses' => whether a rewrite spans the
		 *               cut ).
		 */
		public static function split_at( array $ops, int $index, bool $insert_at_cut_goes_last ): array {
			$ops     = array_values( $ops );
			$count   = count( $ops );
			$before  = new Delta();
			$after   = new Delta();
			$at      = 0;
			$crosses = false;
			for ( $i = 0; $i < $count; $i++ ) {
				$op = $ops[ $i ];
				if ( array_key_exists( 'insert', $op ) ) {
					if ( $at < $index || ( $at === $index && ! $insert_at_cut_goes_last ) ) {
						$before->insert( $op['insert'] );
					} else {
						$after->insert( $op['insert'] );
					}
					$next = $ops[ $i + 1 ] ?? null;
					if (
						null !== $next &&
						array_key_exists( 'delete', $next ) &&
						$at < $index &&
						$at + $next['delete'] > $index
					) {
						$crosses = true;
					}
					continue;
				}
				$is_retain = array_key_exists( 'retain', $op );
				if ( $is_retain ) {
					$length = $op['retain'];
				} else {
					$length = $op['delete'];
				}
				$head = max( 0, min( $length, $index - $at ) );
				$tail = $length - $head;
				if ( $is_retain ) {
					if ( $head > 0 ) {
						$before->retain( $head );
					}
					if ( $tail > 0 ) {
						$after->retain( $tail );
					}
				} else {
					if ( $head > 0 ) {
						$before->delete( $head );
					}
					if ( $tail > 0 ) {
						$after->delete( $tail );
					}
				}
				$at += $length;
			}
			return array(
				'before'  => self::to_steps( $before->chop() ),
				'after'   => self::to_steps( $after->chop() ),
				'crosses' => $crosses,
			);
		}

		/**
		 * Moves an edit to the right by `$offset` units: the same edit on a
		 * text that has `$offset` more units in front.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $ops    The edit.
		 * @param int   $offset Units in front.
		 * @return array The moved edit.
		 */
		public static function shift( array $ops, int $offset ): array {
			if ( $offset <= 0 ) {
				return $ops;
			}
			$front = new Delta();
			$front->retain( $offset );
			return self::to_steps( $front->concat( new Delta( array_values( $ops ) ) ) );
		}

		/**
		 * Joins two edits of one text into one: `$first` touches only the
		 * first `$join` units, and `$second` only what follows them.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $first  The edit of the front part.
		 * @param array $second The edit of the rest, already moved by `$join`.
		 * @param int   $join   Where the rest begins.
		 * @return array One edit.
		 */
		public static function join_edits( array $first, array $second, int $join ): array {
			$front = new Delta( array_values( $first ) );
			$pad   = $join - self::base_length( $first );
			if ( $pad > 0 ) {
				$front->retain( $pad );
			}
			$rest = self::split_at( $second, $join, true )['after'];
			return self::to_steps( $front->concat( new Delta( $rest ) )->chop() );
		}
	}
}
