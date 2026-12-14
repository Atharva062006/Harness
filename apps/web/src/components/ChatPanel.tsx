import type {
  MetricsSummary,
  PermissionMode,
  PermissionPromptRequest,
  PermissionPromptResponse,
} from "@harness/contracts";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  FileCode2,
  Shield,
  ShieldAlert,
  Terminal as TerminalIcon,
} from "lucide-react";
import { useEffect, useState, type JSX } from "react";
import type { BundledLanguage } from "shiki";
import { CodeBlock } from "@/components/ai-elements/code-block";
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from "@/components/ai-elements/confirmation";
import {
  Context,
  ContextCacheUsage,
  ContextContent,
  ContextContentBody,
  ContextContentFooter,
  ContextContentHeader,
  ContextInputUsage,
  ContextOutputUsage,
  ContextTrigger,
} from "@/components/ai-elements/context";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageResponse,
} from "@/components/ai-elements/message";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import {
  Terminal,
  TerminalActions,
  TerminalContent,
  TerminalCopyButton,
  TerminalHeader,
  TerminalTitle,
} from "@/components/ai-elements/terminal";
import {
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ChatTimelineItem, ToolCallUiItem } from "@/lib/session-reducer";

export interface ChatPanelProps {
  readonly sessionId?: string;
  readonly activeModelLabel?: string;
  readonly activeModelId?: string;
  readonly permissionMode: PermissionMode;
  readonly timeline: readonly ChatTimelineItem[];
  readonly turnActive: boolean;
  readonly disabled: boolean;
  readonly metrics?: MetricsSummary;
  readonly pendingPermissions: readonly PermissionPromptRequest[];
  readonly onPermissionModeChange: (mode: PermissionMode) => void;
  readonly onSendPrompt: (text: string) => void;
  readonly onAbort: () => void;
  readonly onCompact: () => void;
  readonly onQuickVerify: () => void;
  readonly onOpenSettings: () => void;
  readonly onReviewDiff: () => void;
  readonly onRespondPermission: (response: PermissionPromptResponse) => void;
  readonly onSearchFiles: (query: string) => Promise<string[]>;
}

const STARTER_SUGGESTIONS = [
  "Inspect the repository structure and summarize the architecture",
  "Run the test suite and fix any failing tests",
  "Review recent changes for edge cases and type safety",
];

const SLASH_COMMANDS = [
  { command: "/verify", description: "Run Trust Pyramid verification" },
  { command: "/compact", description: "Compact conversation context" },
  { command: "/settings", description: "Open BYOK & runtime settings" },
] as const;

function inferCodeLanguage(filePath: string): BundledLanguage {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "ts":
    case "tsx":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "javascript";
    case "json":
      return "json";
    case "css":
      return "css";
    case "html":
      return "html";
    case "md":
      return "markdown";
    case "py":
      return "python";
    case "c":
    case "h":
      return "c";
    case "cpp":
    case "hpp":
      return "cpp";
    case "rs":
      return "rust";
    case "go":
      return "go";
    case "sh":
      return "bash";
    default:
      return "typescript";
  }
}

function deriveCommandPrefix(command: string): string | undefined {
  const parts = command.trim().split(/\s+/);
  if (parts.length === 0 || parts[0] === undefined || parts[0].length === 0) {
    return undefined;
  }
  if (parts.length === 1) {
    return parts[0];
  }
  const second = parts[1];
  if (second !== undefined && !second.startsWith("-") && !second.includes("/")) {
    return `${parts[0]} ${second} *`;
  }
  return `${parts[0]} *`;
}

