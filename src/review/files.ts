import type { TreeDiff } from "./git";
import type { ChangedFile, FileAspect, PathEntries, ReviewFile } from "./state";

/**
 * Return the entries of all paths that occur in at least one of the diffs.
 *
 * @param baseDiff The changes from the base to the changeset.
 * @param shadowDiff The changes from the shadow to the changeset.
 */
export function collectEntries(
  baseDiff: TreeDiff,
  shadowDiff: TreeDiff,
): Map<string, PathEntries> {
  const entries = new Map<string, PathEntries>();
  for (const path of [...baseDiff.paths.keys(), ...shadowDiff.paths.keys()]) {
    const fromBase = baseDiff.paths.get(path);
    const fromShadow = shadowDiff.paths.get(path);
    const changeset = (fromBase ?? fromShadow)?.new;
    // If a diff doesn't contain the path, its old tree has the same entry as
    // the changeset.
    entries.set(path, {
      base: fromBase ? fromBase.old : changeset,
      shadow: fromShadow ? fromShadow.old : changeset,
      changeset,
    });
  }
  return entries;
}

/**
 * Return all files to list for a changeset, sorted by path.
 *
 * @param baseDiff The changes from the base to the changeset.
 * @param shadowDiff The changes from the shadow to the changeset.
 * @param entries The entries of all paths in the two diffs.
 */
export function listFiles(
  baseDiff: TreeDiff,
  shadowDiff: TreeDiff,
  entries: ReadonlyMap<string, PathEntries>,
  conflictedPaths: readonly string[],
): ReviewFile[] {
  const files: ReviewFile[] = conflictedPaths.map((path) => ({
    path,
    status: "conflicted",
  }));
  const listedPaths = new Set<string>();

  function add(path: string, oldPath?: string): void {
    files.push(describeFile(path, oldPath, entries, baseDiff, shadowDiff));
    listedPaths.add(path);
    if (oldPath !== undefined) {
      listedPaths.add(oldPath);
    }
  }

  // The changes from the base come first, so that marking a file doesn't change
  // how it is listed. The shadow adds paths that no longer differ from the base,
  // for example because a reviewed change was reverted.
  for (const diff of [baseDiff, shadowDiff]) {
    for (const [path, oldPath] of diff.renames) {
      if (!listedPaths.has(path) && !listedPaths.has(oldPath)) {
        add(path, oldPath);
      }
    }
    for (const path of diff.paths.keys()) {
      if (!listedPaths.has(path)) {
        add(path);
      }
    }
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

function describeFile(
  path: string,
  oldPath: string | undefined,
  entries: ReadonlyMap<string, PathEntries>,
  baseDiff: TreeDiff,
  shadowDiff: TreeDiff,
): ChangedFile {
  const paths = oldPath === undefined ? [path] : [path, oldPath];
  const unreviewedPaths = paths.filter((name) => shadowDiff.paths.has(name));
  const { base, shadow, changeset } = entries.get(path) ?? {};

  let change: ChangedFile["change"];
  if (oldPath !== undefined) {
    change = "renamed";
  } else if (!changeset) {
    change = "deleted";
  } else if (baseDiff.paths.has(path) ? base : shadow) {
    change = "modified";
  } else {
    change = "added";
  }

  return {
    path,
    oldPath,
    change,
    status: unreviewedPaths.length === 0 ? "reviewed" : "unreviewed",
    unreviewedAspects: unreviewedAspects(path, oldPath, entries),
    basePath: paths.find((name) => entries.get(name)?.base),
    shadowPath: paths.find((name) => entries.get(name)?.shadow),
  };
}

function unreviewedAspects(
  path: string,
  oldPath: string | undefined,
  entries: ReadonlyMap<string, PathEntries>,
): FileAspect[] {
  // Present only if the rename is unreviewed.
  const shadowAtOldPath =
    oldPath === undefined ? undefined : entries.get(oldPath)?.shadow;
  const { shadow = shadowAtOldPath, changeset } = entries.get(path) ?? {};

  const aspects: FileAspect[] = [];
  if (shadowAtOldPath) {
    aspects.push("name");
  }
  if (shadow && changeset && shadow.mode !== changeset.mode) {
    aspects.push("mode");
  }
  if (shadow?.oid !== changeset?.oid) {
    aspects.push("content");
  }
  return aspects;
}
