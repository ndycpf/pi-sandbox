import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { completeSimple } from "@earendil-works/pi-ai/compat";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { type ActionKind, reviewInstructions, reviewRequest } from "./host-review-prompt.ts";
import {
  isSecretPath,
  maxToolCalls,
  type ReviewBinaries,
  type ReviewExec,
  resolveReviewBinaries,
  ReviewToolRunner,
  reviewTools,
} from "./host-review-tools.ts";
import { matchesPattern, matchesPatternLexically } from "./policy.ts";

export type HostReviewConfig = {
  /** "human" prompts for every call; "auto" asks an LLM reviewer first. */
  mode: "human" | "auto";
  /** Reviewer model as "provider/model-id", resolved through Pi's model registry. */
  model?: string;
  /** Absolute path to extra operator policy text for the reviewer. */
  policyFile?: string;
  /** Limit for one review; on expiry the operator is prompted. */
  timeoutSeconds: number;
  /** The review log: JSON lines, rotated by size, with a fixed number of files kept. */
  log: ReviewLogConfig;
  /**
   * The reviewer's thinking level, passed to pi-ai as `reasoning`. Codex's
   * Guardian uses "low" when the model offers it; models without reasoning
   * ignore it.
   */
  thinking: ReviewThinking;
  /** Absolute paths of the programs the reviewer's read and ls run. */
  binaries: ReviewBinaries;
  /** Why an "auto" config was rejected; review then stays "human". */
  error?: string;
};

export const REVIEW_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReviewThinking = (typeof REVIEW_THINKING)[number];

// Room for thinking on top of the 2048-token answer, for providers whose output
// cap includes reasoning tokens (pi-ai's default thinking budgets).
const thinkingTokens: Record<ReviewThinking, number> = {
  off: 0,
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 16384,
  max: 16384,
};

export type ReviewLogConfig = {
  enabled: boolean;
  /** Rotate the current file once it exceeds this size. */
  maxBytes: number;
  /** Files kept, counting the current one: log, log.1, ... log.(files-1). */
  files: number;
};

export const DEFAULT_REVIEW_LOG_CONFIG: ReviewLogConfig = {
  enabled: true,
  maxBytes: 1024 * 1024,
  files: 3,
};

export const DEFAULT_HOST_REVIEW_CONFIG: HostReviewConfig = {
  mode: "human",
  timeoutSeconds: 60,
  log: DEFAULT_REVIEW_LOG_CONFIG,
  thinking: "low",
  binaries: resolveReviewBinaries(undefined).binaries,
};

function inRange(value: unknown, min: number, max: number, fallback: number) {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : fallback;
}

/** Validate `hostBash.review.log`; invalid values fall back to the defaults. */
export function resolveReviewLogConfig(value: unknown): ReviewLogConfig {
  const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const defaults = DEFAULT_REVIEW_LOG_CONFIG;
  return {
    enabled: raw.enabled !== false,
    maxBytes: inRange(raw.maxBytes, 64 * 1024, 64 * 1024 * 1024, defaults.maxBytes),
    files: inRange(raw.files, 1, 20, defaults.files),
  };
}

/**
 * Validate a global review entry (`hostBash.review` or `accessReview`, named by
 * `key` in errors). Anything invalid means human review.
 */
