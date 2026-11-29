import type { JsonValue } from "../json/unknown.js";

/** Root package.json dependency bucket a vendored package is linked into. */
export type PackageJsonBucket = "dependencies" | "devDependencies";

export const PACKAGE_JSON_BUCKETS: readonly PackageJsonBucket[] = [
  "dependencies",
  "devDependencies",
];

export const isPackageJsonBucket = function isPackageJsonBucket(
  value: JsonValue | undefined
): value is PackageJsonBucket {
  return value === "dependencies" || value === "devDependencies";
};
