import { existsSync, globSync, realpathSync, statSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
// readFileSync removed — scripts are loaded as files via tsx
import { join, resolve, relative, sep, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { runAsUser, type RunAsUserResult } from "./subprocess";
import {
  cachedRealpathSync,
  resolvePathForRead,
  resolvePathForWrite,
  PathEscapeError,
} from "./workspace-path";
import type { ProcessManager, ManagedProcess, ProcessSpec } from "@shoggoth/procman";
import { getLogger } from "@shoggoth/shared";
import { isTerminal } from "./util";

const log = getLogger("os-exec");

export interface AgentCredentials {
  uid: number;
  gid: number;
}

// ---------------------------------------------------------------------------
// Extended read types
// ---------------------------------------------------------------------------

/** Options for the extended read tool. All fields are optional for backward compat. */
export interface ReadExtendedOptions {
  /** Single file path (mutually exclusive with `paths`). */
  path?: string;
  /** Multiple file paths or glob patterns (mutually exclusive with `path`). */
  paths?: string[];
  /** Safety cap on total files returned when using `paths`. Default 20. Must be >= 1. */
  maxFiles?: number;
  /** First line to include, 1-indexed inclusive. Mutually exclusive with `offset`. */
  fromLine?: number;
  /** Last line to include, 1-indexed inclusive. Mutually exclusive with `limit`. `null`/`undefined` means EOF. */
  toLine?: number;
  /** Starting line (1-indexed). Existing parameter — mutually exclusive with `fromLine`. Must be >= 1. */
  offset?: number;
  /** Max number of lines to read. Existing parameter — mutually exclusive with `toLine`. Must be >= 0. */
  limit?: number;
  /** When true, return metadata only — no file content. */
  stat?: boolean;
}

/** Metadata returned for a single file in stat mode. */
export interface FileStat {
  path: string;
  size: number;
  sizeHuman: string;
  mtime: string;
  type: "file" | "directory" | "symlink" | "other";
  permissions: string;
  lines?: number;
  /** True when the path is a symlink. */
  symlink?: boolean;
  /** Symlink target path (only present when `symlink` is true). */
  target?: string;
  /** Error string when stat fails for this path (e.g. permission denied). */
  error?: string;
}

/** Result of a single-file read (backward-compatible string). */
export interface ReadSingleResult {
  kind: "single";
  content: string;
}

/** Result of a multi-file read — keyed by relative path. */
export interface ReadMultiResult {
  kind: "multi";
  files: Record<string, string>;
  /** Paths that were truncated or skipped. */
  notices?: string[];
}

/** Result of a single-file stat. */
export interface StatSingleResult {
  kind: "stat-single";
  stat: FileStat;
}

/** Result of a multi-file stat. */
export interface StatMultiResult {
  kind: "stat-multi";
  stats: FileStat[];
}

export type ReadExtendedResult =
  | ReadSingleResult
  | ReadMultiResult
  | StatSingleResult
  | StatMultiResult;

// ---------------------------------------------------------------------------
// Extended write types
// ---------------------------------------------------------------------------

/** Options for the extended write tool. All fields except `path` and `content` are optional. */
export interface WriteOptions {
  /** File path (workspace-relative). */
  path: string;
  /** Content to write, append, or insert. */
  content: string;
  /** When true, append content to the end of the file instead of overwriting. */
  append?: boolean;
  /** 1-indexed line where a replacement begins. Requires the file to exist. */
  startLine?: number;
  /** 1-indexed line where a replacement ends (inclusive). Defaults to startLine if omitted. */
  endLine?: number;
  /** 1-indexed line after which content is inserted. 0 = before first line. Requires the file to exist. */
  insertAfter?: number;
  /** Automatically create parent directories if they don't exist. Default true. */
  mkdirp?: boolean;
}

/** Result metadata returned by toolWrite. */
export interface WriteResult {
  /** Absolute path that was written. */
  path: string;
  /** Number of bytes written (full file size for overwrite/line-range; appended bytes for append). */
  bytesWritten: number;
  /** True if parent directories were created by mkdirp. */
  dirCreated?: boolean;
}

const ENV_READ = "SHOGGOTH_TOOL_READ_PATH";
const ENV_WRITE = "SHOGGOTH_TOOL_WRITE_PATH";

/**
 * Directory containing the subprocess helper scripts (this source file's
 * directory + `/scripts`). Resolved relative to the source file via
 * `import.meta.url`; the package runs from source (tsx), so the scripts are
 * always colocated with `tools.ts` in both dev and the Docker image.
 */
const SUBPROCESS_SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "scripts");

/** Resolve a subprocess script filename to its absolute path on disk. */
function subprocessScriptPath(name: string): string {
  return join(SUBPROCESS_SCRIPTS_DIR, name);
}

/**
 * Absolute path to the tsx ESM loader, resolved once at module load time.
 * Subprocesses may run in temp directories without node_modules, so we
 * must reference the loader by absolute path rather than bare specifier.
 */
const TSX_ESM_PATH = createRequire(import.meta.url).resolve("tsx/esm");

/**
 * Build the args array to execute a `.ts` script via tsx.
 * Pattern: `node --import /absolute/path/to/tsx/esm <script.ts>`
 */
function tsxScriptArgs(name: string): string[] {
  return ["--import", TSX_ESM_PATH, subprocessScriptPath(name)];
}

/**
 * Read a workspace-relative path as the agent UID/GID (kernel DAC applies to the child).
 */
export async function toolRead(
  workspaceRoot: string,
  userPath: string,
  creds: AgentCredentials,
): Promise<string> {
  const abs = resolvePathForRead(workspaceRoot, userPath);
  const cwd = cachedRealpathSync(workspaceRoot);
  const r = await runAsUser({
    file: process.execPath,
    args: tsxScriptArgs("read.ts"),
    cwd,
    uid: creds.uid,
    gid: creds.gid,
    env: { [ENV_READ]: abs },
  });
  if (r.exitCode !== 0) {
    throw new Error(`toolRead failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  }
  return r.stdout;
}

/** One per-path request for a batched child script. */
interface BatchRequest {
  path: string;
  absPath: string;
}

/** One per-path result from a batched child script (fields depend on the script). */
type BatchEntry = Record<string, unknown> & { path: string; error?: string };

/** Per-path outcome for a batched multi-file read. */
type BatchReadResult = { ok: true; content: string } | { ok: false; error: string };

/**
 * Spawn a batched child script once for a whole multi-file tool call.
 * Requests go in as a JSON array on stdin; per-path results come back as a
 * JSON array on stdout with request order preserved. Non-zero exit or
 * malformed output means the envelope itself failed — per-path results
 * cannot be recovered then, so this throws.
 */
async function runBatchScript(
  workspaceRoot: string,
  script: string,
  requests: BatchRequest[],
  creds: AgentCredentials,
): Promise<BatchEntry[]> {
  const cwd = cachedRealpathSync(workspaceRoot);
  const r = await runAsUser({
    file: process.execPath,
    args: tsxScriptArgs(script),
    cwd,
    uid: creds.uid,
    gid: creds.gid,
    stdin: JSON.stringify(requests),
    env: { SHOGGOTH_TOOL_STAT_LINE_LIMIT: String(STAT_LINE_COUNT_LIMIT) },
  });
  if (r.exitCode !== 0) {
    throw new Error(`batched ${script} failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    throw new Error(`batched ${script} failed: invalid JSON on stdout`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`batched ${script} failed: non-array result`);
  }
  return parsed as BatchEntry[];
}

/**
 * Batched multi-file read: one child process per tool call instead of one per
 * path. Each path is validated with resolvePathForRead exactly like the
 * single-file toolRead; a path that fails validation keeps its per-file error
 * entry while the rest of the batch proceeds.
 */
async function toolReadBatch(
  workspaceRoot: string,
  paths: string[],
  creds: AgentCredentials,
): Promise<Map<string, BatchReadResult>> {
  const requests: BatchRequest[] = [];
  const rejected = new Map<string, string>();
  for (const relPath of paths) {
    try {
      requests.push({ path: relPath, absPath: resolvePathForRead(workspaceRoot, relPath) });
    } catch (e) {
      rejected.set(relPath, (e as Error).message);
    }
  }
  const entries =
    requests.length > 0 ? await runBatchScript(workspaceRoot, "read-many.ts", requests, creds) : [];
  const byPath = new Map<string, BatchReadResult>();
  let i = 0;
  for (const relPath of paths) {
    const rejection = rejected.get(relPath);
    if (rejection !== undefined) {
      byPath.set(relPath, { ok: false, error: rejection });
      continue;
    }
    const entry = entries[i++] ?? { path: relPath, error: "missing batch result" };
    byPath.set(
      relPath,
      entry.error !== undefined
        ? { ok: false, error: String(entry.error) }
        : { ok: true, content: typeof entry.content === "string" ? entry.content : "" },
    );
  }
  return byPath;
}

/**
 * Batched multi-file stat: one child process per tool call. Logical (pre-
 * realpath) paths are passed so the child's lstatSync can detect symlinks;
 * a path that fails read validation lands as a per-path error record, same
 * as in the per-file loop it replaces.
 */
async function toolStatBatch(
  workspaceRoot: string,
  paths: string[],
  creds: AgentCredentials,
): Promise<Map<string, Record<string, unknown>>> {
  const rootReal = cachedRealpathSync(workspaceRoot);
  const requests: BatchRequest[] = [];
  const rejected = new Map<string, string>();
  for (const relPath of paths) {
    try {
      resolvePathForRead(workspaceRoot, relPath);
      requests.push({
        path: relPath,
        absPath: join(rootReal, relPath),
      });
    } catch (e) {
      rejected.set(relPath, (e as Error).message);
    }
  }
  const entries =
    requests.length > 0 ? await runBatchScript(workspaceRoot, "stat-many.ts", requests, creds) : [];
  const byPath = new Map<string, Record<string, unknown>>();
  let i = 0;
  for (const relPath of paths) {
    const rejection = rejected.get(relPath);
    if (rejection !== undefined) {
      byPath.set(relPath, { error: rejection });
      continue;
    }
    const entry = entries[i++] ?? { path: relPath, error: "missing batch result" };
    const raw: Record<string, unknown> = { ...entry };
    delete raw.path;
    byPath.set(relPath, raw);
  }
  return byPath;
}

/**
 * Read a workspace-relative path as raw bytes (Buffer) using the agent UID/GID.
 * Same DAC sandbox pattern as {@link toolRead} but base64-encodes in the child
 * to survive the UTF-8 stdout pipe, then decodes in the parent.
 */
export async function toolReadBinary(
  workspaceRoot: string,
  userPath: string,
  creds: AgentCredentials,
): Promise<Buffer> {
  const abs = resolvePathForRead(workspaceRoot, userPath);
  const cwd = cachedRealpathSync(workspaceRoot);
  const r = await runAsUser({
    file: process.execPath,
    args: tsxScriptArgs("read-binary.ts"),
    cwd,
    uid: creds.uid,
    gid: creds.gid,
    env: { [ENV_READ]: abs },
  });
  if (r.exitCode !== 0) {
    throw new Error(`toolReadBinary failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  }
  return Buffer.from(r.stdout, "base64");
}

// ---------------------------------------------------------------------------
// Extended write helpers
// ---------------------------------------------------------------------------

const ENV_WRITE_MODE = "SHOGGOTH_TOOL_WRITE_MODE";
const ENV_WRITE_START = "SHOGGOTH_TOOL_WRITE_START";
const ENV_WRITE_END = "SHOGGOTH_TOOL_WRITE_END";
const ENV_WRITE_AFTER = "SHOGGOTH_TOOL_WRITE_AFTER";
const ENV_WRITE_MKDIRP = "SHOGGOTH_TOOL_WRITE_MKDIRP";

/**
 * Subprocess script for the extended write tool: reads content from stdin,
 * then performs the operation indicated by env vars (script source in
 * `src/scripts/write-extended.cjs`, read at runtime — see it for the full
 * documentation of the supported modes). Outputs JSON to stdout.
 */
// nodeWriteExtendedScript removed — scripts are now executed via tsxScriptArgs()

/**
 * Validate WriteOptions, throwing on invalid combinations.
 */
function validateWriteOptions(opts: WriteOptions): void {
  if (!opts.path) {
    throw new Error("`path` is required.");
  }
  if (opts.content === undefined || opts.content === null) {
    throw new Error("`content` is required.");
  }

  const hasAppend = opts.append === true;
  const hasLineRange = opts.startLine !== undefined || opts.endLine !== undefined;
  const hasInsert = opts.insertAfter !== undefined;

  // Mutual exclusivity: append, startLine/endLine, insertAfter
  const modeCount = [hasAppend, hasLineRange, hasInsert].filter(Boolean).length;
  if (modeCount > 1) {
    throw new Error(
      "Only one write mode is allowed at a time: `append`, `startLine`/`endLine`, or `insertAfter`.",
    );
  }

  // endLine without startLine
  if (opts.endLine !== undefined && opts.startLine === undefined) {
    throw new Error("`endLine` requires `startLine`.");
  }

  // startLine validation
  if (opts.startLine !== undefined && opts.startLine < 1) {
    throw new Error("`startLine` must be >= 1.");
  }

  // endLine validation
  if (opts.endLine !== undefined && opts.endLine < 1) {
    throw new Error("`endLine` must be >= 1.");
  }

  // endLine >= startLine
  if (opts.startLine !== undefined && opts.endLine !== undefined && opts.endLine < opts.startLine) {
    throw new Error(`\`endLine\` (${opts.endLine}) must be >= \`startLine\` (${opts.startLine}).`);
  }

  // insertAfter validation
  if (opts.insertAfter !== undefined && opts.insertAfter < 0) {
    throw new Error("`insertAfter` must be >= 0.");
  }
}

/**
 * Extended write tool supporting append, line-range replace/insert, and auto mkdir -p.
 *
 * All new parameters are optional — when called with just `path` and `content`,
 * behavior is identical to the original `toolWrite` (plus auto mkdirp).
 */
export async function toolWrite(
  workspaceRoot: string,
  opts: WriteOptions,
  creds: AgentCredentials,
): Promise<WriteResult> {
  validateWriteOptions(opts);

  const hasLineRange = opts.startLine !== undefined;
  const hasInsert = opts.insertAfter !== undefined;
  const isLineOp = hasLineRange || hasInsert;

  // Line-range operations require the file to exist — use resolvePathForRead to verify.
  // Overwrite/append may create the file — use resolvePathForWrite.
  const abs = isLineOp
    ? resolvePathForRead(workspaceRoot, opts.path)
    : resolvePathForWrite(workspaceRoot, opts.path);

  const cwd = cachedRealpathSync(workspaceRoot);

  // Determine the write mode for the subprocess
  let mode: string;
  if (opts.append) {
    mode = "append";
  } else if (hasLineRange) {
    mode = "replace";
  } else if (hasInsert) {
    mode = "insert";
  } else {
    mode = "overwrite";
  }

  // Build env vars for the subprocess
  const env: NodeJS.ProcessEnv = {
    [ENV_WRITE]: abs,
    [ENV_WRITE_MODE]: mode,
    [ENV_WRITE_MKDIRP]: (opts.mkdirp ?? true) ? "1" : "0",
  };

  if (hasLineRange) {
    env[ENV_WRITE_START] = String(opts.startLine);
    env[ENV_WRITE_END] = String(opts.endLine ?? opts.startLine);
  }

  if (hasInsert) {
    env[ENV_WRITE_AFTER] = String(opts.insertAfter);
  }

  const r = await runAsUser({
    file: process.execPath,
    args: tsxScriptArgs("write-extended.ts"),
    cwd,
    uid: creds.uid,
    gid: creds.gid,
    stdin: opts.content,
    env,
  });

  if (r.exitCode !== 0) {
    throw new Error(`toolWrite failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  }

  // Parse result metadata from subprocess stdout. The child always emits
  // exactly one JSON line on success, so a parse failure means the contract
  // is broken — fail hard rather than reporting a degraded bytesWritten.
  let result: { bytesWritten: number; dirCreated: boolean };
  try {
    result = JSON.parse(r.stdout) as { bytesWritten: number; dirCreated: boolean };
  } catch (err) {
    throw new Error(
      `toolWrite failed: could not parse write result JSON: ${
        (err as Error).message
      } (stdout: ${JSON.stringify(r.stdout.slice(0, 200))})`,
    );
  }
  return {
    path: abs,
    bytesWritten: result.bytesWritten,
    dirCreated: result.dirCreated || undefined,
  };
}

/**
 * XDG base directories scoped to the agent workspace so tools like `uv` get writable
 * config/cache/data paths without touching daemon-owned trees.
 */
function xdgEnvForWorkspace(workspaceRoot: string): NodeJS.ProcessEnv {
  return {
    HOME: workspaceRoot,
    BASH_ENV: join(workspaceRoot, ".bashrc"),
    XDG_CONFIG_HOME: join(workspaceRoot, ".config"),
    XDG_DATA_HOME: join(workspaceRoot, ".local", "share"),
    XDG_CACHE_HOME: join(workspaceRoot, ".cache"),
    XDG_STATE_HOME: join(workspaceRoot, ".local", "state"),
  };
}

/**
 * DAC write permission for a stat result, from the perspective of `uid`/`gid`.
 * Supplementary groups are not considered — agent credentials carry only uid/gid.
 */
function dacWritableBy(st: Stats, uid: number, gid: number): boolean {
  const bits =
    st.uid === uid ? (st.mode >> 6) & 0o7 : st.gid === gid ? (st.mode >> 3) & 0o7 : st.mode & 0o7;
  return (bits & 0o2) !== 0;
}

/**
 * True when the `BASH_ENV` startup-file target is writable (or creatable) by the agent
 * identity. Judged from ownership and permission bits (DAC), not the calling process's
 * access — the daemon typically runs as root, whose own access checks always succeed.
 */
export function bashEnvIsAgentWritable(target: string, creds: AgentCredentials): boolean {
  // BASH_ENV points into the agent-writable workspace by design; a writable or
  // agent-creatable target gets sourced by every later non-interactive bash spawn.
  // Detection is visibility-only — an agent able to write this file gains nothing new.
  let st: Stats;
  try {
    st = statSync(target);
  } catch {
    // Target does not exist — creatable iff the parent directory is agent-writable.
    try {
      return dacWritableBy(statSync(dirname(target)), creds.uid, creds.gid);
    } catch {
      return false;
    }
  }
  // A non-regular target is never sourced by bash, so it poses no startup-file risk.
  return st.isFile() && dacWritableBy(st, creds.uid, creds.gid);
}

/**
 * Log an error when the `BASH_ENV` target is writable by the agent identity, so planted
 * startup-file activity is visible in daemon logs instead of silent.
 */
export function logBashEnvWritable(bashEnvPath: string, creds: AgentCredentials): void {
  if (bashEnvIsAgentWritable(bashEnvPath, creds)) {
    log.error("BASH_ENV target is agent-writable", { bashEnvPath });
  }
}

/**
 * Execute argv[0] with remaining args; working directory is the real workspace root.
 */
export async function toolExec(
  workspaceRoot: string,
  argv: string[],
  creds: AgentCredentials,
  cwdOverride?: string,
): Promise<RunAsUserResult> {
  if (argv.length === 0) {
    throw new Error("toolExec requires a non-empty argv");
  }
  const home = cachedRealpathSync(workspaceRoot);
  const cwd = cwdOverride ? realpathSync(cwdOverride) : home;
  const file = argv[0]!;
  const args = argv.slice(1);
  const env = xdgEnvForWorkspace(home);
  logBashEnvWritable(env.BASH_ENV!, creds);
  return runAsUser({
    file,
    args,
    cwd,
    uid: creds.uid,
    gid: creds.gid,
    env,
  });
}

// ---------------------------------------------------------------------------
// Extended read helpers
// ---------------------------------------------------------------------------

/** Max file size (bytes) for which we count lines in stat mode. */
const STAT_LINE_COUNT_LIMIT = 10 * 1024 * 1024; // 10 MB

/** Per-file content cap (bytes) for multi-file reads. */
const PER_FILE_MAX_BYTES = 50 * 1024; // 50 KB

/** Per-file line cap for multi-file reads. */
const PER_FILE_MAX_LINES = 2000;

/** Format byte count as human-readable string. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Convert octal mode to rwx permission string (e.g. "rw-r--r--"). */
function formatPermissions(mode: number): string {
  const perms = mode & 0o777;
  const chars = "rwx";
  let result = "";
  for (let i = 8; i >= 0; i--) {
    result += perms & (1 << i) ? chars[2 - (i % 3)] : "-";
  }
  return result;
}

/**
 * Subprocess script that outputs JSON stat info for the path in SHOGGOTH_TOOL_STAT_PATH.
 * Runs as the agent UID/GID so kernel DAC applies.
 */
// nodeStatScript removed — scripts are now executed via tsxScriptArgs()

/**
 * Stat a single workspace-relative path as the agent UID/GID.
 * Returns raw stat JSON from the subprocess.
 */
async function toolStatRaw(
  workspaceRoot: string,
  absPath: string,
  creds: AgentCredentials,
): Promise<Record<string, unknown>> {
  const cwd = cachedRealpathSync(workspaceRoot);
  const r = await runAsUser({
    file: process.execPath,
    args: tsxScriptArgs("stat.ts"),
    cwd,
    uid: creds.uid,
    gid: creds.gid,
    env: {
      SHOGGOTH_TOOL_STAT_PATH: absPath,
      SHOGGOTH_TOOL_STAT_LINE_LIMIT: String(STAT_LINE_COUNT_LIMIT),
    },
  });
  if (r.exitCode !== 0) {
    return { error: r.stderr.trim() || `exit ${r.exitCode}` };
  }
  try {
    return JSON.parse(r.stdout) as Record<string, unknown>;
  } catch {
    return { error: `unexpected stat output: ${r.stdout.slice(0, 200)}` };
  }
}

/** Build a FileStat from raw subprocess output. */
function buildFileStat(relPath: string, raw: Record<string, unknown>): FileStat {
  if (raw.error) {
    return {
      path: relPath,
      size: 0,
      sizeHuman: "0 B",
      mtime: "",
      type: "other",
      permissions: "---------",
      error: String(raw.error),
    };
  }
  const size = raw.size as number;
  const result: FileStat = {
    path: relPath,
    size,
    sizeHuman: formatSize(size),
    mtime: raw.mtime as string,
    type: raw.type as FileStat["type"],
    permissions: formatPermissions(raw.mode as number),
  };
  if (raw.lines !== undefined) result.lines = raw.lines as number;
  if (raw.isSymlink) {
    result.symlink = true;
    result.target = raw.target as string;
  }
  return result;
}

/**
 * Resolve an array of paths/globs to concrete workspace-relative paths.
 * Globs are expanded against the real workspace root; glob matches are already
 * workspace-relative and contained, so they skip the per-match
 * resolvePathForRead round-trip — the read/stat step re-validates anything it
 * opens. Pattern processing stops as soon as `maxFiles` results are collected.
 * Returns paths relative to workspace root.
 */
function resolvePathList(
  workspaceRoot: string,
  patterns: string[],
  maxFiles: number,
): { relativePaths: string[]; truncated: boolean } {
  const rootReal = cachedRealpathSync(workspaceRoot);
  const seen = new Set<string>();
  const results: string[] = [];

  for (const pattern of patterns) {
    // Cap reached — stop expanding further patterns entirely.
    if (results.length >= maxFiles) break;
    // Check if the pattern contains glob characters
    const isGlob = /[*?{}[\]]/.test(pattern);
    if (isGlob) {
      const matches = globSync(pattern, { cwd: rootReal });
      const sorted = (matches as string[]).sort();
      for (const match of sorted) {
        // Stop mid-pattern once the cap is met — no further dedup/push work.
        if (results.length >= maxFiles) break;
        // Glob matches are workspace-relative by construction (globSync runs
        // against rootReal), so containment is already guaranteed without a
        // per-match resolvePathForRead round-trip.
        if (!seen.has(match)) {
          seen.add(match);
          results.push(match);
        }
      }
    } else {
      if (results.length >= maxFiles) break;
      try {
        const abs = resolvePathForRead(workspaceRoot, pattern);
        if (!seen.has(abs)) {
          seen.add(abs);
          results.push(relative(rootReal, abs));
        }
      } catch {
        // For explicit paths, we still add them so the error surfaces per-file
        if (!seen.has(pattern)) {
          seen.add(pattern);
          results.push(pattern);
        }
      }
    }
  }

  const truncated = results.length >= maxFiles;
  return { relativePaths: results.slice(0, maxFiles), truncated };
}

/**
 * Apply line-range slicing to file content.
 * Supports either fromLine/toLine or offset/limit semantics.
 */
function sliceLines(
  content: string,
  opts: Pick<ReadExtendedOptions, "fromLine" | "toLine" | "offset" | "limit">,
): string {
  const lines = content.split("\n");

  if (opts.fromLine !== undefined || opts.toLine !== undefined) {
    const from = opts.fromLine ?? 1;
    const to = opts.toLine ?? lines.length;
    // fromLine and toLine are 1-indexed inclusive
    return lines.slice(from - 1, to).join("\n");
  }

  if (opts.offset !== undefined || opts.limit !== undefined) {
    const off = opts.offset ?? 1;
    const lim = opts.limit ?? lines.length;
    return lines.slice(off - 1, off - 1 + lim).join("\n");
  }

  return content;
}

/**
 * Truncate content to per-file limits (line count and byte size).
 * Returns { content, truncated }.
 */
function truncateContent(content: string): {
  content: string;
  truncated: boolean;
} {
  const lines = content.split("\n");
  let truncated = false;

  if (lines.length > PER_FILE_MAX_LINES) {
    truncated = true;
    content = lines.slice(0, PER_FILE_MAX_LINES).join("\n");
  }

  if (Buffer.byteLength(content, "utf8") > PER_FILE_MAX_BYTES) {
    truncated = true;
    // Trim to byte limit, then back up to a valid UTF-8 character boundary so we
    // never split a multi-byte character (continuation bytes are 0x80–0xBF).
    const buf = Buffer.from(content, "utf8");
    let cut = PER_FILE_MAX_BYTES;
    while (cut > 0 && (buf[cut - 1] & 0xc0) === 0x80) {
      cut--;
    }
    content = buf.subarray(0, cut).toString("utf8");
  }

  return { content, truncated };
}

/** Detect binary content by checking for NUL bytes in the first 8KB. */
function isBinaryContent(content: string): boolean {
  const sample = content.slice(0, 8192);
  return sample.includes("\0");
}

/**
 * Validate ReadExtendedOptions, throwing on invalid combinations.
 */
function validateReadOptions(opts: ReadExtendedOptions): void {
  // path vs paths mutual exclusivity
  if (opts.path && opts.paths?.length) {
    throw new Error("Cannot specify both `path` and `paths` — use one or the other.");
  }
  if (!opts.path && (!opts.paths || opts.paths.length === 0)) {
    throw new Error("Either `path` or `paths` must be provided.");
  }

  // fromLine/toLine vs offset/limit mutual exclusivity
  const hasFromTo = opts.fromLine !== undefined || opts.toLine !== undefined;
  const hasOffsetLimit = opts.offset !== undefined || opts.limit !== undefined;
  if (hasFromTo && hasOffsetLimit) {
    throw new Error(
      "Cannot combine `fromLine`/`toLine` with `offset`/`limit` — use one pair or the other.",
    );
  }

  // fromLine > toLine validation
  if (opts.fromLine !== undefined && opts.toLine !== undefined && opts.fromLine > opts.toLine) {
    throw new Error(`\`fromLine\` (${opts.fromLine}) must be <= \`toLine\` (${opts.toLine}).`);
  }

  // Negative values
  if (opts.fromLine !== undefined && opts.fromLine < 1) {
    throw new Error("`fromLine` must be >= 1.");
  }
  if (opts.toLine !== undefined && opts.toLine < 1) {
    throw new Error("`toLine` must be >= 1.");
  }

  // offset/limit bounds — offset is 1-indexed (offset 0 would silently behave
  // like 1 in sliceLines) and limit must not be negative (limit 0 yields empty
  // content, which is legal but only when explicitly requested).
  if (opts.offset !== undefined && opts.offset < 1) {
    throw new Error("`offset` must be >= 1.");
  }
  if (opts.limit !== undefined && opts.limit < 0) {
    throw new Error("`limit` must be >= 0.");
  }

  // maxFiles bounds — 0 or negative would make resolvePathList's cap check
  // (`results.length >= maxFiles`) unreachable, effectively disabling the cap.
  if (opts.maxFiles !== undefined && opts.maxFiles < 1) {
    throw new Error("`maxFiles` must be >= 1.");
  }
}

/**
 * Extended read tool supporting line ranges, glob/multi-path input, and stat-only mode.
 *
 * All new parameters are optional — when called with just `path`, behavior is identical
 * to the original `toolRead`.
 */
export async function toolReadExtended(
  workspaceRoot: string,
  opts: ReadExtendedOptions,
  creds: AgentCredentials,
): Promise<ReadExtendedResult> {
  validateReadOptions(opts);

  const maxFiles = opts.maxFiles ?? 20;
  const isStat = opts.stat === true;
  const lineOpts = {
    fromLine: opts.fromLine,
    toLine: opts.toLine,
    offset: opts.offset,
    limit: opts.limit,
  };
  const hasLineRange =
    opts.fromLine !== undefined ||
    opts.toLine !== undefined ||
    opts.offset !== undefined ||
    opts.limit !== undefined;

  // --- Single-path mode ---
  if (opts.path) {
    if (isStat) {
      // Validate security (resolvePathForRead ensures target is inside workspace)
      resolvePathForRead(workspaceRoot, opts.path);
      // Use the logical (pre-realpath) path so lstatSync can detect symlinks
      const rootReal = cachedRealpathSync(workspaceRoot);
      const logicalAbs = join(rootReal, opts.path);
      const raw = await toolStatRaw(workspaceRoot, logicalAbs, creds);
      return { kind: "stat-single", stat: buildFileStat(opts.path, raw) };
    }

    let content = await toolRead(workspaceRoot, opts.path, creds);
    if (hasLineRange) {
      content = sliceLines(content, lineOpts);
    }
    return { kind: "single", content };
  }

  // --- Multi-path / glob mode ---
  const patterns = opts.paths!;
  const { relativePaths, truncated } = resolvePathList(workspaceRoot, patterns, maxFiles);

  if (isStat) {
    const rawByPath = await toolStatBatch(workspaceRoot, relativePaths, creds);
    const stats = relativePaths.map((relPath) =>
      buildFileStat(relPath, rawByPath.get(relPath) ?? { error: "missing stat result" }),
    );
    return { kind: "stat-multi", stats };
  }

  // Multi-file content read
  const files: Record<string, string> = {};
  const notices: string[] = [];
  let totalBytes = 0;

  const contents = await toolReadBatch(workspaceRoot, relativePaths, creds);

  for (const relPath of relativePaths) {
    const batched = contents.get(relPath)!;
    if (!batched.ok) {
      files[relPath] = `[error: ${batched.error}]`;
      notices.push(`${relPath}: ${batched.error}`);
      continue;
    }
    let content = batched.content;

    // Skip binary files
    if (isBinaryContent(content)) {
      files[relPath] = "[binary file, skipped]";
      notices.push(`${relPath}: binary file, skipped`);
      continue;
    }

    // Apply line range if specified
    if (hasLineRange) {
      content = sliceLines(content, lineOpts);
    }

    // Truncate per-file
    const { content: trimmed, truncated: fileTruncated } = truncateContent(content);
    content = trimmed;
    if (fileTruncated) {
      notices.push(
        `${relPath}: truncated to ${PER_FILE_MAX_LINES} lines / ${formatSize(PER_FILE_MAX_BYTES)}`,
      );
    }

    // Check total response budget
    const contentBytes = Buffer.byteLength(content, "utf8");
    if (totalBytes + contentBytes > PER_FILE_MAX_BYTES) {
      notices.push(
        `${relPath}: omitted (total response size would exceed ${formatSize(PER_FILE_MAX_BYTES)})`,
      );
      // Mark remaining files as omitted
      const idx = relativePaths.indexOf(relPath);
      for (let i = idx + 1; i < relativePaths.length; i++) {
        notices.push(`${relativePaths[i]}: omitted (total response size budget exhausted)`);
      }
      break;
    }

    totalBytes += contentBytes;
    files[relPath] = content;
  }

  if (truncated) {
    notices.push(`Results capped at ${maxFiles} files.`);
  }

  if (relativePaths.length === 0) {
    notices.push("No files matched the provided patterns.");
  }

  return {
    kind: "multi",
    files,
    notices: notices.length > 0 ? notices : undefined,
  };
}

// ---------------------------------------------------------------------------
// Extended exec types
// ---------------------------------------------------------------------------

/** Which end of the output to keep when truncation is needed. */
export type TruncationMode = "head" | "tail" | "both";

/** Options for the extended exec tool. All fields except `command` are optional. */
export interface ExecExtendedOptions {
  /** The command to execute (passed to the shell). */
  command: string;
  /** Maximum execution time in seconds. Process is killed (SIGTERM → SIGKILL) if exceeded. */
  timeout?: number;
  /** String to write to the process's stdin, then close it. */
  stdin?: string;
  /** Working directory. Absolute or relative to the workspace root. */
  workdir?: string;
  /** Key-value pairs merged into the process's environment. */
  env?: Record<string, string>;
  /** When true, return stdout and stderr as separate fields. Default false. */
  splitStreams?: boolean;
  /** Maximum characters to return per stream (or combined). Overrides system default. */
  maxOutput?: number;
  /** Which end to keep when output exceeds the limit. Default "tail". */
  truncation?: TruncationMode;
  /** When true, start the process in the background immediately. */
  background?: boolean;
  /**
   * Wait up to this many milliseconds for the process to complete.
   * If it finishes in time, return the result normally.
   * If still running, background it and return a handle.
   * Mutually exclusive with `background: true` (background wins).
   */
  yieldMs?: number;
  /**
   * File path to write stdout to (workspace-relative). Bypasses inline truncation; subject to MAX_FILE_OUTPUT_BYTES safety cap.
   * With `background`/`yieldMs`, output streams directly to the file as it is produced (safety cap does not apply).
   */
  stdoutFile?: string;
  /**
   * File path to write stderr to (workspace-relative). Bypasses inline truncation; subject to MAX_FILE_OUTPUT_BYTES safety cap.
   * With `background`/`yieldMs`, output streams directly to the file as it is produced (safety cap does not apply).
   */
  stderrFile?: string;
  /**
   * File path to write combined stdout+stderr to (workspace-relative). Mutually exclusive with stdoutFile/stderrFile.
   * Bypasses inline truncation; subject to MAX_FILE_OUTPUT_BYTES safety cap.
   * With `background`/`yieldMs`, output streams directly to the file as it is produced (safety cap does not apply).
   * In streaming (background/yieldMs) mode the file is written via `2>&1`, so
   * stderr is merged into the file and split streams are unrecoverable — use
   * `stdoutFile`/`stderrFile` when stdout and stderr must stay separate.
   */
  outputFile?: string;
}

/** Result when the process ran to completion (foreground). */
export interface ExecForegroundResult {
  kind: "foreground";
  /** Combined output (when splitStreams is false). */
  output?: string;
  /** Separate stdout (when splitStreams is true). */
  stdout?: string;
  /** Separate stderr (when splitStreams is true). */
  stderr?: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** True when the process was killed due to timeout. */
  timedOut?: boolean;
  /** True when the combined output was truncated. */
  truncated?: boolean;
  /** True when stdout was truncated (splitStreams mode). */
  stdoutTruncated?: boolean;
  /** True when stderr was truncated (splitStreams mode). */
  stderrTruncated?: boolean;
  /** Path where stdout was written (when stdoutFile was specified). */
  stdoutFile?: string;
  /** Path where stderr was written (when stderrFile was specified). */
  stderrFile?: string;
  /** Path where combined output was written (when outputFile was specified). */
  outputFile?: string;
  /** True when file output was truncated to fit within MAX_FILE_OUTPUT_BYTES. */
  fileOutputTruncated?: boolean;
}

/** Result when the process was sent to the background. */
export interface ExecBackgroundResult {
  kind: "background";
  sessionId: string;
  pid: number;
  status: "running";
  /** True when the process was backgrounded via yieldMs expiry. */
  yielded?: boolean;
  /** Partial output captured before the process was backgrounded. */
  partialOutput?: string;
  /** Path where stdout is streaming (when stdoutFile was specified). */
  stdoutFile?: string;
  /** Path where stderr is streaming (when stderrFile was specified). */
  stderrFile?: string;
  /** Path where combined output is streaming (when outputFile was specified). */
  outputFile?: string;
}

export type ExecExtendedResult = ExecForegroundResult | ExecBackgroundResult;

// ---------------------------------------------------------------------------
// Extended exec — output truncation helpers
// ---------------------------------------------------------------------------

/** System-enforced upper bound on maxOutput to prevent memory issues. */
export const MAX_OUTPUT_SYSTEM_CAP = 1_024_000; // ~1 MB

/** Default max output characters when no maxOutput is specified. */
export const MAX_OUTPUT_DEFAULT = 200_000; // 200 KB

/**
 * Safety cap for file output mode (stdoutFile/stderrFile/outputFile).
 * File output bypasses inline truncation by design (meant for large data),
 * but this cap prevents runaway processes from filling the disk.
 * Set generously at 50 MB to avoid limiting normal use cases.
 * @see MAX_OUTPUT_SYSTEM_CAP for inline output limits.
 */
const MAX_FILE_OUTPUT_BYTES = 50 * 1024 * 1024; // 50 MB

/**
 * Truncate a string according to the specified mode.
 * Returns { text, truncated }.
 */
export function truncateOutput(
  raw: string,
  maxChars: number,
  mode: TruncationMode,
): { text: string; truncated: boolean } {
  if (raw.length <= maxChars) {
    return { text: raw, truncated: false };
  }

  switch (mode) {
    case "head":
      return {
        text: raw.slice(0, maxChars) + `\n[... truncated ${raw.length - maxChars} characters ...]`,
        truncated: true,
      };
    case "tail":
      return {
        text: `[... truncated ${raw.length - maxChars} characters ...]\n` + raw.slice(-maxChars),
        truncated: true,
      };
    case "both": {
      const half = Math.floor(maxChars / 2);
      const gap = raw.length - maxChars;
      return {
        text: raw.slice(0, half) + `\n[... truncated ${gap} characters ...]\n` + raw.slice(-half),
        truncated: true,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Process Manager integration (optional)
// ---------------------------------------------------------------------------

/** Module-level ProcessManager instance. When set, background processes are
 *  managed through procman. */
let _processManager: ProcessManager | undefined;

/** Set the ProcessManager instance for background process tracking. */
export function setProcessManager(pm: ProcessManager | undefined): void {
  _processManager = pm;
}

/** Get the current ProcessManager instance (if any). */
export function getProcessManager(): ProcessManager | undefined {
  return _processManager;
}

// ---------------------------------------------------------------------------
// Extended exec — session registry for background processes
// ---------------------------------------------------------------------------

/** Monotonic creation sequence for exec session specs (recency ordering). */
let _procmanIdSeq = 0;

/**
 * Generate a unique procman-compatible spec ID for exec sessions.
 * The embedded sequence number is monotonic, so lexicographic comparison of
 * IDs orders sessions by creation time (used for PID-reuse recency tiebreaks).
 */
function nextProcmanId(): string {
  return `exec-${String(++_procmanIdSeq).padStart(10, "0")}-${randomUUID()}`;
}

/**
 * Get a procman-managed process by session ID.
 * Returns undefined when no ProcessManager is set or the ID is not found.
 */
export function getManagedExecSession(sessionId: string): ManagedProcess | undefined {
  return _processManager?.get(sessionId);
}

/** Max time removeExecSession waits for the underlying process stop. */
export const EXEC_SESSION_STOP_TIMEOUT_MS = 5000;

/**
 * Remove a session from the registry, stopping its process.
 * When a ProcessManager is set and the session exists, awaits the stop with a
 * short timeout and propagates the real outcome: true when the process was
 * stopped and deregistered, false when there is no ProcessManager, the session
 * is unknown, the stop rejects, or the stop does not settle in time.
 */
export async function removeExecSession(sessionId: string): Promise<boolean> {
  const pm = _processManager;
  if (!pm) return false;

  if (!pm.get(sessionId)) return false;

  try {
    await Promise.race([
      pm.stop(sessionId),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`stop timed out after ${EXEC_SESSION_STOP_TIMEOUT_MS}ms`)),
          EXEC_SESSION_STOP_TIMEOUT_MS,
        );
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
    return true;
  } catch (err) {
    log.warn("exec session stop failed", { sessionId, error: String(err) });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Extended exec — validation
// ---------------------------------------------------------------------------

/**
 * Single-quote a path for safe interpolation into a bash command line.
 */
function shellQuotePath(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}
interface FileRedirects {
  prefix: string;
}
/**
 * Build a shell redirection prefix for streaming file output in
 * background/yieldMs modes. Paths are resolved (and validated against the
 * workspace root) up front so an escaping path fails before the process is
 * spawned; output streams directly to the file, so the MAX_FILE_OUTPUT_BYTES
 * cap does not apply. `exec` applies the redirections to the whole command
 * line (compound commands included). `outputFile` merges stderr via `2>&1`
 * (split streams unrecoverable); `stdoutFile`/`stderrFile` keep streams split.
 */
function buildFileRedirects(
  workspaceRoot: string,
  opts: Pick<ExecExtendedOptions, "outputFile" | "stdoutFile" | "stderrFile">,
): FileRedirects {
  if (opts.outputFile) {
    const abs = resolvePathForWrite(workspaceRoot, opts.outputFile);
    return { prefix: `exec > ${shellQuotePath(abs)} 2>&1; ` };
  }
  const parts: string[] = [];
  if (opts.stdoutFile) {
    parts.push(`> ${shellQuotePath(resolvePathForWrite(workspaceRoot, opts.stdoutFile))}`);
  }
  if (opts.stderrFile) {
    parts.push(`2> ${shellQuotePath(resolvePathForWrite(workspaceRoot, opts.stderrFile))}`);
  }
  return { prefix: parts.length > 0 ? `exec ${parts.join(" ")}; ` : "" };
}

function validateExecOptions(opts: ExecExtendedOptions): void {
  if (!opts.command || opts.command.trim().length === 0) {
    throw new Error("`command` is required and must be non-empty.");
  }
  if (opts.timeout !== undefined && (typeof opts.timeout !== "number" || opts.timeout <= 0)) {
    throw new Error("`timeout` must be a positive number (seconds).");
  }
  if (opts.maxOutput !== undefined && (typeof opts.maxOutput !== "number" || opts.maxOutput <= 0)) {
    throw new Error("`maxOutput` must be a positive number.");
  }
  if (opts.truncation !== undefined && !["head", "tail", "both"].includes(opts.truncation)) {
    throw new Error('`truncation` must be "head", "tail", or "both".');
  }
  if (opts.yieldMs !== undefined && (typeof opts.yieldMs !== "number" || opts.yieldMs < 0)) {
    throw new Error("`yieldMs` must be a non-negative number.");
  }
  // File output validation
  if (opts.outputFile && (opts.stdoutFile || opts.stderrFile)) {
    throw new Error("`outputFile` cannot be used together with `stdoutFile` or `stderrFile`.");
  }
}

// ---------------------------------------------------------------------------
// Extended exec — main function
// ---------------------------------------------------------------------------

/**
 * Extended exec tool supporting timeout, stdin, workdir, env overrides,
 * split streams, output truncation, background execution, and yield-based
 * backgrounding.
 *
 * All new parameters are optional — when called with just `command`, behavior
 * is equivalent to the original `toolExec`.
 */
export async function toolExecExtended(
  workspaceRoot: string,
  opts: ExecExtendedOptions,
  creds: AgentCredentials,
): Promise<ExecExtendedResult> {
  validateExecOptions(opts);

  const rootCwd = cachedRealpathSync(workspaceRoot);

  // Resolve working directory
  let cwd = rootCwd;
  if (opts.workdir) {
    const resolved = resolve(rootCwd, opts.workdir);
    if (!existsSync(resolved)) {
      throw new Error(`workdir does not exist: ${opts.workdir}`);
    }
    cwd = realpathSync(resolved);
    // Validate the resolved workdir stays within the workspace root
    const rel = relative(rootCwd, cwd);
    if (rel === ".." || rel.startsWith(`..${sep}`)) {
      throw new PathEscapeError(`workdir escapes workspace: ${opts.workdir}`);
    }
  }

  // Merge env: workspace XDG defaults + user overrides. The writable check below
  // sees the effective BASH_ENV value, including per-call env overrides, so
  // repointing the startup file stays visible in the daemon log.
  const env: NodeJS.ProcessEnv = {
    ...xdgEnvForWorkspace(rootCwd),
    ...(opts.env as NodeJS.ProcessEnv | undefined),
  };
  logBashEnvWritable(env.BASH_ENV!, creds);

  // Resolve output limits
  const maxOutput = Math.min(opts.maxOutput ?? MAX_OUTPUT_DEFAULT, MAX_OUTPUT_SYSTEM_CAP);
  const truncationMode: TruncationMode = opts.truncation ?? "tail";
  const splitStreams = opts.splitStreams ?? false;

  // Build spawn options
  const spawnOpts = {
    file: "/bin/bash",
    args: ["-c", opts.command],
    cwd,
    uid: creds.uid,
    gid: creds.gid,
    stdin: opts.stdin,
    env,
    timeout: opts.timeout,
  };

  // --- Background mode (immediate) ---
  // background: true wins over yieldMs; yieldMs of 0 is also immediate background.
  if (opts.background || (opts.yieldMs !== undefined && opts.yieldMs === 0)) {
    // When a ProcessManager is available, start via procman
    if (_processManager) {
      const specId = nextProcmanId();
      const redirects: FileRedirects | undefined =
        opts.outputFile || opts.stdoutFile || opts.stderrFile
          ? buildFileRedirects(workspaceRoot, opts)
          : undefined;
      const spec: ProcessSpec = {
        id: specId,
        owner: { kind: "agent-tool", scopeId: "exec" },
        command: "/bin/bash",
        args: ["-c", redirects ? `${redirects.prefix}${opts.command}` : opts.command],
        cwd,
        uid: creds.uid,
        gid: creds.gid,
        env: env as Record<string, string>,
        restart: { mode: "never" },
        stdio: { capture: "pipe", stdin: false },
        limits: opts.timeout ? { maxRuntimeSeconds: opts.timeout } : undefined,
      };
      const mp = await _processManager.start(spec);
      return {
        kind: "background",
        sessionId: specId,
        pid: mp.pid!,
        status: "running",
        stdoutFile: opts.stdoutFile,
        stderrFile: opts.stderrFile,
        outputFile: opts.outputFile,
      };
    }

    throw new Error("ProcessManager not available — background exec requires process manager");
  }

  // --- Yield-based backgrounding ---
  if (opts.yieldMs !== undefined && opts.yieldMs > 0) {
    // When a ProcessManager is available, start via procman
    if (_processManager) {
      const specId = nextProcmanId();
      const redirects: FileRedirects | undefined =
        opts.outputFile || opts.stdoutFile || opts.stderrFile
          ? buildFileRedirects(workspaceRoot, opts)
          : undefined;
      const spec: ProcessSpec = {
        id: specId,
        owner: { kind: "agent-tool", scopeId: "exec" },
        command: "/bin/bash",
        args: ["-c", redirects ? `${redirects.prefix}${opts.command}` : opts.command],
        cwd,
        uid: creds.uid,
        gid: creds.gid,
        env: env as Record<string, string>,
        restart: { mode: "never" },
        stdio: { capture: "pipe", stdin: false },
        limits: opts.timeout ? { maxRuntimeSeconds: opts.timeout } : undefined,
      };
      const mp = await _processManager.start(spec);

      // Wait up to yieldMs for the process to finish
      const finished = await Promise.race([
        new Promise<true>((resolve) => {
          mp.on("state-change", (state: string) => {
            if (isTerminal(state)) resolve(true);
          });
          // Already dead?
          if (isTerminal(mp.state)) resolve(true);
        }),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), opts.yieldMs)),
      ]);

      if (finished) {
        // Clean up from procman since we're returning a foreground result
        _processManager.stop(specId).catch(() => {});
        if (redirects) {
          // Output streamed directly to file(s) via shell redirection;
          // only non-redirected streams come back inline (mirrors
          // foreground file-output semantics).
          const fgResult: ExecForegroundResult = {
            kind: "foreground",
            exitCode: mp.lastExitCode,
            signal: mp.lastSignal,
          };
          if (opts.outputFile) {
            fgResult.outputFile = opts.outputFile;
          } else {
            if (opts.stdoutFile) {
              fgResult.stdoutFile = opts.stdoutFile;
            } else {
              const t = truncateOutput(mp.readOutput("stdout"), maxOutput, truncationMode);
              fgResult.stdout = t.text;
              fgResult.stdoutTruncated = t.truncated || undefined;
            }
            if (opts.stderrFile) {
              fgResult.stderrFile = opts.stderrFile;
            } else {
              const t = truncateOutput(mp.readOutput("stderr"), maxOutput, truncationMode);
              fgResult.stderr = t.text;
              fgResult.stderrTruncated = t.truncated || undefined;
            }
          }
          return fgResult;
        }
        // Process completed within the yield window — build foreground result
        const stdout = mp.readOutput("stdout");
        const stderr = mp.readOutput("stderr");
        return buildForegroundResultFromParts(
          stdout,
          stderr,
          mp.lastExitCode,
          mp.lastSignal,
          false,
          splitStreams,
          maxOutput,
          truncationMode,
        );
      }

      // Still running — keep in procman, return background handle
      const partialStdout = mp.readOutput("stdout");
      const partialStderr = mp.readOutput("stderr");
      const partialOutput = (partialStdout + partialStderr).slice(0, maxOutput) || undefined;

      return {
        kind: "background",
        sessionId: specId,
        pid: mp.pid!,
        status: "running",
        yielded: true,
        partialOutput,
        stdoutFile: opts.stdoutFile,
        stderrFile: opts.stderrFile,
        outputFile: opts.outputFile,
      };
    }

    throw new Error("ProcessManager not available — yield exec requires process manager");
  }

  // --- Foreground (default) ---
  const result = await runAsUser(spawnOpts);

  // Handle file output if specified
  const hasFileOutput = opts.outputFile || opts.stdoutFile || opts.stderrFile;
  if (hasFileOutput) {
    const fgResult: ExecForegroundResult = {
      kind: "foreground",
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut || undefined,
    };

    if (opts.outputFile) {
      const absPath = resolvePathForWrite(workspaceRoot, opts.outputFile);
      const combined = result.stdout + result.stderr;
      if (Buffer.byteLength(combined, "utf8") > MAX_FILE_OUTPUT_BYTES) {
        // Truncate to MAX_FILE_OUTPUT_BYTES by slicing bytes
        const buf = Buffer.from(combined, "utf8");
        await writeFile(absPath, buf.subarray(0, MAX_FILE_OUTPUT_BYTES));
        fgResult.fileOutputTruncated = true;
      } else {
        await writeFile(absPath, combined);
      }
      fgResult.outputFile = opts.outputFile;
    } else {
      if (opts.stdoutFile) {
        const absPath = resolvePathForWrite(workspaceRoot, opts.stdoutFile);
        if (Buffer.byteLength(result.stdout, "utf8") > MAX_FILE_OUTPUT_BYTES) {
          const buf = Buffer.from(result.stdout, "utf8");
          await writeFile(absPath, buf.subarray(0, MAX_FILE_OUTPUT_BYTES));
          fgResult.fileOutputTruncated = true;
        } else {
          await writeFile(absPath, result.stdout);
        }
        fgResult.stdoutFile = opts.stdoutFile;
      } else {
        // stdout not redirected — return inline with truncation
        const t = truncateOutput(result.stdout, maxOutput, truncationMode);
        fgResult.stdout = t.text;
        fgResult.stdoutTruncated = t.truncated || undefined;
      }
      if (opts.stderrFile) {
        const absPath = resolvePathForWrite(workspaceRoot, opts.stderrFile);
        if (Buffer.byteLength(result.stderr, "utf8") > MAX_FILE_OUTPUT_BYTES) {
          const buf = Buffer.from(result.stderr, "utf8");
          await writeFile(absPath, buf.subarray(0, MAX_FILE_OUTPUT_BYTES));
          fgResult.fileOutputTruncated = true;
        } else {
          await writeFile(absPath, result.stderr);
        }
        fgResult.stderrFile = opts.stderrFile;
      } else {
        // stderr not redirected — return inline with truncation
        const t = truncateOutput(result.stderr, maxOutput, truncationMode);
        fgResult.stderr = t.text;
        fgResult.stderrTruncated = t.truncated || undefined;
      }
    }

    return fgResult;
  }

  return buildForegroundResultFromRaw(result, splitStreams, maxOutput, truncationMode);
}

/**
 * Build a foreground result from a RunAsUserResult.
 */
function buildForegroundResultFromRaw(
  r: RunAsUserResult,
  splitStreams: boolean,
  maxOutput: number,
  truncationMode: TruncationMode,
): ExecForegroundResult {
  return buildForegroundResultFromParts(
    r.stdout,
    r.stderr,
    r.exitCode,
    r.signal,
    r.timedOut ?? false,
    splitStreams,
    maxOutput,
    truncationMode,
  );
}

/**
 * Core builder for foreground results — handles split streams and truncation.
 */
function buildForegroundResultFromParts(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  timedOut: boolean,
  splitStreams: boolean,
  maxOutput: number,
  truncationMode: TruncationMode,
): ExecForegroundResult {
  if (splitStreams) {
    const outT = truncateOutput(stdout, maxOutput, truncationMode);
    const errT = truncateOutput(stderr, maxOutput, truncationMode);
    return {
      kind: "foreground",
      stdout: outT.text,
      stderr: errT.text,
      exitCode,
      signal,
      timedOut: timedOut || undefined,
      stdoutTruncated: outT.truncated || undefined,
      stderrTruncated: errT.truncated || undefined,
    };
  }

  // Combined output
  const combined = stdout + stderr;
  const t = truncateOutput(combined, maxOutput, truncationMode);
  return {
    kind: "foreground",
    output: t.text,
    exitCode,
    signal,
    timedOut: timedOut || undefined,
    truncated: t.truncated || undefined,
  };
}
