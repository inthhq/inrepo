import { existsSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vite-plus/test";

import { cleanupTmpDir, makeTmpDir } from "../test-utils/tmp-dir.js";
import { applyVendorKeep } from "./apply-vendor-keep.js";
import type * as treePaths from "./vendor-tree-paths.js";

const hooks = vi.hoisted(() => ({
  afterListing: async (): Promise<void> => {
    /* replaced per test */
  },
}));

// The listing never descends into links, so a linked parent can only appear
// when a directory is swapped for one after it was listed.
vi.mock("./vendor-tree-paths.js", async (importOriginal) => {
  const original = await importOriginal<typeof treePaths>();
  return {
    ...original,
    listRelativePathsRecursive: async (root: string): Promise<string[]> => {
      const listed = await original.listRelativePathsRecursive(root);
      await hooks.afterListing();
      return listed;
    },
  };
});

describe("applyVendorKeep when a listed directory becomes a link", () => {
  let dest: string;
  let outside: string;

  beforeEach(async () => {
    dest = await makeTmpDir("inrepo-keep-");
    outside = await makeTmpDir("inrepo-keep-outside-");
    await mkdir(nodePath.join(dest, "..foo"));
    await writeFile(nodePath.join(dest, "..foo", "victim"), "in", "utf-8");
    await writeFile(nodePath.join(dest, "keep.txt"), "k", "utf-8");
    await writeFile(nodePath.join(outside, "victim"), "out", "utf-8");
  });

  afterEach(async () => {
    await cleanupTmpDir(dest);
    await cleanupTmpDir(outside);
  });

  test("refuses to delete through the link", async () => {
    hooks.afterListing = async () => {
      const dir = nodePath.join(dest, "..foo");
      await rm(dir, { recursive: true });
      await symlink(outside, dir, "dir");
    };

    await expect(applyVendorKeep(dest, ["keep.txt"])).rejects.toThrow(
      /Unsafe path \(symlinked outside vendor dir\)/u
    );
    expect(existsSync(nodePath.join(outside, "victim"))).toBe(true);
  });
});
