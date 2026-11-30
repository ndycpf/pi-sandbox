import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";

export function decideWritePolicy(
  path: string,
  allowWrite: string[],
  denyWrite: string[],
  baseCwd: string = process.cwd(),
) {
  if (matchesPattern(path, denyWrite, baseCwd)) return "deny";
  if (allowWrite.length === 0 || !matchesPattern(path, allowWrite, baseCwd)) return "prompt";
  return "allow";
}

export async function resolveWritePermission({
  path,
  allowWrite,
  denyWrite,
  baseCwd,
  prompt,
  saveWritePermission,
}: {
  path: string;
  allowWrite: string[];
  denyWrite: string[];
  baseCwd?: string;
  prompt: (path: string) => Promise<{
    action: "abort" | "session" | "project" | "global";
    value: string;
  }>;
  saveWritePermission: (choice: "session" | "project" | "global", value: string) => Promise<void>;
}) {
  const policy = decideWritePolicy(path, allowWrite, denyWrite, baseCwd);
  if (policy !== "prompt") return { action: policy };

  const choice = await prompt(path);
  if (choice.action === "abort") return { action: "abort", value: choice.value };

  await saveWritePermission(choice.action, choice.value);
  return { action: "granted", value: choice.value };
}

/**
 * Extract hosts from literal http(s) URLs in a command, skipping userinfo
 * (`user:pass@`) and lowercasing. Hosts built from shell expansions
 * (`https://$HOST/`), single-label names (`localhost`) and IPv6 literals are
 * skipped; the OS sandbox proxy still enforces whatever is connected to.
 */
export function extractDomainsFromCommand(command: string): string[] {
  // The host is the leading run of hostname characters, so trailing shell
  // punctuation (`,` `;` `&&` `)`) ends it. A host that runs into `$`, `{`, `%`
  // or `_` is being built by an expansion and its real value is unknown.
  const urlRegex = /https?:\/\/(?:[^\s/?#@]*@)?([a-z0-9.-]+)(?![\w$%{.-])/gi;
  const domains = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(command)) !== null) {
    const host = match[1]!.toLowerCase().replace(/\.+$/, "");
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) domains.add(host);
  }
  return [...domains];
}

export function domainMatchesPattern(domain: string, pattern: string): boolean {
  if (pattern === "*") return true;
  const host = domain.toLowerCase();
  const rule = pattern.toLowerCase();
  if (rule.startsWith("*.")) {
    const base = rule.slice(2);
    return host === base || host.endsWith("." + base);
  }
  return host === rule;
}

export function allowsAllDomains(allowedDomains: string[] | undefined): boolean {
  return allowedDomains?.includes("*") ?? false;
}

export function domainIsAllowed(domain: string, allowedDomains: string[]): boolean {
  return allowedDomains.some((pattern) => domainMatchesPattern(domain, pattern));
}

function expandPath(filePath: string, baseCwd: string = process.cwd()): string {
  // Relative entries resolve against the session cwd (baseCwd), not the pi
  // process cwd — these can differ when pi is embedded in a host process
  // (e.g. the pi-web UI) whose cwd is not the project directory.
  return resolve(baseCwd, filePath.replace(/^~(?=$|\/)/, homedir()));
}

// Inputs Pi's read, write and edit tools rewrite before opening them (Pi
// 1.5.2 strips a leading @, turns these spaces into ordinary ones and accepts
// file:// URLs). Rather than track Pi's rules, such inputs are refused.
const rewrittenSpaces = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/;

export type ToolTarget =
  /**
   * `path` has symlinks resolved; `requested` is the path as given, made
   * absolute. `missing`: a read of a path that does not exist, which must be
   * refused, but only once reading it is allowed.
   */
  { path: string; requested: string; missing?: true } | { error: string };

