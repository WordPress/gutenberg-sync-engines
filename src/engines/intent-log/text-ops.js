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
 * A keep or an insert can carry `attributes`: the formats of that text,
 * the way the Delta library itself writes them. A name is a format id (see
 * rich-text.js). `true` turns the format on, and `null` on a keep turns it
 * off. An insert has exactly the formats it names.
 *
 *   // Make "quick" bold.
 *   [ { retain: 4 }, { retain: 5, attributes: { strong: true } } ]
 *
 *   // Type a bold "X" inside "quick".
 *   [ { retain: 6 }, { insert: 'X', attributes: { strong: true } } ]
 *
 * The PHP twin is WP_Intent_Log_Text_Ops. Both must give the same result
 * for the same input: the shared vectors in `text-ops.json` are the
 * contract.
 */

import Delta from 'quill-delta';

/** @typedef {import('./engine-types').EngineField} EngineField */
/** @typedef {import('./engine-types').FormatSpan} FormatSpan */
/** @typedef {import('./engine-types').TextOp} TextOp */
/** @typedef {import('./engine-types').TextAttributes} TextAttributes */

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
 * Whether a value is a well-formed set of formats for one step: at least
 * one name, no empty name, and only the values a step may hold.
 *
 * @param {unknown} attributes Candidate formats.
 * @param {boolean} allowOff   Whether `null` (turn the format off) is
 *                             allowed. It is on a keep, not on an insert.
 * @return {boolean} Whether the formats are well formed.
 */
function isValidAttributes( attributes, allowOff ) {
	if (
		! attributes ||
		typeof attributes !== 'object' ||
		Array.isArray( attributes )
	) {
		return false;
	}
	const names = Object.keys( attributes );
	if ( names.length === 0 ) {
		return false;
	}
	for ( const name of names ) {
		const value = /** @type {Record<string, unknown>} */ ( attributes )[
			name
		];
		if ( name === '' || ! isWellFormed( name ) ) {
			return false;
		}
		if ( value !== true && ! ( allowOff && value === null ) ) {
			return false;
		}
	}
	return true;
}

/**
 * The formats of a step as one string, the same for the same formats in
 * any order. Empty for a step without formats.
 *
 * @param {TextOp} op A step.
 * @return {string} The formats, as text.
 */
function attributesKey( op ) {
	if ( ! ( 'attributes' in op ) || ! op.attributes ) {
		return '';
	}
	const attributes = op.attributes;
	return JSON.stringify(
		Object.keys( attributes )
			.sort()
			.map( ( name ) => [ name, attributes[ name ] ] )
	);
}

/**
 * Whether a value is a well-formed list of steps, in the one form the
 * library itself writes: no empty step, no two steps of the same kind and
 * the same formats in a row, an insert before the delete it replaces, and
 * no keep at the end unless it changes formats. Says nothing about a text:
 * see `misfit`.
 *
 * @param {unknown} ops Candidate steps.
 * @return {ops is TextOp[]} Whether the steps are well formed.
 */
export function isValid( ops ) {
	if ( ! Array.isArray( ops ) || ops.length === 0 ) {
		return false;
	}
	let previous = '';
	let previousFormats = '';
	for ( const op of ops ) {
		if ( ! op || typeof op !== 'object' || Array.isArray( op ) ) {
			return false;
		}
		const keys = Object.keys( op ).filter( ( key ) => key !== 'attributes' );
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
		if ( 'attributes' in op ) {
			if (
				kind === 'delete' ||
				! isValidAttributes( op.attributes, kind === 'retain' )
			) {
				return false;
			}
		}
		const formats = attributesKey( op );
		if (
			( kind === previous && formats === previousFormats ) ||
			( previous === 'delete' && kind === 'insert' )
		) {
			return false;
		}
		previous = kind;
		previousFormats = formats;
	}
	return previous !== 'retain' || previousFormats !== '';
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
			( 'delete' in op || ( 'attributes' in op && op.attributes ) ) &&
			( cutsCharacter( text, at ) || cutsCharacter( text, at + length ) )
		) {
			return 'splits-character';
		}
		at += length;
	}
	return null;
}

/**
 * A copy of the steps with the format names of every step in one order,
 * so that JavaScript and PHP write the same steps the same way.
 *
 * @param {TextOp[]} ops Steps.
 * @return {TextOp[]} The steps.
 */
