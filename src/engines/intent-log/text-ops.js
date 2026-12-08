/**
 * Text edits as Delta steps. See SPEC.md ("Text edits").
 *
 * This is the only module that imports the Delta library. A text edit is a
 * list of steps over one field's text: keep N units, insert a string,
 * delete N units. Positions count UTF-16 units, the way JavaScript counts
 * a string.
 *
 *   // "The quick fox": add "brown " before "fox".
 *   [ { retain: 10 }, { insert: 'brown ' } ]
 *
 *   // Select "quick" and type "fast" (a rewrite).
 *   [ { retain: 4 }, { insert: 'fast' }, { delete: 5 } ]
 *
 * The PHP twin is WP_Intent_Log_Text_Ops. Both must give the same result
 * for the same input: the shared vectors in `text-ops.json` are the
 * contract.
 */

import Delta from 'quill-delta';

/** @typedef {import('./engine-types').EngineField} EngineField */
/** @typedef {import('./engine-types').FormatSpan} FormatSpan */
/** @typedef {import('./engine-types').TextOp} TextOp */

/**
 * One change inside a text edit, in positions of the text before the edit.
 * An insert has `start === end`. A delete has no text. A rewrite has both.
 *
 * @typedef {Object} TextChange
 * @property {number} start First removed unit, or the insert position.
 * @property {number} end   One past the last removed unit.
 * @property {string} text  Inserted text.
 */

/**
 * @param {number} code A UTF-16 unit.
 * @return {boolean} Whether it is the first half of a pair.
 */
const isHighSurrogate = ( code ) => code >= 0xd800 && code <= 0xdbff;

/**
 * @param {number} code A UTF-16 unit.
 * @return {boolean} Whether it is the second half of a pair.
 */
const isLowSurrogate = ( code ) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Whether a string holds only whole characters: no half of a surrogate
 * pair stands alone. PHP cannot store a lone half.
 *
 * @param {string} text Text.
 * @return {boolean} Whether the text is well formed.
 */
export function isWellFormed( text ) {
	for ( let i = 0; i < text.length; i++ ) {
		const code = text.charCodeAt( i );
		if ( isHighSurrogate( code ) ) {
			if (
				i + 1 >= text.length ||
				! isLowSurrogate( text.charCodeAt( i + 1 ) )
			) {
				return false;
			}
			i++;
		} else if ( isLowSurrogate( code ) ) {
			return false;
		}
	}
	return true;
}

/**
 * Whether a position cuts one character (a surrogate pair) in two.
 *
 * @param {string} text  Text.
 * @param {number} index Position.
 * @return {boolean} Whether the position is inside a pair.
 */
function cutsCharacter( text, index ) {
	return (
		index > 0 &&
		index < text.length &&
		isHighSurrogate( text.charCodeAt( index - 1 ) ) &&
		isLowSurrogate( text.charCodeAt( index ) )
	);
}

/**
 * @param {unknown} value Candidate length.
 * @return {boolean} Whether it is a whole number above zero.
 */
const isLength = ( value ) =>
	Number.isSafeInteger( value ) && /** @type {number} */ ( value ) > 0;

/**
 * Whether a value is a well-formed list of steps, in the one form the
 * library itself writes: no empty step, no two steps of the same kind in a
 * row, an insert before the delete it replaces, and no keep at the end.
 * Says nothing about a text: see `misfit`.
 *
 * @param {unknown} ops Candidate steps.
 * @return {ops is TextOp[]} Whether the steps are well formed.
 */
export function isValid( ops ) {
	if ( ! Array.isArray( ops ) || ops.length === 0 ) {
		return false;
	}
	let previous = '';
	for ( const op of ops ) {
		if ( ! op || typeof op !== 'object' || Array.isArray( op ) ) {
			return false;
		}
		const keys = Object.keys( op );
		if ( keys.length !== 1 ) {
			return false;
		}
		const [ kind ] = keys;
		if ( kind === 'insert' ) {
			if (
				typeof op.insert !== 'string' ||
				op.insert.length === 0 ||
				! isWellFormed( op.insert )
			) {
				return false;
			}
		} else if ( kind === 'retain' || kind === 'delete' ) {
			if ( ! isLength( op[ kind ] ) ) {
				return false;
			}
		} else {
			return false;
		}
		if ( kind === previous || ( previous === 'delete' && kind === 'insert' ) ) {
			return false;
		}
		previous = kind;
	}
	return previous !== 'retain';
}

