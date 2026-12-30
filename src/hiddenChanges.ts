import { computeLineDiff, type DiffOptions } from "./lineSelection";
import type { FileAspect } from "./review/state";

/**
 * The kinds of content changes.
 *
 * VS Code's diff editor displays only `visible` ones.
 */
export type ContentChange = "visible" | "whitespace" | "encoding" | "emptyFile";

/**
 * Compare two decoded versions of a file that has a content change.
 *
 * A version of `undefined` stands for a file that doesn't exist.
 */
export function classifyContentChange(
  shadow: string | undefined,
  changeset: string | undefined,
  options: DiffOptions,
): ContentChange {
  const [oldText, newText] = [shadow ?? "", changeset ?? ""];
  const strictOptions = { ...options, ignoreTrimWhitespace: false };
  if (looksIdentical(oldText, newText, strictOptions)) {
    return shadow === undefined || changeset === undefined
      ? "emptyFile"
      : "encoding";
  }
  if (
    options.ignoreTrimWhitespace &&
    looksIdentical(oldText, newText, options)
  ) {
    return "whitespace";
  }
  return "visible";
}

/**
 * Return a label for a file whose unreviewed changes are all missing from the
 * diff editor.
 *
 * If the diff editor displays at least one of them, or if there are none,
 * return `undefined`.
 *
 * @param contentChange The kind of the content change. If it is absent, a
 * content change counts as visible.
 */
export function hiddenChangesLabel(
  aspects: readonly FileAspect[],
  contentChange: ContentChange = "visible",
): string | undefined {
  const names: string[] = [];
  for (const aspect of aspects) {
    if (aspect === "name") {
      names.push("rename");
    } else if (aspect === "mode") {
      names.push("mode change");
    } else {
      switch (contentChange) {
        case "visible":
          return undefined;
        case "emptyFile":
          return "empty file";
        case "whitespace":
          names.push("whitespace changes");
          break;
        case "encoding":
          names.push("line ending or encoding change");
          break;
      }
    }
  }
  const lastName = names.pop();
  if (lastName === undefined) {
    return undefined;
  }
  const list = names.length > 0 ? `${names.join(", ")} and ` : "";
  return `${list}${lastName} only`;
}

/** Return true if the diff editor displays no difference between two texts. */
function looksIdentical(
  oldText: string,
  newText: string,
  options: DiffOptions,
): boolean {
  // Computing a diff of two different texts can take seconds. The comparison of
  // the lines avoids this for most of them.
  const [oldLines, newLines] = [oldText, newText].map((text) =>
    text
      .split(/\r\n|\r|\n/)
      .map((line) => (options.ignoreTrimWhitespace ? line.trim() : line)),
  );
  return (
    oldLines.length === newLines.length &&
    oldLines.every((line, index) => line === newLines[index]) &&
    computeLineDiff(oldText, newText, options).blocks.length === 0
  );
}