export function resolveHostReviewConfig(value: unknown, key = "hostBash.review"): HostReviewConfig {
  const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const model =
    typeof raw.model === "string" && /^[^/\s]+\/\S+$/.test(raw.model) ? raw.model : undefined;
  const policyFile =
    typeof raw.policyFile === "string" ? raw.policyFile.replace(/^~(?=\/)/, homedir()) : undefined;
  const timeoutSeconds =
    Number.isInteger(raw.timeoutSeconds) &&
    (raw.timeoutSeconds as number) >= 5 &&
    (raw.timeoutSeconds as number) <= 180
      ? (raw.timeoutSeconds as number)
      : DEFAULT_HOST_REVIEW_CONFIG.timeoutSeconds;
  const log = resolveReviewLogConfig(raw.log);
  const { binaries, error: binariesError } = resolveReviewBinaries(raw.binaries, key);
  const thinking = raw.thinking === undefined ? DEFAULT_HOST_REVIEW_CONFIG.thinking : raw.thinking;
  const validThinking = REVIEW_THINKING.includes(thinking as ReviewThinking);
  const base = {
    timeoutSeconds,
    log,
    thinking: validThinking ? (thinking as ReviewThinking) : DEFAULT_HOST_REVIEW_CONFIG.thinking,
    binaries,
  };
  if (raw.mode !== "auto") {
    // Resolving an already-resolved entry keeps its error, so a rejected
    // "auto" config is still reported after loadConfig() resolved it once.
    const kept = raw.mode === "human" && typeof raw.error === "string" ? raw.error : undefined;
    return { mode: "human", ...base, ...(kept && { error: kept }) };
  }
  // An "auto" config the operator got wrong must not run with less than they
  // configured: it falls back to human review and says why.
  const error = !model
    ? `${key}.model must be "provider/model-id"`
    : raw.policyFile !== undefined && !(policyFile && isAbsolute(policyFile))
      ? `${key}.policyFile must be an absolute path or start with ~/`
      : !validThinking
        ? `${key}.thinking must be one of ${REVIEW_THINKING.join(", ")}`
        : binariesError;
  if (error) return { mode: "human", ...base, error };
  return { mode: "auto", model, ...(policyFile && { policyFile }), ...base };
}

/** The planned action JSON, in the shape Codex gives its reviewer for a command. */
export type PlannedAction = {
  tool: "host_bash";
  command: string[];
  cwd: string;
  sandbox_permissions: "require_escalated";
  /** Written by the agent; untrusted. */
  justification?: string;
  tty: false;
  env: { PATH: string; HOME?: string };
  /** Absent for a background run, which has no time limit. */
  timeout_seconds?: number;
  /** A background run keeps going after the call returns, until stopped or the session ends. */
  run_in_background?: true;
  output_to_agent: string;
};

/**
 * A read, write or edit tool call at a path outside `allowRead`/`allowWrite`,
 * in the same spirit as Codex's file-change review.
 */
export type FileAction = {
  tool: "read" | "write" | "edit";
  /** Resolved absolute path, symlinks followed: the file the tool opens. */
  path: string;
  /** The path as the agent gave it, made absolute, when its links lead elsewhere. */
  requested_path?: string;
  cwd: string;
  sandbox_permissions: "require_escalated";
  /** The rule list the path is outside of. */
  outside: "allowRead" | "allowWrite";
  /** read: line window. */
  offset?: number;
  limit?: number;
  /** write: the new file contents, truncated; the full size in bytes. */
  content?: string;
  content_bytes?: number;
  /** edit: the replacements, each side truncated. */
  edits?: { oldText: string; newText: string }[];
};

/**
 * A sandboxed command's request to reach a host outside `allowedDomains`, in
 * the shape of Codex's network-access review.
 */
export type NetworkAction = {
  tool: "network_access";
  /** Lowercased host found in the command. */
  host: string;
  cwd: string;
  outside: "allowedDomains";
  /** The call that will connect, with its command truncated. */
  trigger: { tool: string; command: string };
};

export type ReviewAction = PlannedAction | FileAction | NetworkAction;

export type Assessment = {
  outcome: "allow" | "deny";
  risk_level: "low" | "medium" | "high" | "critical";
  user_authorization: "unknown" | "low" | "medium" | "high";
  rationale: string;
};

export type Verdict = {
  decision: "allow" | "deny" | "ask";
  risk?: Assessment["risk_level"];
  authorization?: Assessment["user_authorization"];
  reason: string;
  /** The reviewer's read and ls calls. */
  checks?: ReviewToolRunner["history"];
};

/**
 * Calls the reviewer model with a system prompt and one user message, letting
 * it use `tools` (read and ls) until it answers; returns its final text.
 */
export type Reviewer = (
  system: string,
  user: string,
  signal: AbortSignal,
  tools: ReviewToolRunner,
) => Promise<string>;

// Commands that always go to the operator, whatever the reviewer says. These
// patterns are a coarse speed bump, not a boundary: a determined agent can
// spell the same action another way. The reviewer is the main check.
const credentials =
  /\.ssh|\.gnupg|\.aws|\.netrc|\.kube|\.docker\/config|keychain|id_(rsa|ed25519|ecdsa)|security\s+find-|gh\s+auth\s+token/i;
