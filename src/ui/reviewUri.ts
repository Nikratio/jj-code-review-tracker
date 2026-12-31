import * as vscode from "vscode";
import type { Side } from "../review/state";

/** URI scheme of read-only files with content from the review store. */
export const REVIEW_SCHEME = "jj-review";

/** Reference to one version of a file in the active changeset. */
export interface FileVersion {
  readonly side: Side;
  /** The current path of the file, even if this version has another one. */
  readonly path: string;
}

export function toReviewUri({ side, path }: FileVersion): vscode.Uri {
  return vscode.Uri.from({
    scheme: REVIEW_SCHEME,
    path: `/${path}`,
    query: new URLSearchParams({ side }).toString(),
  });
}

/**
 * Return the file version that a URI refers to.
 *
 * Unknown query parameters are ignored. If the URI doesn't refer to a file
 * version, return `undefined`.
 */
export function parseReviewUri(uri: vscode.Uri): FileVersion | undefined {
  // VS Code can restore tabs that were opened by an older version of the
  // extension. Their URIs can have additional query parameters.
  const side = new URLSearchParams(uri.query).get("side");
  if (uri.scheme !== REVIEW_SCHEME || !isSide(side)) {
    return undefined;
  }
  return { side, path: uri.path.slice(1) };
}

function isSide(value: string | null): value is Side {
  return value === "base" || value === "shadow" || value === "changeset";
}
