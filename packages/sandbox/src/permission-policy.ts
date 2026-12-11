import * as fs from "node:fs";
import * as path from "node:path";
import {
  PermissionDeniedError,
  PermissionRuleSchema,
  type PermissionPolicy,
  type PermissionPromptHandler,
  type PermissionRequest,
  type PermissionResolution,
  type PermissionRule,
} from "@harness/contracts";

/** Default glob patterns blocking access to sensitive files and credentials. */
export const DEFAULT_SENSITIVE_PATH_PATTERNS: readonly string[] = [
  "**/.env",
  "**/.env.*",
  "**/.git/config",
  "**/.git/hooks",
  "**/.git/hooks/**",
  "**/*.pem",
  "**/*.key",
  "**/id_rsa",
];

const DESTRUCTIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\*|\.\.(?:\/|\s|$)|[a-zA-Z]:\\(?:\s|$|\*))/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bdd\b[^;\n]*\bof=\/dev\//i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/,
  /\b(?:shutdown|reboot|poweroff|halt)\b/i,
  /\bformat\s+[a-zA-Z]:/i,
  /\bchmod\s+-R\s+777\s+\/(?:\s|$)/i,
  /\bgit\s+push\b[^;\n]*(?:\s--force|\s-f)(?:\s|$)/i,
  /\b(?:rd|rmdir)\s+\/s\s+\/q\s+[a-zA-Z]:\\(?:\s|$)/i,
  /\bdel\s+\/[fqs][^;\n]*[a-zA-Z]:\\(?:\s|$|\*)/i,
];

/** Configuration options for {@link DefaultPermissionPolicy}. */
export interface DefaultPermissionPolicyOptions {
  rules?: readonly PermissionRule[];
  promptHandler?: PermissionPromptHandler;
  sensitivePatterns?: readonly string[];
}

function escapeRegExpChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function escapeGlobLiteral(value: string): string {
  return value.replace(/[*?]/g, (ch) => (ch === "*" ? "[*]" : "[?]"));
}

function compileGlob(
  pattern: string,
  pathMode: boolean,
  caseInsensitive: boolean,
): RegExp {
  const normalized = pathMode
    ? pattern.replace(/\\/g, "/").replace(/^\.\//, "")
    : pattern;
  let regex = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "[") {
      const closeIdx = normalized.indexOf("]", i + 1);
      if (closeIdx !== -1) {
        const inner = normalized.slice(i + 1, closeIdx);
        regex += `[${inner.replace(/[\\^$-]/g, "\\$&")}]`;
        i = closeIdx + 1;
        continue;
      }
    }

    if (pathMode && normalized.slice(i, i + 3) === "**/") {
      regex += "(?:.*/)?";
      i += 3;
      continue;
    }

    if (pathMode && normalized.slice(i, i + 2) === "**") {
      regex += ".*";
      i += 2;
      continue;
    }

    if (ch === "*") {
      regex += pathMode ? "[^/]*" : ".*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      regex += pathMode ? "[^/]" : ".";
      i += 1;
      continue;
    }

    regex += escapeRegExpChar(ch);
    i += 1;
  }

  regex += "$";
  return new RegExp(regex, caseInsensitive ? "i" : undefined);
}

