import * as assert from "node:assert/strict";
import {
  computeLineDiff,
  markLines,
  supportsLineMarks,
  type DiffOptions,
  type LineSelection,
  type TextSide,
} from "../../lineSelection";

interface Case {
  readonly name: string;
  readonly shadow: string;
  readonly changeset: string;
  readonly selection: LineSelection;
  /** The new shadow. If there is nothing to mark, `undefined`. */
  readonly expected: string | undefined;
}

const diffOptions: DiffOptions = {
  algorithm: "advanced",
  ignoreTrimWhitespace: true,
  maxComputationTimeMs: 0,
};

function cursor(line: number, side: TextSide = "changeset"): LineSelection {
  return { side, parts: [{ cursorLine: line }] };
}

function lines(
  firstLine: number,
  lastLine: number,
  side: TextSide = "changeset",
): LineSelection {
  return { side, parts: [{ firstLine, lastLine }] };
}

const cases: readonly Case[] = [
  // Cursor
  {
    name: "cursor marks only the block that contains it",
    shadow: "a\nb\nc\nd\ne\n",
    changeset: "A\nb\nc\nD1\nD2\ne\n",
    selection: cursor(5),
    expected: "a\nb\nc\nD1\nD2\ne\n",
  },
  {
    name: "cursor on the left side marks the whole block",
    shadow: "a\nb\nc\nd\ne\n",
    changeset: "A\nb\nc\nD1\nD2\ne\n",
    selection: cursor(4, "shadow"),
    expected: "a\nb\nc\nD1\nD2\ne\n",
  },
  {
    name: "cursor outside any block marks nothing",
    shadow: "a\nb\nc\nd\n",
    changeset: "A\nb\nc\nd\n",
    selection: cursor(3),
    expected: undefined,
  },
  {
    name: "cursor between two gaps marks the deletion above it",
    shadow: "a\nx\nb\ny\nc\n",
    changeset: "a\nb\nc\n",
    selection: cursor(2),
    expected: "a\nb\ny\nc\n",
  },
  {
    name: "cursor on the left side next to an insertion marks nothing",
    shadow: "a\nb\n",
    changeset: "a\nnew\nb\n",
    selection: cursor(1, "shadow"),
    expected: undefined,
  },

  // Selection on the right side
  {
    name: "selection in a block with unequal line counts marks all removals",
    shadow: "x\na\nb\ny\n",
    changeset: "x\nA\nB\nC\ny\n",
    selection: lines(3, 4),
    expected: "x\nB\nC\ny\n",
  },
  {
    name: "selection across several blocks marks the selected part of each",
    shadow: "a\nb\nx\nremoved\ny\nc\nd\n",
    changeset: "A\nB\nx\ny\nC\nD\n",
    selection: lines(2, 5),
    expected: "a\nB\nx\ny\nC\nd\n",
  },
  {
    name: "selection on only one side of a gap doesn't mark the deletion",
    shadow: "a\nb\nc\nd\n",
    changeset: "a\nd\n",
    selection: lines(1, 1),
    expected: undefined,
  },

  // Selection on the left side
  {
    name: "left selection marks line pairs and parts of a deletion",
    shadow: "a\nb\nx\nc\nd\ny\n",
    changeset: "A\nB\nx\ny\n",
    selection: lines(2, 4, "shadow"),
    expected: "a\nB\nx\nd\ny\n",
  },
  {
    name: "left selection marks removed lines but no added ones",
    shadow: "x\na\nb\ny\nz\n",
    changeset: "x\nA\nB\nC\ny\nnew\nz\n",
    selection: lines(3, 5, "shadow"),
    expected: "x\na\ny\nz\n",
  },

  // Several selections
  {
    name: "several selections in one block mark its removals once",
    shadow: "x\na\nb\ny\n",
    changeset: "x\nA\nB\nC\nD\ny\n",
    selection: {
      side: "changeset",
      parts: [
        { firstLine: 4, lastLine: 4 },
        { firstLine: 2, lastLine: 2 },
      ],
    },
    expected: "x\nA\nC\ny\n",
  },
  {
    name: "lines that are selected twice are marked once",
    shadow: "x\na\nb\ny\n",
    changeset: "x\nA\nB\ny\n",
    selection: {
      side: "changeset",
      parts: [{ firstLine: 3, lastLine: 3 }, { cursorLine: 3 }],
    },
    expected: "x\nA\nB\ny\n",
  },

  // Start and end of the file, final newline
  {
    name: "deletion at the start of the file",
    shadow: "a\nb\n",
    changeset: "b\n",
    selection: cursor(1),
    expected: "b\n",
  },
  {
    name: "deletion of the last line, which has no newline",
    shadow: "a\nb",
    changeset: "a",
    selection: cursor(1),
    expected: "a",
  },
  {
    name: "removal of the final newline",
    shadow: "a\nb\n",
    changeset: "a\nb",
    selection: cursor(2),
    expected: "a\nb",
  },
  {
    name: "selecting all text lines of an added file includes the final newline",
    shadow: "",
    changeset: "a\nb\n",
    selection: lines(1, 2),
    expected: "a\nb\n",
  },
  {
    name: "a final newline isn't selected if it is paired with another line",
    shadow: "a\nb\nc",
    changeset: "a\nB\n",
    selection: lines(2, 2),
    expected: "a\nB\nc",
  },
  {
    name: "deletion of all lines and the byte order mark",
    shadow: "\uFEFFa\nb\n",
    changeset: "",
    selection: lines(1, 2, "shadow"),
    expected: "",
  },

  // Whitespace, line endings and encodings
  {
    name: "hidden whitespace changes stay unreviewed",
    shadow: "a\nb\nc\nd\n",
    changeset: "  a\nb\nC\n  d\n",
    selection: lines(1, 4),
    expected: "a\nb\nC\nd\n",
  },
  {
    name: "line endings of unmarked lines don't change",
    shadow: "a\nb\nc\n",
    changeset: "a\r\nB\r\nc\r\n",
    selection: cursor(2),
    expected: "a\nB\r\nc\n",
  },
  {
    name: "a carriage return by itself ends a line",
    shadow: "x\ry\na\nb\n",
    changeset: "x\ry\nA\nB\n",
    selection: lines(3, 3),
    expected: "x\ry\nA\nb\n",
  },
  {
    name: "a line added at the end gets the line ending of the changeset",
    shadow: "a\r\nb",
    changeset: "a\r\nb\r\nc",
    selection: cursor(3),
    expected: "a\r\nb\r\nc",
  },
  {
    name: "a byte order mark stays at the start of the file",
    shadow: "\uFEFFa\n",
    changeset: "\uFEFFnew\na\n",
    selection: cursor(1),
    expected: "\uFEFFnew\na\n",
  },
];

