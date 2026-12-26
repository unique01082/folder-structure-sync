import { promises as fs } from "node:fs";
import { execFile as execFileCallback } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import {
  ROOTLINE_ERROR_CODES,
  assertPlanFresh,
  createRootlineError,
  createSnapshot,
  compareRelativePaths,
  matchesExclusion,
  selectPlanSubtree,
  throwIfCancelled,
  type CancellationSignalLike,
  type DirectorySnapshot,
  type SyncPlan,
} from "@rootline/core";

export const DEFAULT_EXCLUSIONS = [
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  ".npm",
  ".yarn",
  "bower_components",
  ".DS_Store",
  "Thumbs.db",
  ".vscode",
  ".idea",
  "*.tmp",
  "*.temp",
  "*.log",
  ".cache",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "coverage",
  ".nyc_output",
] as const;

const execFile = promisify(execFileCallback);

export interface ResolvedConfig {
  readonly path?: string;
  readonly exclusions: readonly string[];
  readonly targetCaseSensitive?: boolean;
}

export interface ResolveConfigOptions {
  readonly cwd: string;
  readonly explicitPath?: string | undefined;
}

interface ConfigFile {
  readonly defaultExclusions?: unknown;
  readonly customExclusions?: unknown;
  readonly targetCaseSensitive?: unknown;
}

function configError(message: string, path: string, cause?: unknown): never {
  throw createRootlineError({
    code: ROOTLINE_ERROR_CODES.CONFIG_INVALID,
    message,
    details: { path, ...(cause instanceof Error ? { cause: cause.message } : {}) },
  });
}

function requireStringArray(value: unknown, name: string, path: string): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    return configError(`${name} must be an array of non-empty strings.`, path);
  }
  return value;
}