function resolveRealPathWithAncestor(
  absPath: string,
  visited: Set<string> = new Set(),
): string {
  const normalized = path.resolve(absPath);
  const segments: string[] = [];
  let current = normalized;

  while (true) {
    let stats: fs.Stats | undefined;
    try {
      stats = fs.lstatSync(current);
    } catch {
      stats = undefined;
    }

    if (stats !== undefined) {
      try {
        const realBase = fs.realpathSync(current);
        return segments.length > 0
          ? path.join(realBase, ...segments)
          : realBase;
      } catch (err) {
        if (stats.isSymbolicLink()) {
          if (visited.has(current)) {
            throw new PermissionDeniedError(
              `Symlink loop detected while resolving path: ${absPath}`,
              { cause: err },
            );
          }
          visited.add(current);
          const linkTarget = fs.readlinkSync(current);
          const resolvedTarget = path.resolve(
            path.dirname(current),
            linkTarget,
          );
          const realTarget = resolveRealPathWithAncestor(
            resolvedTarget,
            visited,
          );
          return segments.length > 0
            ? path.join(realTarget, ...segments)
            : realTarget;
        }
        throw new PermissionDeniedError(
          `Failed to resolve path: ${absPath}`,
          { cause: err },
        );
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return segments.length > 0 ? path.join(current, ...segments) : current;
    }
    segments.unshift(path.basename(current));
    current = parent;
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  if (rel === "") {
    return true;
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../")) {
    return false;
  }
  return !path.isAbsolute(rel);
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  return rel.split(path.sep).join("/");
}

/** Enforces workspace confinement, sensitive-file guardrails, rule matching, and interactive prompting. */
export class DefaultPermissionPolicy implements PermissionPolicy {
  private readonly staticRules: PermissionRule[];
  private readonly sessionRules: PermissionRule[] = [];
  private readonly promptHandler: PermissionPromptHandler | undefined;
  private readonly sensitiveMatchers: RegExp[];
  private sessionRuleCounter = 0;

  constructor(options: DefaultPermissionPolicyOptions = {}) {
    this.staticRules = (options.rules ?? []).map((rule) =>
      PermissionRuleSchema.parse(rule),
    );
    this.promptHandler = options.promptHandler;
    const sensitivePatterns =
      options.sensitivePatterns ?? DEFAULT_SENSITIVE_PATH_PATTERNS;
    this.sensitiveMatchers = sensitivePatterns.map((pattern) =>
      compileGlob(pattern, true, true),
    );
  }

  /** Resolves a target path and enforces strict confinement inside `workspaceRoot`. */
  resolvePath(targetPath: string, workspaceRoot: string): string {
    if (
      workspaceRoot.length === 0 ||
      workspaceRoot.trim().length === 0 ||
      workspaceRoot.includes("\0")
    ) {
      throw new PermissionDeniedError("Invalid workspace root path", {
        details: { workspaceRoot },
      });
    }
    if (
      targetPath.length === 0 ||
      targetPath.trim().length === 0 ||
      targetPath.includes("\0")
    ) {
      throw new PermissionDeniedError("Invalid target path", {
        details: { targetPath },
      });
    }

    const resolvedRoot = path.resolve(workspaceRoot);
    const realRoot = resolveRealPathWithAncestor(resolvedRoot);
    const candidate = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(resolvedRoot, targetPath);
    const realTarget = resolveRealPathWithAncestor(candidate);

    if (!isWithinRoot(realTarget, realRoot)) {
      throw new PermissionDeniedError(
        `Path escapes workspace root: ${targetPath}`,
        { details: { targetPath, workspaceRoot } },
      );
    }

    return realTarget;
  }

  /** Adds an ephemeral permission rule scoped to the current session. */
  addSessionRule(rule: PermissionRule): void {
    this.sessionRules.push(PermissionRuleSchema.parse(rule));
  }

  /** Evaluates a pending tool call against confinement, guardrails, rules, defaults, and prompting. */
  async evaluate(request: PermissionRequest): Promise<PermissionResolution> {
    const resolvedRelPaths: string[] = [];
    let realRoot: string;

    try {
      realRoot = this.resolvePath(".", request.workspaceRoot);
      for (const targetPath of request.targetPaths ?? []) {
        const realTarget = this.resolvePath(targetPath, request.workspaceRoot);
        resolvedRelPaths.push(toPosixRelative(realRoot, realTarget));
      }
    } catch (err) {
      if (err instanceof PermissionDeniedError) {
        return {
          decision: "deny",
          approved: false,
          reason: err.message,
        };
      }
      throw err;
    }

    for (const relPath of resolvedRelPaths) {
      if (relPath.length > 0 && this.isSensitivePath(relPath)) {
        return {
          decision: "deny",
          approved: false,
          reason: `Access to sensitive path is denied by default: ${relPath}`,
        };
      }
    }

    if (
      request.command !== undefined &&
      this.isDestructiveCommand(request.command)
    ) {
      return {
        decision: "deny",
        approved: false,
        reason: `Destructive command is denied by policy: ${request.command}`,
      };
    }

    const matchedRule = this.findMatchingRule(request, resolvedRelPaths);
    if (matchedRule !== undefined) {
      if (matchedRule.action === "allow") {
        return {
          decision: "allow",
          approved: true,
          ruleId: matchedRule.id,
          ...(matchedRule.reason !== undefined
            ? { reason: matchedRule.reason }
            : {}),
        };
      }
      if (matchedRule.action === "deny") {
        return {
          decision: "deny",
          approved: false,
          ruleId: matchedRule.id,
          ...(matchedRule.reason !== undefined
            ? { reason: matchedRule.reason }
            : {}),
        };
      }
      return this.resolveAsk(request, matchedRule);
    }

    if (request.riskLevel === "read") {
      return {
        decision: "allow",
        approved: true,
        reason: "Default allow for read tool on safe workspace path",
      };
    }

    return this.resolveAsk(request, undefined);
  }

  private isSensitivePath(relPosixPath: string): boolean {
    return this.sensitiveMatchers.some((matcher) => matcher.test(relPosixPath));
  }

  private isDestructiveCommand(command: string): boolean {
    return DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) =>
      pattern.test(command),
    );
  }

  private findMatchingRule(
    request: PermissionRequest,
    resolvedRelPaths: readonly string[],
  ): PermissionRule | undefined {
    for (let i = this.sessionRules.length - 1; i >= 0; i -= 1) {
      const rule = this.sessionRules[i]!;
      if (this.matchesRule(rule, request, resolvedRelPaths)) {
        return rule;
      }
    }
    for (const rule of this.staticRules) {
      if (this.matchesRule(rule, request, resolvedRelPaths)) {
        return rule;
      }
    }
    return undefined;
  }

  private matchesRule(
    rule: PermissionRule,
    request: PermissionRequest,
    resolvedRelPaths: readonly string[],
  ): boolean {
    const toolRegex = compileGlob(rule.toolPattern, false, false);
    if (!toolRegex.test(request.toolName)) {
      return false;
    }

    if (
      rule.riskLevels !== undefined &&
      rule.riskLevels.length > 0 &&
      !rule.riskLevels.includes(request.riskLevel)
    ) {
      return false;
    }

    if (rule.pathPatterns !== undefined && rule.pathPatterns.length > 0) {
      if (resolvedRelPaths.length === 0) {
        return false;
      }
      const pathRegexes = rule.pathPatterns.map((p) =>
        compileGlob(p, true, process.platform === "win32"),
      );
      const matchesPath = (relPath: string): boolean =>
        pathRegexes.some((rx) => rx.test(relPath));
      if (rule.action === "allow") {
        if (!resolvedRelPaths.every(matchesPath)) {
          return false;
        }
      } else if (!resolvedRelPaths.some(matchesPath)) {
        return false;
      }
    }

    if (rule.commandPatterns !== undefined && rule.commandPatterns.length > 0) {
      if (request.command === undefined) {
        return false;
      }
      const command = request.command;
      const matched = rule.commandPatterns.some((pattern) =>
        compileGlob(pattern, false, false).test(command),
      );
      if (!matched) {
        return false;
      }
    }

    return true;
  }

  private async resolveAsk(
    request: PermissionRequest,
    matchedRule: PermissionRule | undefined,
  ): Promise<PermissionResolution> {
    if (this.promptHandler === undefined) {
      return {
        decision: "ask",
        ...(matchedRule !== undefined ? { ruleId: matchedRule.id } : {}),
        reason:
          matchedRule?.reason ??
          `Interactive approval required for ${request.riskLevel} tool "${request.toolName}"`,
      };
    }

    const promptResult = await this.promptHandler(request);
    if (promptResult.rememberForSession) {
      this.sessionRuleCounter += 1;
      this.addSessionRule({
        id: `session_${this.sessionRuleCounter}`,
        toolPattern: escapeGlobLiteral(request.toolName),
        action: promptResult.approved ? "allow" : "deny",
        riskLevels: [request.riskLevel],
        ...(request.command !== undefined
          ? { commandPatterns: [escapeGlobLiteral(request.command)] }
          : {}),
        reason:
          promptResult.reason ??
          (promptResult.approved
            ? "Remembered approval for session"
            : "Remembered denial for session"),
      });
    }

    const reason = promptResult.reason ?? matchedRule?.reason;
    return {
      decision: "ask",
      approved: promptResult.approved,
      ...(matchedRule !== undefined ? { ruleId: matchedRule.id } : {}),
      ...(promptResult.rememberForSession !== undefined
        ? { rememberForSession: promptResult.rememberForSession }
        : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }
}