/**
 * Why the steps cannot be applied to a text, or null when they can.
 *
 * @param {TextOp[]} ops  Steps.
 * @param {string}   text The text they would be applied to.
 * @return {'out-of-range'|'splits-character'|null} The problem, or null.
 */
export function misfit( ops, text ) {
	let at = 0;
	for ( const op of ops ) {
		if ( 'insert' in op ) {
			if ( cutsCharacter( text, at ) ) {
				return 'splits-character';
			}
			continue;
		}
		const length = 'retain' in op ? op.retain : op.delete;
		if ( at + length > text.length ) {
			return 'out-of-range';
		}
		if (
			'delete' in op &&
			( cutsCharacter( text, at ) || cutsCharacter( text, at + length ) )
		) {
			return 'splits-character';
		}
		at += length;
	}
	return null;
}

/**
 * Shifts format spans to account for `length` units inserted at `offset`
 * (spans are mutated in place).
 *
 * @param {FormatSpan[]} formats Spans (mutated).
 * @param {number}       offset  Insert position.
 * @param {number}       length  Inserted length.
 */
function shiftFormatsForInsert( formats, offset, length ) {
	for ( const span of formats ) {
		if ( offset <= span.start ) {
			span.start += length;
			span.end += length;
		} else if ( offset < span.end ) {
			span.end += length;
		}
	}
}

/**
 * Shifts format spans to account for [start, end) deleted; spans collapsed
 * to nothing are dropped.
 *
 * @param {FormatSpan[]} formats Spans (mutated, then filtered).
 * @param {number}       start   Deleted range start.
 * @param {number}       end     Deleted range end (exclusive).
 * @return {FormatSpan[]} Surviving spans.
 */
function shiftFormatsForDelete( formats, start, end ) {
	const removed = end - start;
	/** @param {number} position Span boundary. */
	const adjustPosition = ( position ) => {
		if ( position <= start ) {
			return position;
		}
		if ( position >= end ) {
			return position - removed;
		}
		return start;
	};
	for ( const span of formats ) {
		span.start = adjustPosition( span.start );
		span.end = adjustPosition( span.end );
	}
	return formats.filter( ( span ) => span.end > span.start );
}

/**
 * @param {EngineField} field Field (mutated).
 * @param {number}      start Range start.
 * @param {number}      end   Range end (exclusive).
 */
function applyTextDelete( field, start, end ) {
	field.text = field.text.slice( 0, start ) + field.text.slice( end );
	field.formats = shiftFormatsForDelete( field.formats, start, end );
}

/**
 * @param {EngineField} field  Field (mutated).
 * @param {number}      offset Insert position.
 * @param {string}      text   Inserted text.
 */
function applyTextInsert( field, offset, text ) {
	field.text =
		field.text.slice( 0, offset ) + text + field.text.slice( offset );
	shiftFormatsForInsert( field.formats, offset, text.length );
}

/**
 * Applies steps to a field: its text and its format ranges.
 *
 * A rewrite removes first and inserts second. The library writes it the
 * other way round, and that order would make text that replaces the end
 * of a bold word come out bold.
 *
 * @param {EngineField} field Field (mutated only when the steps fit).
 * @param {TextOp[]}    ops   Steps.
 * @return {'out-of-range'|'splits-character'|null} Why nothing was applied,
 *                                                  or null.
 */
export function apply( field, ops ) {
	const problem = misfit( ops, field.text );
	if ( problem ) {
		return problem;
	}
	let at = 0;
	for ( let i = 0; i < ops.length; i++ ) {
		const op = ops[ i ];
		if ( 'retain' in op ) {
			at += op.retain;
		} else if ( 'insert' in op ) {
			const next = ops[ i + 1 ];
			if ( next && 'delete' in next ) {
				applyTextDelete( field, at, at + next.delete );
				i++;
			}
			applyTextInsert( field, at, op.insert );
			at += op.insert.length;
		} else {
			applyTextDelete( field, at, at + op.delete );
		}
	}
	return null;
}

/**
 * Moves one edit around another edit made on the same text at the same
 * time: returns `mine` as it applies after `theirs`.
 *
 * @param {TextOp[]} mine        The edit to move.
 * @param {TextOp[]} theirs      The edit it moves around.
 * @param {boolean}  theirsFirst Who wins when both insert at one place:
 *                               true puts their text first.
 * @return {TextOp[]} The moved edit. Empty when nothing is left of it.
 */
export function adjust( mine, theirs, theirsFirst ) {
	return /** @type {TextOp[]} */ (
		new Delta( theirs ).transform( new Delta( mine ), theirsFirst ).ops
	);
}

