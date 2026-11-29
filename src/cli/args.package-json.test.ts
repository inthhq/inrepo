import { describe, expect, test } from "vite-plus/test";

import { parseAddArgs } from "./args.js";

describe("parseAddArgs package.json linking", () => {
  test("defaults to source-only", () => {
    expect(parseAddArgs(["lodash"]).packageJson).toBeUndefined();
  });

  test("--dependency selects dependencies", () => {
    expect(parseAddArgs(["--dependency", "lodash"]).packageJson).toBe(
      "dependencies"
    );
  });

  test.each(["-D", "--dev", "--dev-dependency"])(
    "%s selects devDependencies",
    (flag) => {
      expect(parseAddArgs([flag, "lodash"]).packageJson).toBe(
        "devDependencies"
      );
    }
  );

  test("production and dev link flags are mutually exclusive", () => {
    expect(() => parseAddArgs(["--dependency", "-D", "lodash"])).toThrow(
      /--dependency cannot be combined with -D\/--dev-dependency/u
    );
  });

  test.each([
    ["--dependency", "--dependency"],
    ["-D", "--dev-dependency"],
  ])("%s cannot be combined with --no-save", (flag, reported) => {
    expect(() => parseAddArgs([flag, "--no-save", "lodash"])).toThrow(
      new RegExp(`${reported} cannot be combined with --no-save`, "u")
    );
  });

  test("--no-save alone stays a valid one-off", () => {
    expect(parseAddArgs(["--no-save", "lodash"])).toMatchObject({
      save: false,
    });
  });
});
