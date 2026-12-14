import { z } from "zod";
import {
  PermissionModeSchema,
  ToolRiskLevelSchema,
} from "./sandbox.js";
import { SandboxModeSchema } from "./events.js";
import { SessionIdSchema } from "./ids.js";
import { TraceRecordSchema } from "./observability.js";
import { PermissionPromptRequestSchema } from "./protocol.js";
import {
  ModelConfigSchema,
  ProviderKindSchema,
  RoleModelRoutingSchema,
} from "./providers.js";

/** Zod schema for redacted provider profile metadata safe to return over HTTP. */
export const RedactedModelProfileSchema = z.object({
  id: z.string().min(1),
  provider: ProviderKindSchema,
  model: z.string().min(1),
  baseUrl: z.string().url().optional(),
  headers: z.record(z.string().min(1), z.string()).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  supportsCaching: z.boolean().optional(),
  supportsReasoning: z.boolean().optional(),
  supportsTools: z.boolean().optional(),
  apiKeySource: z.enum(["none", "env", "inline"]),
  apiKeyEnvVar: z.string().min(1).optional(),
  apiKeyPreview: z.string().min(1).optional(),
  hasApiKey: z.boolean(),
});

/** Redacted provider profile returned to Web/Desktop UI clients. */
export type RedactedModelProfile = z.infer<typeof RedactedModelProfileSchema>;

/** Zod schema for `GET /providers/config` responses. */
export const ProvidersConfigResponseSchema = z.object({
  profiles: z.array(RedactedModelProfileSchema),
  routing: RoleModelRoutingSchema,
  detectedEnvVars: z.array(z.string()),
});

/** Redacted BYOK provider configuration and detected environment variables. */
export type ProvidersConfigResponse = z.infer<
  typeof ProvidersConfigResponseSchema
>;

/** Zod schema for `PUT /providers/profiles` requests. */
export const UpsertProviderProfileRequestSchema = ModelConfigSchema;

/** Request payload for creating or updating a BYOK model profile. */
export type UpsertProviderProfileRequest = z.infer<
  typeof UpsertProviderProfileRequestSchema
>;

/** Zod schema for `PUT /providers/routing` requests. */
export const UpdateProviderRoutingRequestSchema = RoleModelRoutingSchema;

/** Request payload for updating role-based model routing. */
export type UpdateProviderRoutingRequest = z.infer<
  typeof UpdateProviderRoutingRequestSchema
>;

/** Zod schema for a changed file entry in `GET /sessions/:id/diff`. */
export const WorkspaceDiffFileSchema = z.object({
  path: z.string().min(1),
  status: z.string().min(1),
});

/** Changed file status summary within a workspace diff. */
export type WorkspaceDiffFile = z.infer<typeof WorkspaceDiffFileSchema>;

/** Zod schema for `GET /sessions/:id/diff` responses. */
export const WorkspaceDiffResponseSchema = z.object({
  sessionId: SessionIdSchema,
  isGitRepo: z.boolean(),
  diff: z.string(),
  files: z.array(WorkspaceDiffFileSchema),
});

/** Workspace git status and unified diff payload. */
export type WorkspaceDiffResponse = z.infer<typeof WorkspaceDiffResponseSchema>;

/** Zod schema for `GET /sessions/:id/traces` responses. */
export const SessionTracesResponseSchema = z.object({
  sessionId: SessionIdSchema,
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  traces: z.array(TraceRecordSchema),
});

/** Paginated canonical trace records for a session. */
export type SessionTracesResponse = z.infer<typeof SessionTracesResponseSchema>;

/** Zod schema for `PUT /runtime/sandbox` requests. */
export const UpdateSandboxModeRequestSchema = z.object({
  mode: SandboxModeSchema,
});

/** Request payload for switching the active server sandbox mode. */
export type UpdateSandboxModeRequest = z.infer<
  typeof UpdateSandboxModeRequestSchema
>;

/** Zod schema for `GET /sessions/:id/permissions/pending` responses. */
export const PendingPermissionsResponseSchema = z.object({
  sessionId: SessionIdSchema,
  pending: z.array(PermissionPromptRequestSchema),
});

/** Active pending permission prompt list for a session. */
export type PendingPermissionsResponse = z.infer<
  typeof PendingPermissionsResponseSchema
>;

/** Zod schema for `PUT /runtime/permission-mode` requests. */
export const UpdatePermissionModeRequestSchema = z.object({
  mode: PermissionModeSchema,
});

/** Request payload for switching the active server permission mode. */
export type UpdatePermissionModeRequest = z.infer<
  typeof UpdatePermissionModeRequestSchema
>;

/** Zod schema for `PATCH /sessions/:id` requests. */
export const UpdateSessionRequestSchema = z.object({
  title: z.string().min(1).max(200),
});

/** Request payload for renaming a session. */
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>;

/** Zod schema for `GET /fs/dirs` responses. */
export const DirectoryListResponseSchema = z.object({
  currentPath: z.string().min(1),
  parentPath: z.string().nullable(),
  directories: z.array(
    z.object({
      name: z.string().min(1),
      path: z.string().min(1),
    }),
  ),
});

/** Directory listing response for browser workspace selection. */
export type DirectoryListResponse = z.infer<
  typeof DirectoryListResponseSchema
>;

/** Zod schema for `GET /sessions/:id/files` responses. */
export const WorkspaceFilesResponseSchema = z.object({
  sessionId: SessionIdSchema,
  files: z.array(z.string()),
});

/** Workspace-relative file list for `@file` mention autocomplete. */
export type WorkspaceFilesResponse = z.infer<
  typeof WorkspaceFilesResponseSchema
>;

export { ToolRiskLevelSchema };