function ToolPreview({
  toolName,
  input,
}: {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}): JSX.Element {
  if (
    toolName === "edit_file" &&
    typeof input["path"] === "string" &&
    typeof input["target"] === "string" &&
    typeof input["replacement"] === "string"
  ) {
    const removedLines = input["target"].split(/\r?\n/);
    const addedLines = input["replacement"].split(/\r?\n/);
    return (
      <div className="flex min-w-0 w-full flex-col gap-1.5">
        <div className="text-muted-foreground truncate font-mono text-xs">
          {input["path"]}
        </div>
        <div className="bg-muted/40 max-h-56 w-full min-w-0 overflow-auto rounded-md border font-mono text-xs leading-relaxed">
          {removedLines.map((line, idx) => (
            <div
              key={`r-${idx}`}
              className="bg-destructive/10 text-destructive px-2.5 whitespace-pre-wrap"
            >
              -{line}
            </div>
          ))}
          {addedLines.map((line, idx) => (
            <div
              key={`a-${idx}`}
              className="bg-muted/70 text-foreground px-2.5 whitespace-pre-wrap"
            >
              +{line}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (
    toolName === "write_file" &&
    typeof input["path"] === "string" &&
    typeof input["content"] === "string"
  ) {
    return (
      <div className="flex min-w-0 w-full flex-col gap-1.5">
        <div className="text-muted-foreground truncate font-mono text-xs">
          {input["path"]}
        </div>
        <div className="max-h-56 w-full min-w-0 overflow-auto rounded-md border">
          <CodeBlock
            code={input["content"]}
            language={inferCodeLanguage(input["path"])}
          />
        </div>
      </div>
    );
  }

  if (toolName === "run_command" && typeof input["command"] === "string") {
    return (
      <div className="flex min-w-0 w-full flex-col gap-1.5">
        <div className="max-h-56 w-full min-w-0 overflow-auto rounded-md">
          <CodeBlock code={input["command"]} language="bash" />
        </div>
      </div>
    );
  }

  return <ToolInput input={input} />;
}

function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined) {
    return "";
  }
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function parseExitCode(content: string | undefined): number | undefined {
  if (content === undefined) {
    return undefined;
  }
  const match = /exitCode:\s*(\d+)/i.exec(content);
  return match?.[1] !== undefined ? Number.parseInt(match[1], 10) : undefined;
}

interface ChangedFileStat {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly kind: "Created" | "Edited";
}

function computeFileChanges(
  toolCalls: readonly ToolCallUiItem[],
): ChangedFileStat[] {
  const byPath = new Map<string, ChangedFileStat>();
  for (const tool of toolCalls) {
    if (tool.status === "denied" || tool.status === "error") {
      continue;
    }
    const filePath = tool.input["path"];
    if (typeof filePath !== "string") {
      continue;
    }
    if (tool.toolName === "write_file" && typeof tool.input["content"] === "string") {
      const lines = tool.input["content"].split(/\r?\n/).length;
      const prev = byPath.get(filePath);
      byPath.set(filePath, {
        path: filePath,
        added: (prev?.added ?? 0) + lines,
        removed: prev?.removed ?? 0,
        kind: prev?.kind ?? "Created",
      });
    } else if (
      tool.toolName === "edit_file" &&
      typeof tool.input["target"] === "string" &&
      typeof tool.input["replacement"] === "string"
    ) {
      const removed = tool.input["target"].split(/\r?\n/).length;
      const added = tool.input["replacement"].split(/\r?\n/).length;
      const prev = byPath.get(filePath);
      byPath.set(filePath, {
        path: filePath,
        added: (prev?.added ?? 0) + added,
        removed: (prev?.removed ?? 0) + removed,
        kind: prev?.kind ?? "Edited",
      });
    }
  }
  return [...byPath.values()];
}

function summarizeActivity(toolCalls: readonly ToolCallUiItem[]): string {
  let explored = 0;
  let commands = 0;
  let edited = 0;
  let other = 0;
  for (const tool of toolCalls) {
    if (
      tool.toolName === "read_file" ||
      tool.toolName === "grep" ||
      tool.toolName === "list_dir" ||
      tool.toolName === "find_files"
    ) {
      explored += 1;
    } else if (tool.toolName === "run_command") {
      commands += 1;
    } else if (tool.toolName === "write_file" || tool.toolName === "edit_file") {
      edited += 1;
    } else {
      other += 1;
    }
  }
  const parts: string[] = [];
  if (explored > 0) {
    parts.push(`Explored ${explored} ${explored === 1 ? "file" : "files"}`);
  }
  if (commands > 0) {
    parts.push(`ran ${commands} ${commands === 1 ? "command" : "commands"}`);
  }
  if (edited > 0) {
    parts.push(`edited ${edited} ${edited === 1 ? "file" : "files"}`);
  }
  if (other > 0) {
    parts.push(`ran ${other} ${other === 1 ? "tool" : "tools"}`);
  }
  if (parts.length === 0) {
    return "Reasoning";
  }
  const joined = parts.join(", ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

function ToolActivityRow({ tool }: { readonly tool: ToolCallUiItem }): JSX.Element {
  const [open, setOpen] = useState(tool.status === "error");
  const exitCode =
    tool.toolName === "run_command" ? parseExitCode(tool.content) : undefined;

  let label = tool.toolName;
  let badge: JSX.Element | null = null;

  if (tool.toolName === "read_file" && typeof tool.input["path"] === "string") {
    const start =
      typeof tool.input["startLine"] === "number" ? tool.input["startLine"] : 1;
    const end =
      typeof tool.input["endLine"] === "number"
        ? `#L${start}-${tool.input["endLine"]}`
        : "";
    label = `Analyzed ${tool.input["path"]} ${end}`.trim();
  } else if (
    tool.toolName === "grep" &&
    typeof tool.input["pattern"] === "string"
  ) {
    label = `Searched "${tool.input["pattern"]}"`;
  } else if (tool.toolName === "list_dir") {
    const dir =
      typeof tool.input["path"] === "string" ? tool.input["path"] : ".";
    label = `Listed ${dir}`;
  } else if (
    tool.toolName === "write_file" &&
    typeof tool.input["path"] === "string"
  ) {
    const lines =
      typeof tool.input["content"] === "string"
        ? tool.input["content"].split(/\r?\n/).length
        : 0;
    label = `Created ${tool.input["path"]}`;
    badge = (
      <span className="font-mono text-[11px]">
        <span className="text-foreground">+{lines}</span>{" "}
        <span className="text-destructive">-0</span>
      </span>
    );
  } else if (
    tool.toolName === "edit_file" &&
    typeof tool.input["path"] === "string"
  ) {
    const added =
      typeof tool.input["replacement"] === "string"
        ? tool.input["replacement"].split(/\r?\n/).length
        : 0;
    const removed =
      typeof tool.input["target"] === "string"
        ? tool.input["target"].split(/\r?\n/).length
        : 0;
    label = `Edited ${tool.input["path"]}`;
    badge = (
      <span className="font-mono text-[11px]">
        <span className="text-foreground">+{added}</span>{" "}
        <span className="text-destructive">-{removed}</span>
      </span>
    );
  } else if (
    tool.toolName === "run_command" &&
    typeof tool.input["command"] === "string"
  ) {
    const cmd = tool.input["command"].trim();
    const shortCmd = cmd.length > 56 ? `${cmd.slice(0, 56)}…` : cmd;
    label = `Ran ${shortCmd}`;
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="min-w-0">
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="text-muted-foreground hover:text-foreground h-auto w-full justify-start gap-2 px-2 py-1 text-left font-normal"
        >
          {open ? (
            <ChevronDown data-icon="inline-start" />
          ) : (
            <ChevronRight data-icon="inline-start" />
          )}
          {tool.toolName === "run_command" ? (
            <TerminalIcon className="shrink-0" />
          ) : (
            <FileCode2 className="shrink-0" />
          )}
          <span className="truncate font-mono text-xs">{label}</span>
          {badge}
          {tool.approved === true && (
            <Shield className="text-muted-foreground shrink-0" />
          )}
          {exitCode !== undefined && exitCode !== 0 && (
            <Badge variant="destructive" className="ml-auto text-[10px]">
              Exited with code {exitCode}
            </Badge>
          )}
          {tool.status === "running" && (
            <Badge variant="secondary" className="ml-auto text-[10px]">
              running
            </Badge>
          )}
          {tool.status === "denied" && (
            <Badge variant="destructive" className="ml-auto text-[10px]">
              denied
            </Badge>
          )}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1.5 mb-2 pl-5">
        {tool.toolName === "run_command" &&
        typeof tool.input["command"] === "string" ? (
          <Terminal
            output={tool.content ?? ""}
            isStreaming={tool.status === "running"}
            className="w-full min-w-0"
          >
            <TerminalHeader className="px-3 py-1.5">
              <TerminalTitle className="min-w-0 text-xs">
                <span className="truncate font-mono">
                  $ {tool.input["command"]}
                </span>
              </TerminalTitle>
              <TerminalActions>
                <TerminalCopyButton />
              </TerminalActions>
            </TerminalHeader>
            <TerminalContent className="max-h-60 p-3 text-xs" />
          </Terminal>
        ) : (
          <div className="flex flex-col gap-2 rounded-md border p-2.5">
            <ToolPreview toolName={tool.toolName} input={tool.input} />
            <ToolOutput
              output={tool.status !== "error" ? tool.content : undefined}
              errorText={tool.status === "error" ? tool.content : undefined}
            />
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function TurnActivityGroup({
  reasoning,
  toolCalls,
  streaming,
  durationMs,
}: {
  readonly reasoning: string;
  readonly toolCalls: readonly ToolCallUiItem[];
  readonly streaming: boolean;
  readonly durationMs?: number;
}): JSX.Element | null {
  const [outerOpen, setOuterOpen] = useState(streaming);
  const [innerOpen, setInnerOpen] = useState(true);
  const [userToggled, setUserToggled] = useState(false);

  useEffect(() => {
    if (!userToggled) {
      setOuterOpen(streaming);
    }
  }, [streaming, userToggled]);

  if (reasoning.length === 0 && toolCalls.length === 0) {
    return null;
  }

  const durationText = formatDuration(durationMs);
  const headerText = streaming
    ? "Working..."
    : durationText.length > 0
      ? `Worked for ${durationText}`
      : `Worked (${toolCalls.length} ${toolCalls.length === 1 ? "step" : "steps"})`;

  return (
    <Collapsible
      open={outerOpen}
      onOpenChange={(next: boolean) => {
        setUserToggled(true);
        setOuterOpen(next);
      }}
      className="min-w-0"
    >
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="text-muted-foreground hover:text-foreground h-auto px-0 py-1 font-normal"
        >
          {streaming ? (
            <Shimmer className="text-xs">{headerText}</Shimmer>
          ) : (
            <span className="text-xs">{headerText}</span>
          )}
          {outerOpen ? (
            <ChevronDown data-icon="inline-end" />
          ) : (
            <ChevronRight data-icon="inline-end" />
          )}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1 flex flex-col gap-1.5 border-l pl-3">
        {reasoning.length > 0 && (
          <Reasoning isStreaming={streaming && toolCalls.length === 0}>
            <ReasoningTrigger />
            <ReasoningContent>{reasoning}</ReasoningContent>
          </Reasoning>
        )}

        {toolCalls.length > 0 && (
          <Collapsible open={innerOpen} onOpenChange={setInnerOpen}>
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-muted-foreground hover:text-foreground h-auto px-1 py-0.5 text-xs font-normal"
              >
                <span>{summarizeActivity(toolCalls)}</span>
                {innerOpen ? (
                  <ChevronDown data-icon="inline-end" />
                ) : (
                  <ChevronRight data-icon="inline-end" />
                )}
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-1 flex flex-col gap-0.5">
              {toolCalls.map((tool) => (
                <ToolActivityRow key={tool.toolCallId} tool={tool} />
              ))}
            </CollapsibleContent>
          </Collapsible>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function FilesChangedBar({
  files,
  onReviewDiff,
}: {
  readonly files: readonly ChangedFileStat[];
  readonly onReviewDiff: () => void;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  if (files.length === 0) {
    return null;
  }
  const totalAdded = files.reduce((acc, f) => acc + f.added, 0);
  const totalRemoved = files.reduce((acc, f) => acc + f.removed, 0);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-lg border">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-auto px-1 py-0.5 font-normal"
          >
            <span className="text-xs">
              {files.length} {files.length === 1 ? "file" : "files"} changed
            </span>
            <span className="font-mono text-xs">
              <span className="text-foreground">+{totalAdded}</span>{" "}
              <span className="text-destructive">-{totalRemoved}</span>
            </span>
            {open ? (
              <ChevronDown data-icon="inline-end" />
            ) : (
              <ChevronRight data-icon="inline-end" />
            )}
          </Button>
        </CollapsibleTrigger>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onReviewDiff}
        >
          <Eye data-icon="inline-start" />
          Review
        </Button>
      </div>
      <CollapsibleContent className="border-t px-3 py-2">
        <div className="flex flex-col gap-1">
          {files.map((file) => (
            <div
              key={file.path}
              className="flex items-center justify-between gap-2 text-xs"
            >
              <span className="truncate font-mono">{file.path}</span>
              <span className="shrink-0 font-mono">
                <span className="text-foreground">+{file.added}</span>{" "}
                <span className="text-destructive">-{file.removed}</span>
              </span>
            </div>
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Chat view built with shadcn AI Elements (`Conversation`, `Message`, `Terminal`, `Confirmation`, `PromptInput`). */
export function ChatPanel({
  sessionId,
  activeModelLabel,
  activeModelId,
  permissionMode,
  timeline,
  turnActive,
  disabled,
  metrics,
  pendingPermissions,
  onPermissionModeChange,
  onSendPrompt,
  onAbort,
  onCompact,
  onQuickVerify,
  onOpenSettings,
  onReviewDiff,
  onRespondPermission,
  onSearchFiles,
}: ChatPanelProps): JSX.Element {
  const [draft, setDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const activePermission = pendingPermissions[0];

  const lastAssistant = [...timeline]
    .reverse()
    .find((item) => item.kind === "assistant");
  const runningTool =
    lastAssistant?.kind === "assistant"
      ? [...lastAssistant.toolCalls]
          .reverse()
          .find((t) => t.status === "running" || t.status === "pending")
      : undefined;

  const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(draft);
  const mentionQuery = atMatch?.[1];
  const slashMatch =
    draft.startsWith("/") && !draft.includes(" ") ? draft.toLowerCase() : null;
  const matchingSlash =
    slashMatch !== null
      ? SLASH_COMMANDS.filter((c) => c.command.startsWith(slashMatch))
      : [];

  useEffect(() => {
    if (mentionQuery === undefined || sessionId === undefined) {
      setMentionFiles([]);
      return;
    }
    let cancelled = false;
    void onSearchFiles(mentionQuery)
      .then((files) => {
        if (!cancelled) {
          setMentionFiles(files.slice(0, 8));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setMentionFiles([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mentionQuery, onSearchFiles, sessionId]);

  const handleCopy = (id: string, text: string): void => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    });
  };

  const runSlashCommand = (cmd: string): void => {
    setDraft("");
    if (cmd === "/verify") {
      onQuickVerify();
    } else if (cmd === "/compact") {
      onCompact();
    } else if (cmd === "/settings") {
      onOpenSettings();
    }
  };

  const commandPrefix =
    activePermission?.toolName === "run_command" &&
    typeof activePermission.input["command"] === "string"
      ? deriveCommandPrefix(activePermission.input["command"])
      : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto min-w-0 p-0 hover:bg-transparent"
            onClick={onOpenSettings}
          >
            <Badge
              variant={activeModelLabel !== undefined ? "outline" : "destructive"}
              className="max-w-64 truncate font-mono text-[11px]"
            >
              {activeModelLabel ?? "No provider configured"}
            </Badge>
          </Button>
          <Select
            value={permissionMode}
            onValueChange={(v) => onPermissionModeChange(v as PermissionMode)}
          >
            <SelectTrigger className="h-7 w-36 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="accept-edits">Accept Edits</SelectItem>
                <SelectItem value="ask">Ask Every Time</SelectItem>
                <SelectItem value="plan">Plan (Read-Only)</SelectItem>
                <SelectItem value="bypass">Bypass Prompts</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || turnActive}
            onClick={onCompact}
          >
            Compact
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled || turnActive}
            onClick={onQuickVerify}
          >
            Verify
          </Button>
        </div>
      </div>

      <Conversation className="min-h-0 flex-1">
        <ConversationContent className="mx-auto w-full max-w-3xl gap-6 p-4">
          {activeModelLabel === undefined && (
            <Alert className="flex items-center justify-between gap-3">
              <div>
                <AlertTitle>No BYOK Provider Configured</AlertTitle>
                <AlertDescription>
                  Add an API key (Anthropic, OpenAI, Google, or OpenRouter) in
                  Settings to start chatting.
                </AlertDescription>
              </div>
              <Button type="button" size="sm" onClick={onOpenSettings}>
                Configure Provider
              </Button>
            </Alert>
          )}

          {timeline.length === 0 ? (
            <ConversationEmptyState
              title={sessionId === undefined ? "No active session" : "Ready"}
              description={
                sessionId === undefined
                  ? "Create or select a session in the sidebar to begin."
                  : "Send a coding task below, type / for commands or @ for files."
              }
            />
          ) : (
            timeline.map((item) => {
              if (item.kind === "user") {
                return (
                  <Message key={item.id} from="user">
                    <MessageContent>{item.text}</MessageContent>
                  </Message>
                );
              }

              if (item.kind === "system_notice") {
                return (
                  <Alert
                    key={item.id}
                    variant={item.tone === "error" ? "destructive" : "default"}
                  >
                    <AlertTitle>{item.badge}</AlertTitle>
                    <AlertDescription>{item.message}</AlertDescription>
                  </Alert>
                );
              }

              const fileChanges = computeFileChanges(item.toolCalls);

              return (
                <Message key={item.id} from="assistant">
                  <MessageContent className="w-full">
                    <TurnActivityGroup
                      reasoning={item.reasoning}
                      toolCalls={item.toolCalls}
                      streaming={item.streaming}
                      {...(item.durationMs !== undefined
                        ? { durationMs: item.durationMs }
                        : {})}
                    />

                    {item.text.length > 0 && (
                      <MessageResponse>{item.text}</MessageResponse>
                    )}

                    {!item.streaming && (
                      <FilesChangedBar
                        files={fileChanges}
                        onReviewDiff={onReviewDiff}
                      />
                    )}
                  </MessageContent>
                  {!item.streaming && item.text.length > 0 && (
                    <MessageActions>
                      <MessageAction
                        tooltip="Copy response"
                        label="Copy response"
                        onClick={() => handleCopy(item.id, item.text)}
                      >
                        {copiedId === item.id ? <Check /> : <Copy />}
                      </MessageAction>
                      {(item.totalTokens !== undefined ||
                        item.durationMs !== undefined) && (
                        <span className="text-muted-foreground text-[11px]">
                          {item.totalTokens !== undefined
                            ? `${item.totalTokens} tokens`
                            : ""}
                          {item.totalTokens !== undefined &&
                          item.durationMs !== undefined
                            ? " · "
                            : ""}
                          {item.durationMs !== undefined
                            ? `${item.durationMs}ms`
                            : ""}
                        </span>
                      )}
                    </MessageActions>
                  )}
                </Message>
              );
            })
          )}

          {activePermission !== undefined && (
            <Confirmation
              approval={{ id: activePermission.requestId }}
              state="approval-requested"
              className="w-full min-w-0 overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldAlert className="size-4 shrink-0" />
                  <span className="font-mono text-xs font-semibold">
                    {activePermission.toolName}
                  </span>
                  <Badge variant="outline">{activePermission.riskLevel}</Badge>
                </div>
                {pendingPermissions.length > 1 && (
                  <Badge variant="secondary">
                    +{pendingPermissions.length - 1} queued
                  </Badge>
                )}
              </div>
              <ConfirmationTitle>
                {activePermission.reason ??
                  `Tool "${activePermission.toolName}" requires approval to proceed.`}
              </ConfirmationTitle>
              <ToolPreview
                toolName={activePermission.toolName}
                input={activePermission.input}
              />
              <ConfirmationRequest>
                <ConfirmationActions className="flex-wrap">
                  <ConfirmationAction
                    variant="outline"
                    onClick={() =>
                      onRespondPermission({
                        requestId: activePermission.requestId,
                        approved: false,
                        reason: "Denied by user in Web UI",
                      })
                    }
                  >
                    Deny
                  </ConfirmationAction>
                  <ConfirmationAction
                    variant="secondary"
                    onClick={() =>
                      onRespondPermission({
                        requestId: activePermission.requestId,
                        approved: true,
                        rememberForSession: true,
                        rememberScope: "session",
                      })
                    }
                  >
                    Allow for Session
                  </ConfirmationAction>
                  {commandPrefix !== undefined ? (
                    <ConfirmationAction
                      variant="secondary"
                      onClick={() =>
                        onRespondPermission({
                          requestId: activePermission.requestId,
                          approved: true,
                          rememberForSession: true,
                          rememberScope: "workspace",
                          commandPrefix,
                        })
                      }
                    >
                      Always Allow &ldquo;{commandPrefix}&rdquo;
                    </ConfirmationAction>
                  ) : (
                    <ConfirmationAction
                      variant="secondary"
                      onClick={() =>
                        onRespondPermission({
                          requestId: activePermission.requestId,
                          approved: true,
                          rememberForSession: true,
                          rememberScope: "workspace",
                        })
                      }
                    >
                      Always Allow (Workspace)
                    </ConfirmationAction>
                  )}
                  <ConfirmationAction
                    onClick={() =>
                      onRespondPermission({
                        requestId: activePermission.requestId,
                        approved: true,
                        rememberForSession: false,
                      })
                    }
                  >
                    Allow Once
                  </ConfirmationAction>
                </ConfirmationActions>
              </ConfirmationRequest>
            </Confirmation>
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <div className="border-t p-3">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
          {turnActive && (
            <div className="px-1">
              <Shimmer className="text-xs">
                {runningTool !== undefined
                  ? `Running ${runningTool.toolName}...`
                  : "Thinking..."}
              </Shimmer>
            </div>
          )}

          {matchingSlash.length > 0 && (
            <div className="bg-popover flex flex-wrap gap-1.5 rounded-md border p-2">
              {matchingSlash.map((item) => (
                <Button
                  key={item.command}
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => runSlashCommand(item.command)}
                >
                  <span className="font-mono font-semibold">{item.command}</span>
                  <span className="text-muted-foreground text-xs">
                    {item.description}
                  </span>
                </Button>
              ))}
            </div>
          )}

          {mentionFiles.length > 0 && (
            <div className="bg-popover flex flex-wrap gap-1.5 rounded-md border p-2">
              {mentionFiles.map((file) => (
                <Button
                  key={file}
                  type="button"
                  size="xs"
                  variant="secondary"
                  className="font-mono"
                  onClick={() => {
                    setDraft((prev) =>
                      prev.replace(/(?:^|\s)@([^\s@]*)$/, (full) =>
                        full.startsWith(" ") ? ` @${file} ` : `@${file} `,
                      ),
                    );
                    setMentionFiles([]);
                  }}
                >
                  @{file}
                </Button>
              ))}
            </div>
          )}

          {timeline.length === 0 && !disabled && draft.length === 0 && (
            <Suggestions>
              {STARTER_SUGGESTIONS.map((prompt) => (
                <Suggestion
                  key={prompt}
                  suggestion={prompt}
                  onClick={(text) => onSendPrompt(text)}
                />
              ))}
            </Suggestions>
          )}

          <PromptInput
            onSubmit={({ text }) => {
              const trimmed = text.trim();
              if (trimmed.length === 0 || disabled || turnActive) {
                return;
              }
              if (trimmed === "/verify") {
                runSlashCommand("/verify");
                return;
              }
              if (trimmed === "/compact") {
                runSlashCommand("/compact");
                return;
              }
              if (trimmed === "/settings") {
                runSlashCommand("/settings");
                return;
              }
              setDraft("");
              onSendPrompt(trimmed);
            }}
          >
            <PromptInputBody>
              <PromptInputTextarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                disabled={disabled}
                placeholder={
                  disabled
                    ? "Select or create a session first..."
                    : "Describe a coding task... (/ for commands, @ for files)"
                }
              />
            </PromptInputBody>
            <PromptInputFooter>
              <PromptInputTools>
                {metrics !== undefined && (
                  <Context
                    maxTokens={128_000}
                    usedTokens={metrics.tokens.totalTokens}
                    {...(activeModelId !== undefined
                      ? { modelId: activeModelId }
                      : {})}
                    usage={{
                      inputTokens: metrics.tokens.inputTokens,
                      outputTokens: metrics.tokens.outputTokens,
                      totalTokens: metrics.tokens.totalTokens,
                      inputTokenDetails: {
                        noCacheTokens: metrics.tokens.inputTokens,
                        cacheReadTokens: metrics.tokens.cacheReadTokens,
                        cacheWriteTokens: metrics.tokens.cacheWriteTokens,
                      },
                      outputTokenDetails: {
                        textTokens: metrics.tokens.outputTokens,
                        reasoningTokens: 0,
                      },
                    }}
                  >
                    <ContextTrigger />
                    <ContextContent>
                      <ContextContentHeader />
                      <ContextContentBody>
                        <ContextInputUsage />
                        <ContextOutputUsage />
                        <ContextCacheUsage />
                      </ContextContentBody>
                      <ContextContentFooter />
                    </ContextContent>
                  </Context>
                )}
              </PromptInputTools>
              <PromptInputSubmit
                disabled={disabled}
                status={turnActive ? "streaming" : "ready"}
                onStop={onAbort}
              />
            </PromptInputFooter>
          </PromptInput>
        </div>
      </div>
    </div>
  );
}