const pipeToShell = /\|\s*(ba|z|da|k)?sh\b/m;
const alwaysAsk: [RegExp, string][] = [
  [/(^|[^\w-])(sudo|doas|su|pkexec)(\s|$)/m, "privilege escalation"],
  [/(^|[^\w-])rm\s+(-\S*\s+)*-\S*[rRf]/m, "recursive or forced delete"],
  [/(^|[^\w-])(mkfs\S*|dd|diskutil|shred|wipefs)\s/m, "disk-level write"],
  [pipeToShell, "piping into a shell"],
  [credentials, "credentials"],
  [/(^|\s)(eval|exec)\s|base64\s+(-d|--decode)|\bxxd\s+-r/m, "obfuscated or indirect execution"],
];

/** A reason the command must be shown to the operator, or undefined. */
export function alwaysAskReason(command: string) {
  return alwaysAsk.find(([pattern]) => pattern.test(command))?.[1];
}

// Writes that run code later or change what the agent may do. Like the command
// patterns, a speed bump: the reviewer is the main check.
const persistentWrites: [RegExp, string][] = [
  [
    /(^|\/)\.(bash(rc|_profile|_login|_logout)|profile|zsh(rc|env|profile)|zlogin|zlogout|login|cshrc|tcshrc)$|\/\.config\/fish\//,
    "shell startup file",
  ],
  [/(^|\/)\.git(\/|$)/, "git internals (hooks and configuration run code)"],
  [
    /\/Library\/Launch(Agents|Daemons)\/|\/\.config\/(autostart|systemd)\//,
    "login item or service",
  ],
  [/(^|\/)\.pi(\/|$)/, "Pi or sandbox configuration"],
];

// The same files and directories in the operator's home by location, with
// their links resolved by the check, so editing a startup file's target under
// another name (dotfiles/zsh/main.zsh behind ~/.zshrc) still counts.
const startupFiles = [
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
  ".zlogout",
  ".login",
  ".cshrc",
  ".tcshrc",
];
const zshFiles = [".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout"];

/**
 * The XDG config directory in effect: `$XDG_CONFIG_HOME` when it is an
 * absolute path (the spec ignores relative ones), else `~/.config`.
 */
function configHome(home: string, env: NodeJS.ProcessEnv) {
  const xdg = env.XDG_CONFIG_HOME;
  return xdg && isAbsolute(xdg) ? xdg : join(home, ".config");
}

function homeLocations(home: string, env: NodeJS.ProcessEnv): [string[], string][] {
  const zdotdir = env.ZDOTDIR;
  // Both the configured and the default config directory: a program may not
  // see the same environment as Pi.
  const configs = [...new Set([configHome(home, env), join(home, ".config")])];
  return [
    [
      [
        ...startupFiles.map((name) => join(home, name)),
        ...(zdotdir ? zshFiles.map((name) => join(zdotdir, name)) : []),
        ...configs.map((dir) => join(dir, "fish")),
      ],
      "shell startup file",
    ],
    [
      [
        join(home, "Library/LaunchAgents"),
        ...configs.flatMap((dir) => [join(dir, "autostart"), join(dir, "systemd")]),
      ],
      "login item or service",
    ],
  ];
}

/**
 * A reason a network access must be shown to the operator: a command that
 * names credentials or pipes a download into a shell. Pass the whole command,
 * not the truncated one in the planned action.
 */
export function networkAlwaysAskReason(command: string) {
  if (credentials.test(command)) return "credentials";
  if (pipeToShell.test(command)) return "piping into a shell";
  return undefined;
}

/**
 * A reason a file access must be shown to the operator, or undefined: secret
 * files (the reviewer never reads them, and approving their access is the
 * operator's call), credentials, and for writes anything under Pi's agent
 * directory (sandbox rules, extensions) or that runs code later.
 */
export function fileAlwaysAskReason(
  action: FileAction,
  agentDir = getAgentDir(),
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
) {
  // Both the file opened and the path as given count: a link can give a
  // secret or a startup file (~/.zshrc -> dotfiles/zsh/main) an ordinary name,
  // or an ordinary name a secret target.
  const { cwd } = action;
  const written = action.requested_path ?? action.path;
  if (
    isSecretPath(action.path, cwd) ||
    isSecretPath(written, cwd, true) ||
    credentials.test(action.path) ||
    credentials.test(written)
  )
    return "secret or credential file";
  if (action.tool === "read") return undefined;
  if (
    matchesPattern(action.path, [agentDir], cwd) ||
    matchesPatternLexically(written, [agentDir], cwd)
  )
    return "Pi or sandbox configuration";
  return (
    persistentWrites.find(([pattern]) => pattern.test(action.path) || pattern.test(written))?.[1] ??
    homeLocations(home, env).find(
      ([paths]) =>
        matchesPattern(action.path, paths, cwd) || matchesPatternLexically(written, paths, cwd),
    )?.[1]
  );
}

