import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { InrepoError } from "../cli/errors.js";
import { isJsonObject } from "../json/unknown.js";
import type { JsonObject, JsonValue } from "../json/unknown.js";
import { moduleDestPath } from "../paths/module-dest-path.js";
import { packageJsonPath } from "../paths/package-json-path.js";
import type { PackageJsonBucket } from "../types/package-json-bucket.js";

const localFilePackageSpecifier = function localFilePackageSpecifier(
  cwd: string,
  module: string
): string {
  const dest = moduleDestPath(cwd, module);
  const rel = nodePath.relative(cwd, dest);
  const normalized = rel.split(nodePath.sep).join("/");
  return `file:${normalized}`;
};

const omitJsonKey = function omitJsonKey(
  obj: JsonObject,
  key: string
): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k !== key) {
      out[k] = v;
    }
  }
  return out;
};

const ensureDepObject = function ensureDepObject(
  data: JsonObject,
  key: "dependencies" | "devDependencies"
): JsonObject {
  let obj = data[key];
  if (obj == null) {
    obj = {};
    data[key] = obj;
  }
  if (!isJsonObject(obj)) {
    throw new Error(`package.json "${key}" must be a JSON object when present`);
  }
  return obj;
};

const pruneLegacyPackagesMap = function pruneLegacyPackagesMap(
  data: JsonObject,
  packageName: string
): void {
  const pkgs = data.packages;
  if (pkgs == null) {
    return;
  }
  if (!isJsonObject(pkgs)) {
    throw new Error(
      'package.json "packages" must be a JSON object when present'
    );
  }
  const next = omitJsonKey(pkgs, packageName);
  if (Object.keys(next).length === 0) {
    delete data.packages;
  } else {
    data.packages = next;
  }
};

/** Drop `name` from one bucket, removing the bucket when it ends up empty. */
const removeFromBucket = function removeFromBucket(
  data: JsonObject,
  key: PackageJsonBucket,
  name: string
): void {
  const bucket = data[key];
  if (!isJsonObject(bucket) || !(name in bucket)) {
    return;
  }
  const next = omitJsonKey(bucket, name);
  if (Object.keys(next).length > 0) {
    data[key] = next;
  } else if (key === "dependencies") {
    delete data.dependencies;
  } else {
    delete data.devDependencies;
  }
};

const linkError = function linkError(
  message: string,
  cause?: unknown
): InrepoError {
  return new InrepoError("CONFIG_INVALID", message, {
    cause,
    details: { file: "package.json" },
    hint: 'Fix package.json, or remove "packageJson" from the inrepo config entry to vendor source only.',
  });
};

/**
 * Read the root package.json for linking. Explicit linking needs one, so a
 * missing, unparsable, or non-object file is an error rather than a no-op, as
 * are dependency buckets that are not objects.
 */
const readLinkablePackageJson = async function readLinkablePackageJson(
  cwd: string
): Promise<JsonObject> {
  const path = packageJsonPath(cwd);
  if (!existsSync(path)) {
    throw linkError(
      "Cannot link into package.json: no package.json in the project root. Create one, or vendor the package source only."
    );
  }
  let parsed: JsonValue;
  try {
    // SAFETY: JSON.parse produces a JSON value from file contents.
    parsed = JSON.parse(await readFile(path, "utf-8")) as JsonValue;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    throw linkError(`Invalid package.json: ${err.message}`, error);
  }
  if (!isJsonObject(parsed)) {
    throw linkError("package.json must be a JSON object");
  }
  for (const key of ["dependencies", "devDependencies"] as const) {
    if (parsed[key] != null && !isJsonObject(parsed[key])) {
      throw linkError(
        `package.json "${key}" must be a JSON object when present`
      );
    }
  }
  return parsed;
};

/**
 * Fail before anything is vendored when an explicit package.json link could
 * not be written. Reads only.
 */
export const assertPackageJsonLinkable =
  async function assertPackageJsonLinkable(cwd: string): Promise<void> {
    await readLinkablePackageJson(cwd);
  };

/**
 * Set package.json#<bucket>[name] to a file: URL pointing at inrepo_modules.
 * Removes the name from the other bucket and from legacy package.json#packages;
 * every other key is preserved. Only called for packages whose config opts in
 * with `packageJson`, so a missing or malformed package.json is an error.
 */
export const upsertRootPackageJsonDependency =
  async function upsertRootPackageJsonDependency(
    cwd: string,
    packageName: string,
    bucket: PackageJsonBucket,
    module: string = packageName
  ): Promise<void> {
    const data = await readLinkablePackageJson(cwd);
    const otherKey: PackageJsonBucket =
      bucket === "devDependencies" ? "dependencies" : "devDependencies";

    const primary = ensureDepObject(data, bucket);
    primary[packageName] = localFilePackageSpecifier(cwd, module);

    removeFromBucket(data, otherKey, packageName);

    pruneLegacyPackagesMap(data, packageName);

    await writeFile(
      packageJsonPath(cwd),
      `${JSON.stringify(data, null, 2)}\n`,
      "utf-8"
    );
  };