function inOneOrder( ops ) {
	return ops.map( ( op ) => {
		if ( ! ( 'attributes' in op ) || ! op.attributes ) {
			return op;
		}
		const source = op.attributes;
		/** @type {TextAttributes} */
		const attributes = {};
		for ( const name of Object.keys( source ).sort() ) {
			attributes[ name ] = source[ name ];
		}
		if ( 'insert' in op ) {
			return { insert: op.insert, attributes };
		}
		return { retain: op.retain, attributes };
	} );
}

/**
 * A field as the library's document: pieces of text, each with the formats
 * that cover all of it.
 *
 * @param {EngineField} field Field.
 * @return {Delta} The document.
 */
export function fieldToDelta( field ) {
	const text = field.text ?? '';
	const spans = field.formats ?? [];
	const cuts = new Set( [ 0, text.length ] );
	for ( const span of spans ) {
		cuts.add( Math.max( 0, Math.min( text.length, span.start ) ) );
		cuts.add( Math.max( 0, Math.min( text.length, span.end ) ) );
	}
	const points = [ ...cuts ].sort( ( a, b ) => a - b );
	const doc = new Delta();
	for ( let i = 0; i + 1 < points.length; i++ ) {
		const start = points[ i ];
		const end = points[ i + 1 ];
		/** @type {string[]} */
		const names = [];
		for ( const span of spans ) {
			if (
				span.start <= start &&
				span.end >= end &&
				! names.includes( span.format )
			) {
				names.push( span.format );
			}
		}
		/** @type {TextAttributes} */
		const attributes = {};
		for ( const name of names.sort() ) {
			attributes[ name ] = true;
		}
		doc.insert( text.slice( start, end ), attributes );
	}
	return doc;
}

/**
 * The library's document as a field. Neighbouring pieces with the same
 * format become one range. An object (a format id that starts with `obj|`)
 * is always one range per unit, because each one is a thing of its own.
 * The ranges come out by start, then by format id.
 *
 * @param {Delta} doc The document.
 * @return {EngineField} Field.
 */
export function deltaToField( doc ) {
	let text = '';
	/** @type {FormatSpan[]} */
	const formats = [];
	/** @type {Map<string, FormatSpan>} */
	const open = new Map();
	for ( const op of doc.ops ) {
		if ( typeof op.insert !== 'string' ) {
			continue;
		}
		const start = text.length;
		text += op.insert;
		const attributes = op.attributes ?? {};
		for ( const [ name, span ] of [ ...open ] ) {
			if ( attributes[ name ] !== true ) {
				formats.push( span );
				open.delete( name );
			}
		}
		for ( const name of Object.keys( attributes ) ) {
			if ( attributes[ name ] !== true ) {
				continue;
			}
			if ( name.startsWith( 'obj|' ) ) {
				for ( let at = start; at < text.length; at++ ) {
					formats.push( { start: at, end: at + 1, format: name } );
				}
				continue;
			}
			const span = open.get( name );
			if ( span ) {
				span.end = text.length;
			} else {
				open.set( name, { start, end: text.length, format: name } );
			}
		}
	}
	formats.push( ...open.values() );
	formats.sort( ( a, b ) => {
		if ( a.start !== b.start ) {
			return a.start - b.start;
		}
		if ( a.format === b.format ) {
			return 0;
		}
		return a.format < b.format ? -1 : 1;
	} );
	return { text, formats };
}

/**
 * Applies steps to a field: its text and its format ranges.
 *
 * Inserted text has exactly the formats its step names. It does not take
 * the formats of the text around it.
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
	const next = deltaToField(
		fieldToDelta( field ).compose( new Delta( ops ) )
	);
	field.text = next.text;
	field.formats = next.formats;
	return null;
}

/**
 * The formats an edit sets on one unit of the text it was made on, or
 * null when it sets none there (the unit is removed, or kept as it is).
 *
 * @param {TextOp[]} ops   The edit.
 * @param {number}   index The unit, in the text before the edit.
 * @return {TextAttributes|null} The formats.
 */
