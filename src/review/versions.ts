import { UnsupportedVersionError } from "./errors";

/**
 * Check the output of `<program> --version` against a minimum version.
 *
 * If the version is older or can't be recognized, throw
 * `UnsupportedVersionError`.
 */
export function requireVersion(
  program: string,
  output: string,
  minimum: readonly [major: number, minor: number],
): void {
  const match = /(\d+)\.(\d+)/.exec(output);
  const required = `${program} ${minimum.join(".")} or newer is required`;
  if (!match) {
    throw new UnsupportedVersionError(
      `${required}, but "${output}" is not a known version.`,
    );
  }
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const [minimumMajor, minimumMinor] = minimum;
  if (
    major < minimumMajor ||
    (major === minimumMajor && minor < minimumMinor)
  ) {
    throw new UnsupportedVersionError(
      `${required}, but version ${match[0]} is installed.`,
    );
  }
}
