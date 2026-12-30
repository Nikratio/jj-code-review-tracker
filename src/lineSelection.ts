import { linesDiffComputers } from "./vendor/vscode/editor/common/diff/linesDiffComputers";

/**
 * A range of 1-based line numbers.
 *
 * An empty range is a position directly above the line `start`.
 */
export interface LineRange {
  readonly start: number;
  readonly endExclusive: number;
}

/** Adjacent lines that differ. One of the ranges may be empty. */
export interface ChangedBlock {
  readonly shadow: LineRange;
  readonly changeset: LineRange;
}

/** The changed blocks between two texts. */
export interface LineDiff {
  readonly blocks: readonly ChangedBlock[];
  readonly shadowLineCount: number;
  readonly changesetLineCount: number;
  /** True if the time limit was reached, so that blocks may be too large. */
  readonly hitTimeout: boolean;
}

/** The settings of VS Code's diff editor that influence the changed blocks. */
export interface DiffOptions {
  readonly algorithm: "legacy" | "advanced";
  readonly ignoreTrimWhitespace: boolean;
  /** Time limit in milliseconds, 0 for none. */
  readonly maxComputationTimeMs: number;
}

/** The text to which a line number refers. */
export type TextSide = "shadow" | "changeset";

/**
 * A cursor without a selection.
 *
 * Line numbers are 1-based. As in VS Code, a text that ends in a line break has
 * an empty last line.
 */
export interface Cursor {
  readonly cursorLine: number;
}

/** A range of whole lines, with line numbers as in `Cursor`. */
export interface SelectedRange {
  readonly firstLine: number;
  readonly lastLine: number;
}

/** The cursors and selected ranges in one of the texts. */
export interface LineSelection {
  readonly side: TextSide;
  readonly parts: readonly (Cursor | SelectedRange)[];
}

/** The outcome of marking lines. */
export interface MarkedLines {
  /** The new content of the shadow. */
  readonly content: Buffer;
  /** Line number in the changeset directly after the last marked change. */
  readonly nextLine: number;
}

/** Lines of the shadow to replace with lines of the changeset. */
type LineEdit = ChangedBlock;

