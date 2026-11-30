<?php
/**
 * WP_Intent_Log_Planner class
 *
 * @package gutenberg
 */

if ( ! class_exists( 'WP_Intent_Log_Planner' ) ) {

	/**
	 * The intent-log engine's batch planner — the PHP twin of
	 * `src/engines/intent-log/rebase.js` (and `sync-id.js` for genesis
	 * identity).
	 *
	 * The plan_batch() method is THE shared deterministic core: a pure function of
	 * (units, log, doc-at) that decides, for one client's batch, which
	 * intents apply (with transformed payloads), which escalate to the
	 * proposal lane, and which void. The server commits a plan at ingest; a
	 * caught-up JS client runs the same planner over its log copy to predict
	 * dispositions — so this implementation must match the JS one exactly.
	 *
	 * Two edits made at the same time are adjusted around each other by one
	 * function, adjust_pair(). The server walks a batch of one tab's edits
	 * through every row stored after the batch's position, whoever wrote
	 * the row. Text positions are moved by the Delta library, through
	 * WP_Intent_Log_Text_Ops. The rules for blocks, settings and post
	 * fields are written out here.
	 *
	 * The frozen transcripts in `tests/phpunit/test-vectors/planner.json`
	 * and the identity vectors in `sync-id.json` are the contract (the JS
	 * harness replays an identical copy under
	 * `tests/js/engines/intent-log/test-vectors/`).
	 *
	 * @since 7.2.0
	 * @access private
	 */
	class WP_Intent_Log_Planner {
		/**
		 * Every reason an intent can escalate.
		 *
		 * @since 7.2.0
		 * @var string[]
		 */
		const ESCALATION_REASONS = array(
			'target-deleted',
			'range-crosses-split',
			'concurrent-insert-in-range',
			'position-in-deleted-range',
			'concurrent-replace-overlap',
			'content-replaced',
			'merge-dropped-field',
			'attr-conflict',
			'property-conflict',
			'dependent-on-escalated',
		);

		/**
		 * The reasons a tab may give when it sets aside one of its own
		 * unsent edits (see is_valid_set_aside()): the clashes adjust_pair()
		 * finds, and following an edit that was set aside.
		 *
		 * @since n.e.x.t
		 * @var string[]
		 */
		const SET_ASIDE_MARK_REASONS = self::ESCALATION_REASONS;

		/**
		 * The text family: a text edit (every insert, delete and rewrite,
		 * as Delta steps) and a format.
		 *
		 * @since 7.2.0
		 * @var string[]
		 */
		const TEXT_INTENT_TYPES = array( 'edit_text', 'format_text' );

		/**
		 * Deterministic genesis syncId:
		 * base64url( sha256( "postId:revisionId:path.join('.')" )[0..16) ).
		 *
		 * The scheme is not tied to this engine, so it lives in
		 * WP_RTC_Block_Identity; this is its intent-log name.
		 *
		 * @since 7.2.0
		 *
		 * @param int   $post_id     Post ID.
		 * @param int   $revision_id Revision ID.
		 * @param int[] $path        Block path (child indices from the root).
		 * @return string 22-character base64url syncId.
		 */
		public static function genesis_sync_id( int $post_id, int $revision_id, array $path ): string {
			return WP_RTC_Block_Identity::genesis_sync_id( $post_id, $revision_id, $path );
		}

		/**
		 * Groups a batch into atomic units: contiguous runs sharing a txnId,
		 * singletons otherwise.
		 *
		 * @since 7.2.0
		 *
		 * @param array $intents Intents in authoring order.
		 * @return array Units.
		 */
		public static function group_units( array $intents ): array {
			$units = array();
			foreach ( $intents as $intent ) {
				$last_index = count( $units ) - 1;
				if (
					null !== ( $intent['txnId'] ?? null ) &&
					$last_index >= 0 &&
					( $units[ $last_index ][0]['txnId'] ?? null ) === $intent['txnId']
				) {
					$units[ $last_index ][] = $intent;
				} else {
					$units[] = array( $intent );
				}
			}

			return $units;
		}

		/**
		 * Frame key for one named field of a block.
		 *
		 * Frame keys name the text of one field (`syncId::field`), or of a
		 * whole block (a bare `syncId`). They are read from payloads only,
		 * never from a document, so a tab and the server work out the same
		 * keys. They answer one question: does a later edit of the same
		 * author count on an earlier one? When the earlier edit is set
		 * aside, the later one was made on text the document does not have,
		 * and goes to review with it.
		 *
		 * @since 7.2.0
		 *
		 * @param string $sync_id Block id.
		 * @param string $field   Field name.
		 * @return string Frame key.
		 */
		private static function field_frame_key( string $sync_id, string $field ): string {
			return $sync_id . '::' . $field;
		}

		/**
		 * Whether two frame keys address overlapping text state (a bare
		 * block-wide key overlaps every field key of that block).
		 *
		 * @since 7.2.0
		 *
		 * @param string $a Frame key.
		 * @param string $b Frame key.
		 * @return bool Whether the frames overlap.
		 */
		public static function frame_keys_overlap( string $a, string $b ): bool {
			if ( $a === $b ) {
				return true;
			}
			return ( false === strpos( $a, '::' ) && 0 === strpos( $b, $a . '::' ) )
				|| ( false === strpos( $b, '::' ) && 0 === strpos( $a, $b . '::' ) );
		}

		/**
		 * Frame keys an intent READS: its payload carries positions or
		 * lengths that only mean something against one state of that text.
		 * A format does not count. A range placed a little off can be
		 * fixed by hand, and misplaced content cannot.
		 *
		 * @since 7.2.0
		 *
		 * @param array $intent Intent.
		 * @return string[] Frame keys.
		 */
		public static function frame_read_targets( array $intent ): array {
			if ( isset( $intent['textSlices'] ) ) {
				$targets = array();
				foreach ( WP_Intent_Log_Document::text_slice_intents( $intent ) as $part ) {
					$targets = array_merge( $targets, self::frame_read_targets( $part ) );
				}
				return $targets;
			}
			$payload = $intent['payload'];
			switch ( $intent['type'] ) {
				case 'edit_text':
				case 'split_block':
					return array( self::field_frame_key( $payload['syncId'], $payload['field'] ) );
				case 'merge_blocks':
					return array(
						self::field_frame_key( $payload['survivorId'], $payload['field'] ),
						$payload['absorbedId'],
					);
				default:
					return array();
			}
		}

		/**
		 * Frame keys an intent WRITES (shifts, splits, merges, or replaces),
		 * so that positions made before it no longer fit.
		 *
		 * @since 7.2.0
		 *
		 * @param array $intent Intent.
		 * @return string[] Frame keys.
		 */
		public static function frame_write_targets( array $intent ): array {
			if ( isset( $intent['textSlices'] ) ) {
				$targets = array();
				foreach ( WP_Intent_Log_Document::text_slice_intents( $intent ) as $part ) {
					$targets = array_merge( $targets, self::frame_write_targets( $part ) );
				}
				return $targets;
			}
			$payload = $intent['payload'];
			switch ( $intent['type'] ) {
				case 'edit_text':
				case 'replace_attr_content':
					return array( self::field_frame_key( $payload['syncId'], $payload['field'] ) );
				case 'split_block':
					return array(
						self::field_frame_key( $payload['syncId'], $payload['field'] ),
						self::field_frame_key( $payload['newSyncId'], $payload['field'] ),
					);
				case 'merge_blocks':
					return array(
						self::field_frame_key( $payload['survivorId'], $payload['field'] ),
						$payload['absorbedId'],
					);
				default:
					return array();
			}
		}

		/**
		 * Block ids an intent brings into existence. If the intent does not
		 * apply, these ids exist only in its author's view.
		 *
		 * @since 7.2.0
		 *
		 * @param array $intent Intent.
		 * @return string[] Created block ids.
		 */
		public static function created_ids( array $intent ): array {
			if ( 'insert_block' === $intent['type'] ) {
				$ids     = array();
				$collect = static function ( $block ) use ( &$collect, &$ids ) {
					$ids[] = $block['syncId'];
					foreach ( $block['children'] ?? array() as $child ) {
						$collect( $child );
					}
				};
				$collect( $intent['payload']['block'] );
				return $ids;
			}
			if ( 'split_block' === $intent['type'] ) {
				return array( $intent['payload']['newSyncId'] );
			}
			return array();
		}

		/**
		 * Validates an intent payload against the vocabulary schema — the
		 * PHP mirror of createIntent()'s PAYLOAD_SCHEMAS plus its range
		 * checks. Payloads reach typed planner/document code, so the route
		 * must reject malformed ones with a 400 instead of fataling
		 * mid-plan. SyncIds additionally must not contain `::`, which would
		 * silently break the frame-key algebra (frame keys are
		 * `syncId::field`).
		 *
		 * @since 7.2.0
		 *
		 * @param string $type    Intent type.
		 * @param array  $payload Intent payload.
		 * @return bool Whether the payload is valid for the type.
		 */
		public static function is_valid_payload( string $type, array $payload ): bool {
			$is_sync_id         = static function ( $value ): bool {
				return is_string( $value ) && '' !== $value && false === strpos( $value, '::' );
			};
			$is_sync_id_or_null = static function ( $value ) use ( $is_sync_id ): bool {
				return null === $value || $is_sync_id( $value );
			};
			$is_nonempty_string = static function ( $value ): bool {
				return is_string( $value ) && '' !== $value;
			};
			$is_nn_int          = static function ( $value ): bool {
				return is_int( $value ) && $value >= 0;
			};
			$is_text            = 'is_string';
			$is_any             = static function (): bool {
				return true;
			};

			/*
			 * Block names materialize into comment delimiters UNESCAPED
			 * (serialize_block escapes attrs, not the name), so a name
			 * outside the block-name grammar could break out of the comment
			 * and inject markup. Reject for everyone.
			 */
			$is_block_type = static function ( $value ): bool {
				return is_string( $value )
					&& (bool) preg_match( '/^[a-z][a-z0-9-]*(\/[a-z][a-z0-9-]*)?$/', $value );
			};
			$is_block      = null;
			$is_block      = static function ( $value ) use ( &$is_block, $is_sync_id, $is_block_type ): bool {
				if ( ! is_array( $value ) || ! $is_sync_id( $value['syncId'] ?? null ) || ! $is_block_type( $value['blockType'] ?? null ) ) {
					return false;
				}
				foreach ( $value['children'] ?? array() as $child ) {
					if ( ! $is_block( $child ) ) {
						return false;
					}
				}
				return true;
			};

			$schemas = array(
				'set_attr'             => array(
					'syncId'          => $is_sync_id,
					'key'             => $is_nonempty_string,
					'value'           => $is_any,
					'observedVersion' => $is_nn_int,
				),
				'remove_attr'          => array(
					'syncId'          => $is_sync_id,
					'key'             => $is_nonempty_string,
					'observedVersion' => $is_nn_int,
				),
				'set_property'         => array(
					'name'            => $is_nonempty_string,
					'value'           => $is_any,
					'observedVersion' => $is_nn_int,
				),
				'insert_block'         => array(
					'block'          => $is_block,
					'parentId'       => $is_sync_id_or_null,
					'afterSiblingId' => $is_sync_id_or_null,
				),
				'remove_block'         => array(
					'syncId' => $is_sync_id,
				),
				'move_block'           => array(
					'syncId'         => $is_sync_id,
					'newParentId'    => $is_sync_id_or_null,
					'afterSiblingId' => $is_sync_id_or_null,
				),
				'split_block'          => array(
					'syncId'    => $is_sync_id,
					'field'     => $is_nonempty_string,
					'offset'    => $is_nn_int,
					'newSyncId' => $is_sync_id,
				),
				'merge_blocks'         => array(
					'survivorId' => $is_sync_id,
					'absorbedId' => $is_sync_id,
					'field'      => $is_nonempty_string,
					'joinOffset' => $is_nn_int,
				),
				'transform_block'      => array(
					'syncId'       => $is_sync_id,
					'newBlockType' => $is_block_type,
				),
				'edit_text'            => array(
					'syncId' => $is_sync_id,
					'field'  => $is_nonempty_string,
					'ops'    => array( 'WP_Intent_Log_Text_Ops', 'is_valid' ),
				),
				'format_text'          => array(
					'syncId' => $is_sync_id,
					'field'  => $is_nonempty_string,
					'start'  => $is_nn_int,
					'end'    => $is_nn_int,
					'format' => $is_nonempty_string,
					'on'     => 'is_bool',
				),
				'replace_attr_content' => array(
					'syncId'          => $is_sync_id,
					'field'           => $is_nonempty_string,
					'newText'         => $is_text,
					'observedVersion' => $is_nn_int,
				),
			);

			if ( ! isset( $schemas[ $type ] ) ) {
				return false;
			}
			$schema = $schemas[ $type ];
			foreach ( $schema as $field => $predicate ) {
				if ( ! array_key_exists( $field, $payload ) || ! $predicate( $payload[ $field ] ) ) {
					return false;
				}
			}
			foreach ( array_keys( $payload ) as $field ) {
				if ( ! isset( $schema[ $field ] ) ) {
					return false; // Extraneous field.
				}
			}
			// Range sanity, mirroring createIntent().
			if ( 'format_text' === $type && $payload['end'] <= $payload['start'] ) {
				return false;
			}
			return true;
		}

		/**
		 * Block ids that must survive for the intent to remain applicable.
		 *
		 * @since 7.2.0
		 *
		 * @param array $intent Intent.
		 * @return string[] Required block ids.
		 */
		private static function required_targets( array $intent ): array {
			if ( isset( $intent['textSlices'] ) ) {
				$targets = array();
				foreach ( WP_Intent_Log_Document::text_slice_intents( $intent ) as $part ) {
					$targets = array_merge( $targets, self::required_targets( $part ) );
				}
				return $targets;
			}
			$payload = $intent['payload'];
			switch ( $intent['type'] ) {
				case 'set_property':
					// Entity properties target the document, not a block.
					return array();
				case 'insert_block':
					return null === $payload['parentId'] ? array() : array( $payload['parentId'] );
				case 'move_block':
					return null === $payload['newParentId']
						? array( $payload['syncId'] )
						: array( $payload['syncId'], $payload['newParentId'] );
				case 'merge_blocks':
					return array( $payload['survivorId'], $payload['absorbedId'] );
				default:
					return array( $payload['syncId'] );
			}
		}

		/**
		 * Returns an intent copy with payload overrides. Every envelope
		 * field is kept, so attribution survives.
		 *
		 * @since 7.2.0
		 *
		 * @param array $intent  Intent.
		 * @param array $changes Payload overrides.
		 * @return array Transformed intent.
		 */
		private static function with_payload( array $intent, array $changes ): array {
			$intent['payload'] = array_merge( $intent['payload'], $changes );
			return $intent;
		}

		/**
		 * The outcome of an edit that still applies.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $intent The edit, adjusted.
		 * @return array array( 'outcome' => 'clean', 'intent' => array ).
		 */
		private static function clean( array $intent ): array {
			return array(
				'outcome' => 'clean',
				'intent'  => $intent,
			);
		}

		/**
		 * The outcome of an edit that goes to review.
		 *
		 * @since n.e.x.t
		 *
		 * @param array  $intent The edit.
		 * @param string $reason Escalation reason.
		 * @return array array( 'outcome' => 'escalate', 'intent', 'reason' ).
		 */
		private static function escalate( array $intent, string $reason ): array {
			return array(
				'outcome' => 'escalate',
				'intent'  => $intent,
				'reason'  => $reason,
			);
		}

		/**
		 * The outcome of an edit that has nothing left to do.
		 *
		 * @since n.e.x.t
		 *
		 * @param array  $intent The edit.
		 * @param string $reason Void reason.
		 * @return array array( 'outcome' => 'void', 'intent', 'reason' ).
		 */
		private static function void_out( array $intent, string $reason ): array {
			return array(
				'outcome' => 'void',
				'intent'  => $intent,
				'reason'  => $reason,
			);
		}

		/**
		 * Whether the intent carries text coordinates in the given block
		 * and field (text edits, formats and splits: the edits whose
		 * payloads a concurrent edit of that text can move).
		 *
		 * @since 7.2.0
		 *
		 * @param array  $intent  Intent.
		 * @param string $sync_id Block id.
		 * @param string $field   Field name.
		 * @return bool Whether the intent targets that exact text.
		 */
		private static function targets_text_of( array $intent, string $sync_id, string $field ): bool {
			return ( in_array( $intent['type'], self::TEXT_INTENT_TYPES, true ) || 'split_block' === $intent['type'] )
				&& $intent['payload']['syncId'] === $sync_id
				&& $intent['payload']['field'] === $field;
		}

		/**
		 * Whether the intent addresses any text content of the given block,
		 * whatever the field (used when the whole block disappears in a
		 * merge).
		 *
		 * @since 7.2.0
		 *
		 * @param array  $intent  Intent.
		 * @param string $sync_id Block id.
		 * @return bool Whether the intent targets any field of that block.
		 */
		private static function targets_any_text_of( array $intent, string $sync_id ): bool {
			return ( in_array( $intent['type'], self::TEXT_INTENT_TYPES, true )
					|| 'split_block' === $intent['type']
					|| 'replace_attr_content' === $intent['type'] )
				&& ( $intent['payload']['syncId'] ?? null ) === $sync_id;
		}

		/**
		 * Whether a merge joins text onto the end of the given block's
		 * field.
		 *
		 * @since n.e.x.t
		 *
		 * @param array  $intent  Intent.
		 * @param string $sync_id Block id.
		 * @param string $field   Field name.
		 * @return bool Whether the intent is a merge with that survivor field.
		 */
		private static function joins_onto( array $intent, string $sync_id, string $field ): bool {
			return 'merge_blocks' === $intent['type']
				&& $intent['payload']['survivorId'] === $sync_id
				&& $intent['payload']['field'] === $field;
		}

		/**
		 * Length of one field of a block in a document, in UTF-16 units.
		 * Zero when the block or the field is not there.
		 *
		 * @since n.e.x.t
		 *
		 * @param array|null $block Block, or null.
		 * @param string     $field Field name.
		 * @return int Length.
		 */
		private static function field_length( ?array $block, string $field ): int {
			if ( null === $block || ! isset( $block['fields'][ $field ] ) ) {
				return 0;
			}
			return WP_Intent_Log_Text_Ops::text_length( $block['fields'][ $field ]['text'] );
		}

		/**
		 * A stored merge row, ready to be combined: its join position is
		 * read from the document just before it applied (the reducer joins
		 * at the survivor field's real length, whatever the row says), and
		 * the length of the absorbed field is noted beside it, as the
		 * envelope field `absorbedLength`. Any other row is returned as is.
		 * A merge that changed nothing is not combined with at all.
		 *
		 * @since n.e.x.t
		 *
		 * @param array    $row     A stored row.
		 * @param callable $get_doc fn(): array, the document just before the
		 *                          row applied.
		 * @return array|null The row to combine with, or null.
		 */
		public static function pin_merge( array $row, callable $get_doc ): ?array {
			if ( 'merge_blocks' !== $row['type'] ) {
				return $row;
			}
			$doc      = $get_doc();
			$survivor = WP_Intent_Log_Document::get_block( $doc, $row['payload']['survivorId'] );
			$absorbed = WP_Intent_Log_Document::get_block( $doc, $row['payload']['absorbedId'] );
			if ( null === $survivor || null === $absorbed ) {
				return null;
			}
			$pinned                   = self::with_payload(
				$row,
				array( 'joinOffset' => self::field_length( $survivor, $row['payload']['field'] ) )
			);
			$pinned['absorbedLength'] = self::field_length( $absorbed, $row['payload']['field'] );
			return $pinned;
		}

		/**
		 * A format range after a text edit: an insert at its start is left
		 * out of it, an insert at its end is too, and an insert inside makes
		 * it longer.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $intent A format_text intent.
		 * @param array $ops    The text edit it moves around.
		 * @return array|null The moved intent, or null when its text is gone.
		 */
		private static function move_format_range( array $intent, array $ops ): ?array {
			$start = WP_Intent_Log_Text_Ops::move_position( $ops, $intent['payload']['start'], false );
			$end   = WP_Intent_Log_Text_Ops::move_position( $ops, $intent['payload']['end'], true );
			if ( $end > $start ) {
				return self::with_payload(
					$intent,
					array(
						'start' => $start,
						'end'   => $end,
					)
				);
			}
			return null;
		}

		/**
		 * The parts of a format range on each side of a split.
		 *
		 * @since n.e.x.t
		 *
		 * @param array  $intent      A format_text intent.
		 * @param int    $cut         The split position.
		 * @param string $new_sync_id The block that holds the text after the
		 *                            cut.
		 * @return array The intent: unchanged, moved, or in two parts.
		 */
		private static function split_format_range( array $intent, int $cut, string $new_sync_id ): array {
			$start = $intent['payload']['start'];
			$end   = $intent['payload']['end'];
			if ( $end <= $cut ) {
				return $intent;
			}
			if ( $start >= $cut ) {
				return self::with_payload(
					$intent,
					array(
						'syncId' => $new_sync_id,
						'start'  => $start - $cut,
						'end'    => $end - $cut,
					)
				);
			}
			return WP_Intent_Log_Document::from_parts(
				$intent,
				array(
					self::with_payload( $intent, array( 'end' => $cut ) ),
					self::with_payload(
						$intent,
						array(
							'syncId' => $new_sync_id,
							'start'  => 0,
							'end'    => $end - $cut,
						)
					),
				)
			);
		}

		/**
		 * The parts of a text edit on each side of a split.
		 *
		 * @since n.e.x.t
		 *
		 * @param array  $intent                  An edit_text intent.
		 * @param int    $cut                     The split position.
		 * @param string $new_sync_id             The block that holds the
		 *                                        text after the cut.
		 * @param bool   $insert_at_cut_goes_last Whether an insert exactly
		 *                                        at the cut goes to the new
		 *                                        block.
		 * @return array array( 'intent' => the intent (null when nothing is
		 *               left), 'crosses' => whether a rewrite spans the cut ).
		 */
		private static function split_text_edit( array $intent, int $cut, string $new_sync_id, bool $insert_at_cut_goes_last ): array {
			$split = WP_Intent_Log_Text_Ops::split_at( $intent['payload']['ops'], $cut, $insert_at_cut_goes_last );
			$parts = array();
			if ( count( $split['before'] ) > 0 ) {
				$parts[] = self::with_payload( $intent, array( 'ops' => $split['before'] ) );
			}
			if ( count( $split['after'] ) > 0 ) {
				$parts[] = self::with_payload(
					$intent,
					array(
						'syncId' => $new_sync_id,
						'ops'    => $split['after'],
					)
				);
			}
			return array(
				'intent'  => WP_Intent_Log_Document::from_parts( $intent, $parts ),
				'crosses' => $split['crosses'],
			);
		}

		/**
		 * The text a merge row joins onto its survivor, as a text edit of
		 * the survivor's field: an insert of the absorbed length at the join
		 * position. Only the length matters, so the text is blank.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $merge A merge row, pinned (see pin_merge()).
		 * @return array|null The steps, or null when nothing is joined on.
		 */
		private static function landed_text( array $merge ): ?array {
			$length = $merge['absorbedLength'] ?? 0;
			if ( $length <= 0 ) {
				return null;
			}
			return WP_Intent_Log_Text_Ops::shift(
				array( array( 'insert' => str_repeat( ' ', $length ) ) ),
				$merge['payload']['joinOffset']
			);
		}

		/**
		 * My edit as it applies after theirs. Both were made on the same
		 * document at the same time, and the server accepted theirs first.
		 * Mirrors mineAfter() in the JS twin exactly, including the order
		 * of the checks.
		 *
		 * @since n.e.x.t
		 *
		 * @param array    $mine    My edit.
		 * @param array    $theirs  Their edit (no parts: see adjust_pair()).
		 * @param callable $get_doc fn(): array, the document just before
		 *                          theirs applied (for subtree checks).
		 * @return array array( 'outcome' => 'clean'|'escalate'|'void', 'intent' => array, 'reason' => ?string ).
		 */
		private static function mine_after( array $mine, array $theirs, callable $get_doc ): array {
			$type    = $mine['type'];
			$payload = $mine['payload'];
			$other   = $theirs['payload'];

			switch ( $theirs['type'] ) {
				case 'remove_block':
					$removed = WP_Intent_Log_Document::get_block( $get_doc(), $other['syncId'] );
					if ( null === $removed ) {
						return self::clean( $mine );
					}
					foreach ( self::required_targets( $mine ) as $id ) {
						if ( WP_Intent_Log_Document::subtree_contains( $removed, $id ) ) {
							if ( 'remove_block' === $type && $id === $payload['syncId'] ) {
								return self::void_out( $mine, 'already-removed' );
							}
							return self::escalate( $mine, 'target-deleted' );
						}
					}
					return self::clean( $mine );

				case 'split_block':
					$cut = $other['offset'];
					if ( self::joins_onto( $mine, $other['syncId'], $other['field'] ) ) {
						// The end of the survivor's text is in the new block
						// now, so the absorbed text joins there.
						return self::clean(
							self::with_payload(
								$mine,
								array(
									'survivorId' => $other['newSyncId'],
									'joinOffset' => max( 0, $payload['joinOffset'] - $cut ),
								)
							)
						);
					}
					// Only the split field's positions move. Intents on the
					// same block's OTHER fields stay whole on the head.
					if ( ! self::targets_text_of( $mine, $other['syncId'], $other['field'] ) ) {
						return self::clean( $mine );
					}
					if ( 'split_block' === $type ) {
						if ( $payload['offset'] < $cut ) {
							return self::clean( $mine );
						}
						return self::clean(
							self::with_payload(
								$mine,
								array(
									'syncId' => $other['newSyncId'],
									'offset' => $payload['offset'] - $cut,
								)
							)
						);
					}
					if ( 'edit_text' === $type ) {
						$moved = self::split_text_edit( $mine, $cut, $other['newSyncId'], true );
						if ( $moved['crosses'] ) {
							// Where a rewrite across a split belongs needs review.
							return self::escalate( $mine, 'range-crosses-split' );
						}
						if ( null !== $moved['intent'] ) {
							return self::clean( $moved['intent'] );
						}
						return self::void_out( $mine, 'already-deleted' );
					}
					return self::clean( self::split_format_range( $mine, $cut, $other['newSyncId'] ) );

				case 'merge_blocks':
					if ( ! self::targets_any_text_of( $mine, $other['absorbedId'] ) ) {
						/*
						 * The merge consumes the absorbed block (and its
						 * subtree). Intents that name it or a block under it
						 * (attribute writes, moves, transforms, inserts
						 * anchored under it) point at structure the log
						 * dropped. As with a removed block, they go to review
						 * and are not silently dropped when applied: the drop
						 * must never swallow another person's work. The one
						 * harmless case: a concurrent merge of the SAME pair
						 * already did what this intent wanted, so it voids.
						 */
						if (
							'merge_blocks' === $type &&
							$payload['absorbedId'] === $other['absorbedId'] &&
							$payload['survivorId'] === $other['survivorId']
						) {
							return self::void_out( $mine, 'already-merged' );
						}
						$absorbed_block = WP_Intent_Log_Document::get_block( $get_doc(), $other['absorbedId'] );
						if ( null !== $absorbed_block ) {
							foreach ( self::required_targets( $mine ) as $id ) {
								if ( WP_Intent_Log_Document::subtree_contains( $absorbed_block, $id ) ) {
									return self::escalate( $mine, 'target-deleted' );
								}
							}
						}
						if ( self::joins_onto( $mine, $other['survivorId'], $other['field'] ) ) {
							// Two merges onto one block: theirs joined first,
							// so mine joins after what theirs added.
							return self::clean(
								self::with_payload(
									$mine,
									array( 'joinOffset' => $payload['joinOffset'] + ( $theirs['absorbedLength'] ?? 0 ) )
								)
							);
						}
						if ( self::targets_text_of( $mine, $other['survivorId'], $other['field'] ) ) {
							/*
							 * The absorbed text lands in the field my edit
							 * is in. Usually it lands at the end, behind
							 * everything I touch, and nothing moves. After
							 * two merges onto one block it can land in the
							 * middle (see theirs_after()). Either way it
							 * moves my positions like an insert of the same
							 * length, and my own text at that place stays in
							 * front of it.
							 */
							$landed = self::landed_text( $theirs );
							if ( null === $landed ) {
								return self::clean( $mine );
							}
							if ( 'edit_text' === $type ) {
								$reason = WP_Intent_Log_Text_Ops::overlaps( $payload['ops'], $landed );
								if ( null !== $reason ) {
									return self::escalate( $mine, $reason );
								}
								return self::clean(
									self::with_payload(
										$mine,
										array( 'ops' => WP_Intent_Log_Text_Ops::adjust( $payload['ops'], $landed, false ) )
									)
								);
							}
							if ( 'split_block' === $type ) {
								return self::clean(
									self::with_payload(
										$mine,
										array( 'offset' => WP_Intent_Log_Text_Ops::move_position( $landed, $payload['offset'], true ) )
									)
								);
							}
							return self::clean( self::move_format_range( $mine, $landed ) ?? $mine );
						}
						return self::clean( $mine );
					}
					// Intents on the absorbed block's OTHER fields (or a
					// rewrite of a whole field) address content the merge
					// dropped. The drop must not silently swallow another
					// person's work.
					if ( 'replace_attr_content' === $type || $payload['field'] !== $other['field'] ) {
						return self::escalate( $mine, 'merge-dropped-field' );
					}
					// The merged field follows the content across the join.
					$join = $other['joinOffset'];
					if ( 'split_block' === $type ) {
						return self::clean(
							self::with_payload(
								$mine,
								array(
									'syncId' => $other['survivorId'],
									'offset' => $payload['offset'] + $join,
								)
							)
						);
					}
					if ( 'edit_text' === $type ) {
						return self::clean(
							self::with_payload(
								$mine,
								array(
									'syncId' => $other['survivorId'],
									'ops'    => WP_Intent_Log_Text_Ops::shift( $payload['ops'], $join ),
								)
							)
						);
					}
					return self::clean(
						self::with_payload(
							$mine,
							array(
								'syncId' => $other['survivorId'],
								'start'  => $payload['start'] + $join,
								'end'    => $payload['end'] + $join,
							)
						)
					);

				case 'edit_text':
					if ( self::joins_onto( $mine, $other['syncId'], $other['field'] ) ) {
						return self::clean(
							self::with_payload(
								$mine,
								array(
									'joinOffset' => max(
										0,
										$payload['joinOffset'] + WP_Intent_Log_Text_Ops::change_length( $other['ops'] )
									),
								)
							)
						);
					}
					if ( ! self::targets_text_of( $mine, $other['syncId'], $other['field'] ) ) {
						return self::clean( $mine );
					}
					if ( 'edit_text' === $type ) {
						$reason = WP_Intent_Log_Text_Ops::overlaps( $payload['ops'], $other['ops'] );
						if ( null !== $reason ) {
							return self::escalate( $mine, $reason );
						}
						// Two inserts at one place keep the order the server
						// accepted them in: theirs first.
						$ops = WP_Intent_Log_Text_Ops::adjust( $payload['ops'], $other['ops'], true );
						if ( count( $ops ) > 0 ) {
							return self::clean( self::with_payload( $mine, array( 'ops' => $ops ) ) );
						}
						return self::void_out( $mine, 'already-deleted' );
					}
					if ( 'split_block' === $type ) {
						if ( WP_Intent_Log_Text_Ops::is_inside_removed( $other['ops'], $payload['offset'] ) ) {
							return self::escalate( $mine, 'position-in-deleted-range' );
						}
						return self::clean(
							self::with_payload(
								$mine,
								array( 'offset' => WP_Intent_Log_Text_Ops::move_position( $other['ops'], $payload['offset'], false ) )
							)
						);
					}
					$moved = self::move_format_range( $mine, $other['ops'] );
					if ( null !== $moved ) {
						return self::clean( $moved );
					}
					return self::void_out( $mine, 'already-deleted' );

				case 'replace_attr_content':
					// Field-scoped: a rewrite of one whole field leaves
					// concurrent edits to the block's other fields untouched.
					if ( self::targets_text_of( $mine, $other['syncId'], $other['field'] ) ) {
						return self::escalate( $mine, 'content-replaced' );
					}
					if (
						'replace_attr_content' === $type &&
						$payload['syncId'] === $other['syncId'] &&
						$payload['field'] === $other['field']
					) {
						return self::escalate( $mine, 'content-replaced' );
					}
					if ( self::joins_onto( $mine, $other['syncId'], $other['field'] ) ) {
						return self::clean(
							self::with_payload(
								$mine,
								array( 'joinOffset' => WP_Intent_Log_Text_Ops::text_length( $other['newText'] ) )
							)
						);
					}
					return self::clean( $mine );

				case 'set_attr':
				case 'remove_attr':
					$mine_is_map_write = 'set_attr' === $type || 'remove_attr' === $type;
					if (
						$mine_is_map_write &&
						$payload['syncId'] === $other['syncId'] &&
						$payload['key'] === $other['key']
					) {
						// Escalation rule 3: the per-key register saw a write
						// this intent did not observe.
						return self::escalate( $mine, 'attr-conflict' );
					}
					return self::clean( $mine );

				case 'set_property':
					if ( 'set_property' === $type && $payload['name'] === $other['name'] ) {
						// Escalation rule 3, entity analog: the per-property
						// register saw a write this intent did not observe.
						return self::escalate( $mine, 'property-conflict' );
					}
					return self::clean( $mine );
			}

			// insert_block, move_block, transform_block, format_text: never
			// invalidate concurrent intents (blocks are named by id, and
			// formats do not shift text).
			return self::clean( $mine );
		}

		/**
		 * An edit that stands in for one of their rows on my document,
		 * where the row itself cannot say what it did there. It moves
		 * positions, or removes a block, the way their row did. It is never
		 * stored and never applied.
		 *
		 * @since n.e.x.t
		 *
		 * @param array  $theirs  Their row.
		 * @param string $type    The stand-in's type.
		 * @param array  $payload The stand-in's payload.
		 * @return array The stand-in, with their row's envelope.
		 */
		private static function stand_in( array $theirs, string $type, array $payload ): array {
			unset( $theirs['absorbedLength'], $theirs['textSlices'] );
			$theirs['type']    = $type;
			$theirs['payload'] = $payload;
			return $theirs;
		}

		/**
		 * Their edit as it looks after mine: the same change, expressed on
		 * the document that already holds my edit. It is never applied to a
		 * document. It only moves the positions of whatever the same author
		 * made after `$mine`, so it has to be right about positions and
		 * nothing else. Mirrors theirsAfter() in the JS twin exactly.
		 *
		 * @since n.e.x.t
		 *
		 * @param array    $theirs  Their edit (no parts: see adjust_pair()).
		 * @param array    $mine    My edit (no parts), as it was before it
		 *                          was adjusted around theirs.
		 * @param callable $get_doc fn(): array, the document just before
		 *                          theirs applied.
		 * @return array|null Their edit after mine, or null when nothing of
		 *                    it is left there.
		 */
		private static function theirs_after( array $theirs, array $mine, callable $get_doc ): ?array {
			$type    = $theirs['type'];
			$payload = $theirs['payload'];
			$own     = $mine['payload'];

			switch ( $mine['type'] ) {
				case 'remove_block':
					$removed = WP_Intent_Log_Document::get_block( $get_doc(), $own['syncId'] );
					if ( null === $removed ) {
						return $theirs;
					}

					/*
					 * Their row put a block into what I removed: it joined
					 * the block's text onto a removed block, or moved the
					 * block under one. On my document that block is simply
					 * gone.
					 */
					if (
						'merge_blocks' === $type &&
						WP_Intent_Log_Document::subtree_contains( $removed, $payload['survivorId'] ) &&
						! WP_Intent_Log_Document::subtree_contains( $removed, $payload['absorbedId'] )
					) {
						return self::stand_in( $theirs, 'remove_block', array( 'syncId' => $payload['absorbedId'] ) );
					}
					if (
						'move_block' === $type &&
						null !== $payload['newParentId'] &&
						WP_Intent_Log_Document::subtree_contains( $removed, $payload['newParentId'] ) &&
						! WP_Intent_Log_Document::subtree_contains( $removed, $payload['syncId'] )
					) {
						return self::stand_in( $theirs, 'remove_block', array( 'syncId' => $payload['syncId'] ) );
					}
					// Anything else they did inside what I removed stays as
					// it is. Nothing I made afterwards can count on it.
					return $theirs;

				case 'split_block':
					$cut = $own['offset'];
					if ( 'merge_blocks' === $type ) {
						if ( self::joins_onto( $theirs, $own['syncId'], $own['field'] ) ) {
							// The place their text joins at is in the new
							// block, unless it lies before my cut.
							if ( $payload['joinOffset'] < $cut ) {
								return $theirs;
							}
							return self::with_payload(
								$theirs,
								array(
									'survivorId' => $own['newSyncId'],
									'joinOffset' => $payload['joinOffset'] - $cut,
								)
							);
						}
						if (
							$payload['absorbedId'] === $own['syncId'] &&
							$payload['field'] === $own['field'] &&
							isset( $theirs['absorbedLength'] )
						) {
							// Only the text before the cut is absorbed now.
							$theirs['absorbedLength'] = min( $theirs['absorbedLength'], $cut );
							return $theirs;
						}
						return $theirs;
					}
					if ( ! self::targets_text_of( $theirs, $own['syncId'], $own['field'] ) ) {
						return $theirs;
					}
					if ( 'split_block' === $type ) {
						// Their split at the same place stays in the first
						// block: theirs came first, so mine cuts after it.
						if ( $payload['offset'] <= $cut ) {
							return $theirs;
						}
						return self::with_payload(
							$theirs,
							array(
								'syncId' => $own['newSyncId'],
								'offset' => $payload['offset'] - $cut,
							)
						);
					}
					if ( 'edit_text' === $type ) {
						return self::split_text_edit( $theirs, $cut, $own['newSyncId'], false )['intent'];
					}
					return self::split_format_range( $theirs, $cut, $own['newSyncId'] );

				case 'merge_blocks':
					if ( 'merge_blocks' === $type ) {
						if (
							$payload['absorbedId'] === $own['absorbedId'] &&
							$payload['survivorId'] === $own['survivorId']
						) {
							return null;
						}
						if ( $payload['field'] !== $own['field'] ) {
							return $theirs;
						}
						if ( $payload['survivorId'] === $own['absorbedId'] ) {
							// Their survivor is part of mine now.
							return self::with_payload(
								$theirs,
								array(
									'survivorId' => $own['survivorId'],
									'joinOffset' => $payload['joinOffset'] + $own['joinOffset'],
								)
							);
						}

						/*
						 * Two merges onto one block need no change. Theirs
						 * joined first, so on my document their absorbed
						 * text sits where it joined: after the survivor's
						 * own text, and before the text I joined on.
						 */
						return $theirs;
					}
					if ( ! self::targets_any_text_of( $theirs, $own['absorbedId'] ) ) {
						return $theirs;
					}
					if ( $payload['field'] !== $own['field'] ) {
						// My merge dropped the field they changed.
						return null;
					}
					if ( 'replace_attr_content' === $type ) {
						/*
						 * They rewrote the whole text my merge joined on. On
						 * my document that is a rewrite of the joined part,
						 * so what I made in that part afterwards clashes
						 * with it.
						 */
						$replaced = self::field_length(
							WP_Intent_Log_Document::get_block( $get_doc(), $payload['syncId'] ),
							$payload['field']
						);
						$ops      = array();
						if ( '' !== $payload['newText'] ) {
							$ops[] = array( 'insert' => $payload['newText'] );
						}
						if ( $replaced > 0 ) {
							$ops[] = array( 'delete' => $replaced );
						}
						if ( 0 === count( $ops ) ) {
							return null;
						}
						return self::stand_in(
							$theirs,
							'edit_text',
							array(
								'syncId' => $own['survivorId'],
								'field'  => $own['field'],
								'ops'    => WP_Intent_Log_Text_Ops::shift( $ops, $own['joinOffset'] ),
							)
						);
					}
					$join = $own['joinOffset'];
					if ( 'split_block' === $type ) {
						return self::with_payload(
							$theirs,
							array(
								'syncId' => $own['survivorId'],
								'offset' => $payload['offset'] + $join,
							)
						);
					}
					if ( 'edit_text' === $type ) {
						return self::with_payload(
							$theirs,
							array(
								'syncId' => $own['survivorId'],
								'ops'    => WP_Intent_Log_Text_Ops::shift( $payload['ops'], $join ),
							)
						);
					}
					return self::with_payload(
						$theirs,
						array(
							'syncId' => $own['survivorId'],
							'start'  => $payload['start'] + $join,
							'end'    => $payload['end'] + $join,
						)
					);

				case 'edit_text':
					if ( 'merge_blocks' === $type ) {
						if ( self::joins_onto( $theirs, $own['syncId'], $own['field'] ) ) {
							// My text at the join stays in front of theirs.
							return self::with_payload(
								$theirs,
								array( 'joinOffset' => WP_Intent_Log_Text_Ops::move_position( $own['ops'], $payload['joinOffset'], false ) )
							);
						}
						if (
							$payload['absorbedId'] === $own['syncId'] &&
							$payload['field'] === $own['field'] &&
							isset( $theirs['absorbedLength'] )
						) {
							$theirs['absorbedLength'] = max(
								0,
								$theirs['absorbedLength'] + WP_Intent_Log_Text_Ops::change_length( $own['ops'] )
							);
							return $theirs;
						}
						return $theirs;
					}
					if ( ! self::targets_text_of( $theirs, $own['syncId'], $own['field'] ) ) {
						return $theirs;
					}
					if ( 'edit_text' === $type ) {
						$ops = WP_Intent_Log_Text_Ops::adjust( $payload['ops'], $own['ops'], false );
						if ( count( $ops ) > 0 ) {
							return self::with_payload( $theirs, array( 'ops' => $ops ) );
						}
						return null;
					}
					if ( 'split_block' === $type ) {
						// My insert exactly at their cut went to the new block.
						return self::with_payload(
							$theirs,
							array( 'offset' => WP_Intent_Log_Text_Ops::move_position( $own['ops'], $payload['offset'], true ) )
						);
					}
					return self::move_format_range( $theirs, $own['ops'] );

				case 'replace_attr_content':
					if ( self::joins_onto( $theirs, $own['syncId'], $own['field'] ) ) {
						return self::with_payload(
							$theirs,
							array( 'joinOffset' => WP_Intent_Log_Text_Ops::text_length( $own['newText'] ) )
						);
					}
					// My rewrite replaced the text their positions were in.
					if ( self::targets_text_of( $theirs, $own['syncId'], $own['field'] ) ) {
						return null;
					}
					return $theirs;
			}

			// set_attr, remove_attr, set_property, insert_block, move_block,
			// transform_block, format_text: move no positions.
			return $theirs;
		}

		/**
		 * Makes one edit of the parts left after a pair was adjusted. A
		 * merge can bring two parts of a text edit into one field: the part
		 * that was there already, and the part that came with the absorbed
		 * block. Those two become one part.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $intent The edit the parts belong to.
		 * @param array $parts  The parts: array( array( 'part' => intent,
		 *                      'came' => bool ), ... ). `came` is true for a
		 *                      part that changed block.
		 * @param array $cause  The edit the parts were adjusted around.
		 * @return array|null The edit, or null when no part is left.
		 */
		private static function combine_parts( array $intent, array $parts, array $cause ): ?array {
			if ( 'merge_blocks' !== $cause['type'] || 'edit_text' !== $intent['type'] ) {
				return WP_Intent_Log_Document::from_parts( $intent, array_column( $parts, 'part' ) );
			}
			$combined = array();
			foreach ( $parts as $entry ) {
				$sync_id = $entry['part']['payload']['syncId'];
				$field   = $entry['part']['payload']['field'];
				$index   = -1;
				foreach ( $combined as $i => $part ) {
					if ( $part['payload']['syncId'] === $sync_id && $part['payload']['field'] === $field ) {
						$index = $i;
						break;
					}
				}
				if ( -1 === $index ) {
					$combined[] = $entry['part'];
					continue;
				}
				$mate = $combined[ $index ];
				if ( $entry['came'] ) {
					$front = $mate;
					$rest  = $entry['part'];
				} else {
					$front = $entry['part'];
					$rest  = $mate;
				}
				$combined[ $index ] = self::with_payload(
					$mate,
					array(
						'ops' => WP_Intent_Log_Text_Ops::join_edits(
							$front['payload']['ops'],
							$rest['payload']['ops'],
							$cause['payload']['joinOffset']
						),
					)
				);
			}
			return WP_Intent_Log_Document::from_parts( $intent, $combined );
		}

		/**
		 * Adjusts two edits made at the same time around each other. The
		 * server accepted `$theirs` first. Mirrors adjustPair() in the JS
		 * twin exactly.
		 *
		 * The server and a tab both walk their pairs with this one function,
		 * so they agree on every outcome.
		 *
		 * An edit that a split divided has one part per block and field.
		 * Its parts were made together and touch different fields, so each
		 * part is adjusted by itself and the results are put together again.
		 *
		 * @since n.e.x.t
		 *
		 * @param array    $mine    My edit.
		 * @param array    $theirs  Their edit, made on the same document.
		 * @param callable $get_doc fn(): array, the document just before
		 *                          theirs applied. Called only when a rule
		 *                          needs it.
		 * @return array array( 'mine' => my edit after theirs (an outcome:
		 *               clean, escalate or void), 'theirs' => their edit
		 *               after mine: unchanged when mine is set aside, null
		 *               when nothing is left of it ).
		 */
		public static function adjust_pair( array $mine, array $theirs, callable $get_doc ): array {
			$my_parts    = WP_Intent_Log_Document::text_slice_intents( $mine );
			$their_parts = WP_Intent_Log_Document::text_slice_intents( $theirs );

			// My edit after theirs: each of my parts goes around every part
			// of theirs.
			$kept        = array();
			$void_reason = 'already-deleted';
			foreach ( $my_parts as $part ) {
				$current = $part;
				foreach ( $their_parts as $other ) {
					$result = self::mine_after( $current, $other, $get_doc );
					if ( 'escalate' === $result['outcome'] ) {
						// A set-aside edit is not in the document, so theirs
						// stays as it is.
						$result['intent'] = $mine;
						return array(
							'mine'   => $result,
							'theirs' => $theirs,
						);
					}
					if ( 'void' === $result['outcome'] ) {
						$void_reason = $result['reason'];
						$current     = null;
						break;
					}
					$current = $result['intent'];
				}
				if ( null !== $current ) {
					foreach ( WP_Intent_Log_Document::text_slice_intents( $current ) as $moved ) {
						$kept[] = array(
							'part' => $moved,
							'came' => ( $moved['payload']['syncId'] ?? null ) !== ( $part['payload']['syncId'] ?? null ),
						);
					}
				}
			}
			if ( isset( $mine['textSlices'] ) ) {
				$mine_moved  = self::combine_parts( $mine, $kept, $theirs );
				$void_reason = 'already-deleted';
			} elseif ( 1 === count( $kept ) ) {
				// One part went in and one came out: that is the edit.
				$mine_moved = $kept[0]['part'];
			} else {
				// One part went in, so the parts that came out are one edit.
				$mine_moved = WP_Intent_Log_Document::from_parts( $mine, array_column( $kept, 'part' ) );
			}

			// Their edit after mine, the same way.
			$left = array();
			foreach ( $their_parts as $part ) {
				$current = $part;
				foreach ( $my_parts as $own ) {
					$current = self::theirs_after( $current, $own, $get_doc );
					if ( null === $current ) {
						break;
					}
				}
				if ( null !== $current ) {
					foreach ( WP_Intent_Log_Document::text_slice_intents( $current ) as $moved ) {
						$left[] = array(
							'part' => $moved,
							'came' => ( $moved['payload']['syncId'] ?? null ) !== ( $part['payload']['syncId'] ?? null ),
						);
					}
				}
			}
			if ( isset( $theirs['textSlices'] ) ) {
				$theirs_moved = self::combine_parts( $theirs, $left, $mine );
			} elseif ( 1 === count( $left ) ) {
				$theirs_moved = $left[0]['part'];
			} else {
				$theirs_moved = WP_Intent_Log_Document::from_parts( $theirs, array_column( $left, 'part' ) );
			}

			if ( null !== $mine_moved ) {
				$mine_outcome = self::clean( $mine_moved );
			} else {
				$mine_outcome = self::void_out( $mine, $void_reason );
			}
			return array(
				'mine'   => $mine_outcome,
				'theirs' => $theirs_moved,
			);
		}

		/**
		 * Moves one edit past a list of rows, in order. The rows are not
		 * changed: use it for an edit that goes in after them.
		 *
		 * @since n.e.x.t
		 *
		 * @param array    $intent The edit.
		 * @param array    $rows   The rows: array( array( 'seq' => log
		 *                         index, 'intent' => ?array ), ... ).
		 * @param callable $doc_at fn( int $seq ): array, the document at a
		 *                         log position.
		 * @return array The edit after the rows (a clean outcome), or how
		 *               it was settled, with 'atSeq': the row that settled
		 *               it.
		 */
		public static function move_intent_past( array $intent, array $rows, callable $doc_at ): array {
			$current = $intent;
			foreach ( $rows as $row ) {
				if ( null === $row['intent'] ) {
					continue;
				}
				$seq  = $row['seq'];
				$pair = self::adjust_pair(
					$current,
					$row['intent'],
					static function () use ( $doc_at, $seq ) {
						return $doc_at( $seq );
					}
				);
				if ( 'clean' !== $pair['mine']['outcome'] ) {
					$settled          = $pair['mine'];
					$settled['atSeq'] = $seq;
					return $settled;
				}
				$current = $pair['mine']['intent'];
			}
			return self::clean( $current );
		}

		/**
		 * The first of the author's set-aside edits that an edit counts on,
		 * or null. An edit counts on a set-aside one when it reads a field
		 * the other wrote, or needs a block the other created.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $phantoms The author's edits that are not in the
		 *                        document (see phantom_of()).
		 * @param array $intent   The edit.
		 * @return array|null The set-aside edit it counts on.
		 */
		public static function depends_on_phantom( array $phantoms, array $intent ): ?array {
			if ( 0 === count( $phantoms ) ) {
				return null;
			}
			$required = self::required_targets( $intent );
			$reads    = self::frame_read_targets( $intent );
			$found    = null;
			foreach ( $phantoms as $phantom ) {
				$counts = false;
				foreach ( $required as $id ) {
					if ( in_array( $id, $phantom['created'], true ) ) {
						$counts = true;
						break;
					}
				}
				if ( ! $counts ) {
					foreach ( $reads as $key ) {
						foreach ( $phantom['writes'] as $written ) {
							if ( self::frame_keys_overlap( $written, $key ) ) {
								$counts = true;
								break 2;
							}
						}
					}
				}
				if ( $counts && ( null === $found || $phantom['atSeq'] > $found['atSeq'] ) ) {
					$found = $phantom;
				}
			}
			return $found;
		}

		/**
		 * What a set-aside edit leaves behind for the edits after it: the
		 * fields it wrote and the blocks it created exist only in its
		 * author's view.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $intent The set-aside edit.
		 * @param int   $at_seq Log index of the row that settled it.
		 * @return array array( 'intentId', 'writes' => frame keys,
		 *               'created' => block ids, 'atSeq' ).
		 */
		public static function phantom_of( array $intent, int $at_seq ): array {
			return array(
				'intentId' => $intent['intentId'],
				'writes'   => self::frame_write_targets( $intent ),
				'created'  => self::created_ids( $intent ),
				'atSeq'    => $at_seq,
			);
		}

		/**
		 * Whether a value has the shape of a set-aside mark: exactly two
		 * members, `reason` (one of SET_ASIDE_MARK_REASONS) and `atSeq` (a
		 * whole number, zero or more). Says nothing about the log: see
		 * is_valid_set_aside().
		 *
		 * @since n.e.x.t
		 *
		 * @param mixed $mark Candidate mark.
		 * @return bool Whether it is a well-formed mark.
		 */
		public static function is_set_aside_mark( $mark ): bool {
			return is_array( $mark ) &&
				2 === count( $mark ) &&
				is_string( $mark['reason'] ?? null ) &&
				in_array( $mark['reason'], self::SET_ASIDE_MARK_REASONS, true ) &&
				is_int( $mark['atSeq'] ?? null ) &&
				$mark['atSeq'] >= 0;
		}

		/**
		 * Whether the mark a tab put on one of its own unsent edits can be
		 * taken. A tab can only use the mark to keep its own edit out of
		 * the document, so this checks the shape and that the row it names
		 * is there and was written by someone else. An edit that follows
		 * one of the tab's own set-aside edits has no such row to name: for
		 * that reason only the position is checked.
		 *
		 *     // An unsent edit that clashed with the row at position 41.
		 *     $intent['setAside'] = array(
		 *         'reason' => 'position-in-deleted-range',
		 *         'atSeq'  => 41,
		 *     );
		 *
		 * @since n.e.x.t
		 *
		 * @param array $intent    The marked edit.
		 * @param array $log       Accepted log.
		 * @param int   $first_seq Sequence number of the first entry in $log.
		 * @return bool Whether the mark is usable.
		 */
		public static function is_valid_set_aside( array $intent, array $log, int $first_seq = 0 ): bool {
			$mark = $intent['setAside'] ?? null;
			if ( ! self::is_set_aside_mark( $mark ) ) {
				return false;
			}
			$head = $first_seq + count( $log );
			if ( 'dependent-on-escalated' === $mark['reason'] ) {
				return $mark['atSeq'] <= $head;
			}
			if ( $mark['atSeq'] < $intent['baseSeq'] || $mark['atSeq'] >= $head ) {
				return false;
			}
			$index = $mark['atSeq'] - $first_seq;
			if ( $index < 0 || ! isset( $log[ $index ] ) ) {
				return false;
			}
			return $log[ $index ]['actorId'] !== $intent['actorId'];
		}

		/**
		 * Whether a tab sent an edit before the answer to its earlier edits
		 * was in. A tab sends one group, waits for the answer, and only
		 * then sends the next. So no row of its own can sit after the
		 * position its new edit names: the edit would have been made on top
		 * of that row, and its positions would count it twice.
		 *
		 * @since n.e.x.t
		 *
		 * @param array $intent    A fresh edit without a set-aside mark.
		 * @param array $log       Accepted log.
		 * @param int   $first_seq Sequence number of the first entry in $log.
		 * @return bool Whether a row by the same author follows the edit's
		 *              position.
		 */
		public static function follows_own_row( array $intent, array $log, int $first_seq = 0 ): bool {
			$count = count( $log );
			for ( $i = max( 0, $intent['baseSeq'] - $first_seq ); $i < $count; $i++ ) {
				if ( $log[ $i ]['actorId'] === $intent['actorId'] ) {
					return true;
				}
			}
			return false;
		}

		/**
		 * Plans one tab's batch against a log: the shared deterministic
		 * core. Mirrors planBatch() in the JS twin exactly.
		 *
		 * The walk, for the batch's edits (mine) and the rows stored after
		 * the batch's position (theirs):
		 *
		 *     for each of my edits, in order:
		 *         for each of their rows, in order:
		 *             adjust the pair
		 *             keep my adjusted edit for the next row
		 *             keep their adjusted row for my next edit
		 *
		 * Each edit of the batch was made on the document at its `baseSeq`
		 * plus the batch's earlier edits, so their rows are moved past each
		 * of my edits before my next edit meets them.
		 *
		 * What goes to review:
		 *
		 * - An edit that clashes with one of their rows (adjust_pair() says
		 *   why).
		 * - A unit (edits marked as one group): all of it, when one member
		 *   does.
		 * - An edit that follows a set-aside edit of this batch: it reads a
		 *   field that one wrote, or needs a block that one created
		 *   (`dependent-on-escalated`). It was made on text the document
		 *   does not have.
		 * - An edit the tab marked itself (`setAside`). It is not combined.
		 *
		 * @since 7.2.0
		 *
		 * @param array    $units     Batch grouped into units (group_units()),
		 *                            in authoring order.
		 * @param array    $log       Accepted log (the batch's intents NOT
		 *                            included).
		 * @param callable $doc_at    fn( int $seq ): array, the document at
		 *                            that log position.
		 * @param int      $first_seq Sequence number of the first entry in
		 *                            $log (0 for a full log). Callers
		 *                            guarantee every intent's baseSeq is at
		 *                            or after it.
		 * @return array array( 'rows' => row[], 'headDoc' => array, 'moved'
		 *               => array ). Each row: array( 'intent',
		 *               'disposition', 'accepted' => ?array, 'proposal' =>
		 *               ?array ). `accepted` is the adjusted intent to
		 *               append. A proposal carries the edit as its author
		 *               sent it and 'atSeq', the log index of the row that
		 *               settled it. `moved` holds the rows
		 *               after the batch's last position, each as it looks
		 *               after the batch: array( 'seq', 'intent' => ?array ).
		 */
		public static function plan_batch( array $units, array $log, callable $doc_at, int $first_seq = 0 ): array {
			$rows     = array();
			$head_doc = $doc_at( $first_seq + count( $log ) );
			// Their rows after `$base`, each moved past the batch's edits so
			// far.
			$base   = null;
			$theirs = array();
			// The batch's own set-aside edits, for the edits that follow
			// them.
			$phantoms = array();

			/**
			 * Lines their rows up with the next edit's position.
			 *
			 * @param int $base_seq The next edit's position.
			 */
			$align_to = static function ( int $base_seq ) use ( &$base, &$theirs, $log, $doc_at, $first_seq ): void {
				if ( null === $base || $base_seq < $base ) {
					$theirs = array();
					foreach ( array_slice( $log, $base_seq - $first_seq ) as $index => $row ) {
						$seq      = $base_seq + $index;
						$theirs[] = array(
							'seq'    => $seq,
							'intent' => self::pin_merge(
								$row,
								static function () use ( $doc_at, $seq ) {
									return $doc_at( $seq );
								}
							),
						);
					}
				} elseif ( $base_seq > $base ) {
					// The author had seen these rows before making the edit.
					$seen = array();
					foreach ( $theirs as $row ) {
						if ( $row['seq'] >= $base_seq ) {
							$seen[] = $row;
						}
					}
					$theirs = $seen;
				}
				$base = $base_seq;
			};

			foreach ( $units as $unit ) {
				$unit = array_values( $unit );
				foreach ( $unit as $member ) {
					if ( ! isset( $member['setAside'] ) ) {
						$align_to( $member['baseSeq'] );
						break;
					}
				}
				// A unit applies whole or not at all, so its walk can be
				// undone.
				$before_base   = $base;
				$before_theirs = $theirs;
				$outcomes      = array();
				$unit_phantoms = array();

				foreach ( $unit as $intent ) {
					if ( isset( $intent['setAside'] ) ) {
						$outcome          = self::escalate( $intent, $intent['setAside']['reason'] );
						$outcome['atSeq'] = $intent['setAside']['atSeq'];
						$outcomes[]       = $outcome;
						continue;
					}
					$align_to( $intent['baseSeq'] );
					$candidates = array();
					foreach ( array_merge( $phantoms, $unit_phantoms ) as $entry ) {
						if ( $intent['baseSeq'] <= $entry['atSeq'] ) {
							$candidates[] = $entry;
						}
					}
					$phantom = self::depends_on_phantom( $candidates, $intent );
					if ( null !== $phantom ) {
						$outcome          = self::escalate( $intent, 'dependent-on-escalated' );
						$outcome['atSeq'] = $phantom['atSeq'];
						$outcomes[]       = $outcome;
						$unit_phantoms[]  = self::phantom_of( $intent, $phantom['atSeq'] );
						continue;
					}
					$current = $intent;
					$settled = null;
					$next    = array();
					$count   = count( $theirs );
					for ( $i = 0; $i < $count; $i++ ) {
						$row = $theirs[ $i ];
						if ( null === $row['intent'] ) {
							$next[] = $row;
							continue;
						}
						$seq  = $row['seq'];
						$pair = self::adjust_pair(
							$current,
							$row['intent'],
							static function () use ( $doc_at, $seq ) {
								return $doc_at( $seq );
							}
						);
						if ( 'escalate' === $pair['mine']['outcome'] ) {
							$settled           = $pair['mine'];
							$settled['intent'] = $current;
							$settled['atSeq']  = $seq;
							break;
						}
						$next[] = array(
							'seq'    => $seq,
							'intent' => $pair['theirs'],
						);
						if ( 'void' === $pair['mine']['outcome'] ) {
							// Nothing is left of my edit. The rest of their
							// rows stay as they are.
							$settled           = $pair['mine'];
							$settled['intent'] = $current;
							$settled['atSeq']  = $seq;
							$next              = array_merge( $next, array_slice( $theirs, $i + 1 ) );
							break;
						}
						$current = $pair['mine']['intent'];
					}
					if ( null !== $settled && 'escalate' === $settled['outcome'] ) {
						// Not in the document: their rows stay as they were.
						$unit_phantoms[] = self::phantom_of( $intent, $settled['atSeq'] );
					} else {
						$theirs = $next;
					}
					$outcomes[] = $settled ?? self::clean( $current );
				}

				// The unit settles under its escalation with the lowest
				// position (the first one on a tie).
				$escalation = null;
				foreach ( $outcomes as $outcome ) {
					if ( 'escalate' !== $outcome['outcome'] ) {
						continue;
					}
					if ( null === $escalation || $outcome['atSeq'] < $escalation['atSeq'] ) {
						$escalation = $outcome;
					}
				}
				if ( null !== $escalation ) {
					$base   = $before_base;
					$theirs = $before_theirs;
				}

				foreach ( $unit as $j => $intent ) {
					$result      = $outcomes[ $j ];
					$accepted    = null;
					$proposal    = null;
					$disposition = null;
					if ( null !== $escalation ) {
						// The unit goes to review together, under its
						// author's name. Each review item carries the edit
						// as its author sent it: made on the document at its
						// `baseSeq` plus the author's own earlier edits. A
						// reviewer is shown what the author saw.
						$disposition = array(
							'status' => 'escalated',
							'reason' => $escalation['reason'],
						);
						$proposal    = array(
							'intent'  => $intent,
							'actorId' => $intent['actorId'],
							'reason'  => $escalation['reason'],
							'atSeq'   => $escalation['atSeq'],
						);
						// The tab decided who follows an edit it marked itself.
						if ( ! isset( $intent['setAside'] ) ) {
							$phantoms[] = self::phantom_of( $intent, $escalation['atSeq'] );
						}
					} elseif ( 'void' === $result['outcome'] ) {
						$disposition = array(
							'status' => 'voided',
							'reason' => $result['reason'],
						);
					} else {
						$applied  = WP_Intent_Log_Document::apply_intent( $head_doc, $result['intent'] );
						$head_doc = $applied['doc'];
						$accepted = $result['intent'];
						if ( 'applied' === $applied['disposition']['status'] ) {
							$disposition = array( 'status' => 'applied' );
						} else {
							$disposition = array(
								'status' => 'voided',
								'reason' => $applied['disposition']['reason'],
							);
						}
					}

					$rows[] = array(
						'intent'      => $intent,
						'disposition' => $disposition,
						'accepted'    => $accepted,
						'proposal'    => $proposal,
					);
				}
			}

			return array(
				'rows'    => $rows,
				'headDoc' => $head_doc,
				'moved'   => $theirs,
			);
		}

		/**
		 * Creates an in-memory server replay state.
		 *
		 * @since 7.2.0
		 *
		 * @param array $initial_doc Genesis document.
		 * @return array Server state.
		 */
		public static function create_server( array $initial_doc ): array {
			return array(
				'log'          => array(),
				'proposals'    => array(),
				'dispositions' => array(),
				'docCache'     => array( 0 => $initial_doc ),
			);
		}

		/**
		 * Document state at a log position, cached.
		 *
		 * @since 7.2.0
		 *
		 * @param array $server Server state (by reference).
		 * @param int   $seq    Log position (0 = genesis).
		 * @return array Document.
		 */
		public static function server_doc_at( array &$server, int $seq ): array {
			if ( isset( $server['docCache'][ $seq ] ) ) {
				return $server['docCache'][ $seq ];
			}
			$nearest = 0;
			foreach ( array_keys( $server['docCache'] ) as $key ) {
				if ( $key <= $seq && $key > $nearest ) {
					$nearest = $key;
				}
			}
			$doc = WP_Intent_Log_Document::replay(
				$server['docCache'][ $nearest ],
				array_slice( $server['log'], $nearest, $seq - $nearest )
			);

			$server['docCache'][ $seq ] = $doc;
			return $doc;
		}

		/**
		 * Ingests a batch of intents from one tab, mirroring
		 * serverIngestBatch() in the JS twin: idempotent per intentId,
		 * atomic txn units, dispositions recorded, proposals filed, accepted
		 * intents appended to the log.
		 *
		 * Two kinds of fresh edit are refused before planning. An edit
		 * whose set-aside mark cannot be taken is `invalid-payload`. An
		 * unmarked edit that names a position with a row of its own author
		 * after it is `stale-base` (see follows_own_row()).
		 *
		 * @since 7.2.0
		 *
		 * @param array $server  Server state (by reference).
		 * @param array $intents Intents in authoring order.
		 * @return array Dispositions, one per input intent.
		 */
		public static function server_ingest_batch( array &$server, array $intents ): array {
			// Idempotency covers duplicates WITHIN one batch too (the settled
			// map is only filled after planning), as in the JS twin.
			$seen_in_batch = array();
			$units         = array();
			foreach ( self::group_units( $intents ) as $unit ) {
				$fresh = array();
				foreach ( $unit as $intent ) {
					$intent_id = $intent['intentId'];
					if ( isset( $server['dispositions'][ $intent_id ] ) || isset( $seen_in_batch[ $intent_id ] ) ) {
						continue;
					}
					$seen_in_batch[ $intent_id ] = true;
					if ( isset( $intent['setAside'] ) ) {
						if ( self::is_valid_set_aside( $intent, $server['log'] ) ) {
							$fresh[] = $intent;
							continue;
						}
						$server['dispositions'][ $intent_id ] = array(
							'status' => 'voided',
							'reason' => 'invalid-payload',
						);
						continue;
					}
					if ( self::follows_own_row( $intent, $server['log'] ) ) {
						// The tab rebuilds its work from what its editor shows.
						$server['dispositions'][ $intent_id ] = array(
							'status' => 'voided',
							'reason' => 'stale-base',
						);
						continue;
					}
					$fresh[] = $intent;
				}
				if ( count( $fresh ) > 0 ) {
					$units[] = $fresh;
				}
			}

			$doc_at = function ( int $seq ) use ( &$server ): array {
				return self::server_doc_at( $server, $seq );
			};
			$plan   = self::plan_batch( $units, $server['log'], $doc_at );

			foreach ( $plan['rows'] as $row ) {
				$server['dispositions'][ $row['intent']['intentId'] ] = $row['disposition'];
				if ( null !== $row['proposal'] ) {
					$server['proposals'][] = $row['proposal'];
				}
				if ( null !== $row['accepted'] ) {
					$server['log'][] = $row['accepted'];
				}
			}
			$server['docCache'][ count( $server['log'] ) ] = $plan['headDoc'];

			$results = array();
			foreach ( $intents as $intent ) {
				$results[] = $server['dispositions'][ $intent['intentId'] ] ?? null;
			}

			return $results;
		}
	}
}
