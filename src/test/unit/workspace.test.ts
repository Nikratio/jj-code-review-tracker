import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { findWorkspaceRoot, operationHeadsDirectory } from "../../workspace";
import { TestRepo } from "./testRepo";

describe("jj workspace", () => {
  it("is found from a subdirectory of one of several directories", () => {
    const repo = TestRepo.create();
    repo.write({ "a/b/file": "" });
    const outside = path.dirname(repo.root);
    const link = `${repo.root}-link`;
    fs.symlinkSync(repo.path("a/b"), link);

    assert.equal(findWorkspaceRoot([outside]), undefined);
    assert.equal(findWorkspaceRoot([outside, repo.path("a/b")]), repo.root);
    assert.equal(findWorkspaceRoot([link]), repo.root);
  });

  it("shares its operations with the workspaces of the same repository", () => {
    const repo = TestRepo.create();
    const secondary = repo.addWorkspace();
    for (const { root } of [repo, secondary]) {
      const heads = fs.readdirSync(operationHeadsDirectory(root));
      assert.deepEqual(heads, [repo.operationId()]);
    }
  });
});