function formatsAt( ops, index ) {
	let at = 0;
	for ( const op of ops ) {
		if ( 'insert' in op ) {
			continue;
		}
		const length = 'retain' in op ? op.retain : op.delete;
		if ( index < at + length ) {
			if ( 'retain' in op && op.attributes ) {
				return op.attributes;
			}
			return null;
		}
		at += length;
	}
	return null;
}

/**
 * The format changes an edit makes on both sides of a position: the ones
 * it makes to the unit before the position and to the unit after it alike.
 * Text typed at that position at the same time is inside the formatted
 * text, so it gets the same changes.
 *
 * @param {TextOp[]} ops   The edit.
 * @param {number}   index The position, in the text before the edit.
 * @return {TextAttributes|null} The changes, or null when there are none.
 */
function formatsAround( ops, index ) {
	if ( index <= 0 ) {
		return null;
	}
	const before = formatsAt( ops, index - 1 );
	const after = before && formatsAt( ops, index );
	if ( ! before || ! after ) {
		return null;
	}
	/** @type {TextAttributes} */
	const shared = {};
	let any = false;
	for ( const name of Object.keys( before ).sort() ) {
		if ( name in after && after[ name ] === before[ name ] ) {
			shared[ name ] = before[ name ];
			any = true;
		}
	}
	return any ? shared : null;
}

/**
 * Whether any step of an edit changes formats on text it keeps.
 *
 * @param {TextOp[]} ops The edit.
 * @return {boolean} Whether it does.
 */
function formatsKeptText( ops ) {
	return ops.some( ( op ) => 'retain' in op && Boolean( op.attributes ) );
}

/**
 * My inserts, with the format changes their edit makes around each one.
 *
 * @param {TextOp[]} mine   My edit.
 * @param {TextOp[]} theirs Their edit, made on the same text.
 * @return {TextOp[]} My edit.
 */
function insertsTakeFormats( mine, theirs ) {
	if ( ! formatsKeptText( theirs ) ) {
		return mine;
	}
	let at = 0;
	const result = new Delta();
	for ( const op of mine ) {
		if ( ! ( 'insert' in op ) ) {
			result.push( { ...op } );
			at += 'retain' in op ? op.retain : op.delete;
			continue;
		}
		const around = formatsAround( theirs, at );
		if ( ! around ) {
			result.push( { ...op } );
			continue;
		}
		/** @type {TextAttributes} */
		const attributes = { ...( op.attributes ?? {} ) };
		for ( const name of Object.keys( around ) ) {
			if ( around[ name ] === true ) {
				attributes[ name ] = true;
			} else {
				delete attributes[ name ];
			}
		}
		if ( Object.keys( attributes ).length > 0 ) {
			result.push( { insert: op.insert, attributes } );
		} else {
			result.push( { insert: op.insert } );
		}
	}
	return /** @type {TextOp[]} */ ( result.ops );
}

/**
 * My edit, already moved around theirs, with my format changes also made
 * to the text their edit inserted inside the text I formatted.
 *
 * @param {TextOp[]} moved  My edit after theirs.
 * @param {TextOp[]} mine   My edit as it was made.
 * @param {TextOp[]} theirs Their edit, made on the same text.
 * @return {TextOp[]} My edit after theirs.
 */
function formatsCoverInserts( moved, mine, theirs ) {
	if ( ! formatsKeptText( mine ) ) {
		return moved;
	}
	// Where each of their inserts is in the text after their edit, and
	// the format changes I make around it.
	/** @type {Array<{ start: number, length: number, attributes: TextAttributes }>} */
	const ranges = [];
	let at = 0;
	let after = 0;
	for ( const op of theirs ) {
		if ( 'insert' in op ) {
			const attributes = formatsAround( mine, at );
			if ( attributes ) {
				ranges.push( {
					start: after,
					length: op.insert.length,
					attributes,
				} );
			}
			after += op.insert.length;
		} else if ( 'retain' in op ) {
			at += op.retain;
			after += op.retain;
		} else {
			at += op.delete;
		}
	}
	if ( ranges.length === 0 ) {
		return moved;
	}
	let cover = new Delta();
	let covered = 0;
	for ( const range of ranges ) {
		cover = cover
			.retain( range.start - covered )
			.retain( range.length, range.attributes );
		covered = range.start + range.length;
	}
	/*
	 * `cover` keeps every unit of the text after their edit and sets
	 * formats on their inserts. My moved edit keeps those inserts too, so
	 * the two change different things and can be put together: my edit
	 * first, then the cover moved past what my edit inserts and removes.
	 */
	const mineMoved = new Delta( moved );
	return /** @type {TextOp[]} */ (
		mineMoved.compose( mineMoved.transform( cover, true ) ).ops
	);
}

