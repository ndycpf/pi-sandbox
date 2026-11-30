import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  read,
  realpathSync,
  type Stats,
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

async function readAll(fd: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let position = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await readAt(fd, chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return Buffer.concat(chunks);
}

/**
 * Pi's ranged read, from the checked descriptor: a regular file up to its
 * size, anything else until EOF, as Pi's own stream does.
 */
async function* streamFrom(fd: number, signal?: AbortSignal): AsyncIterable<Uint8Array> {
  const stats = fstatSync(fd);
  const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
  const stream = createReadStream("", { fd, start: 0, end, autoClose: false, signal });
  for await (const chunk of stream) yield chunk as Buffer;
}

const notRegular = (path: string) => new Refused(`Sandbox: refused "${path}": not a regular file.`);

// On Linux a directory descriptor can be used as a path prefix, so files are
// created in the very directory that was checked. Elsewhere the checked path
// is re-verified after each step.
const fdPath = existsSync("/proc/self/fd") ? (fd: number) => `/proc/self/fd/${fd}` : undefined;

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

const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

/**
 * Create (or open) `names` under the checked directory `dir`, whose identity
 * was recorded as `checked` before the decision. Nothing is created unless
 * `dir` is still that directory, and no link is followed below it; on Linux
 * every step goes through the descriptor of the directory just checked.
 * Returns the descriptor of the final file, a regular file opened for writing.
 */
function createUnder(dir: string, checked: Stats, names: string[], path: string) {
  let dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  let current = dir;
  const verify = () => {
    // Without descriptor-relative paths, the directory must still be reached
    // by its symlink-free name.
    if (!fdPath && realpathSync.native(current) !== current) throw changed(path);
  };
  try {
    if (!sameFile(fstatSync(dirFd), checked) || (!fdPath && realpathSync.native(dir) !== dir))
      throw changed(path);
    const under = (name: string) => (fdPath ? `${fdPath(dirFd)}/${name}` : join(current, name));
    for (const name of names.slice(0, -1)) {
      try {
        mkdirSync(under(name));
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") throw error;
      }
      const next = openSync(
        under(name),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      closeSync(dirFd);
      dirFd = next;
      current = join(current, name);
      verify();
    }
    let fd: number;
    try {
      fd = openSync(
        under(names.at(-1)!),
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
      verify();
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  } finally {
    closeSync(dirFd);
  }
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

/** Per-call state: the one path the tool uses, and its open descriptor. */
class Bound {
  fd?: number;
  path?: string;
  /** Pi asks for one path per call; anything else is refused. */
  check(path: string) {
    if (this.path !== undefined && path !== this.path)
      throw new Refused(`Sandbox: refused "${path}": not the path this call was allowed.`);
  }
  close() {
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
  }
}

export function readOperations(
  ctx: ExtensionContext,
  authorize: Authorize,
  params: { offset?: number; limit?: number },
  bound: Bound,
): ReadOperations {
  const fd = (path: string) => {
    bound.check(path);
    if (bound.fd === undefined) throw new Refused(`Sandbox: "${path}" was not opened.`);
    return bound.fd;
  };
  return {
    async access(path) {
      bound.check(path);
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
      bound.fd = opened.fd;
      await authorize(ctx, { tool: "read", path: opened.real, requested: path, ...params });
    },
    async readFile(path) {
      return readAll(fd(path));
    },
    createReadStream(path, { signal }) {
      return streamFrom(fd(path), signal);
    },
    async detectImageMimeType(path) {
      // The descriptor's file, by a path that cannot be swapped.
      return detectSupportedImageMimeTypeFromFile(`/dev/fd/${fd(path)}`).catch(() => null);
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
      bound.path = path;
      const real = realTarget(path);
      if (real === undefined) throw unknownTarget(path);
      // The directory the decision is about, identified before it is made.
      const { dir, names } = existingBase(real);
      const checked = statSync(dir);
      if (!checked.isDirectory()) throw new Refused(`Sandbox: refused "${path}": not a directory.`);
      await authorize(ctx, { tool: "write", path: real, requested: path, content });
      bound.fd = createUnder(dir, checked, names, path);
      replaceContents(bound.fd, text);
    },
  };
}

function editOperations(
  ctx: ExtensionContext,
  authorize: Authorize,
  edits: { oldText: string; newText: string }[],
  bound: Bound,
): EditOperations {
  const fd = (path: string) => {
    bound.check(path);
    if (bound.fd === undefined) throw new Refused(`Sandbox: "${path}" was not opened.`);
    return bound.fd;
  };
  return {
    async access(path) {
      bound.check(path);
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
      bound.fd = opened.fd;
      if (!fstatSync(opened.fd).isFile()) throw notRegular(path);
      await authorize(ctx, { tool: "edit", path: opened.real, requested: path, edits });
    },
    async readFile(path) {
      return readAll(fd(path));
    },
    async writeFile(path, text) {
      replaceContents(fd(path), text);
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
      const bound = new Bound();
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
        bound.close();
      }
    },
  });

  pi.registerTool({
    ...write,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!active(ctx))
        return createWriteToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const bound = new Bound();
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
        bound.close();
      }
    },
  });

  pi.registerTool({
    ...edit,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!active(ctx))
        return createEditToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
      const bound = new Bound();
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
        bound.close();
      }
    },
  });
}
