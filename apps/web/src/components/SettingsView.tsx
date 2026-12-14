import {
  AgentRoleSchema,
  ProviderKindSchema,
  type AgentRole,
  type ModelConfig,
  type PermissionMode,
  type ProviderKind,
  type ProvidersConfigResponse,
  type RoleModelRouting,
  type SandboxMode,
} from "@harness/contracts";
import { Trash2 } from "lucide-react";
import { useEffect, useState, type JSX } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

export interface SettingsViewProps {
  readonly serverUrl: string;
  readonly sandboxMode: SandboxMode;
  readonly permissionMode: PermissionMode;
  readonly config?: ProvidersConfigResponse;
  readonly onServerUrlChange: (url: string) => void;
  readonly onReconnect: () => void;
  readonly onSandboxChange: (mode: SandboxMode) => void;
  readonly onPermissionModeChange: (mode: PermissionMode) => void;
  readonly onUpsertProfile: (profile: ModelConfig) => Promise<void>;
  readonly onDeleteProfile: (profileId: string) => Promise<void>;
  readonly onUpdateRouting: (routing: RoleModelRouting) => Promise<void>;
}

/** Dedicated Settings tab for connection, sandbox, BYOK provider profiles, and role routing. */
export function SettingsView({
  serverUrl,
  sandboxMode,
  permissionMode,
  config,
  onServerUrlChange,
  onReconnect,
  onSandboxChange,
  onPermissionModeChange,
  onUpsertProfile,
  onDeleteProfile,
  onUpdateRouting,
}: SettingsViewProps): JSX.Element {
  const [urlDraft, setUrlDraft] = useState(serverUrl);
  const [profileId, setProfileId] = useState("default");
  const [provider, setProvider] = useState<ProviderKind>("anthropic");
  const [model, setModel] = useState("claude-sonnet-4-20250514");
  const [baseUrl, setBaseUrl] = useState("");
  const [keyMode, setKeyMode] = useState<"inline" | "env" | "none">("inline");
  const [keyValue, setKeyValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [defaultProfileId, setDefaultProfileId] = useState(
    config?.routing.defaultProfileId ?? "default",
  );
  const [roles, setRoles] = useState<Partial<Record<AgentRole, string>>>(
    config?.routing.roles ?? {},
  );

  useEffect(() => {
    setUrlDraft(serverUrl);
  }, [serverUrl]);

  useEffect(() => {
    if (config !== undefined) {
      setDefaultProfileId(config.routing.defaultProfileId);
      setRoles(config.routing.roles ?? {});
    }
  }, [config]);

  const handleSaveProfile = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setErrorMsg(null);
    setSaving(true);
    try {
      const apiKey =
        keyMode === "inline" && keyValue.trim().length > 0
          ? ({ type: "inline", value: keyValue.trim() } as const)
          : keyMode === "env" && keyValue.trim().length > 0
            ? ({ type: "env", envVar: keyValue.trim() } as const)
            : undefined;

      await onUpsertProfile({
        id: profileId.trim(),
        provider,
        model: model.trim(),
        ...(baseUrl.trim().length > 0 ? { baseUrl: baseUrl.trim() } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
        supportsTools: true,
        supportsCaching: provider === "anthropic",
      });
      setKeyValue("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRouting = async (): Promise<void> => {
    setErrorMsg(null);
    setSaving(true);
    try {
      const cleanRoles: Partial<Record<AgentRole, string>> = {};
      for (const role of AgentRoleSchema.options) {
        const val = roles[role];
        if (val !== undefined && val.length > 0) {
          cleanRoles[role] = val;
        }
      }
      await onUpdateRouting({
        defaultProfileId,
        roles: cleanRoles,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-6">
        {errorMsg !== null && (
          <Alert variant="destructive">
            <AlertDescription>{errorMsg}</AlertDescription>
          </Alert>
        )}

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Connection & Runtime</CardTitle>
            <CardDescription>
              Configure the `@harness/server` endpoint and execution sandbox mode.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <FieldGroup className="gap-4">
              <Field>
                <FieldLabel htmlFor="settings-server-url">Server URL</FieldLabel>
                <div className="flex gap-2">
                  <Input
                    id="settings-server-url"
                    value={urlDraft}
                    onChange={(e) => setUrlDraft(e.target.value)}
                    placeholder="http://127.0.0.1:3100"
                    className="font-mono text-xs"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      onServerUrlChange(urlDraft);
                      onReconnect();
                    }}
                  >
                    Connect
                  </Button>
                </div>
              </Field>
              <Field orientation="horizontal" className="justify-between">
                <FieldLabel>Sandbox Mode</FieldLabel>
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={sandboxMode}
                  onValueChange={(value: string) => {
                    if (value === "local" || value === "docker") {
                      onSandboxChange(value);
                    }
                  }}
                >
                  <ToggleGroupItem value="local">local</ToggleGroupItem>
                  <ToggleGroupItem value="docker">docker</ToggleGroupItem>
                </ToggleGroup>
              </Field>
              <Field orientation="horizontal" className="justify-between">
                <FieldLabel>Permission Mode</FieldLabel>
                <Select
                  value={permissionMode}
                  onValueChange={(v) =>
                    onPermissionModeChange(v as PermissionMode)
                  }
                >
                  <SelectTrigger className="w-44 text-xs">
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
              </Field>
            </FieldGroup>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Configured Profiles</CardTitle>
            <CardDescription>
              Saved BYOK model profiles in `~/.harness/config.json`.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {config === undefined || config.profiles.length === 0 ? (
              <Empty className="p-4">
                <EmptyHeader>
                  <EmptyDescription>
                    No profiles saved yet. Add one below.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="flex flex-col gap-2">
                {config.profiles.map((p) => (
                  <div
                    key={p.id}
                    className="bg-muted/30 flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-semibold">{p.id}</span>
                        <Badge variant="outline">{p.provider}</Badge>
                        <span className="truncate font-mono">{p.model}</span>
                      </div>
                      <span className="text-muted-foreground truncate font-mono text-[11px]">
                        key: {p.apiKeySource}
                        {p.apiKeyPreview !== undefined
                          ? ` (${p.apiKeyPreview})`
                          : ""}
                        {p.apiKeyEnvVar !== undefined
                          ? ` (${p.apiKeyEnvVar})`
                          : ""}
                        {p.baseUrl !== undefined ? ` · ${p.baseUrl}` : ""}
                      </span>
                    </div>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Delete profile ${p.id}`}
                      onClick={() => void onDeleteProfile(p.id)}
                    >
                      <Trash2 className="text-destructive" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Add / Update Profile</CardTitle>
            <CardDescription>
              For OpenRouter, select `openai-compatible` and set Base URL to
              `https://openrouter.ai/api/v1`.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={(e) => void handleSaveProfile(e)}>
              <FieldGroup className="gap-4">
                <div className="grid grid-cols-2 gap-3">
                  <Field>
                    <FieldLabel htmlFor="profile-id-input">Profile ID</FieldLabel>
                    <Input
                      id="profile-id-input"
                      value={profileId}
                      onChange={(e) => setProfileId(e.target.value)}
                      placeholder="default"
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Provider</FieldLabel>
                    <Select
                      value={provider}
                      onValueChange={(v) => setProvider(v as ProviderKind)}
                    >
                      <SelectTrigger className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {ProviderKindSchema.options.map((kind) => (
                            <SelectItem key={kind} value={kind}>
                              {kind}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <Field>
                    <FieldLabel htmlFor="model-id-input">Model ID</FieldLabel>
                    <Input
                      id="model-id-input"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="anthropic/claude-sonnet-4"
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="base-url-input">
                      Base URL (optional)
                    </FieldLabel>
                    <Input
                      id="base-url-input"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="https://openrouter.ai/api/v1"
                      className="font-mono text-xs"
                    />
                  </Field>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <Field>
                    <FieldLabel>Key Mode</FieldLabel>
                    <Select
                      value={keyMode}
                      onValueChange={(v) =>
                        setKeyMode(v as "inline" | "env" | "none")
                      }
                    >
                      <SelectTrigger className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="inline">Inline API Key</SelectItem>
                          <SelectItem value="env">Env Variable</SelectItem>
                          <SelectItem value="none">
                            Env Fallback / Keep
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field className="col-span-2">
                    <FieldLabel htmlFor="api-key-input">API Key</FieldLabel>
                    <Input
                      id="api-key-input"
                      type={keyMode === "inline" ? "password" : "text"}
                      value={keyValue}
                      onChange={(e) => setKeyValue(e.target.value)}
                      disabled={keyMode === "none"}
                      placeholder={
                        keyMode === "env"
                          ? "OPENROUTER_API_KEY"
                          : keyMode === "inline"
                            ? "sk-..."
                            : "Uses provider env var"
                      }
                      className="font-mono text-xs"
                    />
                  </Field>
                </div>

                <div>
                  <Button type="submit" size="sm" disabled={saving}>
                    Save Profile
                  </Button>
                </div>
              </FieldGroup>
            </form>
          </CardContent>
        </Card>

        {config !== undefined && config.profiles.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Role Model Routing</CardTitle>
              <CardDescription>
                Assign which profile handles chat (`coder`), review, compaction,
                exploration, and planning.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <FieldGroup className="gap-4">
                <div className="grid grid-cols-2 gap-3">
                  <Field>
                    <FieldLabel>Default Profile</FieldLabel>
                    <Select
                      value={defaultProfileId}
                      onValueChange={setDefaultProfileId}
                    >
                      <SelectTrigger className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {config.profiles.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.id}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                  {AgentRoleSchema.options.map((role) => (
                    <Field key={role}>
                      <FieldLabel className="capitalize">{role}</FieldLabel>
                      <Select
                        value={roles[role] ?? "__default__"}
                        onValueChange={(v) =>
                          setRoles((prev) => ({
                            ...prev,
                            [role]: v === "__default__" ? undefined : v,
                          }))
                        }
                      >
                        <SelectTrigger className="w-full text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="__default__">
                              (use default)
                            </SelectItem>
                            {config.profiles.map((p) => (
                              <SelectItem key={p.id} value={p.id}>
                                {p.id}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                  ))}
                </div>
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={saving}
                    onClick={() => void handleSaveRouting()}
                  >
                    Save Routing
                  </Button>
                </div>
              </FieldGroup>
            </CardContent>
          </Card>
        )}
      </div>
    </ScrollArea>
  );
}
