import { join } from "node:path";

import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ReviewExec } from "./host-review-tools.ts";

import { REJECTION_INSTRUCTIONS } from "./host-review-prompt.ts";
import {
  appendReviewLog,
  type FileAction,
  type HostReviewConfig,
  forcedAskReason,
  modelReviewer,
  type NetworkAction,
  networkAlwaysAskReason,
  resolveHostReviewConfig,
  type Reviewer,
  type ReviewThinking,
  reviewAction,
  transcriptRecords,
  truncateText,
} from "./host-review.ts";

// After this many reviewer denials in a row, the session falls back to the operator.
const maxDenials = 3;
// Room for the planned action JSON within the reviewer's request.
const contentBytes = 8 * 1024;
const editBytes = 2 * 1024;
const commandBytes = 8 * 1024;
const maxEdits = 20;

export const ACCESS_KINDS = ["read", "write", "domain"] as const;
export type AccessKind = (typeof ACCESS_KINDS)[number];

/** `accessReview`: the host_bash reviewer settings, plus which prompts it may answer. */
export type AccessReviewConfig = HostReviewConfig & Record<AccessKind, boolean>;

export const DEFAULT_ACCESS_REVIEW_CONFIG: AccessReviewConfig = {
  ...resolveHostReviewConfig(undefined, "accessReview"),
  read: true,
  write: true,
  domain: true,
};

/**
 * Validate a global `accessReview` entry. `read`, `write` and `domain` turn
 * review of each kind of prompt on (the default) or off; resolving an already
 * resolved entry gives the same result.
 */
export function resolveAccessReviewConfig(value: unknown): AccessReviewConfig {
  const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  return {
    ...resolveHostReviewConfig(raw, "accessReview"),
    read: raw.read !== false,
    write: raw.write !== false,
    domain: raw.domain !== false,
  };
}

/** `path` is the file the tool opens; `requested` the path as given, made absolute. */
type FileTarget = { path: string; requested?: string };

export type AccessCall =
  | ({ tool: "read"; offset?: number; limit?: number } & FileTarget)
  | ({ tool: "write"; content: string } & FileTarget)
  | ({ tool: "edit"; edits: { oldText: string; newText: string }[] } & FileTarget)
  | { tool: "network_access"; host: string; via: string; command: string };

const kindOf = (call: AccessCall): AccessKind =>
  call.tool === "read" ? "read" : call.tool === "network_access" ? "domain" : "write";

/** The planned action JSON for one blocked call. Paths are already resolved. */
export function accessAction(call: AccessCall, cwd: string): FileAction | NetworkAction {
  if (call.tool === "network_access") {
    return {
      tool: "network_access",
      host: call.host,
      cwd,
      outside: "allowedDomains",
      trigger: { tool: call.via, command: truncateText(call.command, commandBytes) },
    };
  }
  const base = {
    tool: call.tool,
    path: call.path,
    ...(call.requested && call.requested !== call.path && { requested_path: call.requested }),
    cwd,
    sandbox_permissions: "require_escalated" as const,
    outside: call.tool === "read" ? ("allowRead" as const) : ("allowWrite" as const),
  };
  if (call.tool === "read") {
    return {
      ...base,
      ...(typeof call.offset === "number" && { offset: call.offset }),
      ...(typeof call.limit === "number" && { limit: call.limit }),
    };
  }
  if (call.tool === "write") {
    const content = typeof call.content === "string" ? call.content : "";
    return {
      ...base,
      content: truncateText(content, contentBytes),
      content_bytes: Buffer.byteLength(content),
    };
  }
  const edits = Array.isArray(call.edits) ? call.edits : [];
  const text = (value: unknown) => truncateText(typeof value === "string" ? value : "", editBytes);
  return {
    ...base,
    edits: edits
      .slice(0, maxEdits)
      .map((edit) => ({ oldText: text(edit?.oldText), newText: text(edit?.newText) })),
  };
}

/**
 * A reason `call` must go to the operator, checked on the whole call before
 * it is cut down for the reviewer: the mandatory checks see the full command,
 * and an edit whose replacements would not all be shown is never reviewed,
 * since an allow applies every one of them. (Long text inside a shown
 * replacement or a write is cut in the middle with a marker the reviewer sees.)
 */
export function accessAlwaysAskReason(call: AccessCall, action: FileAction | NetworkAction) {
  if (call.tool === "network_access") return networkAlwaysAskReason(call.command);
  if (call.tool === "edit" && Array.isArray(call.edits) && call.edits.length > maxEdits)
    return `more than ${maxEdits} replacements in one edit`;
  return forcedAskReason(action);
}

export type AccessReviewResult =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "ask" };

export type AccessReviewDeps = {
  /** Builds the reviewer for the configured model. */
  reviewer?: (ctx: ExtensionContext, model: string, thinking: ReviewThinking) => Reviewer;
  /** Bounded JSONL log of auto-review decisions. */
  logFile?: string;
  /** Runs the reviewer's read and ls in the sandbox, read-only and offline. */
  reviewExec?: ReviewExec;
};

