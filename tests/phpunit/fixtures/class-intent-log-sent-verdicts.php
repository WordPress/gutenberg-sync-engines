<?php
/**
 * Reads the verdicts of the edits a test sent, the way a tab does.
 *
 * The server does not send the verdict of an edit when a row it stored
 * in the same request tells it: the sender receives that row with the
 * answer (`answers_for_sender()` in the engine). A tab reads those
 * verdicts from the rows, and so does this class.
 *
 * @package wp-real-time-collaboration
 */

/**
 * The verdicts in one room's answer.
 */
class Intent_Log_Sent_Verdicts {

	/**
	 * One verdict per sent update, in the order sent: the one the server
	 * sent, or else the one a row of the answer tells.
	 *
	 * @param array[] $sent          The updates of the request.
	 * @param array   $room_response The room's answer.
	 * @return array[] The verdicts. An update with no verdict has none.
	 */
	public static function read( array $sent, array $room_response ): array {
		$from_server = array_values( $room_response['dispositions'] ?? array() );
		$rows        = $room_response['updates'] ?? array();
		$verdicts    = array();

		foreach ( array_values( $sent ) as $index => $update ) {
			$data = json_decode( (string) ( $update['data'] ?? '' ), true );
			$id   = null;
			if ( is_array( $data ) ) {
				$id = $data['intentId'] ?? $data['proposalId'] ?? $data['cancelId'] ?? null;
			}

			// The server's answers keep the order of the updates.
			$next        = $from_server[0] ?? null;
			$is_for_this = is_array( $next ) && (
				( null !== $id && ( $next['intentId'] ?? null ) === $id ) ||
				( $next['row'] ?? null ) === $index
			);
			if ( $is_for_this ) {
				$verdicts[] = array_shift( $from_server );
				continue;
			}

			$from_row = is_string( $id ) ? self::from_rows( $rows, $id ) : null;
			if ( null !== $from_row ) {
				$verdicts[] = array_merge( array( 'intentId' => $id ), $from_row );
			}
		}

		return $verdicts;
	}

	/**
	 * The verdict the rows tell for one edit.
	 *
	 * @param array[] $rows Rows as an answer carries them.
	 * @param string  $id   The edit's id.
	 * @return array|null The verdict without the id, or null.
	 */
	public static function from_rows( array $rows, string $id ): ?array {
		$verdict = null;

		foreach ( $rows as $row ) {
			$data = json_decode( (string) ( $row['data'] ?? '' ), true );
			if ( ! is_array( $data ) ) {
				continue;
			}

			$type = $row['type'] ?? null;
			if ( WP_Intent_Log_Engine::UPDATE_TYPE_VOIDED === $type && ( $data['intentId'] ?? null ) === $id ) {
				// A thrown-away edit can have an edit row too.
				return array(
					'status' => 'voided',
					'reason' => $data['reason'],
				);
			}
			if ( WP_Intent_Log_Engine::UPDATE_TYPE_PARKED === $type && ( $data['intent']['intentId'] ?? null ) === $id ) {
				$verdict = array(
					'status' => 'escalated',
					'reason' => $data['reason'],
				);
			}
			if ( WP_Intent_Log_Engine::UPDATE_TYPE_INTENT === $type && ( $data['intentId'] ?? null ) === $id ) {
				$verdict = array( 'status' => 'applied' );
			}
		}

		return $verdict;
	}
}
