import { Database } from "@cloudflare/dofs";
import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createUnresumableRunsTable,
  MAX_UNRESUMABLE_RUN_RECORDS,
  pruneUnresumableRuns,
  recordUnresumableRun,
  UNRESUMABLE_RUN_RECORD_MS,
  unresumableRunReason,
} from "./unresumable-runs";

describe("unresumable run records", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function open() {
    const db = new Database(new SQLiteTestStorage());
    createUnresumableRunsTable(db);
    return db;
  }

  it("keeps the newest up to the limit, for each backend", () => {
    const db = open();
    recordUnresumableRun(db, "other", "run-0", "why");
    for (let index = 0; index < MAX_UNRESUMABLE_RUN_RECORDS + 5; index += 1) {
      recordUnresumableRun(db, "codemode", `run-${index}`, "why");
    }
    pruneUnresumableRuns(db, "codemode");
    expect(
      db.scalar(
        "SELECT COUNT(*) FROM workspace_runtime_unresumable_runs WHERE backend = 'codemode'",
      ),
    ).toBe(MAX_UNRESUMABLE_RUN_RECORDS);
    expect(unresumableRunReason(db, "codemode", "run-4")).toBeUndefined();
    expect(unresumableRunReason(db, "codemode", "run-5")).toBe("why");
    expect(unresumableRunReason(db, "other", "run-0")).toBe("why");
  });

  it("deletes only those past their 30 days", () => {
    const db = open();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    recordUnresumableRun(db, "codemode", "old", "why");
    clock.mockReturnValue(2000);
    recordUnresumableRun(db, "codemode", "new", "why");
    clock.mockReturnValue(1500 + UNRESUMABLE_RUN_RECORD_MS);
    expect(unresumableRunReason(db, "codemode", "old")).toBeUndefined();
    pruneUnresumableRuns(db, "codemode");
    expect(db.all("SELECT execution_id FROM workspace_runtime_unresumable_runs")).toEqual([
      { execution_id: "new" },
    ]);
  });
});
