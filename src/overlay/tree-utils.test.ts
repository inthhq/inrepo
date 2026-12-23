import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { describe, expect, test } from "vite-plus/test";

import {
  assertPatchedSymlinksWithinRoot,
  symlinkTargetEscapesRoot,
} from "./tree-utils.js";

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

  test("flags target escaping through an in-tree symlink", async () => {
    const dir = await mkdtemp(nodePath.join(tmpdir(), "inrepo-symlink-fs-"));
    try {
      await mkdir(nodePath.join(dir, "d"), { recursive: true });
      await symlink("..", nodePath.join(dir, "d", "s"));
      await symlink("s/../../..foo/victim", nodePath.join(dir, "d", "L"));

      expect(symlinkTargetEscapesRoot(dir, "d/L", "s/../../..foo/victim")).toBe(
        true
      );
      await expect(
        assertPatchedSymlinksWithinRoot(
          nodePath.join(dir, "nonexistent-pristine"),
          dir
        )
      ).rejects.toThrow(/escaping module root/u);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("flags target escaping when symlink parent directory traverses an in-tree symlink", async () => {
    const dir = await mkdtemp(
      nodePath.join(tmpdir(), "inrepo-symlink-parent-")
    );
    try {
      await mkdir(nodePath.join(dir, "b"), { recursive: true });
      await symlink(".", nodePath.join(dir, "a"));

      expect(symlinkTargetEscapesRoot(dir, "a/b/L", "../../..foo/victim")).toBe(
        true
      );
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("still accepts legitimate in-root ..foo target when root exists", async () => {
    const dir = await mkdtemp(nodePath.join(tmpdir(), "inrepo-symlink-ok-"));
    try {
      await mkdir(nodePath.join(dir, "d"), { recursive: true });
      await mkdir(nodePath.join(dir, "..foo"), { recursive: true });
      await symlink("../..foo/victim", nodePath.join(dir, "d", "L"));

      expect(symlinkTargetEscapesRoot(dir, "d/L", "../..foo/victim")).toBe(
        false
      );
      await expect(
        assertPatchedSymlinksWithinRoot(
          nodePath.join(dir, "nonexistent-pristine"),
          dir
        )
      ).resolves.toBeUndefined();
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("flags cyclic in-tree symlinks", async () => {
    const dir = await mkdtemp(nodePath.join(tmpdir(), "inrepo-symlink-loop-"));
    try {
      await mkdir(nodePath.join(dir, "d"), { recursive: true });
      await symlink("b", nodePath.join(dir, "d", "a"));
      await symlink("a", nodePath.join(dir, "d", "b"));

      expect(symlinkTargetEscapesRoot(dir, "d/L", "a/victim")).toBe(true);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
