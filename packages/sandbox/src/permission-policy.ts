import * as fs from "node:fs";
import * as path from "node:path";
import {
  PermissionDeniedError,
  PermissionRuleSchema,
  type PermissionMode,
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
  permissionMode?: PermissionMode;
}

const SAFE_READ_ONLY_COMMAND_RE =
  /^(?:git\s+(?:status|diff|log|branch|show)\b|ls\b|dir\b|pwd\b|which\b|where\b|cat\b|head\b|tail\b|echo\b)/i;
const SHELL_METACHAR_RE = /[;&|><`$()]/;

function isSafeReadOnlyCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0 || SHELL_METACHAR_RE.test(trimmed)) {
    return false;
  }
  return SAFE_READ_ONLY_COMMAND_RE.test(trimmed);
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
  private readonly workspaceRulesCache = new Map<string, PermissionRule[]>();
  private readonly promptHandler: PermissionPromptHandler | undefined;
  private readonly sensitiveMatchers: RegExp[];
  private permissionMode: PermissionMode;
  private sessionRuleCounter = 0;

  constructor(options: DefaultPermissionPolicyOptions = {}) {
    this.staticRules = (options.rules ?? []).map((rule) =>
      PermissionRuleSchema.parse(rule),
    );
    this.promptHandler = options.promptHandler;
    this.permissionMode = options.permissionMode ?? "ask";
    const sensitivePatterns =
      options.sensitivePatterns ?? DEFAULT_SENSITIVE_PATH_PATTERNS;
    this.sensitiveMatchers = sensitivePatterns.map((pattern) =>
      compileGlob(pattern, true, true),
    );
  }

  /** Returns the active permission automation mode. */
  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  /** Updates the active permission automation mode. */
  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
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

  /** Persists a rule into `<workspaceRoot>/.harness/permissions.json`. */
  persistWorkspaceRule(workspaceRoot: string, rule: PermissionRule): void {
    const parsed = PermissionRuleSchema.parse(rule);
    const existing = this.loadWorkspaceRules(workspaceRoot);
    const updated = [...existing, parsed];
    this.workspaceRulesCache.set(path.resolve(workspaceRoot), updated);
    const dir = path.join(workspaceRoot, ".harness");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "permissions.json"),
      JSON.stringify({ rules: updated }, null, 2),
      "utf8",
    );
  }

  /** Evaluates a pending tool call against confinement, guardrails, rules, defaults, and prompting. */
  async evaluate(request: PermissionRequest): Promise<PermissionResolution> {
    const resolvedRelPaths: string[] = [];
    let realRoot: string;
    let escapedWorkspace = false;

    try {
      realRoot = this.resolvePath(".", request.workspaceRoot);
      for (const targetPath of request.targetPaths ?? []) {
        const realTarget = this.resolvePath(targetPath, request.workspaceRoot);
        resolvedRelPaths.push(toPosixRelative(realRoot, realTarget));
      }
    } catch (err) {
      if (err instanceof PermissionDeniedError) {
        if (
          request.riskLevel === "read" &&
          this.promptHandler !== undefined &&
          !(request.targetPaths ?? []).some((p) =>
            this.isSensitivePath(p.replace(/\\/g, "/")),
          )
        ) {
          escapedWorkspace = true;
        } else {
          return {
            decision: "deny",
            approved: false,
            reason: err.message,
          };
        }
      } else {
        throw err;
      }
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

    if (escapedWorkspace) {
      return this.resolveAsk(request, undefined);
    }

    if (this.permissionMode === "plan" && request.riskLevel !== "read") {
      return {
        decision: "deny",
        approved: false,
        reason: `Plan mode is read-only: "${request.toolName}" is blocked`,
      };
    }

    if (request.riskLevel === "read") {
      return {
        decision: "allow",
        approved: true,
        reason: "Default allow for read tool on safe workspace path",
      };
    }

    if (this.permissionMode === "bypass") {
      return {
        decision: "allow",
        approved: true,
        reason: "Auto-allowed in bypass permission mode",
      };
    }

    if (
      this.permissionMode === "accept-edits" &&
      request.riskLevel === "write"
    ) {
      return {
        decision: "allow",
        approved: true,
        reason: "Auto-allowed workspace write in accept-edits mode",
      };
    }

    if (
      this.permissionMode === "accept-edits" &&
      request.riskLevel === "execute" &&
      request.command !== undefined &&
      isSafeReadOnlyCommand(request.command)
    ) {
      return {
        decision: "allow",
        approved: true,
        reason: "Auto-allowed read-only command in accept-edits mode",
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

  private loadWorkspaceRules(workspaceRoot: string): PermissionRule[] {
    const resolvedRoot = path.resolve(workspaceRoot);
    const cached = this.workspaceRulesCache.get(resolvedRoot);
    if (cached !== undefined) {
      return cached;
    }
    const filePath = path.join(resolvedRoot, ".harness", "permissions.json");
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsedJson = JSON.parse(raw) as { rules?: unknown[] };
      const rules = Array.isArray(parsedJson.rules)
        ? parsedJson.rules.map((r) => PermissionRuleSchema.parse(r))
        : [];
      this.workspaceRulesCache.set(resolvedRoot, rules);
      return rules;
    } catch {
      this.workspaceRulesCache.set(resolvedRoot, []);
      return [];
    }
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
    const workspaceRules = this.loadWorkspaceRules(request.workspaceRoot);
    for (let i = workspaceRules.length - 1; i >= 0; i -= 1) {
      const rule = workspaceRules[i]!;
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
    if (promptResult.rememberForSession || promptResult.rememberScope === "workspace") {
      this.sessionRuleCounter += 1;
      const commandPattern =
        promptResult.commandPrefix !== undefined
          ? promptResult.commandPrefix
          : request.command !== undefined
            ? escapeGlobLiteral(request.command)
            : undefined;
      const rule: PermissionRule = {
        id: `session_${this.sessionRuleCounter}`,
        toolPattern: escapeGlobLiteral(request.toolName),
        action: promptResult.approved ? "allow" : "deny",
        riskLevels: [request.riskLevel],
        ...(commandPattern !== undefined
          ? { commandPatterns: [commandPattern] }
          : {}),
        reason:
          promptResult.reason ??
          (promptResult.approved
            ? "Remembered approval"
            : "Remembered denial"),
      };
      this.addSessionRule(rule);
      if (promptResult.rememberScope === "workspace") {
        this.persistWorkspaceRule(request.workspaceRoot, rule);
      }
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
