/** A command that could not be started or that reported a failure. */
export class CommandError extends Error {
  override readonly name = "CommandError";

  constructor(
    readonly command: string,
    readonly args: readonly string[],
    readonly details: string,
  ) {
    super(`${command} failed: ${details}`);
  }
}

/** An installed program has a version that is too old or not recognized. */
export class UnsupportedVersionError extends Error {
  override readonly name = "UnsupportedVersionError";
}

/** The active changeset or its review state changed since the state was loaded. */
export class StaleStateError extends Error {
  override readonly name = "StaleStateError";

  constructor() {
    super("The review state has changed. Try again.");
  }
}

/**
 * A file can't be marked or unmarked by itself, because one path is a file and
 * a directory at the same time.
 *
 * Example: the changeset replaces the file `a` with the directory `a/`, and the
 * user marks only `a/b`. A Git tree can't contain the old `a` next to `a/b`, so
 * the deletion of `a` would count as reviewed as well.
 */
export class PathCollisionError extends Error {
  override readonly name = "PathCollisionError";

  /** @param collidingPath The path that has to be removed from the shadow. */
  constructor(
    readonly path: string,
    readonly collidingPath: string,
  ) {
    super(
      `"${path}" and "${collidingPath}" can't exist at the same time. ` +
        `Mark or unmark "${collidingPath}" first.`,
    );
  }
}
