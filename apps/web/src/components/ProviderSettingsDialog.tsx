import {
  AgentRoleSchema,
  ProviderKindSchema,
  type AgentRole,
  type ModelConfig,
  type ProviderKind,
  type ProvidersConfigResponse,
  type RoleModelRouting,
} from "@harness/contracts";
import { Trash2 } from "lucide-react";
import { useEffect, useState, type JSX } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";

export interface ProviderSettingsDialogProps {
  readonly open: boolean;
  readonly config?: ProvidersConfigResponse;
  readonly onOpenChange: (open: boolean) => void;
  readonly onUpsertProfile: (profile: ModelConfig) => Promise<void>;
  readonly onDeleteProfile: (profileId: string) => Promise<void>;
  readonly onUpdateRouting: (routing: RoleModelRouting) => Promise<void>;
}

/** Modal for managing BYOK model profiles and per-role routing using shadcn/ui primitives. */
export function ProviderSettingsDialog({
  open,
  config,
  onOpenChange,
  onUpsertProfile,
  onDeleteProfile,
  onUpdateRouting,
}: ProviderSettingsDialogProps): JSX.Element {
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
      const cleanedRoles: Partial<Record<AgentRole, string>> = {};
      for (const role of AgentRoleSchema.options) {
        const assigned = roles[role];
        if (assigned !== undefined && assigned.length > 0 && assigned !== "__default__") {
          cleanedRoles[role] = assigned;
        }
      }
      await onUpdateRouting({
        defaultProfileId,
        ...(Object.keys(cleanedRoles).length > 0 ? { roles: cleanedRoles } : {}),
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>BYOK Provider & Model Routing</DialogTitle>
          <DialogDescription>
            Configure any LLM API key or OpenAI-compatible endpoint. Secrets are
            stored locally and masked when read back.
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[75vh] pr-3">
          <div className="flex flex-col gap-4">
            {errorMsg !== null && (
              <Alert variant="destructive">
                <AlertDescription>{errorMsg}</AlertDescription>
              </Alert>
            )}

            {config !== undefined && config.detectedEnvVars.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">Detected env keys:</span>
                {config.detectedEnvVars.map((envVar) => (
                  <Badge key={envVar} variant="secondary">
                    {envVar}
                  </Badge>
                ))}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label className="text-xs">Configured Profiles</Label>
              {config === undefined || config.profiles.length === 0 ? (
                <Empty className="p-4">
                  <EmptyHeader>
                    <EmptyDescription>
                      No profiles saved yet. Add one below.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {config.profiles.map((p) => (
                    <div
                      key={p.id}
                      className="bg-muted/30 flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                    >
                      <div className="flex flex-col gap-0.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold">{p.id}</span>
                          <Badge variant="outline">{p.provider}</Badge>
                          <span className="font-mono">{p.model}</span>
                        </div>
                        <span className="text-muted-foreground font-mono text-[11px]">
                          key: {p.apiKeySource}
                          {p.apiKeyPreview !== undefined ? ` (${p.apiKeyPreview})` : ""}
                          {p.apiKeyEnvVar !== undefined ? ` (${p.apiKeyEnvVar})` : ""}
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
            </div>

            <Separator />

            <form
              onSubmit={(e) => void handleSaveProfile(e)}
              className="flex flex-col gap-3"
            >
              <Label className="text-xs">Add / Update Profile</Label>
              <div className="grid grid-cols-2 gap-2">
                <Input
                  value={profileId}
                  onChange={(e) => setProfileId(e.target.value)}
                  placeholder="Profile ID (e.g. default)"
                  className="h-8 text-xs font-mono"
                />
                <Select
                  value={provider}
                  onValueChange={(v) => setProvider(v as ProviderKind)}
                >
                  <SelectTrigger className="h-8 text-xs">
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
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="Model ID (e.g. gpt-4o)"
                  className="h-8 text-xs font-mono"
                />
                <Input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="Base URL (optional)"
                  className="h-8 text-xs font-mono"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <Select
                  value={keyMode}
                  onValueChange={(v) => setKeyMode(v as "inline" | "env" | "none")}
                >
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="inline">Inline API Key</SelectItem>
                      <SelectItem value="env">Env Variable</SelectItem>
                      <SelectItem value="none">Env Fallback / Keep</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <Input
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
                  className="col-span-2 h-8 text-xs font-mono"
                />
              </div>
              <Button type="submit" size="sm" disabled={saving} className="w-fit">
                Save Profile
              </Button>
            </form>

            {config !== undefined && config.profiles.length > 0 && (
              <>
                <Separator />
                <FieldGroup className="gap-2.5">
                  <Label className="text-xs">Role Model Routing</Label>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <Field className="gap-1">
                      <FieldLabel className="text-muted-foreground text-xs">
                        Default Profile
                      </FieldLabel>
                      <Select
                        value={defaultProfileId}
                        onValueChange={setDefaultProfileId}
                      >
                        <SelectTrigger className="h-8 text-xs">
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
                      <Field key={role} className="gap-1">
                        <FieldLabel className="text-muted-foreground text-xs capitalize">
                          {role}
                        </FieldLabel>
                        <Select
                          value={roles[role] ?? "__default__"}
                          onValueChange={(v) =>
                            setRoles((prev) => ({
                              ...prev,
                              [role]: v === "__default__" ? undefined : v,
                            }))
                          }
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              <SelectItem value="__default__">(use default)</SelectItem>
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
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={saving}
                    onClick={() => void handleSaveRouting()}
                    className="w-fit"
                  >
                    Save Routing
                  </Button>
                </FieldGroup>
              </>
            )}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
