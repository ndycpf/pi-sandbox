import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  read,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  type BigIntStats,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  detectSupportedImageMimeTypeFromFile,
  type EditOperations,
  type ExtensionAPI,
  type ExtensionContext,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";

import type { AccessCall } from "./access-review.ts";

import { realTarget } from "./policy.ts";

export type FileCall = Extract<AccessCall, { tool: "read" | "write" | "edit" }>;

/**
 * Decides one file access. Resolves when it is allowed; throws with the
 * reason the agent sees when it is not. `call.path` is the file that will be
 * used, symlinks resolved; `call.requested` is the path as Pi resolved it.
 */
export type Authorize = (ctx: ExtensionContext, call: FileCall) => Promise<void>;

class Refused extends Error {}

const changed = (path: string) =>
  new Refused(
    `Sandbox: refused "${path}": it changed while it was being opened (a symbolic link ` +
      `was replaced), so the file that would be used cannot be checked.`,
  );

const unknownTarget = (path: string) =>
  new Refused(
    `Sandbox: refused "${path}": it goes through a symbolic link whose target does not ` +
      `exist or loops, so the file it would open cannot be checked.`,
  );

/**
 * Open `path` (following links) and name the file opened: the descriptor and
 * a symlink-free path that, after the open, still leads to that same file.
 * The access is then decided on that name and done through the descriptor, so
 * swapping a link after the decision cannot change which file is used.
 */