/**
 * Moves a position through an edit: a caret, a split point, or one end of
 * a format range. A position inside removed text lands where the removed
 * text began.
 *
 * @param {TextOp[]} ops        The edit.
 * @param {number}   index      The position, in the text before the edit.
 * @param {boolean}  stayBefore When the edit inserts exactly at the
 *                              position: true keeps the position in front
 *                              of the new text.
 * @return {number} The position in the text after the edit.
 */
export function movePosition( ops, index, stayBefore ) {
	return new Delta( ops ).transformPosition( index, stayBefore );
}

/**
 * The edit that undoes this one.
 *
 * @param {TextOp[]} ops        The edit.
 * @param {string}   textBefore The field's text before the edit.
 * @return {TextOp[]} The reverse edit.
 */
export function reverse( ops, textBefore ) {
	return /** @type {TextOp[]} */ (
		new Delta( ops ).invert( new Delta().insert( textBefore ) ).ops
	);
}

/**
 * The changes of an edit, in positions of the text before it.
 *
 * @param {TextOp[]} ops Steps.
 * @return {TextChange[]} Changes, left to right.
 */
export function changes( ops ) {
	/** @type {TextChange[]} */
	const list = [];
	let at = 0;
	for ( let i = 0; i < ops.length; i++ ) {
		const op = ops[ i ];
		if ( 'retain' in op ) {
			at += op.retain;
		} else if ( 'insert' in op ) {
			const next = ops[ i + 1 ];
			if ( next && 'delete' in next ) {
				list.push( {
					start: at,
					end: at + next.delete,
					text: op.insert,
				} );
				at += next.delete;
				i++;
			} else {
				list.push( { start: at, end: at, text: op.insert } );
			}
		} else {
			list.push( { start: at, end: at + op.delete, text: '' } );
			at += op.delete;
		}
	}
	return list;
}

/**
 * The steps of one change: keep `start` units, insert, remove.
 *
 * @param {number} start    Position of the change.
 * @param {number} removed  Units removed there.
 * @param {string} inserted Text inserted there.
 * @return {TextOp[]} Steps. Empty when the change does nothing.
 */
export function changeOps( start, removed, inserted ) {
	/** @type {TextOp[]} */
	const ops = [];
	if ( removed <= 0 && inserted === '' ) {
		return ops;
	}
	if ( start > 0 ) {
		ops.push( { retain: start } );
	}
	if ( inserted !== '' ) {
		ops.push( { insert: inserted } );
	}
	if ( removed > 0 ) {
		ops.push( { delete: removed } );
	}
	return ops;
}

/**
 * The text an edit inserts, every insert joined in order.
 *
 * @param {TextOp[]} ops Steps.
 * @return {string} Inserted text.
 */
export function insertedText( ops ) {
	let text = '';
	for ( const op of ops ) {
		if ( 'insert' in op ) {
			text += op.insert;
		}
	}
	return text;
}

/**
 * How many units of the text an edit reads: everything up to the end of
 * its last change.
 *
 * @param {TextOp[]} ops Steps.
 * @return {number} Length.
 */
export function baseLength( ops ) {
	let length = 0;
	for ( const op of ops ) {
		if ( 'retain' in op ) {
			length += op.retain;
		} else if ( 'delete' in op ) {
			length += op.delete;
		}
	}
	return length;
}

/**
 * How much longer (or shorter, when negative) an edit makes the text.
 *
 * @param {TextOp[]} ops Steps.
 * @return {number} Inserted units minus removed units.
 */
export function changeLength( ops ) {
	let change = 0;
	for ( const op of ops ) {
		if ( 'insert' in op ) {
			change += op.insert.length;
		} else if ( 'delete' in op ) {
			change -= op.delete;
		}
	}
	return change;
}

/**
 * Whether a position lies strictly inside text an edit removes.
 *
 * @param {TextOp[]} ops   The edit.
 * @param {number}   index The position, in the text before the edit.
 * @return {boolean} Whether the position is inside a removed range.
 */
export function isInsideRemoved( ops, index ) {
	return changes( ops ).some(
		( change ) => change.start < index && index < change.end
	);
}

