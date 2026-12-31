import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { run } from "../../review/process";

/**
 * Bound for the duration of each test. It is shorter than the `sleep 20` in the
 * scripts, so it is exceeded if anything waits for that process.
 */
const MAX_DURATION_MS = 10_000;

describe("command that can't be started", () => {
  it("is reported as missing if it isn't in $PATH", async () => {
    await assert.rejects(run("no-such-program", [], { cwd: os.tmpdir() }), {
      name: "CommandError",
      message: /no-such-program.*\$PATH/,
    });
  });
});

describe("command that exceeds its time limit", () => {
  let directory: string;
  let start: number;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "jj-review-test-"));
    start = performance.now();
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  // The default for *gracePeriodMs* is longer than MAX_DURATION_MS, so a command
  // that has to be killed exceeds the bound.
  async function assertTimesOut(
    script: string,
    gracePeriodMs = 60_000,
  ): Promise<void> {
    await assert.rejects(
      run("sh", ["-c", script], {
        cwd: directory,
        timeoutMs: 1000,
        gracePeriodMs,
      }),
      { name: "CommandError", message: /timed out after 1 s/ },
    );
    assertWithinMaxDuration();
  }

  function assertWithinMaxDuration(): void {
    assert.ok(performance.now() - start < MAX_DURATION_MS);
  }

  it("can clean up before the error is reported", async () => {
    await assertTimesOut(
      "trap 'sleep 0.3; touch cleaned-up; exit 0' TERM; sleep 20 & wait",
    );
    assert.ok(fs.existsSync(path.join(directory, "cleaned-up")));
  });

  it("is reported if only a background process is left", async () => {
    await assertTimesOut("sleep 20 &");
  });

  it("is killed if it ignores the request to stop", async () => {
    await assertTimesOut("trap '' TERM; echo $$ > pid; exec sleep 20", 100);
    const pid = Number(fs.readFileSync(path.join(directory, "pid"), "utf8"));
    // The error is reported without waiting for the killed process to exit.
    while (isRunning(pid)) {
      assertWithinMaxDuration();
      await sleep(10);
    }
  });
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
