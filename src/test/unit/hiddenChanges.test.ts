import * as assert from "node:assert/strict";
import { classifyContentChange, hiddenChangesLabel } from "../../hiddenChanges";
import type { FileAspect } from "../../review/state";

interface TestCase {
  readonly name: string;
  readonly aspects?: FileAspect[];
  readonly shadow?: string;
  readonly changeset?: string;
  readonly ignoreTrimWhitespace?: boolean;
  readonly expected: string | undefined;
}

const cases: TestCase[] = [
  {
    name: "indentation and trailing whitespace",
    shadow: "a\nb\n",
    changeset: "  a\nb  \n",
    expected: "whitespace changes only",
  },
  {
    name: "whitespace that the user has chosen to see",
    shadow: "a\nb\n",
    changeset: "  a\nb  \n",
    ignoreTrimWhitespace: false,
    expected: undefined,
  },
  {
    name: "whitespace within a line",
    shadow: "a b\n",
    changeset: "a  b\n",
    expected: undefined,
  },
  {
    name: "an additional empty line",
    shadow: "a\nb\n",
    changeset: "a\n\nb\n",
    expected: undefined,
  },
  {
    // VS Code displays a change of an empty file even if it is only whitespace.
    name: "whitespace in a file that was empty",
    shadow: "",
    changeset: "  ",
    expected: undefined,
  },
  {
    name: "different line endings or encoding",
    shadow: "a\nb\n",
    changeset: "a\r\nb\r\n",
    ignoreTrimWhitespace: false,
    expected: "line ending or encoding change only",
  },
  { name: "a new empty file", changeset: "", expected: "empty file" },
  { name: "a new file", changeset: "a\n", expected: undefined },
  {
    name: "a new file mode",
    aspects: ["mode"],
    expected: "mode change only",
  },
  { name: "a new name", aspects: ["name"], expected: "rename only" },
  {
    name: "several hidden changes",
    aspects: ["name", "mode", "content"],
    shadow: "a\n",
    changeset: " a\n",
    expected: "rename, mode change and whitespace changes only",
  },
  {
    name: "a hidden and a visible change",
    aspects: ["mode", "content"],
    shadow: "a\n",
    changeset: "b\n",
    expected: undefined,
  },
];

describe("labels for changes that the diff editor hides", () => {
  for (const testCase of cases) {
    it(testCase.name, () => {
      const { aspects = ["content"], shadow, changeset } = testCase;
      const contentChange = aspects.includes("content")
        ? classifyContentChange(shadow, changeset, {
            algorithm: "advanced",
            ignoreTrimWhitespace: testCase.ignoreTrimWhitespace ?? true,
            maxComputationTimeMs: 0,
          })
        : undefined;
      assert.equal(
        hiddenChangesLabel(aspects, contentChange),
        testCase.expected,
      );
    });
  }
});