/**
 * Whether two edits made on the same text at the same time must go to
 * review, and why. Overlap is measured on the text both started from.
 *
 * - My insert strictly inside a range they removed.
 * - Their insert strictly inside a range I remove.
 * - Two ranges that share text, when either side also inserts (a rewrite).
 *
 * Touching at an edge is not overlap, and two inserts at one place are
 * not. Two plain deletes that share text merge: both people wanted that
 * text gone.
 *
 * @param {TextOp[]} mine   The edit being decided.
 * @param {TextOp[]} theirs The edit the server accepted first.
 * @return {'position-in-deleted-range'|'concurrent-insert-in-range'|'concurrent-replace-overlap'|null}
 *         The reason, or null when the edits combine.
 */
export function overlaps( mine, theirs ) {
	const theirChanges = changes( theirs );
	for ( const a of changes( mine ) ) {
		const aIsInsert = a.start === a.end;
		for ( const b of theirChanges ) {
			const bIsInsert = b.start === b.end;
			if ( aIsInsert && bIsInsert ) {
				continue;
			}
			if ( aIsInsert ) {
				if ( b.start < a.start && a.start < b.end ) {
					return 'position-in-deleted-range';
				}
				continue;
			}
			if ( bIsInsert ) {
				if ( a.start < b.start && b.start < a.end ) {
					return 'concurrent-insert-in-range';
				}
				continue;
			}
			if (
				a.start < b.end &&
				b.start < a.end &&
				( a.text !== '' || b.text !== '' )
			) {
				return 'concurrent-replace-overlap';
			}
		}
	}
	return null;
}

/**
 * Cuts an edit at a position where the text is split into two blocks.
 *
 * @param {TextOp[]} ops                 The edit.
 * @param {number}   index               The cut, in the text before the edit.
 * @param {boolean}  insertAtCutGoesLast Where an insert exactly at the cut
 *                                       goes: true puts it in the second
 *                                       part.
 * @return {{ before: TextOp[], after: TextOp[], crosses: boolean }} The
 *         part for the first block, the part for the second (positions
 *         count from the cut), and whether a rewrite spans the cut.
 */
export function splitAt( ops, index, insertAtCutGoesLast ) {
	const before = new Delta();
	const after = new Delta();
	let at = 0;
	let crosses = false;
	for ( let i = 0; i < ops.length; i++ ) {
		const op = ops[ i ];
		if ( 'insert' in op ) {
			if ( at < index || ( at === index && ! insertAtCutGoesLast ) ) {
				before.insert( op.insert );
			} else {
				after.insert( op.insert );
			}
			const next = ops[ i + 1 ];
			if (
				next &&
				'delete' in next &&
				at < index &&
				at + next.delete > index
			) {
				crosses = true;
			}
			continue;
		}
		const length = 'retain' in op ? op.retain : op.delete;
		const head = Math.max( 0, Math.min( length, index - at ) );
		const tail = length - head;
		if ( 'retain' in op ) {
			if ( head > 0 ) {
				before.retain( head );
			}
			if ( tail > 0 ) {
				after.retain( tail );
			}
		} else {
			if ( head > 0 ) {
				before.delete( head );
			}
			if ( tail > 0 ) {
				after.delete( tail );
			}
		}
		at += length;
	}
	return {
		before: /** @type {TextOp[]} */ ( before.chop().ops ),
		after: /** @type {TextOp[]} */ ( after.chop().ops ),
		crosses,
	};
}

/**
 * Moves an edit to the right by `offset` units: the same edit on a text
 * that has `offset` more units in front.
 *
 * @param {TextOp[]} ops    The edit.
 * @param {number}   offset Units in front.
 * @return {TextOp[]} The moved edit.
 */
export function shift( ops, offset ) {
	if ( offset <= 0 ) {
		return ops;
	}
	return /** @type {TextOp[]} */ (
		new Delta().retain( offset ).concat( new Delta( ops ) ).ops
	);
}

/**
 * Joins two edits of one text into one: `first` touches only the first
 * `join` units, and `second` only what follows them.
 *
 * @param {TextOp[]} first  The edit of the front part.
 * @param {TextOp[]} second The edit of the rest, already moved by `join`.
 * @param {number}   join   Where the rest begins.
 * @return {TextOp[]} One edit.
 */
export function joinEdits( first, second, join ) {
	const front = new Delta( first.slice() );
	const pad = join - baseLength( first );
	if ( pad > 0 ) {
		front.retain( pad );
	}
	const rest = splitAt( second, join, true ).after;
	return /** @type {TextOp[]} */ (
		front.concat( new Delta( rest ) ).chop().ops
	);
}

export {
	applyTextDelete,
	applyTextInsert,
	shiftFormatsForDelete,
	shiftFormatsForInsert,
};
