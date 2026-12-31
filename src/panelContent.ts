import type { ChangedFile, ReviewFile } from "./review/state";

export interface ViewOptions {
  readonly layout: "tree" | "list";
  readonly onlyUnreviewed: boolean;
}

interface CommonRow {
  readonly name: string;
  /**
   * State of the checkbox. Absent if nothing in this row can be marked.
   *
   * The checkbox of a folder is ticked if all its files without conflicts are
   * reviewed.
   */
  readonly checked?: boolean;
  /** The files of this row that can be marked, including hidden ones. */
  readonly files: readonly ChangedFile[];
}

export interface FileRow extends CommonRow {
  readonly kind: "file";
  readonly file: ReviewFile;
  readonly description: string;
}

/** A folder, or a chain of folders that each contain only the next one. */
export interface FolderRow extends CommonRow {
  readonly kind: "folder";
  /** Path of the innermost folder. */
  readonly path: string;
  readonly children: readonly Row[];
}

export type Row = FileRow | FolderRow;

/**
 * Return the top-level rows of the panel.
 *
 * @param files The files of the changeset, sorted by path.
 * @param labels Additional descriptions of files, by path.
 */
export function buildRows(
  files: readonly ReviewFile[],
  labels: ReadonlyMap<string, string>,
  options: ViewOptions,
): Row[] {
  if (options.layout === "tree") {
    return folderContent("", files, labels, options);
  }
  return files
    .filter((file) => isShown(file, options))
    .map((file) => {
      const [directory] = splitPath(file.path);
      return fileRow(file, [directory, ...descriptions(file, labels)]);
    });
}

/** Return the number of unreviewed files, including conflicted ones. */
export function countUnreviewed(files: readonly ReviewFile[]): number {
  return files.filter((file) => file.status !== "reviewed").length;
}

/**
 * Return the rows for all files below a folder, with subfolders first.
 *
 * @param prefix Path of the folder with a slash at the end. Empty for the root.
 * @param files All files below the folder.
 */
function folderContent(
  prefix: string,
  files: readonly ReviewFile[],
  labels: ReadonlyMap<string, string>,
  options: ViewOptions,
): Row[] {
  const subfolders = new Map<string, ReviewFile[]>();
  const fileRows: Row[] = [];
  for (const file of files) {
    const separator = file.path.indexOf("/", prefix.length);
    if (separator >= 0) {
      const name = file.path.slice(prefix.length, separator);
      const subfolder = subfolders.get(name) ?? [];
      subfolder.push(file);
      subfolders.set(name, subfolder);
    } else if (isShown(file, options)) {
      fileRows.push(fileRow(file, descriptions(file, labels)));
    }
  }

  const folderRows: Row[] = [];
  for (const [subfolderName, filesBelow] of subfolders) {
    const path = innermostFolder(prefix + subfolderName, filesBelow);
    const name = path.slice(prefix.length);
    const children = folderContent(`${path}/`, filesBelow, labels, options);
    if (children.length > 0) {
      const checkbox = checkboxFor(filesBelow);
      folderRows.push({ kind: "folder", path, name, children, ...checkbox });
    }
  }
  return [...folderRows, ...fileRows];
}

/**
 * Return the path of the last folder in a chain of folders that each contain
 * only the next one.
 *
 * If the first folder contains anything else, return its path.
 *
 * @param path Path of the first folder.
 * @param files All files below the first folder. There must be at least one.
 *   Include hidden files, so that hiding files does not change which folders
 *   share a row.
 */
function innermostFolder(path: string, files: readonly ReviewFile[]): string {
  const separator = files[0].path.indexOf("/", path.length + 1);
  if (separator < 0) {
    return path;
  }
  const subfolder = files[0].path.slice(0, separator);
  const containsOnlySubfolder = files.every((file) =>
    file.path.startsWith(`${subfolder}/`),
  );
  return containsOnlySubfolder ? innermostFolder(subfolder, files) : path;
}

/** @param descriptions The parts of the description. Empty ones are ignored. */
function fileRow(file: ReviewFile, descriptions: readonly string[]): FileRow {
  const [, name] = splitPath(file.path);
  return {
    kind: "file",
    file,
    name,
    description: descriptions.filter((part) => part !== "").join(" • "),
    ...checkboxFor([file]),
  };
}

function descriptions(
  file: ReviewFile,
  labels: ReadonlyMap<string, string>,
): string[] {
  const isRenamed = file.status !== "conflicted" && file.oldPath !== undefined;
  // The panel can be narrow, so the longer text comes last.
  return [labels.get(file.path) ?? "", isRenamed ? `from ${file.oldPath}` : ""];
}

function isShown(file: ReviewFile, options: ViewOptions): boolean {
  return !options.onlyUnreviewed || file.status !== "reviewed";
}

/** Return the state and the files for the checkbox of a row. */
function checkboxFor(
  filesInRow: readonly ReviewFile[],
): Pick<CommonRow, "checked" | "files"> {
  const files = filesInRow.filter((file) => file.status !== "conflicted");
  return {
    files,
    checked:
      files.length > 0
        ? files.every((file) => file.status === "reviewed")
        : undefined,
  };
}

function splitPath(path: string): [directory: string, name: string] {
  const separator = path.lastIndexOf("/");
  return [path.slice(0, Math.max(separator, 0)), path.slice(separator + 1)];
}
