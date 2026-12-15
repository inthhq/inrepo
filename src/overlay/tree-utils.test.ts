import { tmpdir } from "node:os";
import nodePath from "node:path";

import { describe, expect, test } from "vite-plus/test";

import { symlinkTargetEscapesRoot } from "./tree-utils.js";

describe("symlinkTargetEscapesRoot", () => {
  const root = nodePath.resolve(tmpdir(), "inrepo-symlink-root");

  test.each(["..foo", "...dots", "sub/..env"])(
    "does not flag in-root target starting with dots: %s",
    (target) => {
      expect(symlinkTargetEscapesRoot(root, "link", target)).toBe(false);
    }
  );

  test.each(["..", "../outside", "a/../../outside"])(
    "flags escaping target: %s",
    (target) => {
      expect(symlinkTargetEscapesRoot(root, "link", target)).toBe(true);
    }
  );

  if (nodePath.sep === "/") {
    test.each(["a\\b/../../outside", "a\\b/../../..foo/victim"])(
      "treats backslashes literally on POSIX when checking root escape: %s",
      (target) => {
        expect(symlinkTargetEscapesRoot(root, "link", target)).toBe(true);
      }
    );
  }
});