interface Line {
  readonly content: Buffer;
  /** Empty for the last line. */
  readonly lineBreak: Buffer;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16_BOMS = [Buffer.from([0xfe, 0xff]), Buffer.from([0xff, 0xfe])];
const LF = 0x0a;
const CR = 0x0d;
const LINE_BREAK = /\r\n|\r|\n/;

/**
 * Return true if single lines of the content can be marked.
 *
 * This is false for binary files and for encodings in which a line break is not
 * a single byte.
 */
export function supportsLineMarks(content: Uint8Array): boolean {
  return (
    !content.includes(0) &&
    !UTF16_BOMS.some((bom) => bom.equals(content.subarray(0, bom.length)))
  );
}

/** Compute the changed blocks in the same way as VS Code's diff editor. */
export function computeLineDiff(
  shadow: string,
  changeset: string,
  options: DiffOptions,
): LineDiff {
  const shadowLines = shadow.split(LINE_BREAK);
  const changesetLines = changeset.split(LINE_BREAK);
  const computer =
    options.algorithm === "legacy"
      ? linesDiffComputers.getLegacy()
      : linesDiffComputers.getDefault();
  const { changes, hitTimeout } = computer.computeDiff(
    shadowLines,
    changesetLines,
    {
      ignoreTrimWhitespace: options.ignoreTrimWhitespace,
      maxComputationTimeMs: options.maxComputationTimeMs,
      computeMoves: false,
    },
  );
  const blocks = changes.map(({ original, modified }) => ({
    shadow: {
      start: original.startLineNumber,
      endExclusive: original.endLineNumberExclusive,
    },
    changeset: {
      start: modified.startLineNumber,
      endExclusive: modified.endLineNumberExclusive,
    },
  }));
  return {
    // The legacy algorithm sometimes returns blocks without any lines.
    blocks: blocks.filter(
      ({ shadow, changeset }) => !isEmpty(shadow) || !isEmpty(changeset),
    ),
    shadowLineCount: shadowLines.length,
    changesetLineCount: changesetLines.length,
    hitTimeout,
  };
}

/**
 * Compute the content of the shadow after marking the selected changes.
 *
 * A cursor selects the whole block that contains its line, or a deletion
 * directly above or below its line. A range selects only the changed lines
 * between its first and last line:
 *
 * - If a block has the same number of lines on both sides, its lines are pairs,
 *   and a selected line selects its counterpart too.
 * - In any other block, lines selected in the changeset replace all lines of
 *   the shadow. Lines selected in the shadow are removed, and the new lines
 *   stay unmarked.
 * - A deletion is selected in the changeset if the range contains the lines
 *   above and below it.
 *
 * All other lines keep the shadow's version, even if they have changes that are
 * missing from *diff*. If there is nothing to mark, return `undefined`.
 *
 * If the line counts in *diff* don't match the contents, throw an error.
 *
 * @param diff The changed blocks between the decoded contents.
 */
export function markLines(
  shadow: Uint8Array,
  changeset: Uint8Array,
  diff: LineDiff,
  { side, parts }: LineSelection,
): MarkedLines | undefined {
  const [shadowBom, shadowText] = splitBom(Buffer.from(shadow));
  const [changesetBom, changesetText] = splitBom(Buffer.from(changeset));
  const shadowLines = splitLines(shadowText);
  const changesetLines = splitLines(changesetText);
  if (
    shadowLines.length !== diff.shadowLineCount ||
    changesetLines.length !== diff.changesetLineCount
  ) {
    throw new Error("The diff doesn't belong to the content");
  }

  const linesOnSide = side === "shadow" ? shadowLines : changesetLines;
  const selectedEdits = parts.flatMap((part) => {
    if ("cursorLine" in part) {
      return blocksAtCursor(diff.blocks, side, part);
    }
    return diff.blocks.flatMap(
      (block) => editInRange(block, side, part, linesOnSide) ?? [],
    );
  });
  const edits = mergeEdits(selectedEdits);
  const lastEdit = edits.at(-1);
  if (!lastEdit) {
    return undefined;
  }

  const defaultLineBreak =
    [changesetLines[0], shadowLines[0]].find(
      ({ lineBreak }) => lineBreak.length > 0,
    )?.lineBreak ?? Buffer.from([LF]);
  const text = joinLines(
    applyEdits(shadowLines, changesetLines, edits),
    defaultLineBreak,
  );
  // The byte order mark is added with the first lines of a new file, and removed
  // with the last lines of a deleted one.
  const isNewFile = shadow.length === 0;
  const isDeletedFile = changeset.length === 0 && text.length === 0;
  const bom = isNewFile || isDeletedFile ? changesetBom : shadowBom;
  const content = Buffer.concat([bom, text]);
  if (content.equals(shadow)) {
    return undefined;
  }
  return { content, nextLine: lastEdit.changeset.endExclusive };
}

/**
 * Return the first changed block at or below a line of the changeset.
 *
 * A deletion directly above the line counts too.
 */
export function findNextBlock(
  { blocks }: LineDiff,
  line: number,
): ChangedBlock | undefined {
  return blocks.find(
    ({ changeset }) => changeset.start >= line || changeset.endExclusive > line,
  );
}

/**
 * Return a list with the block that a cursor selects.
 *
 * If the cursor selects nothing, the list is empty.
 */
function blocksAtCursor(
  blocks: readonly ChangedBlock[],
  side: TextSide,
  { cursorLine }: Cursor,
): ChangedBlock[] {
  function deletionAbove(line: number): ChangedBlock | undefined {
    return blocks.find(
      ({ changeset }) => isEmpty(changeset) && changeset.start === line,
    );
  }

  let selected = blocks.find((block) => contains(block[side], cursorLine));
  if (!selected && side === "changeset") {
    // VS Code's "Go to Next Change" puts the cursor on the line below a
    // deletion, so a deletion above the cursor takes precedence.
    selected = deletionAbove(cursorLine) ?? deletionAbove(cursorLine + 1);
  }
  return selected ? [selected] : [];
}

/**
 * Return the edit for the part of a block that a range selects.
 *
 * If the range selects nothing in the block, return `undefined`.
 *
 * @param lines All lines of the text on the selection's side.
 */
function editInRange(
  block: ChangedBlock,
  side: TextSide,
  { firstLine, lastLine }: SelectedRange,
  lines: readonly Line[],
): LineEdit | undefined {
  const { shadow, changeset } = block;
  if (side === "changeset" && isEmpty(changeset)) {
    const lineAbove = Math.max(changeset.start - 1, 1);
    const lineBelow = Math.min(changeset.start, lines.length);
    return firstLine <= lineAbove && lastLine >= lineBelow ? block : undefined;
  }

  const range = block[side];
  const start = Math.max(range.start, firstLine);
  let endExclusive = Math.min(range.endExclusive, lastLine + 1);
  if (start >= endExclusive) {
    return undefined;
  }

  if (length(shadow) === length(changeset)) {
    const selectedPart = (blockSide: LineRange): LineRange => ({
      start: blockSide.start + (start - range.start),
      endExclusive: blockSide.start + (endExclusive - range.start),
    });
    return { shadow: selectedPart(shadow), changeset: selectedPart(changeset) };
  }

  const lastLineOfFile = lines.length;
  if (
    endExclusive === lastLineOfFile &&
    contains(range, lastLineOfFile) &&
    lines[lastLineOfFile - 1].content.length === 0
  ) {
    // The line break at the end of the file belongs to the last line of text,
    // so the empty line after it is selected too.
    endExclusive += 1;
  }

  if (side === "changeset") {
    return { shadow, changeset: { start, endExclusive } };
  }
  const noLines = { start: changeset.start, endExclusive: changeset.start };
  return { shadow: { start, endExclusive }, changeset: noLines };
}

/**
 * Sort edits by position, and remove lines that are also in an earlier edit.
 *
 * All edits must come from a selection on the same side.
 */
function mergeEdits(edits: readonly LineEdit[]): LineEdit[] {
  const sortedEdits = [...edits].sort(
    (a, b) =>
      a.changeset.start - b.changeset.start || a.shadow.start - b.shadow.start,
  );
  const mergedEdits: LineEdit[] = [];
  let nextShadowLine = 1;
  let nextChangesetLine = 1;
  for (const edit of sortedEdits) {
    const shadow = removeLinesAbove(edit.shadow, nextShadowLine);
    const changeset = removeLinesAbove(edit.changeset, nextChangesetLine);
    mergedEdits.push({ shadow, changeset });
    nextShadowLine = shadow.endExclusive;
    nextChangesetLine = changeset.endExclusive;
  }
  return mergedEdits;
}

/**
 * Return the part of a range that starts at the given line.
 *
 * If the whole range is above the line, return an empty range at the line.
 */
function removeLinesAbove(range: LineRange, line: number): LineRange {
  const start = Math.max(range.start, line);
  return { start, endExclusive: Math.max(range.endExclusive, start) };
}

/**
 * Return the lines of the shadow after applying edits.
 *
 * @param edits The edits to apply. They should be sorted and not overlap.
 */
function applyEdits(
  shadowLines: readonly Line[],
  changesetLines: readonly Line[],
  edits: readonly LineEdit[],
): Line[] {
  const parts: Line[][] = [];
  let nextLine = 1;
  for (const { shadow, changeset } of edits) {
    parts.push(
      shadowLines.slice(nextLine - 1, shadow.start - 1),
      changesetLines.slice(changeset.start - 1, changeset.endExclusive - 1),
    );
    nextLine = shadow.endExclusive;
  }
  parts.push(shadowLines.slice(nextLine - 1));
  return parts.flat();
}

function length(range: LineRange): number {
  return range.endExclusive - range.start;
}

function isEmpty(range: LineRange): boolean {
  return length(range) === 0;
}

function contains(range: LineRange, line: number): boolean {
  return range.start <= line && line < range.endExclusive;
}

/**
 * Split content into its byte order mark and the rest.
 *
 * If there is no byte order mark, the first part is empty.
 */
function splitBom(content: Buffer): [bom: Buffer, text: Buffer] {
  const hasBom = content.subarray(0, UTF8_BOM.length).equals(UTF8_BOM);
  const bomLength = hasBom ? UTF8_BOM.length : 0;
  return [content.subarray(0, bomLength), content.subarray(bomLength)];
}

/** Split content at the same line breaks as VS Code (LF, CRLF and CR). */
function splitLines(content: Buffer): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (let index = 0; index < content.length; index++) {
    if (content[index] !== LF && content[index] !== CR) {
      continue;
    }
    const lineEnd = index;
    if (content[index] === CR && content[index + 1] === LF) {
      index++;
    }
    lines.push({
      content: content.subarray(start, lineEnd),
      lineBreak: content.subarray(lineEnd, index + 1),
    });
    start = index + 1;
  }
  lines.push({ content: content.subarray(start), lineBreak: Buffer.alloc(0) });
  return lines;
}

/**
 * Join lines so that there is a line break between any two of them, but none
 * after the last one.
 */
function joinLines(lines: readonly Line[], defaultLineBreak: Buffer): Buffer {
  return Buffer.concat(
    lines.flatMap(({ content, lineBreak }, index) => {
      if (index === lines.length - 1) {
        return [content];
      }
      return [content, lineBreak.length > 0 ? lineBreak : defaultLineBreak];
    }),
  );
}
