import { spawn } from "node:child_process";

import { createSandboxManager } from "@carderne/sandbox-runtime";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createBashToolDefinition,
  getShellConfig,
  isToolCallEventType,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import type { SpawnedTask } from "./background-session.ts";

import {
  type AccessCall,
  type AccessReviewDeps,
  createAccessReview,
  resolveAccessReviewConfig,
} from "./access-review.ts";
import { createBackgroundSession } from "./background-session.ts";
import { BACKGROUND_TOOL } from "./background-tool.ts";
import {
  addDomainToConfig,
  addReadPathToConfig,
  addWritePathToConfig,
  getConfigPaths,
  loadConfig,
  resolveBackgroundBashConfig,
  resolveHostBashConfig,
} from "./config.ts";
import { registerHostBash } from "./host-bash.ts";
import {
  canonicalizePath,
  decideWritePolicy,
  domainIsAllowed,
  extractDomainsFromCommand,
  matchesPattern,
  resolveToolTarget,
  resolveWritePermission,
} from "./policy.ts";
import {
  createReviewSandbox,
  createSandboxedBashOps,
  initializeSandbox,
  spawnSandboxed,
  updateSandboxConfig,
  resolveAllowances,
  type SessionAllowances,
  supportsNodeEnvProxy,
  supportsSandboxPlatform,
  clearSessionAllowances,
} from "./sandbox-runtime.ts";
import { SettleGate } from "./settle-gate.ts";
import {
  cancelPermissionPrompts,
  resetPermissionPrompts,
  formatSandboxConfiguration,
  formatSandboxStatus,
  type PermissionPromptResult,
  promptDomainBlock,
  promptReadBlock,
  showPermissionPrompt,
  promptWriteBlock,
  warnIfAllDomainsAllowed,
  warnIfLinuxUnenforcedGlobs,
} from "./ui.ts";

export type SandboxExtensionDeps = {
  /** Overrides for the permission-prompt auto-reviewer (tests). */
  accessReview?: AccessReviewDeps;
};

export function createSandboxExtension(deps: SandboxExtensionDeps = {}) {
  return (pi: ExtensionAPI) => sandboxExtension(pi, deps);
}

export default createSandboxExtension();

