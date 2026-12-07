import { isCliError, parseCommandArgs } from "hexbus";
import type { CliError } from "hexbus";

import { isString } from "../json/unknown.js";
import { normalizeRepositoryDirectory } from "../registry/normalize-repository-directory.js";
import { InrepoError, isInrepoError } from "./errors.js";
import type {
  AddArgs,
  DiffArgs,
  MigrateArgs,
  MirrorArgs,
  PatchArgs,
  SyncArgs,
  UpdateArgs,
} from "./types.js";

/** Every argument problem is a usage error: exit 2, code `USAGE`. */
const usageError = function usageError(message: string): InrepoError {
  return new InrepoError("USAGE", message);
};

/** Reclassify a validation failure raised while parsing as a usage error. */
const asUsageError = function asUsageError(error: Error): Error {
  if (isInrepoError(error)) {
    return error;
  }
  return new InrepoError("USAGE", error.message, { cause: error });
};

const parserDetails = function parserDetails(error: CliError): string {
  const details = error.context?.details;
  return isString(details) ? details : "";
};

const rethrowCommandArgError = function rethrowCommandArgError(
  error: CliError,
  messages: Partial<Record<string, string>>
): never {
  const details = parserDetails(error);
  if (error.code === "UNKNOWN_OPTION") {
    throw usageError(`Unknown option: ${details}`);
  }
  if (error.code === "UNEXPECTED_POSITIONAL") {
    throw usageError(
      messages.UNEXPECTED_POSITIONAL ?? `Unexpected arguments: ${details}`
    );
  }
  if (error.code === "POSITIONAL_REQUIRED" && messages.POSITIONAL_REQUIRED) {
    throw usageError(messages.POSITIONAL_REQUIRED);
  }
  if (error.code === "FLAG_VALUE_REQUIRED" && messages[details]) {
    throw usageError(messages[details]);
  }

  throw new InrepoError("USAGE", error.message, { cause: error });
};

export const parseAddArgs = function parseAddArgs(argv: string[]): AddArgs {
  try {
    const parsed = parseCommandArgs(argv, {
      flags: {
        dependency: {
          defaultValue: false,
          names: ["--dependency"],
          type: "boolean",
        },
        devDependency: {
          defaultValue: false,
          names: ["-D", "--dev", "--dev-dependency"],
          type: "boolean",
        },
        git: { names: ["--git"], type: "string", valueName: "url" },
        ref: { names: ["--ref"], type: "string", valueName: "ref" },
        repositoryDirectory: {
          names: ["--repository-directory"],
          type: "string",
          valueName: "path",
        },
        save: {
          defaultValue: true,
          names: ["--save"],
          negatedName: "--no-save",
          type: "boolean",
        },
        withDeps: {
          defaultValue: false,
          names: ["--with-deps"],
          type: "boolean",
        },
      },
      positionals: [{ name: "name", required: true }],
    });

    if (parsed.flags.git !== undefined && parsed.flags.git.trim() === "") {
      throw usageError("--git requires a URL");
    }
    if (parsed.flags.ref !== undefined && parsed.flags.ref.trim() === "") {
      throw usageError("--ref requires a value");
    }
    const repositoryDirectory =
      parsed.flags.repositoryDirectory === undefined
        ? undefined
        : normalizeRepositoryDirectory(
            parsed.flags.repositoryDirectory,
            "--repository-directory"
          );
    if (
      parsed.flags.repositoryDirectory !== undefined &&
      repositoryDirectory == null
    ) {
      throw usageError(
        "--repository-directory requires a package subdirectory"
      );
    }
    // The dependency graph is only replayable from committed files, so there is
    // nothing meaningful `--with-deps --no-save` could leave behind.
    if (parsed.flags.withDeps && !parsed.flags.save) {
      throw usageError("--with-deps cannot be combined with --no-save");
    }

    if (parsed.flags.dependency && parsed.flags.devDependency) {
      throw usageError(
        "--dependency cannot be combined with -D/--dev-dependency; pick one package.json bucket"
      );
    }
    let linkFlag: string | null = null;
    if (parsed.flags.dependency) {
      linkFlag = "--dependency";
    } else if (parsed.flags.devDependency) {
      linkFlag = "--dev-dependency";
    }
    // A managed package.json link is replayed by `sync` from config, so it
    // needs a persisted config entry.
    if (linkFlag != null && !parsed.flags.save) {
      throw usageError(`${linkFlag} cannot be combined with --no-save`);
    }

    const args: AddArgs = {
      git: parsed.flags.git?.trim() || undefined,
      name: parsed.positionals.name,
      ref: parsed.flags.ref?.trim() || undefined,
      save: parsed.flags.save,
      withDeps: parsed.flags.withDeps,
    };
    if (repositoryDirectory != null) {
      args.repositoryDirectory = repositoryDirectory;
    }
    if (parsed.flags.dependency) {
      args.packageJson = "dependencies";
    } else if (parsed.flags.devDependency) {
      args.packageJson = "devDependencies";
    }
    return args;
  } catch (error) {
    if (!isCliError(error)) {
      throw error instanceof Error ? asUsageError(error) : error;
    }
    return rethrowCommandArgError(error, {
      "--git": "--git requires a URL",
      "--ref": "--ref requires a value",
      "--repository-directory": "--repository-directory requires a path",
      POSITIONAL_REQUIRED: "add requires a package <name>",
    });
  }
};

export const parseSyncArgs = function parseSyncArgs(
  argv: string[],
  globalForce = false
): SyncArgs {
  try {
    const parsed = parseCommandArgs(argv, {
      flags: {
        force: {
          defaultValue: globalForce,
          names: ["--force"],
          type: "boolean",
        },
      },
    });

    return { force: parsed.flags.force };
  } catch (error) {
    if (!isCliError(error)) {
      throw error instanceof Error ? asUsageError(error) : error;
    }
    return rethrowCommandArgError(error, {
      UNEXPECTED_POSITIONAL: "sync does not take arguments",
    });
  }
};

