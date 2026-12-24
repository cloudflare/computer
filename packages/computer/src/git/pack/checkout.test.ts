// The names the streaming checkout refuses to write, as isomorphic-git's
// tree parser and Git's verify_path refuse them.

import { describe, expect, it } from "vitest";

import { safeName } from "./checkout";

describe("safeName", () => {
  it("refuses names that reach .git or leave the checkout", () => {
    for (const name of [
      "",
      ".",
      "..",
      ".git",
      ".GIT",
      ".Git. ",
      ".git::$INDEX_ALLOCATION",
      "git~1",
      ".git\u200C",
      "a/b",
      "a\\b",
      "/etc",
    ]) {
      expect(safeName(name), JSON.stringify(name)).toBe(false);
    }
  });

  it("allows ordinary names", () => {
    for (const name of ["README.md", ".gitignore", "git", ".github", "large.bin", "..a"]) {
      expect(safeName(name), name).toBe(true);
    }
  });
});