/** Resolves only an explicit config or `sync-config.json` in the requested cwd. */
export async function resolveConfig(options: ResolveConfigOptions): Promise<ResolvedConfig> {
  const cwdConfig = join(options.cwd, "sync-config.json");
  const candidate = options.explicitPath ? resolve(options.cwd, options.explicitPath) : cwdConfig;
  let raw: string;
  try {
    raw = await fs.readFile(candidate, "utf8");
  } catch (error: unknown) {
    if (!options.explicitPath && isMissing(error)) {
      return { exclusions: DEFAULT_EXCLUSIONS };
    }
    return configError("Unable to read the configuration file.", candidate, error);
  }

  let parsed: ConfigFile;
  try {
    parsed = JSON.parse(raw) as ConfigFile;
  } catch (error: unknown) {
    return configError("The configuration file is not valid JSON.", candidate, error);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return configError("The configuration file must contain an object.", candidate);
  }
  if (parsed.targetCaseSensitive !== undefined && typeof parsed.targetCaseSensitive !== "boolean") {
    return configError("targetCaseSensitive must be a boolean.", candidate);
  }
  const defaults = parsed.defaultExclusions === undefined
    ? DEFAULT_EXCLUSIONS
    : requireStringArray(parsed.defaultExclusions, "defaultExclusions", candidate);
  const custom = requireStringArray(parsed.customExclusions, "customExclusions", candidate);
  return {
    path: candidate,
    exclusions: [...defaults, ...custom],
    ...(parsed.targetCaseSensitive === undefined ? {} : { targetCaseSensitive: parsed.targetCaseSensitive }),
  };
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export interface DirectoryScan {
  readonly snapshot: DirectorySnapshot;
  readonly skippedSymlinks: readonly string[];
  /** Directories whose contents were not scanned because they hold a `.ignore` file ("." is the root). */
  readonly ignoredDirectories: readonly string[];
}

export type DirectoryResultStatus = "created" | "already-exists" | "would-create" | "failed";

export interface DirectoryResult {
  readonly relativePath: string;
  readonly status: DirectoryResultStatus;
  readonly error?: string;
}

export interface ApplyResult {
  readonly directories: readonly DirectoryResult[];
}

export interface ApplyOptions {
  readonly exclusions: readonly string[];
  readonly sourcePath: string;
  readonly selected?: readonly string[];
  readonly dryRun?: boolean;
  readonly signal?: CancellationSignalLike;
}

export class NodeFileSystemAdapter {
  async validateRootPaths(sourcePath: string, targetPath: string): Promise<{ sourcePath: string; targetPath: string }> {
    await this.assertNoLinkedAncestor(sourcePath);
    await this.assertNoLinkedAncestor(targetPath);
    const [canonicalSource, canonicalTarget] = await Promise.all([
      this.canonicalizeExistingPrefix(sourcePath),
      this.canonicalizeExistingPrefix(targetPath),
    ]);
    return { sourcePath: canonicalSource, targetPath: canonicalTarget };
  }

  async scanDirectories(
    rootPath: string,
    exclusions: readonly string[],
    role: "source" | "target" = "source",
    signal?: CancellationSignalLike,
  ): Promise<DirectoryScan> {
    throwIfCancelled(signal);
    const absoluteRoot = resolve(rootPath);
    await this.assertNoLinkedAncestor(absoluteRoot);
    const canonicalRoot = await this.canonicalizeExistingPrefix(absoluteRoot);
    let rootStat;
    try {
      rootStat = await fs.lstat(canonicalRoot);
    } catch (error: unknown) {
      if (isMissing(error)) {
        throw createRootlineError({
          code: role === "source" ? ROOTLINE_ERROR_CODES.SOURCE_NOT_FOUND : ROOTLINE_ERROR_CODES.TARGET_NOT_FOUND,
          message: `${role === "source" ? "Source" : "Target"} directory does not exist.`,
          details: { path: canonicalRoot },
        });
      }
      throw unreadable(canonicalRoot, error);
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw unreadable(canonicalRoot);
    }

    const entries: string[] = [];
    const skippedSymlinks: string[] = [];
    const ignoredDirectories: string[] = [];
    const visit = async (currentPath: string, relativePath: string): Promise<void> => {
      throwIfCancelled(signal);
      if (await exists(join(currentPath, ".ignore"))) {
        ignoredDirectories.push(relativePath || ".");
        return;
      }
      let names: string[];
      try {
        names = (await fs.readdir(currentPath)).sort(compareRelativePaths);
      } catch (error: unknown) {
        throw unreadable(currentPath, error);
      }
      for (const name of names) {
        throwIfCancelled(signal);
        const childRelativePath = relativePath ? `${relativePath}/${name}` : name;
        if (matchesExclusion(childRelativePath, exclusions)) {
          continue;
        }
        const childPath = join(currentPath, name);
        let stat;
        try {
          stat = await fs.lstat(childPath);
        } catch (error: unknown) {
          throw unreadable(childPath, error);
        }
        if (stat.isSymbolicLink()) {
          skippedSymlinks.push(childRelativePath);
          continue;
        }
        if (!stat.isDirectory()) {
          continue;
        }
        entries.push(childRelativePath);
        await visit(childPath, childRelativePath);
      }
    };

    await visit(canonicalRoot, "");
    const caseSensitive = await this.detectCaseSensitivity(canonicalRoot);
    return {
      snapshot: createSnapshot(entries, {
        rootPath: canonicalRoot,
        caseSensitivity: caseSensitive ? "sensitive" : "insensitive",
        skippedLinks: skippedSymlinks,
      }),
      skippedSymlinks: Object.freeze(skippedSymlinks),
      ignoredDirectories: Object.freeze(ignoredDirectories),
    };
  }

  async detectCaseSensitivity(path: string): Promise<boolean> {
    const ancestor = await this.nearestExistingAncestor(path);
    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFile("diskutil", ["info", ancestor], { encoding: "utf8" });
        const personality = stdout.split("\n").find((line) => line.includes("File System Personality:"));
        return personality?.toLocaleLowerCase().includes("case-sensitive") ?? false;
      } catch {
        return false;
      }
    }
    if (process.platform === "win32") {
      try {
        const { stdout } = await execFile("fsutil.exe", ["file", "queryCaseSensitiveInfo", ancestor], { encoding: "utf8" });
        return /enabled/i.test(stdout);
      } catch {
        return false;
      }
    }
    return true;
  }

  async ensureTarget(targetPath: string, dryRun = false): Promise<"created" | "already-exists" | "would-create"> {
    const absoluteTarget = resolve(targetPath);
    await this.assertNoLinkedAncestor(absoluteTarget);
    const canonicalTarget = await this.canonicalizeExistingPrefix(absoluteTarget);
    try {
      const stat = await fs.lstat(canonicalTarget);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw unreadable(canonicalTarget);
      }
      return "already-exists";
    } catch (error: unknown) {
      if (!isMissing(error)) {
        throw error;
      }
    }
    if (dryRun) {
      return "would-create";
    }
    try {
      await this.assertNoLinkedAncestor(absoluteTarget);
      await fs.mkdir(canonicalTarget, { recursive: true });
      return "created";
    } catch (error: unknown) {
      throw unreadable(canonicalTarget, error);
    }
  }

  async applyDirectories(
    targetPath: string,
    plan: SyncPlan,
    options: ApplyOptions,
  ): Promise<ApplyResult> {
    throwIfCancelled(options.signal);
    await this.assertNoLinkedAncestor(targetPath);
    await this.assertNoLinkedAncestor(options.sourcePath);
    const canonicalTarget = await this.canonicalizeExistingPrefix(targetPath);
    const canonicalSource = await this.canonicalizeExistingPrefix(options.sourcePath);
    const [currentSource, currentTarget] = await Promise.all([
      this.scanDirectories(canonicalSource, options.exclusions, "source", options.signal),
      this.scanDirectories(canonicalTarget, options.exclusions, "target", options.signal),
    ]);
    if ((plan.sourceRoot && plan.sourceRoot !== currentSource.snapshot.rootPath)
      || (plan.targetRoot && plan.targetRoot !== currentTarget.snapshot.rootPath)) {
      throw createRootlineError({
        code: ROOTLINE_ERROR_CODES.STALE_PLAN,
        message: "The selected roots differ from the reviewed plan.",
      });
    }
    assertPlanFresh(plan, currentSource.snapshot, currentTarget.snapshot);
    const selected = options.selected ?? plan.missing;
    const directories = selectPlanSubtree(plan, selected);
    const result: DirectoryResult[] = [];
    for (const relativePath of directories) {
      throwIfCancelled(options.signal);
      const fullPath = join(canonicalTarget, ...relativePath.split("/"));
      if (options.dryRun) {
        result.push({ relativePath, status: "would-create" });
        continue;
      }
      try {
        await this.assertNoLinkedAncestor(fullPath);
        const existing = await fs.lstat(fullPath).catch((error: unknown) => (isMissing(error) ? undefined : Promise.reject(error)));
        if (existing?.isDirectory()) {
          result.push({ relativePath, status: "already-exists" });
          continue;
        }
        if (existing) {
          result.push({ relativePath, status: "failed", error: "A non-directory already exists at this path." });
          continue;
        }
        await fs.mkdir(fullPath);
        result.push({ relativePath, status: "created" });
      } catch (error: unknown) {
        result.push({
          relativePath,
          status: "failed",
          error: error instanceof Error ? error.message : "Unable to create directory.",
        });
      }
    }
    return { directories: Object.freeze(result) };
  }

  private async canonicalizeExistingPrefix(path: string): Promise<string> {
    let current = resolve(path);
    const missing: string[] = [];
    while (true) {
      try {
        await fs.lstat(current);
        const canonical = await fs.realpath(current);
        return join(canonical, ...missing);
      } catch (error: unknown) {
        if (!isMissing(error)) {
          throw unreadable(current, error);
        }
        const parent = dirname(current);
        if (parent === current) {
          throw createRootlineError({
            code: ROOTLINE_ERROR_CODES.INVALID_PATH,
            message: "A synchronization root has no existing canonical ancestor.",
            details: { path },
          });
        }
        missing.unshift(basename(current));
        current = parent;
      }
    }
  }

  private async nearestExistingAncestor(path: string): Promise<string> {
    let current = resolve(path);
    while (true) {
      try {
        await fs.lstat(current);
        return current;
      } catch (error: unknown) {
        if (!isMissing(error)) throw unreadable(current, error);
      }
      const parent = dirname(current);
      if (parent === current) throw unreadable(path);
      current = parent;
    }
  }

  private async assertNoLinkedAncestor(path: string): Promise<void> {
    let current = resolve(path);
    while (true) {
      try {
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) {
          throw createRootlineError({
            code: ROOTLINE_ERROR_CODES.INVALID_PATH,
            message: "A synchronization root must not traverse a symbolic link or junction.",
            details: { path: resolve(path), linkedAncestor: current },
          });
        }
      } catch (error: unknown) {
        if (!isMissing(error)) {
          throw error;
        }
      }
      const parent = dirname(current);
      if (parent === current) {
        return;
      }
      current = parent;
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (error: unknown) {
    if (isMissing(error)) {
      return false;
    }
    throw unreadable(path, error);
  }
}

function unreadable(path: string, cause?: unknown): ReturnType<typeof createRootlineError> {
  return createRootlineError({
    code: ROOTLINE_ERROR_CODES.UNREADABLE_PATH,
    message: "A required path cannot be read as a directory.",
    details: { path, ...(cause instanceof Error ? { cause: cause.message } : {}) },
  });
}