describe("line selection", () => {
  for (const testCase of cases) {
    it(testCase.name, () => {
      // The editor's text has no byte order mark.
      const diff = computeLineDiff(
        testCase.shadow.replace("\uFEFF", ""),
        testCase.changeset.replace("\uFEFF", ""),
        diffOptions,
      );
      const result = markLines(
        Buffer.from(testCase.shadow),
        Buffer.from(testCase.changeset),
        diff,
        testCase.selection,
      );
      assert.equal(result?.content.toString(), testCase.expected);
    });
  }

  it("keeps bytes that aren't valid UTF-8", () => {
    const shadow = Buffer.from("caf\xe9\nx\n", "latin1");
    const changeset = Buffer.from("caf\xe9\n\xfc\n", "latin1");
    const diff = computeLineDiff("café\nx\n", "café\nü\n", {
      ...diffOptions,
      algorithm: "legacy",
    });
    const result = markLines(shadow, changeset, diff, cursor(2));
    assert.deepEqual(result?.content, changeset);
  });

  it("refuses a diff that doesn't belong to the content", () => {
    const diff = computeLineDiff("a\nb\n", "a\nB\n", diffOptions);
    assert.throws(() =>
      markLines(
        Buffer.from("a\nb\n"),
        Buffer.from("new\na\nB\n"),
        diff,
        cursor(2),
      ),
    );
  });

  it("supports line marks only in files that can be split into lines", () => {
    assert.ok(supportsLineMarks(Buffer.from("text\n")));
    assert.ok(!supportsLineMarks(Buffer.from("a\0b\n")));
    // UTF-16 text without any NUL byte
    assert.ok(!supportsLineMarks(Buffer.from("\uFEFF\u4E2D", "utf16le")));
  });
});