// Codex's synchronous transcript profile, with tokens approximated as 4 bytes.
const bytesPerToken = 4;
const messageEntryBytes = 5_000 * bytesPerToken;
const toolEntryBytes = 1_000 * bytesPerToken;
const messageBudgetBytes = 20_000 * bytesPerToken;
const toolBudgetBytes = 10_000 * bytesPerToken;
const maxRecentNonUserEntries = 40;
const omissionNotice = "Some conversation entries were omitted.";

/** Keep the head and tail of `text`, marking the omitted middle as Codex does. */
export function truncateText(text: string, maxBytes: number) {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  const omitted = Math.ceil((bytes.length - maxBytes) / bytesPerToken);
  const marker = `<truncated omitted_approx_tokens="${omitted}" />`;
  const available = Math.max(0, maxBytes - marker.length);
  const head = Math.floor(available / 2);
  const decoder = new TextDecoder("utf-8");
  // Dropping partial characters at the cut points is fine for evidence text.
  return (
    decoder.decode(bytes.subarray(0, head)).replace(/\uFFFD$/, "") +
    marker +
    decoder.decode(bytes.subarray(bytes.length - (available - head))).replace(/^\uFFFD/, "")
  );
}

type Entry = {
  author: "user" | "assistant" | "tool";
  kind: "message" | "tool";
  text: string;
  label?: string;
};

function textOf(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function entriesOf(branch: unknown[]): Entry[] {
  const entries: Entry[] = [];
  for (const raw of branch) {
    const entry = raw as { type?: string; message?: Record<string, unknown> };
    const message = entry.type === "message" ? entry.message : undefined;
    if (!message) continue;
    if (message.role === "user") {
      const text = textOf(message.content);
      if (text.trim()) entries.push({ author: "user", kind: "message", text });
    } else if (message.role === "assistant" && Array.isArray(message.content)) {
      // Reasoning is left out, as in Codex's synchronous profile.
      for (const part of message.content as { type?: string; [key: string]: unknown }[]) {
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
          entries.push({ author: "assistant", kind: "message", text: part.text });
        } else if (part?.type === "toolCall") {
          entries.push({
            author: "assistant",
            kind: "tool",
            label: "tool_call",
            text: JSON.stringify({ name: part.name, arguments: part.arguments }),
          });
        }
      }
    } else if (message.role === "toolResult") {
      entries.push({
        author: "tool",
        kind: "tool",
        label: `tool_result ${String(message.toolName)}${message.isError ? " (error)" : ""}`,
        text: textOf(message.content),
      });
    } else if (message.role === "bashExecution" && message.excludeFromContext !== true) {
      // `!!` commands are kept out of model requests, so out of reviews too.
      // The operator's own `!` command; its output is still untrusted.
      entries.push({
        author: "tool",
        kind: "tool",
        label: "operator_shell_command",
        text: `$ ${String(message.command)}\n${String(message.output ?? "")}`,
      });
    }
  }
  return entries;
}

/**
 * Transcript records for the reviewer, from the session branch. Like Codex,
 * user messages are kept first, then the most recent other entries, within
 * separate message and tool budgets; omitted entries leave a notice.
 */
