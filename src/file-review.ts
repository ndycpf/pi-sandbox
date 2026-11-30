import { join } from "node:path";

import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ReviewExec } from "./host-review-tools.ts";

import { REJECTION_INSTRUCTIONS } from "./host-review-prompt.ts";
import {
  appendReviewLog,
  type FileAction,
  type HostReviewConfig,
  modelReviewer,
  type Reviewer,
  type ReviewThinking,
  reviewCommand,
  transcriptRecords,
  truncateText,
} from "./host-review.ts";

// After this many reviewer denials in a row, the session falls back to the operator.
const maxDenials = 3;
// Room for the planned action JSON within the reviewer's request.
const contentBytes = 8 * 1024;
const editBytes = 2 * 1024;
const maxEdits = 20;

export type FileToolCall =
  | { tool: "read"; path: string; offset?: number; limit?: number }
  | { tool: "write"; path: string; content: string }
  | { tool: "edit"; path: string; edits: { oldText: string; newText: string }[] };

/** The planned action JSON for one read, write or edit at a resolved `path`. */
export function fileAction(call: FileToolCall, cwd: string): FileAction {
  const base = {
    tool: call.tool,
    path: call.path,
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
    ...(edits.length > maxEdits && { content_bytes: Buffer.byteLength(JSON.stringify(edits)) }),
  };
}

export type FileReviewResult =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "ask" };

export type FileReviewDeps = {
  /** Builds the reviewer for the configured model. */
  reviewer?: (ctx: ExtensionContext, model: string, thinking: ReviewThinking) => Reviewer;
  /** Bounded JSONL log of auto-review decisions. */
  logFile?: string;
  /** Runs the reviewer's read and ls in the sandbox, read-only and offline. */
  reviewExec?: ReviewExec;
};

const label = (action: FileAction) => `${action.tool} ${JSON.stringify(action.path)}`;

/**
 * Auto-review for read/write/edit calls outside the path rules, built on the
 * host_bash reviewer. An allow lets that one call through and grants nothing;
 * a deny blocks it; anything else falls back to the normal permission prompt.
 */
export function createFileReview(
  config: (cwd: string) => HostReviewConfig,
  deps: FileReviewDeps = {},
) {
  const makeReviewer = deps.reviewer ?? modelReviewer;
  const logFile = () => deps.logFile ?? join(getAgentDir(), "file-review.log");
  let session: { id: string; lifetime: AbortController; denials: number; paused?: boolean } =
    newSession(undefined);

  function newSession(id: string | undefined) {
    return { id: id ?? "", lifetime: new AbortController(), denials: 0 };
  }

  const showStatus = (ctx: ExtensionContext) => {
    const review = config(ctx.cwd);
    if (review.error)
      return ctx.ui?.setStatus?.("file-review", "files: human (review config error)");
    if (review.mode !== "auto") return ctx.ui?.setStatus?.("file-review", undefined);
    ctx.ui?.setStatus?.(
      "file-review",
      session.paused ? "files: human (auto-review paused)" : `files: auto-review (${review.model})`,
    );
  };

  return {
    /**
     * Review one blocked call. Only runs where the operator could be asked
     * instead, since the reviewer can hand the decision back.
     */
    async review(ctx: ExtensionContext, call: FileToolCall): Promise<FileReviewResult> {
      const review = config(ctx.cwd);
      if (review.mode !== "auto" || !review.model || session.paused || !ctx.hasUI)
        return { decision: "ask" };
      const active = session;
      const action = fileAction(call, ctx.cwd);
      const signals = [active.lifetime.signal];
      if (ctx.signal) signals.push(ctx.signal);
      const cancel = AbortSignal.any(signals);
      let verdict;
      try {
        verdict = await reviewCommand(
          makeReviewer(ctx, review.model, review.thinking),
          review,
          action,
          transcriptRecords(ctx.sessionManager?.getBranch?.() ?? []),
          deps.reviewExec,
          cancel,
        );
      } catch {
        // Cancelled: the operation or session ended; grant nothing.
        return { decision: "deny", reason: "Review cancelled." };
      }
      if (active !== session || cancel.aborted)
        return { decision: "deny", reason: "Review cancelled." };
      appendReviewLog(
        logFile(),
        {
          session: active.id,
          model: review.model,
          cwd: ctx.cwd,
          tool: action.tool,
          path: action.path,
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
        const paused = active.denials >= maxDenials;
        if (paused) active.paused = true;
        ctx.ui.notify(
          `${label(action)} denied by auto-review: ${verdict.reason}` +
            (paused
              ? `\nFile auto-review paused for this session after ${maxDenials} denials in a row; you will be asked instead.`
              : ""),
          "warning",
        );
        showStatus(ctx);
        return {
          decision: "deny",
          reason:
            `Sandbox: ${action.tool} access to "${action.path}" denied by the automatic reviewer: ` +
            `${verdict.reason} ${REJECTION_INSTRUCTIONS}`,
        };
      }
      ctx.ui.notify(`${label(action)}: auto-review asks you to decide: ${verdict.reason}`, "info");
      return { decision: "ask" };
    },
    /** The operator answered a prompt; a run of denials is broken. */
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
          `File auto-review is off: ${error}. Every blocked read and write is prompted.`,
          "warning",
        );
    },
    stop(ctx?: ExtensionContext) {
      session.lifetime.abort();
      session = newSession(undefined);
      ctx?.ui?.setStatus?.("file-review", undefined);
    },
  };
}
