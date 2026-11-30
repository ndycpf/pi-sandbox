import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

// Pi's path normalization for its read, write and edit tools (Pi 1.5.2,
// core/tools/path-utils.ts and utils/paths.ts), reproduced because the package
// does not export it: the permission check must judge the file the tool opens.
const unicodeSpaces = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function piResolveToCwd(input: string, cwd: string): string {
  let normalized = input.replace(unicodeSpaces, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  else if (normalized.startsWith("file://")) normalized = fileURLToPath(normalized);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

// read falls back to macOS spellings of a name when the typed one is missing.
function piReadVariants(path: string): string[] {
  const nfd = path.normalize("NFD");
  return [
    path.replace(/ (AM|PM)\./gi, "\u202F$1."),
    nfd,
    path.replace(/'/g, "\u2019"),
    nfd.replace(/'/g, "\u2019"),
  ];
}

/**
 * The file a Pi `read`, `write` or `edit` call opens for `input`, with
 * symlinks resolved like `canonicalizePath`. Pi strips a leading `@`,
 * normalizes Unicode spaces and accepts `file://` URLs; `read` also tries
 * other spellings of a missing name. Checking the raw input instead could
 * approve one file and let the tool open another.
 */
export function resolveToolPath(input: string, cwd: string, tool: "read" | "write" | "edit") {
  const resolved = piResolveToCwd(input, cwd);
  let target = resolved;
  if (tool === "read" && !existsSync(resolved)) {
    target =
      piReadVariants(resolved).find((path) => path !== resolved && existsSync(path)) ?? resolved;
  }
  return canonicalizePath(target, cwd);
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
    if (pattern.includes("*")) {
      const escaped = absolutePattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      return new RegExp(`^${escaped}$`).test(absolutePath);
    }
    const separator = absolutePattern.endsWith("/") ? "" : "/";
    return absolutePath === absolutePattern || absolutePath.startsWith(absolutePattern + separator);
  });
}