export function transcriptRecords(branch: unknown[]): string[] {
  const entries = entriesOf(branch).map((entry) => ({
    ...entry,
    text: truncateText(entry.text, entry.kind === "message" ? messageEntryBytes : toolEntryBytes),
  }));
  const kept = new Set<number>();
  let messageBytes = 0;
  let toolBytes = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(entries[i]!.text);
    if (entries[i]!.author === "user" && messageBytes + size <= messageBudgetBytes) {
      kept.add(i);
      messageBytes += size;
    }
  }
  let recent = 0;
  for (let i = entries.length - 1; i >= 0 && recent < maxRecentNonUserEntries; i--) {
    const entry = entries[i]!;
    if (entry.author === "user") continue;
    const size = Buffer.byteLength(entry.text);
    if (
      entry.kind === "message"
        ? messageBytes + size > messageBudgetBytes
        : toolBytes + size > toolBudgetBytes
    )
      continue;
    kept.add(i);
    recent++;
    if (entry.kind === "message") messageBytes += size;
    else toolBytes += size;
  }
  const records = entries.flatMap((entry, i) =>
    kept.has(i)
      ? [
          JSON.stringify({
            author: entry.author,
            index: i + 1,
            ...(entry.label && { label: entry.label }),
            text: entry.text,
          }),
        ]
      : [],
  );
  if (kept.size < entries.length)
    records.unshift(JSON.stringify({ author: "host", text: omissionNotice }));
  return records;
}

export function reviewSystemPrompt(config: HostReviewConfig, kind: ActionKind = "host_bash") {
  if (!config.policyFile) return reviewInstructions("", kind);
  const stat = statSync(config.policyFile);
  if (!stat.isFile() || stat.size > maxPolicyBytes) throw new Error("invalid policy file");
  return reviewInstructions(readFileSync(config.policyFile, "utf-8"), kind);
}

const maxPolicyBytes = 32 * 1024;
const maxReasonChars = 600;
const risks = ["low", "medium", "high", "critical"];
const authorizations = ["unknown", "low", "medium", "high"];

/**
 * Parse the reviewer's answer like Codex: strict JSON, or the outermost
 * `{...}` inside surrounding prose; `outcome` is required and missing fields
 * get Codex's defaults. Anything else throws.
 */
export function parseAssessment(text: string): Assessment {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("assessment was not valid JSON");
    parsed = JSON.parse(text.slice(start, end + 1));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("assessment is not an object");
  }
  const { outcome, risk_level, user_authorization, rationale } = parsed as Record<string, unknown>;
  if (outcome !== "allow" && outcome !== "deny") throw new Error("assessment has no valid outcome");
  if (risk_level !== undefined && !risks.includes(risk_level as string))
    throw new Error("assessment has an invalid risk_level");
  if (user_authorization !== undefined && !authorizations.includes(user_authorization as string))
    throw new Error("assessment has an invalid user_authorization");
  if (rationale !== undefined && typeof rationale !== "string")
    throw new Error("assessment has an invalid rationale");
  const why = rationale?.trim()
    ? rationale.trim()
    : outcome === "allow"
      ? "Auto-review returned a low-risk allow decision."
      : "Auto-review returned a deny decision without a rationale.";
  return {
    outcome,
    risk_level: (risk_level as Assessment["risk_level"]) ?? (outcome === "allow" ? "low" : "high"),
    user_authorization: (user_authorization as Assessment["user_authorization"]) ?? "unknown",
    rationale: why.length > maxReasonChars ? why.slice(0, maxReasonChars) + "…" : why,
  };
}

/** Which instructions the reviewer gets for `action`. */
export function actionKind(action: ReviewAction): ActionKind {
  return action.tool === "host_bash" || action.tool === "network_access"
    ? action.tool
    : "file_access";
}

/** A reason `action` must be shown to the operator whatever the reviewer says. */
export function forcedAskReason(action: ReviewAction) {
  if (action.tool === "host_bash") return alwaysAskReason(action.command.at(-1) ?? "");
  if (action.tool === "network_access") return networkAlwaysAskReason(action.trigger.command);
  return fileAlwaysAskReason(action);
}

/**
 * Ask the reviewer about one planned action (a host command, a file access or
 * a network access). Never throws unless `cancel` fires: errors, timeouts
 * and unparseable answers become "ask", so the operator decides.
 */
