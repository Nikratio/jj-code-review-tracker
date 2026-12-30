import * as vscode from "vscode";
import type { Side } from "../review/state";

/** URI scheme of read-only files with content from the review store. */
export const REVIEW_SCHEME = "jj-review";

/** Reference to one version of a file in a changeset. */
export interface FileVersion {
  readonly changeId: string;
  readonly side: Side;
  /** The current path of the file, even if this version has another one. */
  readonly path: string;
}

export function toReviewUri({ changeId, side, path }: FileVersion): vscode.Uri {
  return vscode.Uri.from({
    scheme: REVIEW_SCHEME,
    path: `/${path}`,
    query: new URLSearchParams({ change: changeId, side }).toString(),
  });
}

/**
 * Return the file version that a URI refers to.
 *
 * If the URI was not created by `toReviewUri`, return `undefined`.
 */
export function parseReviewUri(uri: vscode.Uri): FileVersion | undefined {
  const query = new URLSearchParams(uri.query);
  const changeId = query.get("change");
  const side = query.get("side");
  if (uri.scheme !== REVIEW_SCHEME || !changeId || !isSide(side)) {
    return undefined;
  }
  return { changeId, side, path: uri.path.slice(1) };
}

function isSide(value: string | null): value is Side {
  return value === "base" || value === "shadow" || value === "changeset";
}