const label = (action: FileAction | NetworkAction) =>
  action.tool === "network_access"
    ? `network access to ${JSON.stringify(action.host)}`
    : `${action.tool} ${JSON.stringify(action.path)}`;

const what = (action: FileAction | NetworkAction) =>
  action.tool === "network_access"
    ? `network access to "${action.host}"`
    : `${action.tool} access to "${action.path}"`;

/**
 * Auto-review for sandbox permission prompts (blocked read/write/edit calls
 * and domains), built on the host_bash reviewer. A deny blocks the call;
 * anything but allow or deny falls back to the normal permission prompt. What
 * an allow grants is up to the caller.
 */
export function createAccessReview(
  config: (cwd: string) => AccessReviewConfig,
  deps: AccessReviewDeps = {},
) {
  const makeReviewer = deps.reviewer ?? modelReviewer;
  const logFile = () => deps.logFile ?? join(getAgentDir(), "access-review.log");
  const newSession = (id: string | undefined) => ({
    id: id ?? "",
    lifetime: new AbortController(),
    denials: 0,
    paused: false,
  });
  let session = newSession(undefined);

  const showStatus = (ctx: ExtensionContext) => {
    const review = config(ctx.cwd);
    if (review.error)
      return ctx.ui?.setStatus?.("access-review", "access: human (review config error)");
    const kinds = ACCESS_KINDS.filter((kind) => review[kind]);
    if (review.mode !== "auto" || !kinds.length)
      return ctx.ui?.setStatus?.("access-review", undefined);
    ctx.ui?.setStatus?.(
      "access-review",
      session.paused
        ? "access: human (auto-review paused)"
        : `access: auto-review ${kinds.join("/")} (${review.model})`,
    );
  };

  return {
    /** Review one call that would prompt; "ask" means show the prompt. */
    async review(ctx: ExtensionContext, call: AccessCall): Promise<AccessReviewResult> {
      const review = config(ctx.cwd);
      // Only where the operator could be asked instead.
      if (
        review.mode !== "auto" ||
        !review.model ||
        !review[kindOf(call)] ||
        session.paused ||
        !ctx.hasUI
      )
        return { decision: "ask" };
      const active = session;
      const action = accessAction(call, ctx.cwd);
      const signals = [active.lifetime.signal];
      if (ctx.signal) signals.push(ctx.signal);
      const cancel = AbortSignal.any(signals);
      const cancelled = { decision: "deny" as const, reason: "Review cancelled." };
      let verdict;
      try {
        verdict = await reviewAction(
          makeReviewer(ctx, review.model, review.thinking),
          review,
          action,
          transcriptRecords(ctx.sessionManager?.getBranch?.() ?? []),
          deps.reviewExec,
          cancel,
          accessAlwaysAskReason(call, action),
        );
      } catch {
        // Cancelled: the operation or session ended; grant nothing.
        return cancelled;
      }
      if (active !== session || cancel.aborted) return cancelled;
      appendReviewLog(
        logFile(),
        {
          session: active.id,
          model: review.model,
          cwd: ctx.cwd,
          tool: action.tool,
          ...(action.tool === "network_access"
            ? { host: action.host, command: action.trigger.command.slice(0, 2000) }
            : { path: action.path }),
          ...verdict,
        },
        review.log,
      );
      if (verdict.decision === "allow") {
        active.denials = 0;
        ctx.ui.notify(
          `${label(action)} auto-approved (${review.model}): ${verdict.reason}`,
          "info",
        );
        return { decision: "allow" };
      }
      if (verdict.decision === "deny") {
        active.denials++;
        if (active.denials >= maxDenials) active.paused = true;
        ctx.ui.notify(
          `${label(action)} denied by auto-review: ${verdict.reason}` +
            (active.paused
              ? `\nAccess auto-review paused for this session after ${maxDenials} denials in a row; you will be asked instead.`
              : ""),
          "warning",
        );
        showStatus(ctx);
        return {
          decision: "deny",
          reason:
            `Sandbox: ${what(action)} denied by the automatic reviewer: ` +
            `${verdict.reason} ${REJECTION_INSTRUCTIONS}`,
        };
      }
      ctx.ui.notify(`${label(action)}: auto-review asks you to decide: ${verdict.reason}`, "info");
      return { decision: "ask" };
    },
    /** The operator granted a prompt; a run of denials is broken. */
    operatorAnswered() {
      session.denials = 0;
    },
    start(ctx: ExtensionContext) {
      session.lifetime.abort();
      session = newSession(ctx.sessionManager?.getSessionId?.());
      showStatus(ctx);
      const error = config(ctx.cwd).error;
      if (error)
        ctx.ui?.notify?.(
          `Access auto-review is off: ${error}. Every blocked read, write and domain is prompted.`,
          "warning",
        );
    },
    stop(ctx?: ExtensionContext) {
      session.lifetime.abort();
      session = newSession(undefined);
      ctx?.ui?.setStatus?.("access-review", undefined);
    },
  };
}