export async function reviewAction(
  reviewer: Reviewer,
  config: HostReviewConfig,
  action: ReviewAction,
  records: string[],
  exec: ReviewExec | undefined,
  cancel: AbortSignal,
  /**
   * Checked instead of `forcedAskReason(action)` when the caller has the
   * untruncated call; the planned action may omit part of it.
   */
  forced = forcedAskReason(action),
): Promise<Verdict> {
  if (forced) return { decision: "ask", reason: `Always needs the operator: ${forced}.` };
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(config.timeoutSeconds * 1000)]);
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(new Error("review aborted"));
    signal.addEventListener("abort", stop, { once: true });
  });
  aborted.catch(() => {});
  const tools = new ReviewToolRunner(action.cwd, exec, config.binaries);
  const checks = () => (tools.history.length ? { checks: tools.history } : {});
  try {
    const system = reviewSystemPrompt(config, actionKind(action));
    const text = await Promise.race([
      reviewer(system, reviewRequest(records, action), signal, tools),
      aborted,
    ]);
    signal.throwIfAborted();
    const assessment = parseAssessment(text);
    const verdict: Verdict = {
      decision: assessment.outcome,
      risk: assessment.risk_level,
      authorization: assessment.user_authorization,
      reason: assessment.rationale,
      ...checks(),
    };
    // Codex's thresholds, enforced here too: a high-risk allow needs at least
    // medium user authorization, and critical is never allowed. An allow that
    // breaks them goes to the operator.
    if (
      verdict.decision === "allow" &&
      (verdict.risk === "critical" ||
        (verdict.risk === "high" &&
          verdict.authorization !== "medium" &&
          verdict.authorization !== "high"))
    ) {
      return { ...verdict, decision: "ask" };
    }
    return verdict;
  } catch (error) {
    if (cancel.aborted) throw error;
    const why = signal.aborted
      ? `review timed out after ${config.timeoutSeconds}s`
      : `review failed (${error instanceof Error ? error.message : String(error)})`;
    return { decision: "ask", reason: `Auto-review unavailable: ${why}.`, ...checks() };
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
  }
}

/** A reviewer backed by a model from Pi's registry, using Pi's own credentials. */
export function modelReviewer(
  ctx: ExtensionContext,
  target: string,
  thinking: ReviewThinking = DEFAULT_HOST_REVIEW_CONFIG.thinking,
): Reviewer {
  return async (system, user, signal, tools) => {
    const slash = target.indexOf("/");
    const model = ctx.modelRegistry.find(target.slice(0, slash), target.slice(slash + 1));
    if (!model) throw new Error(`model ${target} not found`);
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok) throw new Error(auth.error);
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: user }], timestamp: Date.now() },
    ];
    // Each turn either answers or makes tool calls; past the budget every call
    // is refused, and a reviewer that still will not answer fails the review.
    for (let turn = 0; turn <= maxToolCalls + 1; turn++) {
      const response = await completeSimple(
        model,
        { systemPrompt: system, messages, tools: reviewTools },
        {
          apiKey: auth.apiKey,
          headers: auth.headers,
          env: auth.env,
          signal,
          maxTokens: 2048 + thinkingTokens[thinking],
          ...(thinking !== "off" && { reasoning: thinking }),
          maxRetries: 1,
        },
      );
      const calls = response.content.filter((part) => part.type === "toolCall");
      if (response.stopReason === "stop" && !calls.length) {
        return response.content
          .filter((part): part is { type: "text"; text: string } => part.type === "text")
          .map((part) => part.text)
          .join("");
      }
      if (response.stopReason !== "toolUse" || !calls.length)
        throw new Error(`model stopped: ${response.stopReason}`);
      messages.push(response);
      for (const call of calls) {
        signal.throwIfAborted();
        const result = await tools.run(call.name, call.arguments ?? {}, signal);
        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: result.text }],
          isError: result.isError,
          timestamp: Date.now(),
        });
      }
    }
    throw new Error("reviewer did not answer within its tool budget");
  };
}

/**
 * Append one JSON line. When the file exceeds `maxBytes`, shift log -> log.1
 * -> ... and drop the oldest, so at most `files` files (about
 * `files * maxBytes`) are kept. Failures are ignored.
 */
export function appendReviewLog(
  path: string,
  entry: Record<string, unknown>,
  config: ReviewLogConfig = DEFAULT_REVIEW_LOG_CONFIG,
) {
  if (!config.enabled) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      // No log yet.
    }
    if (size > config.maxBytes) {
      const name = (n: number) => (n ? `${path}.${n}` : path);
      rmSync(name(config.files - 1), { force: true });
      for (let n = config.files - 2; n >= 0; n--) {
        try {
          renameSync(name(n), name(n + 1));
        } catch {
          // A missing generation is fine.
        }
      }
      // With files: 1 the current file was removed above.
    }
    appendFileSync(path, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n", {
      mode: 0o600,
    });
  } catch {
    // Logging must not block or fail a host command.
  }
}
