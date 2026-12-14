import type {
  MetricsSummary,
  PermissionPromptRequest,
  PermissionPromptResponse,
} from "@harness/contracts";
import { ShieldAlert } from "lucide-react";
import type { JSX } from "react";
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
import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
  type ToolPart,
} from "@/components/ai-elements/tool";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { ChatTimelineItem, ToolCallUiItem } from "@/lib/session-reducer";

export interface ChatPanelProps {
  readonly sessionId?: string;
  readonly activeModelLabel?: string;
  readonly activeModelId?: string;
  readonly timeline: readonly ChatTimelineItem[];
  readonly turnActive: boolean;
  readonly disabled: boolean;
  readonly metrics?: MetricsSummary;
  readonly pendingPermissions: readonly PermissionPromptRequest[];
  readonly onSendPrompt: (text: string) => void;
  readonly onAbort: () => void;
  readonly onCompact: () => void;
  readonly onQuickVerify: () => void;
  readonly onOpenSettings: () => void;
  readonly onRespondPermission: (response: PermissionPromptResponse) => void;
}

const STARTER_SUGGESTIONS = [
  "Inspect the repository structure and summarize the architecture",
  "Run the test suite and fix any failing tests",
  "Review recent changes for edge cases and type safety",
];

function mapToolState(status: ToolCallUiItem["status"]): ToolPart["state"] {
  switch (status) {
    case "pending":
      return "input-streaming";
    case "running":
      return "input-available";
    case "ok":
      return "output-available";
    case "denied":
      return "output-denied";
    case "error":
      return "output-error";
  }
}

/** Chat view built with shadcn AI Elements (`Conversation`, `Message`, `Tool`, `Confirmation`, `PromptInput`). */
export function ChatPanel({
  sessionId,
  activeModelLabel,
  activeModelId,
  timeline,
  turnActive,
  disabled,
  metrics,
  pendingPermissions,
  onSendPrompt,
  onAbort,
  onCompact,
  onQuickVerify,
  onOpenSettings,
  onRespondPermission,
}: ChatPanelProps): JSX.Element {
  const activePermission = pendingPermissions[0];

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
          {timeline.length === 0 ? (
            <ConversationEmptyState
              title={sessionId === undefined ? "No active session" : "Ready"}
              description={
                sessionId === undefined
                  ? "Create or select a session in the sidebar to begin."
                  : "Send a coding task below, or pick a starter prompt."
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

              return (
                <Message key={item.id} from="assistant">
                  <MessageContent>
                    {item.reasoning.length > 0 && (
                      <Reasoning isStreaming={item.streaming && item.text.length === 0}>
                        <ReasoningTrigger />
                        <ReasoningContent>{item.reasoning}</ReasoningContent>
                      </Reasoning>
                    )}

                    {item.text.length > 0 && (
                      <MessageResponse>{item.text}</MessageResponse>
                    )}

                    {item.toolCalls.map((tool) => (
                      <Tool
                        key={tool.toolCallId}
                        defaultOpen={
                          tool.toolName === "edit_file" || tool.status === "error"
                        }
                      >
                        <ToolHeader
                          type="dynamic-tool"
                          toolName={tool.toolName}
                          state={mapToolState(tool.status)}
                        />
                        <ToolContent>
                          <ToolInput input={tool.input} />
                          <ToolOutput
                            output={
                              tool.status !== "error" ? tool.content : undefined
                            }
                            errorText={
                              tool.status === "error" ? tool.content : undefined
                            }
                          />
                        </ToolContent>
                      </Tool>
                    ))}
                  </MessageContent>
                </Message>
              );
            })
          )}

          {activePermission !== undefined && (
            <Confirmation
              approval={{ id: activePermission.requestId }}
              state="approval-requested"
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
              <pre className="bg-muted max-h-48 overflow-auto rounded-md border p-2.5 font-mono text-xs break-all whitespace-pre-wrap">
                {JSON.stringify(activePermission.input, null, 2)}
              </pre>
              <ConfirmationRequest>
                <ConfirmationActions>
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
                      })
                    }
                  >
                    Allow for Session
                  </ConfirmationAction>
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
          {timeline.length === 0 && !disabled && (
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
              onSendPrompt(trimmed);
            }}
          >
            <PromptInputBody>
              <PromptInputTextarea
                disabled={disabled}
                placeholder={
                  disabled
                    ? "Select or create a session first..."
                    : "Describe a coding task... (Enter to send, Shift+Enter for newline)"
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