/**
 * Moves one edit around another edit made on the same text at the same
 * time: returns `mine` as it applies after `theirs`.
 *
 * Text typed inside text that the other edit formats gets that format,
 * whichever of the two the server accepted first. The library alone would
 * leave the typed text as its author sent it.
 *
 * @param {TextOp[]} mine        The edit to move.
 * @param {TextOp[]} theirs      The edit it moves around.
 * @param {boolean}  theirsFirst Who wins when both insert at one place:
 *                               true puts their text first.
 * @return {TextOp[]} The moved edit. Empty when nothing is left of it.
 */
export function adjust( mine, theirs, theirsFirst ) {
	const moved = /** @type {TextOp[]} */ (
		new Delta( theirs ).transform(
			new Delta( insertsTakeFormats( mine, theirs ) ),
			theirsFirst
		).ops
	);
	return inOneOrder( formatsCoverInserts( moved, mine, theirs ) );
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
 * An edit without the format changes that change nothing on the field it
 * is applied to: a format turned on where the text has it already, or
 * turned off where the text does not have it.
 *
 * @param {TextOp[]} ops The edit.
 * @param {Delta}    doc The field before the edit, as a document.
 * @return {Delta} The edit.
 */
function withoutIdleFormats( ops, doc ) {
	const result = new Delta();
	let at = 0;
	for ( const op of ops ) {
		if ( 'insert' in op ) {
			result.push( { ...op } );
			continue;
		}
		if ( 'delete' in op ) {
			result.push( { ...op } );
			at += op.delete;
			continue;
		}
		const asked = op.attributes;
		if ( ! asked ) {
			result.retain( op.retain );
			at += op.retain;
			continue;
		}
		for ( const piece of doc.slice( at, at + op.retain ).ops ) {
			const has = piece.attributes ?? {};
			/** @type {TextAttributes} */
			const attributes = {};
			for ( const name of Object.keys( asked ) ) {
				if ( ( asked[ name ] === true ) !== ( has[ name ] === true ) ) {
					attributes[ name ] = asked[ name ];
				}
			}
			result.retain( /** @type {string} */ ( piece.insert ).length, attributes );
		}
		at += op.retain;
	}
	return result.chop();
}

/**
 * The edit that undoes this one.
 *
 * A format step is reversed only where it changed something. Bold turned
 * off over text that was not bold has no reverse. Otherwise the undo would
 * turn bold off again, and would take away bold that someone else added
 * in the meantime.
 *
 * @param {TextOp[]}    ops         The edit.
 * @param {EngineField} fieldBefore The field before the edit.
 * @return {TextOp[]} The reverse edit. Empty when the edit changed nothing.
 */
export function reverse( ops, fieldBefore ) {
	const doc = fieldToDelta( fieldBefore );
	return inOneOrder(
		/** @type {TextOp[]} */ (
			withoutIdleFormats( ops, doc ).invert( doc ).ops
		)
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
 * With `target` and `current`, the inserted text takes its formats from
 * `target`, the field as it will be, where the inserted text sits at
 * `start`. It takes only the formats `current`, the field as it is, has
 * somewhere already: text typed into a bold word is bold. A format that is
 * new to the field, and every object, is left to a format step of its own
 * (see formatChange), so that the server can hold that step alone when the
 * markup needs approval.
 *
 * @param {number}           start     Position of the change.
 * @param {number}           removed   Units removed there.
 * @param {string}           inserted  Text inserted there.
 * @param {EngineField|null} [target]  The field after the change.
 * @param {EngineField|null} [current] The field before the change.
 * @return {TextOp[]} Steps. Empty when the change does nothing.
 */
export function changeOps(
	start,
	removed,
	inserted,
	target = null,
	current = null
) {
	if ( removed <= 0 && inserted === '' ) {
		return [];
	}
	const ops = new Delta();
	if ( start > 0 ) {
		ops.retain( start );
	}
	if ( inserted !== '' ) {
		const end = start + inserted.length;
		const known = new Set(
			( current?.formats ?? [] ).map( ( span ) => span.format )
		);
		if (
			target &&
			known.size > 0 &&
			target.text.slice( start, end ) === inserted &&
			! cutsCharacter( target.text, start ) &&
			! cutsCharacter( target.text, end )
		) {
			for ( const piece of fieldToDelta( target ).slice( start, end ).ops ) {
				/** @type {TextAttributes} */
				const attributes = {};
				for ( const name of Object.keys( piece.attributes ?? {} ) ) {
					if ( known.has( name ) && ! name.startsWith( 'obj|' ) ) {
						attributes[ name ] = true;
					}
				}
				ops.insert( /** @type {string} */ ( piece.insert ), attributes );
			}
		} else {
			ops.insert( inserted );
		}
	}
	if ( removed > 0 ) {
		ops.delete( removed );
	}
	return inOneOrder( /** @type {TextOp[]} */ ( ops.ops ) );
}

/**
 * The steps that bring the formats of one field to those of another with
 * the same text: a keep with formats over every stretch whose formats
 * differ.
 *
 * @param {EngineField} before The field as it is.
 * @param {EngineField} after  The field as it should be.
 * @return {TextOp[]} Steps. Empty when the formats are the same already,
 *                    or when the texts differ.
 */
export function formatChange( before, after ) {
	if ( before.text !== after.text ) {
		return [];
	}
	const length = before.text.length;
	const cuts = new Set( [ 0, length ] );
	for ( const span of [ ...before.formats, ...after.formats ] ) {
		cuts.add( Math.max( 0, Math.min( length, span.start ) ) );
		cuts.add( Math.max( 0, Math.min( length, span.end ) ) );
	}
	const points = [ ...cuts ].sort( ( a, b ) => a - b );
	/**
	 * @param {EngineField} field Field.
	 * @param {number}      start Stretch start.
	 * @param {number}      end   Stretch end.
	 * @return {Set<string>} The formats that cover all of the stretch.
	 */
	const covering = ( field, start, end ) =>
		new Set(
			field.formats
				.filter( ( span ) => span.start <= start && span.end >= end )
				.map( ( span ) => span.format )
		);
	const ops = new Delta();
	for ( let i = 0; i + 1 < points.length; i++ ) {
		const start = points[ i ];
		const end = points[ i + 1 ];
		const had = covering( before, start, end );
		const has = covering( after, start, end );
		/** @type {TextAttributes} */
		const attributes = {};
		for ( const name of [ ...new Set( [ ...had, ...has ] ) ].sort() ) {
			if ( has.has( name ) && ! had.has( name ) ) {
				attributes[ name ] = true;
			} else if ( had.has( name ) && ! has.has( name ) ) {
				attributes[ name ] = null;
			}
		}
		ops.retain( end - start, attributes );
	}
	return /** @type {TextOp[]} */ ( ops.chop().ops );
}

/**
 * The format steps of an edit that only changes formats, cut to a text of
 * `length` units.
 *
 * @param {TextOp[]} ops    The edit.
 * @param {number}   length The length of the text.
 * @return {TextOp[]} Steps. Empty when the edit also inserts or removes
 *                    text, or when nothing of it is left.
 */
export function formatStepsWithin( ops, length ) {
	const cut = new Delta();
	let at = 0;
	for ( const op of ops ) {
		if ( ! ( 'retain' in op ) ) {
			return [];
		}
		const kept = Math.min( op.retain, length - at );
		if ( kept <= 0 ) {
			break;
		}
		cut.retain( kept, op.attributes );
		at += kept;
	}
	return inOneOrder( /** @type {TextOp[]} */ ( cut.chop().ops ) );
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
				before.insert( op.insert, op.attributes );
			} else {
				after.insert( op.insert, op.attributes );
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
				before.retain( head, op.attributes );
			}
			if ( tail > 0 ) {
				after.retain( tail, op.attributes );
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
		before: inOneOrder( /** @type {TextOp[]} */ ( before.chop().ops ) ),
		after: inOneOrder( /** @type {TextOp[]} */ ( after.chop().ops ) ),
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