function sandboxExtension(pi: ExtensionAPI, deps: SandboxExtensionDeps) {
  const sandboxManager = createSandboxManager();
  const reviewSandbox = createReviewSandbox(sandboxManager);
  pi.registerFlag("no-sandbox", {
    description: "Disable OS-level sandboxing for bash commands",
    type: "boolean",
    default: false,
  });

  // localBash supplies the tool metadata (name, description, params) via the spread
  // below. Its execute method is always overridden, and each invocation rebuilds the
  // bash tool against the session cwd, so this cwd is never used to run commands.
  const localBash = createBashToolDefinition(process.cwd());

  let sandboxEnabled = false;
  let sandboxInitialized = false;
  // Registered on session start only when global config enables it.
  let hostBash: ReturnType<typeof registerHostBash> | undefined;
  let projectTrusted = false;
  const allowances: SessionAllowances = { domains: [], readPaths: [], writePaths: [] };
  // accessReview is global-only, so project trust does not change it.
  // The auto-reviewer reads through the sandbox, read-only and offline.
  const accessReview = createAccessReview(
    (cwd) => resolveAccessReviewConfig(loadConfig(cwd, false).accessReview),
    { reviewExec: reviewSandbox.exec, ...deps.accessReview },
  );
  const backgroundConfig = (cwd: string) =>
    resolveBackgroundBashConfig(loadConfig(cwd, projectTrusted).backgroundBash);
  // Long-running tasks belong to this session and this sandbox: they are
  // stopped on shutdown and whenever the sandbox is turned on or off.
  // Foreground bash waits for a sandbox change to finish before it decides
  // whether to wrap its command, so it never runs unsandboxed while the
  // sandbox is being turned on.
  const sandboxChange = new SettleGate();
  // Turning the sandbox on reports a failed initialization to the commands
  // that waited for it, so they are refused instead of running on the host.
  let lastInitError = "unknown error";
  const changeSandbox = async (
    kind: "enable" | "disable",
    change: () => Promise<boolean>,
  ): Promise<boolean> => {
    const leave = sandboxChange.enter();
    let ok = false;
    try {
      ok = await background.whileStopped(change);
      return ok;
    } finally {
      leave(
        kind === "enable" && !ok ? `the sandbox failed to start (${lastInitError})` : undefined,
      );
    }
  };
  const background = createBackgroundSession(pi, {
    config: backgroundConfig,
    spawn: spawnBackground,
  });

  const effectiveAllowances = (cwd: string) =>
    resolveAllowances(loadConfig(cwd, projectTrusted), allowances);
  const effectiveDomains = (cwd: string) => effectiveAllowances(cwd).domains;
  const effectiveReadPaths = (cwd: string) => effectiveAllowances(cwd).readPaths;
  const effectiveWritePaths = (cwd: string) => effectiveAllowances(cwd).writePaths;

  async function refreshSandbox(cwd: string): Promise<void> {
    if (!sandboxInitialized) return;
    try {
      updateSandboxConfig(sandboxManager, loadConfig(cwd, projectTrusted), allowances, cwd);
    } catch (error) {
      console.error(`Warning: Failed to update sandbox configuration: ${error}`);
    }
  }

  async function applyChoice(
    choice: Exclude<PermissionPromptResult["action"], "abort">,
    kind: "domain" | "read" | "write",
    value: string,
    cwd: string,
  ): Promise<void> {
    const { globalPath, projectPath } = getConfigPaths(cwd);
    const target = choice === "project" ? projectPath : globalPath;

    try {
      if (kind === "domain") {
        if (!allowances.domains.includes(value)) allowances.domains.push(value);
        if (choice !== "session") addDomainToConfig(target, value);
      } else if (kind === "read") {
        if (!allowances.readPaths.includes(value)) allowances.readPaths.push(value);
        if (choice !== "session") addReadPathToConfig(target, value);
      } else {
        if (!allowances.writePaths.includes(value)) allowances.writePaths.push(value);
        if (choice !== "session") addWritePathToConfig(target, value);
      }
    } catch (error) {
      // The grant still applies for this session (allowances updated above);
      // only persistence failed. Surface it instead of wiping the config.
      console.error(`Warning: ${error instanceof Error ? error.message : error}`);
    }
    await refreshSandbox(cwd);
  }

  function updateStatus(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
    config: ReturnType<typeof loadConfig>,
  ) {
    ctx.ui.setStatus("sandbox", ctx.ui.theme.fg("accent", formatSandboxStatus(config)));
  }

  async function enableSandbox(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
    setProxyEnvironment: boolean,
  ): Promise<boolean> {
    if (sandboxEnabled) {
      ctx.ui.notify("Sandbox is already enabled", "info");
      return false;
    }

    const config = loadConfig(ctx.cwd, projectTrusted);
    const platform = process.platform;
    if (!supportsSandboxPlatform(platform)) {
      ctx.ui.notify(`Sandbox not supported on ${platform}`, "warning");
      return false;
    }

    hostBash?.start(ctx);
    accessReview.start(ctx);
    // Tasks started while the sandbox was off must not keep running
    // unsandboxed, and none may start until it is on.
    return changeSandbox("enable", async () => {
      try {
        await initializeSandbox(sandboxManager, config, allowances, ctx.cwd);
        if (setProxyEnvironment && supportsNodeEnvProxy(process.versions.node)) {
          process.env.NODE_USE_ENV_PROXY ??= "1";
        }
        resetPermissionPrompts(pi);
        sandboxEnabled = true;
        sandboxInitialized = true;
        warnIfAllDomainsAllowed(ctx, config);
        warnIfLinuxUnenforcedGlobs(ctx, config);
        updateStatus(ctx, config);
        return true;
      } catch (error) {
        sandboxEnabled = false;
        lastInitError = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(
          `Sandbox initialization failed: ${error instanceof Error ? error.message : error}`,
          "error",
        );
        return false;
      }
    });
  }

  async function disableSandbox(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
  ): Promise<boolean> {
    if (!sandboxEnabled) {
      ctx.ui.notify("Sandbox is already disabled", "info");
      return false;
    }

    hostBash?.stop();
    accessReview.stop(ctx);
    cancelPermissionPrompts(pi);
    // No task may start while the sandbox is torn down.
    return changeSandbox("disable", async () => {
      if (sandboxInitialized) {
        try {
          await reviewSandbox.reset();
          await sandboxManager.reset();
        } catch {
          // Ignore cleanup errors.
        }
      }
      sandboxEnabled = false;
      sandboxInitialized = false;
      clearSessionAllowances(allowances);
      ctx.ui.setStatus("sandbox", "");
      return true;
    });
  }

  async function toggleSandbox(ctx: Parameters<typeof warnIfAllDomainsAllowed>[0]): Promise<void> {
    if (sandboxEnabled) {
      if (await disableSandbox(ctx)) ctx.ui.notify("Sandbox disabled", "info");
      return;
    }
    if (await enableSandbox(ctx, false)) ctx.ui.notify("Sandbox enabled", "info");
  }

  async function requestAccess({
    kind,
    target,
    ctx,
    reason,
    signal,
  }: {
    kind: "domain" | "read" | "write";
    target: string;
    ctx: Parameters<typeof showPermissionPrompt>[1];
    reason?: string;
    signal?: AbortSignal;
  }) {
    const config = loadConfig(ctx.cwd, projectTrusted);
    const configKey =
      kind === "domain" ? "allowedDomains" : kind === "read" ? "allowRead" : "allowWrite";
    const title = `Add ${target} to ${configKey}?`;
    const choice = await showPermissionPrompt(
      pi,
      ctx,
      reason ? `${title}\nReason: ${reason}` : title,
      target,
      (value) => {
        if (!value) return "Rule cannot be empty.";
        const matches =
          kind === "domain"
            ? domainIsAllowed(target, [value])
            : matchesPattern(target, [value], ctx.cwd);
        return matches ? null : `Rule must match "${target}".`;
      },
      config.permissionPromptTimeoutSeconds,
    );
    if (signal?.aborted) throw new Error("Access request cancelled.");
    if (choice.action !== "abort") {
      await applyChoice(choice.action, kind, choice.value, ctx.cwd);
    }
    return choice;
  }

  function registerAccessTools() {
    pi.registerTool({
      name: "sandbox_status",
      label: "Sandbox status",
      description:
        "Inspect sandbox enabled state, effective allow and deny rules, and session-only grants. " +
        "Relative filesystem rules are resolved against cwd. Write access also grants read access; " +
        "denyWrite and deniedDomains override allows, while allowRead overrides denyRead.",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        const config = loadConfig(ctx.cwd, projectTrusted);
        const effective = resolveAllowances(config, allowances);
        const status = {
          enabled: sandboxEnabled,
          cwd: ctx.cwd,
          network: {
            disabled: config.network?.disabled ?? false,
            allowedDomains: effective.domains,
            deniedDomains: config.network?.deniedDomains ?? [],
          },
          filesystem: {
            disabled: config.filesystem?.disabled ?? false,
            allowRead: effective.readPaths,
            allowWrite: effective.writePaths,
            denyRead: config.filesystem?.denyRead ?? [],
            denyWrite: config.filesystem?.denyWrite ?? [],
          },
          sessionGrants: {
            domains: [...allowances.domains],
            readPaths: [...allowances.readPaths],
            writePaths: [...allowances.writePaths],
          },
        };
        return {
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
          details: status,
        };
      },
    });
    pi.registerTool({
      name: "sandbox_request_access",
      label: "Request sandbox access",
      description:
        "Request user approval for read or write access to a path, or network access to a domain. " +
        "Use sandbox_status to inspect current permissions. Already-allowed access does not prompt.",
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("domain")]),
        target: Type.String({ minLength: 1, description: "Filesystem path or domain hostname" }),
        reason: Type.String({ minLength: 1, description: "Why this access is needed" }),
      }),
      async execute(_id, { kind, target: input, reason }, signal, _onUpdate, ctx) {
        if (!input.trim() || !reason.trim())
          throw new Error("Target and reason must not be empty.");
        if (signal?.aborted) throw new Error("Access request cancelled.");
        const target = kind === "domain" ? input.trim() : canonicalizePath(input, ctx.cwd);
        const config = loadConfig(ctx.cwd, projectTrusted);
        if (
          (kind === "write" &&
            matchesPattern(target, config.filesystem?.denyWrite ?? [], ctx.cwd)) ||
          (kind === "domain" &&
            !config.network?.disabled &&
            domainIsAllowed(target, config.network?.deniedDomains ?? []))
        ) {
          throw new Error(`Sandbox: ${kind} access to "${target}" is explicitly denied.`);
        }
        const effective = resolveAllowances(config, allowances);
        const alreadyAllowed =
          kind === "domain"
            ? Boolean(config.network?.disabled) || domainIsAllowed(target, effective.domains)
            : matchesPattern(
                target,
                kind === "read" ? effective.readPaths : effective.writePaths,
                ctx.cwd,
              );
        if (alreadyAllowed) {
          return {
            content: [
              { type: "text", text: `Access already allowed: ${kind} ${JSON.stringify(target)}.` },
            ],
            details: { kind, target, alreadyAllowed: true },
          };
        }
        if (!ctx.hasUI) throw new Error("Sandbox access requests require an approval UI.");
        const choice = await requestAccess({ kind, target, ctx, reason, signal });
        if (choice.action === "abort")
          throw new Error(`Sandbox access request denied for "${target}".`);
        return {
          content: [
            {
              type: "text",
              text:
                `Access approved: ${kind} ${JSON.stringify(target)}.\n` +
                `Rule: ${JSON.stringify(choice.value)}\nScope: ${choice.action}`,
            },
          ],
          details: { kind, target, rule: choice.value, scope: choice.action },
        };
      },
    });
  }

  async function spawnBackground(command: string, ctx: ExtensionContext): Promise<SpawnedTask> {
    const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted });
    const prefix = settings.getShellCommandPrefix();
    const full = prefix ? `${prefix}\n${command}` : command;
    if (sandboxEnabled && sandboxInitialized) {
      const child = await spawnSandboxed(sandboxManager, full, ctx.cwd, {
        shellPath: settings.getShellPath(),
        sshProxy: loadConfig(ctx.cwd, projectTrusted).network?.sshProxy !== false,
        env: process.env,
      });
      // Linux deny rules rely on mount points the runtime keeps until this runs.
      return { kind: "sandbox", child, cleanup: () => sandboxManager.cleanupAfterCommand() };
    }
    // With the sandbox off, ordinary bash is unsandboxed too.
    const { shell, args } = getShellConfig(settings.getShellPath());
    const child = spawn(shell, [...args, full], {
      cwd: ctx.cwd,
      env: process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { kind: "unsandboxed", child };
  }

  pi.registerTool({
    ...localBash,
    label: "bash (sandboxed)",
    async execute(id, params, signal, onUpdate, ctx) {
      const failure = await sandboxChange.settled();
      if (failure) {
        throw new Error(
          `Command not run: ${failure} while it waited to start. Nothing was executed.`,
        );
      }
      const runBash = () => {
        const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted });
        const userShellPath = settings.getShellPath();
        return createBashToolDefinition(ctx.cwd, {
          operations:
            sandboxEnabled && sandboxInitialized
              ? createSandboxedBashOps(
                  sandboxManager,
                  userShellPath,
                  loadConfig(ctx.cwd, projectTrusted).network?.sshProxy !== false,
                )
              : undefined,
          commandPrefix: settings.getShellCommandPrefix(),
          shellPath: userShellPath,
        }).execute(id, params, signal, onUpdate, ctx);
      };

      try {
        return await runBash();
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("Operation not permitted")) {
          throw error;
        }
        return {
          content: [
            {
              type: "text",
              text: `Error: Command failed with OS-level sandbox restriction: ${error.message}`,
            },
          ],
          details: {},
        };
      }
    },
  });

  pi.on("user_bash", async (event, ctx) => {
    const failure = await sandboxChange.settled();
    if (failure) {
      return {
        result: {
          output: `Command not run: ${failure} while it waited to start.`,
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      };
    }
    if (!sandboxEnabled || !sandboxInitialized) return;

    const userShellPath = SettingsManager.create(ctx.cwd, undefined, {
      projectTrusted,
    }).getShellPath();
    const config = loadConfig(ctx.cwd, projectTrusted);
    if (config.sandboxUserShell === false) return;
    if (!config.network?.disabled) {
      for (const domain of extractDomainsFromCommand(event.command)) {
        if (!domainIsAllowed(domain, effectiveDomains(ctx.cwd))) {
          const choice = await promptDomainBlock(
            pi,
            ctx,
            domain,
            config.permissionPromptTimeoutSeconds,
          );
          if (choice.action === "abort") {
            return {
              result: {
                output: `Blocked: "${domain}" is not in allowedDomains. Use /sandbox to review your config.`,
                exitCode: 1,
                cancelled: false,
                truncated: false,
              },
            };
          }
          await applyChoice(choice.action, "domain", choice.value, ctx.cwd);
        }
      }
    }
    return {
      operations: createSandboxedBashOps(
        sandboxManager,
        userShellPath,
        loadConfig(ctx.cwd, projectTrusted).network?.sshProxy !== false,
      ),
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!sandboxEnabled) return;
    const config = loadConfig(ctx.cwd, projectTrusted);
    if (!config.enabled) return;
    const { projectPath, globalPath } = getConfigPaths(ctx.cwd);

    const bashCommand = isToolCallEventType("bash", event)
      ? event.input.command
      : event.toolName === BACKGROUND_TOOL &&
          (event.input as { action?: string }).action === "start" &&
          typeof (event.input as { command?: unknown }).command === "string"
        ? (event.input as { command: string }).command
        : undefined;
    if (sandboxInitialized && !config.network?.disabled && bashCommand !== undefined) {
      for (const domain of extractDomainsFromCommand(bashCommand)) {
        if (!domainIsAllowed(domain, effectiveDomains(ctx.cwd))) {
          // A denied domain stays blocked by the proxy whatever is granted,
          // so it is left to the operator, as before.
          if (!domainIsAllowed(domain, config.network?.deniedDomains ?? [])) {
            const verdict = await accessReview.review(ctx, {
              tool: "network_access",
              host: domain,
              via: event.toolName,
              command: bashCommand,
            });
            if (verdict.decision === "deny") return { block: true, reason: verdict.reason };
            if (verdict.decision === "allow") {
              // The sandbox proxy enforces allowedDomains, so letting the command
              // through needs a grant: this exact host, for this session only.
              await applyChoice("session", "domain", domain, ctx.cwd);
              continue;
            }
          }
          const choice = await promptDomainBlock(
            pi,
            ctx,
            domain,
            config.permissionPromptTimeoutSeconds,
          );
          if (choice.action === "abort") {
            return {
              block: true,
              reason: `Network access to "${domain}" is blocked (not in allowedDomains).`,
            };
          }
          accessReview.operatorAnswered();
          await applyChoice(choice.action, "domain", choice.value, ctx.cwd);
        }
      }
    }

    if (isToolCallEventType("read", event)) {
      const target = resolveToolTarget(event.input.path, ctx.cwd, "read");
      if ("error" in target) return { block: true, reason: target.error };
      const { path, requested } = target;
      if (!matchesPattern(path, effectiveReadPaths(ctx.cwd), ctx.cwd)) {
        const { offset, limit } = event.input;
        const verdict = await accessReview.review(ctx, {
          tool: "read",
          path,
          requested,
          offset,
          limit,
        });
        if (verdict.decision === "deny") return { block: true, reason: verdict.reason };
        if (verdict.decision === "ask") {
          const choice = await promptReadBlock(
            pi,
            ctx,
            path,
            config.permissionPromptTimeoutSeconds,
          );
          if (choice.action === "abort") {
            return { block: true, reason: `Sandbox: read access denied for "${path}"` };
          }
          accessReview.operatorAnswered();
          await applyChoice(choice.action, "read", choice.value, ctx.cwd);
        }
      }
      // Only now that reading the path is allowed may the agent learn it is
      // missing; Pi would otherwise try other spellings of the name.
      if (target.missing) return { block: true, reason: `Sandbox: "${requested}" does not exist.` };
      return;
    }

    if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
      const target = resolveToolTarget(
        (event.input as { path: string }).path,
        ctx.cwd,
        isToolCallEventType("write", event) ? "write" : "edit",
      );
      if ("error" in target) return { block: true, reason: target.error };
      const { path, requested } = target;
      const call: AccessCall = isToolCallEventType("write", event)
        ? { tool: "write", path, requested, content: event.input.content }
        : {
            tool: "edit",
            path,
            requested,
            edits: (event.input as { edits: { oldText: string; newText: string }[] }).edits,
          };
      const allowWrite = effectiveWritePaths(ctx.cwd);
      const denyWrite = config.filesystem?.denyWrite ?? [];
      // Only a call that would prompt is reviewed; denyWrite is never reviewed.
      if (decideWritePolicy(path, allowWrite, denyWrite, ctx.cwd) === "prompt") {
        const verdict = await accessReview.review(ctx, call);
        if (verdict.decision === "allow") return;
        if (verdict.decision === "deny") return { block: true, reason: verdict.reason };
      }
      const writePermission = await resolveWritePermission({
        path,
        allowWrite,
        denyWrite,
        baseCwd: ctx.cwd,
        prompt: async (path) => {
          const choice = await promptWriteBlock(
            pi,
            ctx,
            path,
            config.permissionPromptTimeoutSeconds,
          );
          if (choice.action !== "abort") accessReview.operatorAnswered();
          return choice;
        },
        saveWritePermission: (choice, value) => applyChoice(choice, "write", value, ctx.cwd),
      });
      if (writePermission.action === "deny") {
        return {
          block: true,
          reason:
            `Sandbox: write access denied for "${path}" (in denyWrite). ` +
            `To change this, edit denyWrite in:\n  ${projectPath}\n  ${globalPath}`,
        };
      }
      if (writePermission.action === "abort") {
        return {
          block: true,
          reason: `Sandbox: write access denied for "${path}" (not in allowWrite)`,
        };
      }
      if (writePermission.action === "granted") {
        return;
      }
    }
  });

  pi.on("session_start", async (event, ctx) => {
    // No task may start until the new session's sandbox is set up.
    const release = background.tasks.hold();
    const leave = sandboxChange.enter();
    try {
      await startSession(event, ctx);
    } finally {
      leave();
      release();
    }
  });

  async function startSession(_event: unknown, ctx: ExtensionContext) {
    hostBash?.stop();
    await background.tasks.stopAll();
    projectTrusted = ctx.isProjectTrusted();
    if (loadConfig(ctx.cwd, projectTrusted).enableAccessRequestTool === true) {
      registerAccessTools();
    }
    if (!hostBash && loadConfig(ctx.cwd, projectTrusted).hostBash?.enabled === true) {
      hostBash = registerHostBash(
        pi,
        () => sandboxEnabled && sandboxInitialized,
        // hostBash is global-only, so project trust does not change it.
        (cwd) => resolveHostBashConfig(loadConfig(cwd, false).hostBash),
        // The auto-reviewer reads through the sandbox, read-only and offline.
        {
          reviewExec: reviewSandbox.exec,
          background: { tasks: background.tasks, limits: backgroundConfig },
        },
      );
    }
    const startupConfig = loadConfig(ctx.cwd, projectTrusted);
    background.attach(ctx, {
      enabled: startupConfig.backgroundBash?.enabled === true,
      hostBackground:
        startupConfig.hostBash?.enabled === true && startupConfig.hostBash.allowBackground === true,
    });
    if (pi.getFlag("no-sandbox") as boolean) {
      sandboxEnabled = false;
      ctx.ui.notify("Sandbox disabled via --no-sandbox", "warning");
      return;
    }
    if (!loadConfig(ctx.cwd, projectTrusted).enabled) {
      sandboxEnabled = false;
      ctx.ui.notify("Sandbox disabled via config", "info");
      return;
    }
    if (sandboxEnabled) {
      hostBash?.start(ctx);
      accessReview.start(ctx);
    }
    await enableSandbox(ctx, true);
  }

  pi.on("session_shutdown", async () => {
    hostBash?.stop();
    accessReview.stop();
    cancelPermissionPrompts(pi);
    await background.detach();
    if (!sandboxInitialized) return;
    try {
      await reviewSandbox.reset();
      await sandboxManager.reset();
    } catch {
      // Ignore cleanup errors.
    }
  });

  pi.registerShortcut(Key.alt("s"), {
    description: "Toggle sandbox on/off for this session",
    handler: toggleSandbox,
  });

  pi.registerCommand("sandbox-enable", {
    description: "Enable the sandbox for this session",
    handler: async (_args, ctx) => {
      if (await enableSandbox(ctx, false)) ctx.ui.notify("Sandbox enabled", "info");
    },
  });

  pi.registerCommand("sandbox-disable", {
    description: "Disable the sandbox for this session",
    handler: async (_args, ctx) => {
      if (await disableSandbox(ctx)) ctx.ui.notify("Sandbox disabled", "info");
    },
  });

  pi.registerCommand("sandbox-allow", {
    description: "Prompt to allow a domain or read/write access to a file path",
    handler: async (args, ctx) => {
      const [kind, ...targetParts] = args.trim().split(/\s+/);
      const targetArg = targetParts.join(" ");

      if ((kind !== "domain" && kind !== "read" && kind !== "write") || !targetArg) {
        ctx.ui.notify("Usage: /sandbox-allow <domain|read|write> <domain-or-path>", "error");
        return;
      }

      const target = kind === "domain" ? targetArg : canonicalizePath(targetArg, ctx.cwd);
      const configKey =
        kind === "domain" ? "allowedDomains" : kind === "read" ? "allowRead" : "allowWrite";
      const choice = await requestAccess({ kind, target, ctx });
      if (choice.action === "abort") {
        ctx.ui.notify("Allow cancelled", "info");
        return;
      }

      ctx.ui.notify(`Added ${choice.value} to ${configKey}`, "info");
    },
  });

  pi.registerCommand("sandbox", {
    description: "Show sandbox configuration",
    handler: async (_args, ctx) => {
      if (!sandboxEnabled) {
        ctx.ui.notify("Sandbox is disabled", "info");
        return;
      }
      ctx.ui.notify(
        formatSandboxConfiguration(
          loadConfig(ctx.cwd, projectTrusted),
          getConfigPaths(ctx.cwd),
          allowances,
        ),
        "info",
      );
    },
  });
}
