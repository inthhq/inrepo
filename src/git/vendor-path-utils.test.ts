import { lstat, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { describe, expect, test } from "vite-plus/test";

import { assertSafeUnderDest, removeUnderDest } from "./vendor-path-utils.js";

describe("assertSafeUnderDest", () => {
  const root = nodePath.resolve(tmpdir(), "inrepo-safe-root");

  test("returns absolute path for normal relative entry", () => {
    expect(assertSafeUnderDest(root, "a/b")).toBe(
      nodePath.join(root, "a", "b")
    );
  });

  test("rejects empty (resolves to root itself)", () => {
    expect(() => assertSafeUnderDest(root, "")).toThrow(
      /Refusing to use the entire vendor directory/u
    );
  });

  test('rejects ".." escape', () => {
    expect(() => assertSafeUnderDest(root, "../escape")).toThrow(
      /Unsafe path/u
    );
    expect(() => assertSafeUnderDest(root, "a/../../b")).toThrow(
      /Unsafe path/u
    );
  });

  test.each(["..foo/bar.js", "...dots", "nested/..foo/file.txt", "..env"])(
    "accepts safe name that merely starts with dots: %s",
    (entry) => {
      expect(assertSafeUnderDest(root, entry)).toBe(
        nodePath.join(root, ...entry.split("/"))
      );
    }
  );

  test.each(["..", "../outside", "a/../../outside"])(
    "still rejects escape: %s",
    (entry) => {
      expect(() => assertSafeUnderDest(root, entry)).toThrow(/Unsafe path/u);
    }
  );
});

describe("removeUnderDest", () => {
  test("removes a dangling symlink inside destRoot without following it", async () => {
    const dir = await mkdtemp(nodePath.join(tmpdir(), "inrepo-remove-dest-"));
    try {
      const destRoot = await realpath(dir);
      const linkPath = nodePath.join(destRoot, "..dangling");
      await symlink("missing-target", linkPath);

      await removeUnderDest(destRoot, linkPath);

      await expect(lstat(linkPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("returns cleanly when target path does not exist", async () => {
    const dir = await mkdtemp(
      nodePath.join(tmpdir(), "inrepo-remove-missing-")
    );
    try {
      const destRoot = await realpath(dir);
      await expect(
        removeUnderDest(destRoot, nodePath.join(destRoot, "..missing"))
      ).resolves.toBeUndefined();
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("refuses to remove a dangling symlink under an escaping symlinked parent", async () => {
    const base = await mkdtemp(
      nodePath.join(tmpdir(), "inrepo-remove-escape-")
    );
    try {
      const outside = nodePath.join(base, "outside");
      const vendor = nodePath.join(base, "vendor");
      await mkdir(outside, { recursive: true });
      await mkdir(vendor, { recursive: true });
      const destRoot = await realpath(vendor);
      const outsideLink = nodePath.join(outside, "dangling");
      await symlink("missing-target", outsideLink);
      await symlink(outside, nodePath.join(destRoot, "..escape"));

      await expect(
        removeUnderDest(
          destRoot,
          nodePath.join(destRoot, "..escape", "dangling")
        )
      ).rejects.toThrow(/symlinked outside vendor dir/u);
      await expect(lstat(outsideLink)).resolves.toBeDefined();
    } finally {
      await rm(base, { force: true, recursive: true });
    }
  });
});
