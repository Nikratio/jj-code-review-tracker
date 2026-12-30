import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Return the root of the first jj workspace that contains one of the given
 * directories.
 */
export function findWorkspaceRoot(
  directories: readonly string[],
): string | undefined {
  for (const directory of directories) {
    // If possible, don't resolve symbolic links in the given path. VS Code would
    // treat files below the resolved path as files outside of its workspace.
    const root =
      findClosestRoot(directory) ?? findClosestRoot(resolveLinks(directory));
    if (root !== undefined) {
      return root;
    }
  }
  return undefined;
}

/**
 * Return the directory that contains one file for each current jj operation.
 *
 * @param workspaceRoot Root directory of a jj workspace.
 */
export function operationHeadsDirectory(workspaceRoot: string): string {
  const jjDirectory = path.join(workspaceRoot, ".jj");
  let repository = path.join(jjDirectory, "repo");
  if (fs.statSync(repository).isFile()) {
    // Secondary workspaces have a file with the path of the shared repository.
    repository = path.resolve(jjDirectory, fs.readFileSync(repository, "utf8"));
  }
  return path.join(repository, "op_heads", "heads");
}

/** Return the closest workspace root, starting with *directory* itself. */
function findClosestRoot(directory: string): string | undefined {
  let candidate = directory;
  while (!fs.existsSync(path.join(candidate, ".jj"))) {
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return undefined;
    }
    candidate = parent;
  }
  return candidate;
}

function resolveLinks(directory: string): string {
  try {
    return fs.realpathSync(directory);
  } catch {
    return directory;
  }
}