/** Resolve symlinks, or undefined when the target cannot be known (a dangling or looping link). */
function realTarget(absolutePath: string): string | undefined {
  try {
    return realpathSync.native(absolutePath);
  } catch {
    // Missing tail: resolve the nearest entry that exists, without following it.
  }
  const tail: string[] = [];
  let probe = absolutePath;
  for (;;) {
    let exists = true;
    try {
      lstatSync(probe);
    } catch {
      exists = false;
    }
    if (exists) {
      try {
        return resolve(realpathSync.native(probe), ...tail);
      } catch {
        // It exists but does not resolve: a link to nothing, or a loop.
        return undefined;
      }
    }
    const parent = dirname(probe);
    if (parent === probe) return undefined;
    tail.unshift(basename(probe));
    probe = parent;
  }
}

/**
 * The file a Pi `read`, `write` or `edit` call will open, or why it cannot be
 * told for sure. The checks must judge that file, so any input Pi would
 * rewrite and a write through a link whose target does not exist are
 * refused. A read of a missing path (Pi then tries other spellings of the
 * name) is marked `missing`, for the caller to refuse after its access check.
 */
export function resolveToolTarget(
  input: string,
  cwd: string,
  tool: "read" | "write" | "edit",
): ToolTarget {
  if (input.startsWith("@") || input.startsWith("file://") || rewrittenSpaces.test(input)) {
    return {
      error:
        `Sandbox: refused ${JSON.stringify(input)}: Pi rewrites paths with a leading "@", ` +
        `special spaces or a file:// URL before opening them. Pass the plain path.`,
    };
  }
  const requested = expandPath(input, cwd);
  const path = realTarget(requested);
  if (tool === "read" && (path === undefined || !existsSync(requested))) {
    // Refusing at once would tell the agent whether a file exists outside
    // its read rules, so the caller decides access first.
    return { path: path ?? requested, requested, missing: true };
  }
  if (path === undefined) {
    return {
      error:
        `Sandbox: refused "${requested}": it goes through a symbolic link whose target ` +
        `does not exist or loops, so the file it would open cannot be checked.`,
    };
  }
  return { path, requested };
}

export function canonicalizePath(filePath: string, baseCwd: string = process.cwd()): string {
  const absolutePath = expandPath(filePath, baseCwd);
  try {
    return realpathSync.native(absolutePath);
  } catch {
    const tail: string[] = [];
    let probe = absolutePath;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) return absolutePath;
      tail.unshift(basename(probe));
      probe = parent;
    }
    try {
      return resolve(realpathSync.native(probe), ...tail);
    } catch {
      return absolutePath;
    }
  }
}

export function matchesPattern(
  filePath: string,
  patterns: string[],
  baseCwd: string = process.cwd(),
): boolean {
  const absolutePath = canonicalizePath(filePath, baseCwd);
  return patterns.some((pattern) => {
    const absolutePattern = pattern.includes("*")
      ? expandPath(pattern, baseCwd)
      : canonicalizePath(pattern, baseCwd);
    return patternMatches(absolutePath, absolutePattern, pattern.includes("*"));
  });
}

/**
 * Like `matchesPattern`, but on the path as written: its symlinks are not
 * followed. Each pattern is tried both as written and resolved.
 */
export function matchesPatternLexically(
  filePath: string,
  patterns: string[],
  baseCwd: string = process.cwd(),
): boolean {
  const absolutePath = expandPath(filePath, baseCwd);
  return patterns.some((pattern) => {
    const glob = pattern.includes("*");
    return [
      expandPath(pattern, baseCwd),
      ...(glob ? [] : [canonicalizePath(pattern, baseCwd)]),
    ].some((absolutePattern) => patternMatches(absolutePath, absolutePattern, glob));
  });
}

function patternMatches(absolutePath: string, absolutePattern: string, glob: boolean) {
  if (glob) {
    const escaped = absolutePattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(absolutePath);
  }
  const separator = absolutePattern.endsWith("/") ? "" : "/";
  return absolutePath === absolutePattern || absolutePath.startsWith(absolutePattern + separator);
}