function openIdentified(path: string, flags: number) {
  const fd = openSync(path, flags | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    const real = realpathSync.native(path);
    const named = lstatSync(real);
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw changed(path);
    return { fd, real };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

const readAt = promisify(read);

const aborted = () => new Error("Operation aborted");

async function readAll(fd: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let position = 0;
  for (;;) {
    if (signal?.aborted) throw aborted();
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await readAt(fd, chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return Buffer.concat(chunks);
}

const notRegular = (path: string) => new Refused(`Sandbox: refused "${path}": not a regular file.`);

/** How new directories and the file are created under the checked directory. */
export type CreateMode = "proc" | "child";

// On Linux a directory descriptor can be used as a path prefix
// (/proc/self/fd/N/name). Node has no other descriptor-relative create, so
// elsewhere a short-lived child process changes into the checked directory
// and creates there: its working directory, like a descriptor, stays that
// directory whatever later happens to its path, and Pi's own working
// directory is never touched.
const defaultMode: CreateMode = existsSync("/proc/self/fd") ? "proc" : "child";

/** The nearest existing directory of a resolved target, and the names below it to create. */
function existingBase(real: string) {
  const names = [basename(real)];
  let dir = dirname(real);
  for (;;) {
    try {
      lstatSync(dir);
      return { dir, names };
    } catch {
      names.unshift(basename(dir));
      dir = dirname(dir);
    }
  }
}

/** A file's identity, exact even where inode numbers exceed 2^53. */
export type Identity = { dev: string; ino: string };

const identity = (stats: BigIntStats): Identity => ({
  dev: String(stats.dev),
  ino: String(stats.ino),
});

const sameFile = (stats: BigIntStats, id: Identity) =>
  String(stats.dev) === id.dev && String(stats.ino) === id.ino;

/** Identify the directory a write is about, before the decision. */
export function identifyDirectory(dir: string) {
  return identity(statSync(dir, { bigint: true }));
}

/**
 * Tests only: replace a path right after a missing directory is made, as a
 * racing process could.
 */
export type CreateSwap = {
  afterMkdir: string;
  rename?: [from: string, to: string];
  remove?: string;
  link: [target: string, path: string];
};

/**
 * The create, as a standalone program for the child process. Prints the
 * identity of the regular file created or found, or why it refused.
 */
const childScript = String.raw`
const fs = require("node:fs");
const c = fs.constants;
const out = (value) => process.stdout.write(JSON.stringify(value));
const same = (stats, id) => String(stats.dev) === id.dev && String(stats.ino) === id.ino;
const id = (stats) => ({ dev: String(stats.dev), ino: String(stats.ino) });
function swap(input, name) {
  const s = input.swap;
  if (!s || s.afterMkdir !== name) return;
  if (s.rename) fs.renameSync(s.rename[0], s.rename[1]);
  if (s.remove) fs.rmSync(s.remove, { recursive: true });
  fs.symlinkSync(s.link[0], s.link[1]);
}
function main() {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  process.chdir(input.dir);
  if (!same(fs.statSync(".", { bigint: true }), input.checked)) return out({ refused: "changed" });
  for (const name of input.names.slice(0, -1)) {
    try {
      fs.mkdirSync(name);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    swap(input, name);
    const named = fs.lstatSync(name, { bigint: true });
    if (!named.isDirectory()) return out({ refused: "changed" });
    process.chdir(name);
    if (!same(fs.statSync(".", { bigint: true }), id(named))) return out({ refused: "changed" });
  }
  let fd;
  try {
    fd = fs.openSync(input.names.at(-1), c.O_WRONLY | c.O_CREAT | c.O_NOFOLLOW | c.O_NONBLOCK);
  } catch (error) {
    if (["ENXIO", "ELOOP", "EISDIR"].includes(error.code)) return out({ refused: "notRegular" });
    throw error;
  }
  const stats = fs.fstatSync(fd, { bigint: true });
  fs.closeSync(fd);
  if (!stats.isFile()) return out({ refused: "notRegular" });
  out(id(stats));
}
try {
  main();
} catch (error) {
  out({ error: String(error && error.message), code: error && error.code });
}
`;

/**
 * The runtime Pi runs on, to run `childScript`. A Bun-compiled Pi runs as
 * plain Bun only with BUN_BE_BUN (Bun 1.2.16 and later); without it the
 * binary would start Pi again, so an older Bun gets no child at all.
 */
function childRuntime(path: string) {
  const { NODE_OPTIONS: _, ...env } = process.env;
  const bun = process.versions.bun;
  if (bun !== undefined) {
    const [major = 0, minor = 0, patch = 0] = bun.split(".").map(Number);
    if (major < 1 || (major === 1 && (minor < 2 || (minor === 2 && patch < 16))))
      throw new Refused(
        `Sandbox: refused "${path}": creating a new file here needs Bun 1.2.16 or later.`,
      );
    return { command: process.execPath, env: { ...env, BUN_BE_BUN: "1" } };
  }
  return { command: process.execPath, env };
}

function createInChild(
  dir: string,
  checked: Identity,
  names: string[],
  path: string,
  swap?: CreateSwap,
) {
  const runtime = childRuntime(path);
  let output: string;
  try {
    output = execFileSync(runtime.command, ["-e", childScript], {
      input: JSON.stringify({ dir, checked, names, swap }),
      env: runtime.env,
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Refused(
      `Sandbox: refused "${path}": the helper that creates it failed: ${(error as Error).message}`,
    );
  }
  let result: Partial<Identity> & { refused?: string; error?: string; code?: string };
  try {
    result = JSON.parse(output);
  } catch {
    throw new Refused(`Sandbox: refused "${path}": the helper that creates it gave no answer.`);
  }
  if (result.refused === "notRegular") throw notRegular(path);
  if (result.refused) throw changed(path);
  if (result.error !== undefined)
    throw Object.assign(new Error(result.error), result.code ? { code: result.code } : {});
  const created = { dev: String(result.dev), ino: String(result.ino) };
  // Open what the child made, without creating anything, and only if it is
  // that very file: a swapped path cannot lead anywhere else.
  let fd: number;
  try {
    fd = openSync(
      join(dir, ...names),
      constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    throw changed(path);
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile() || !sameFile(stats, created)) throw changed(path);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function createThroughProc(
  dir: string,
  checked: Identity,
  names: string[],
  path: string,
  swap?: CreateSwap,
) {
  let dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  const at = (name: string) => `/proc/self/fd/${dirFd}/${name}`;
  try {
    if (!sameFile(fstatSync(dirFd, { bigint: true }), checked)) throw changed(path);
    for (const name of names.slice(0, -1)) {
      try {
        mkdirSync(at(name));
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") throw error;
      }
      if (swap?.afterMkdir === name) {
        if (swap.rename) renameSync(...swap.rename);
        if (swap.remove) rmSync(swap.remove, { recursive: true });
        symlinkSync(...swap.link);
      }
      const named = lstatSync(at(name), { bigint: true });
      if (!named.isDirectory()) throw changed(path);
      const next = openSync(
        at(name),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      closeSync(dirFd);
      dirFd = next;
      if (!sameFile(fstatSync(dirFd, { bigint: true }), identity(named))) throw changed(path);
    }
    let fd: number;
    try {
      fd = openSync(
        at(names.at(-1)!),
        constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      // A FIFO with no reader, a device, or a link put in place.
      if (["ENXIO", "ELOOP", "EISDIR"].includes((error as { code?: string }).code ?? ""))
        throw notRegular(path);
      throw error;
    }
    try {
      if (!fstatSync(fd).isFile()) throw notRegular(path);
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  } finally {
    closeSync(dirFd);
  }
}

/**
 * Create (or open) `names` under the checked directory `dir`, whose identity
 * was recorded as `checked` before the decision. Every step resolves names
 * against the directory just verified, never against a path that could have
 * been swapped since: nothing is created unless `dir` is still that
 * directory, and no link is followed below it. Returns the descriptor of the
 * final file, a regular file opened for writing.
 */
export function createUnder(
  dir: string,
  checked: Identity,
  names: string[],
  path: string,
  mode: CreateMode = defaultMode,
  swap?: CreateSwap,
) {
  return mode === "proc"
    ? createThroughProc(dir, checked, names, path, swap)
    : createInChild(dir, checked, names, path, swap);
}

function replaceContents(fd: number, content: string) {
  const data = Buffer.from(content, "utf-8");
  ftruncateSync(fd, 0);
  let written = 0;
  while (written < data.length) {
    written += writeSync(fd, data, written, data.length - written, written);
  }
}

const isMissing = (error: unknown) =>
  ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as { code?: string })?.code ?? "");

/**
 * Per-call state: the one path the tool uses, and its open descriptor. The
 * descriptor is closed once, by `close`, after every read through it has
 * finished; Pi's tool can give up on an abort while a read is still running.
 */
export class Bound {
  path?: string;
  #fd?: number;
  #closing = false;
  #pending = new Set<Promise<unknown>>();

  constructor(readonly signal?: AbortSignal) {}

  /** Pi asks for one path per call; anything else is refused. */
  check(path: string) {
    if (this.path !== undefined && path !== this.path)
      throw new Refused(`Sandbox: refused "${path}": not the path this call was allowed.`);
  }

  #ended(path: string) {
    return new Refused(`Sandbox: "${path}" is no longer open: the call ended.`);
  }

  /** Fails once the call has ended. */
  ensureOpen(path: string) {
    if (this.#closing) throw this.#ended(path);
  }

  /** Take over a descriptor just opened for this call. */
  adopt(fd: number, path: string) {
    if (this.#closing) {
      closeSync(fd);
      throw this.#ended(path);
    }
    this.#fd = fd;
  }

  /** The descriptor, for use that finishes before the caller returns. */
  fd(path: string) {
    this.check(path);
    this.ensureOpen(path);
    if (this.#fd === undefined) throw new Refused(`Sandbox: "${path}" was not opened.`);
    return this.#fd;
  }

  #track(work: Promise<unknown>) {
    this.#pending.add(work);
    const done = () => this.#pending.delete(work);
    work.then(done, done);
  }

  /** Asynchronous use of the descriptor; `close` waits for it. */
  use<T>(path: string, op: (fd: number) => Promise<T>): Promise<T> {
    let work: Promise<T>;
    try {
      work = op(this.fd(path));
    } catch (error) {
      return Promise.reject(error);
    }
    this.#track(work);
    return work;
  }

  /**
   * Pi's ranged read, from the descriptor: a regular file up to its size,
   * anything else until EOF. Each chunk is read like
   * any other use, so ending the call never closes the descriptor under a read.
   */
  async *stream(path: string, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    const stats = fstatSync(this.fd(path));
    // Like Pi's own stream: only a regular file with a positive size is read
    // up to that size; a size of 0 (empty, or a /proc file) reads to EOF.
    const size = stats.isFile() && stats.size > 0 ? stats.size : Infinity;
    let position = 0;
    while (position < size) {
      if (signal?.aborted || this.signal?.aborted) throw aborted();
      const length = Math.min(64 * 1024, size - position);
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await this.use(path, (fd) => readAt(fd, chunk, 0, length, position));
      if (bytesRead === 0) return;
      position += bytesRead;
      yield chunk.subarray(0, bytesRead);
    }
  }

  /** End the call: no new use starts, and the descriptor is closed when the last one is done. */
  async close() {
    this.#closing = true;
    while (this.#pending.size) await Promise.allSettled(this.#pending);
    if (this.#fd !== undefined) closeSync(this.#fd);
    this.#fd = undefined;
  }
}

export function readOperations(
  ctx: ExtensionContext,
  authorize: Authorize,
  params: { offset?: number; limit?: number },
  bound: Bound,
): ReadOperations {
  return {
    async access(path) {
      bound.check(path);
      bound.ensureOpen(path);
      bound.path = path;
      let opened;
      try {
        opened = openIdentified(path, constants.O_RDONLY);
      } catch (error) {
        if (error instanceof Refused || !isMissing(error)) throw error;
        // Whether a file exists outside the read rules is only told once
        // reading it is allowed.
        const target = realTarget(path) ?? path;
        await authorize(ctx, { tool: "read", path: target, requested: path, ...params });
        throw error;
      }
      bound.adopt(opened.fd, path);
      await authorize(ctx, { tool: "read", path: opened.real, requested: path, ...params });
    },
    readFile(path) {
      return bound.use(path, (fd) => readAll(fd, bound.signal));
    },
    createReadStream(path, { signal }) {
      return bound.stream(path, signal);
    },
    detectImageMimeType(path) {
      // The descriptor's file, by a path that cannot be swapped.
      return bound.use(path, (fd) =>
        detectSupportedImageMimeTypeFromFile(`/dev/fd/${fd}`).catch(() => null),
      );
    },
  };
}

function writeOperations(
  ctx: ExtensionContext,
  authorize: Authorize,
  content: string,
  bound: Bound,
): WriteOperations {
  return {
    // Directories are created after the decision, in writeFile.
    async mkdir() {},
    async writeFile(path, text) {
      bound.check(path);
      bound.ensureOpen(path);
      bound.path = path;
      const real = realTarget(path);
      if (real === undefined) throw unknownTarget(path);
      // The directory the decision is about, identified before it is made.
      const { dir, names } = existingBase(real);
      if (!statSync(dir).isDirectory())
        throw new Refused(`Sandbox: refused "${path}": not a directory.`);
      const checked = identifyDirectory(dir);
      await authorize(ctx, { tool: "write", path: real, requested: path, content });
      bound.ensureOpen(path);
      bound.adopt(createUnder(dir, checked, names, path), path);
      replaceContents(bound.fd(path), text);
    },
  };
}

function editOperations(
  ctx: ExtensionContext,
  authorize: Authorize,
  edits: { oldText: string; newText: string }[],
  bound: Bound,
): EditOperations {
  return {
    async access(path) {
      bound.check(path);
      bound.ensureOpen(path);
      bound.path = path;
      let opened;
      try {
        opened = openIdentified(path, constants.O_RDWR);
      } catch (error) {
        if (error instanceof Refused || !isMissing(error)) throw error;
        const target = realTarget(path);
        if (target === undefined) throw unknownTarget(path);
        await authorize(ctx, { tool: "edit", path: target, requested: path, edits });
        throw error;
      }
      bound.adopt(opened.fd, path);
      if (!fstatSync(opened.fd).isFile()) throw notRegular(path);
      await authorize(ctx, { tool: "edit", path: opened.real, requested: path, edits });
    },
    readFile(path) {
      return bound.use(path, (fd) => readAll(fd, bound.signal));
    },
    async writeFile(path, text) {
      replaceContents(bound.fd(path), text);
    },
  };
}

/**
 * Pi's read, write and edit tools, with their file operations replaced so
 * that every access is decided on the file actually used and done through the
 * descriptor that was checked. Pi still resolves the path (its `@`, spaces
 * and other spellings), so the check sees exactly what Pi would open.
 */
export function registerFileTools(
  pi: ExtensionAPI,
  active: (ctx: ExtensionContext) => boolean,
  authorize: Authorize,
) {
  const cwd = process.cwd();
  const read = createReadToolDefinition(cwd);
  const write = createWriteToolDefinition(cwd);
  const edit = createEditToolDefinition(cwd);

  pi.registerTool({
    ...read,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!active(ctx))
        return createReadToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const bound = new Bound(signal);
      try {
        const operations = readOperations(
          ctx,
          authorize,
          { offset: params.offset, limit: params.limit },
          bound,
        );
        return await createReadToolDefinition(ctx.cwd, { operations }).execute(
          id,
          params,
          signal,
          onUpdate,
          ctx,
        );
      } finally {
        await bound.close();
      }
    },
  });

  pi.registerTool({
    ...write,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!active(ctx))
        return createWriteToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const bound = new Bound(signal);
      try {
        const operations = writeOperations(ctx, authorize, params.content, bound);
        return await createWriteToolDefinition(ctx.cwd, { operations }).execute(
          id,
          params,
          signal,
          onUpdate,
          ctx,
        );
      } finally {
        await bound.close();
      }
    },
  });

  pi.registerTool({
    ...edit,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!active(ctx))
        return createEditToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const bound = new Bound(signal);
      try {
        const edits = Array.isArray(params.edits) ? params.edits : [];
        const operations = editOperations(ctx, authorize, edits, bound);
        return await createEditToolDefinition(ctx.cwd, { operations }).execute(
          id,
          params,
          signal,
          onUpdate,
          ctx,
        );
      } finally {
        await bound.close();
      }
    },
  });
}