export const parsePatchArgs = function parsePatchArgs(
  argv: string[]
): PatchArgs {
  try {
    const parsed = parseCommandArgs(argv, {
      flags: {
        message: {
          names: ["-m", "--message"],
          type: "string",
          valueName: "reason",
        },
      },
      positionals: [{ name: "name" }],
    });

    const message = parsed.flags.message?.trim();
    if (parsed.flags.message !== undefined && !message) {
      throw usageError("-m requires a message");
    }

    const args: PatchArgs = {};
    if (parsed.positionals.name !== undefined) {
      args.name = parsed.positionals.name;
    }
    if (message) {
      args.message = message;
    }
    return args;
  } catch (error) {
    if (!isCliError(error)) {
      throw error instanceof Error ? asUsageError(error) : error;
    }
    return rethrowCommandArgError(error, {
      "--message": "-m requires a message",
      "-m": "-m requires a message",
    });
  }
};

export const parseDiffArgs = function parseDiffArgs(argv: string[]): DiffArgs {
  try {
    const parsed = parseCommandArgs(argv, {
      flags: {
        stat: { defaultValue: false, names: ["--stat"], type: "boolean" },
      },
      positionals: [{ name: "name" }],
    });

    const args: DiffArgs = {
      stat: parsed.flags.stat,
    };
    if (parsed.positionals.name !== undefined) {
      args.name = parsed.positionals.name;
    }
    return args;
  } catch (error) {
    if (!isCliError(error)) {
      throw error instanceof Error ? asUsageError(error) : error;
    }
    return rethrowCommandArgError(error, {
      UNEXPECTED_POSITIONAL: "diff takes a single package <name>",
    });
  }
};

export const parseUpdateArgs = function parseUpdateArgs(
  argv: string[]
): UpdateArgs {
  try {
    const parsed = parseCommandArgs(argv, {
      flags: {
        abort: { defaultValue: false, names: ["--abort"], type: "boolean" },
        continue: {
          defaultValue: false,
          names: ["--continue"],
          type: "boolean",
        },
        ref: { names: ["--ref"], type: "string", valueName: "ref" },
      },
      positionals: [{ name: "name", required: true }],
    });

    const ref = parsed.flags.ref?.trim();
    if (parsed.flags.ref !== undefined && !ref) {
      throw usageError("--ref requires a value");
    }
    if (parsed.flags.continue && parsed.flags.abort) {
      throw usageError("update takes either --continue or --abort, not both");
    }
    if (ref && (parsed.flags.continue || parsed.flags.abort)) {
      throw usageError("--ref cannot be combined with --continue or --abort");
    }

    const args: UpdateArgs = {
      abort: parsed.flags.abort,
      continue: parsed.flags.continue,
      name: parsed.positionals.name,
    };
    if (ref) {
      args.ref = ref;
    }
    return args;
  } catch (error) {
    if (!isCliError(error)) {
      throw error instanceof Error ? asUsageError(error) : error;
    }
    return rethrowCommandArgError(error, {
      "--ref": "--ref requires a value",
      POSITIONAL_REQUIRED: "update requires a package <name>",
      UNEXPECTED_POSITIONAL: "update takes a single package <name>",
    });
  }
};

export const parseMigrateArgs = function parseMigrateArgs(
  argv: string[]
): MigrateArgs {
  try {
    const parsed = parseCommandArgs(argv, {
      positionals: [{ name: "name", required: true }],
    });

    return { name: parsed.positionals.name };
  } catch (error) {
    if (!isCliError(error)) {
      throw error instanceof Error ? asUsageError(error) : error;
    }
    return rethrowCommandArgError(error, {
      POSITIONAL_REQUIRED: "migrate requires a package <name>",
      UNEXPECTED_POSITIONAL: "migrate takes a single package <name>",
    });
  }
};

export const parseMirrorArgs = function parseMirrorArgs(
  argv: string[]
): MirrorArgs {
  try {
    const parsed = parseCommandArgs(argv, {
      flags: {
        message: {
          names: ["-m", "--message"],
          type: "string",
          valueName: "subject",
        },
        overwrite: {
          defaultValue: false,
          names: ["--overwrite"],
          type: "boolean",
        },
        ref: { names: ["--ref"], type: "string", valueName: "ref" },
        since: { names: ["--since"], type: "string", valueName: "rev" },
      },
      positionals: [{ name: "name" }],
    });

    const ref = parsed.flags.ref?.trim();
    if (parsed.flags.ref !== undefined && !ref) {
      throw new Error("--ref requires a value");
    }
    const since = parsed.flags.since?.trim();
    if (parsed.flags.since !== undefined && !since) {
      throw new Error("--since requires a value");
    }
    const message = parsed.flags.message?.trim();
    if (parsed.flags.message !== undefined && !message) {
      throw new Error("-m requires a message");
    }

    const args: MirrorArgs = {
      overwrite: parsed.flags.overwrite,
      ref: ref ?? "HEAD",
    };
    if (parsed.positionals.name !== undefined) {
      args.name = parsed.positionals.name;
    }
    if (message) {
      args.message = message;
    }
    if (since) {
      args.since = since;
    }
    return args;
  } catch (error) {
    if (!isCliError(error)) {
      throw error;
    }
    return rethrowCommandArgError(error, {
      "--message": "-m requires a message",
      "--ref": "--ref requires a value",
      "--since": "--since requires a value",
      "-m": "-m requires a message",
      UNEXPECTED_POSITIONAL: "mirror takes a single mirror <name>",
    });
  }
};
