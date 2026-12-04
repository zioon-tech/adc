import { z } from "zod";

export const WORKSPACE_PROTOCOL_VERSION = "0.1" as const;

export const WorkspaceFeatureSchema = z
  .object({
    protocolVersion: z.literal(WORKSPACE_PROTOCOL_VERSION),
    files: z.boolean(),
    terminal: z.enum(["none", "pipe", "pty"]),
    maxFileChunkBytes: z
      .number()
      .int()
      .min(4096)
      .max(1024 * 1024),
    maxTerminalFrameBytes: z
      .number()
      .int()
      .min(1024)
      .max(256 * 1024),
    generation: z.string().min(16).max(128).optional(),
    maxFileUploadBytes: z.number().int().positive().max(64 * 1024 * 1024).optional()
  })
  .strict();
export type WorkspaceFeature = z.infer<typeof WorkspaceFeatureSchema>;

export const WorkspaceSessionModeSchema = z.enum(["read-only", "read-write"]);
export type WorkspaceSessionMode = z.infer<typeof WorkspaceSessionModeSchema>;

export const WorkspaceSessionBindingSchema = z
  .object({
    sessionId: z.string().regex(/^wss_[a-z0-9][a-z0-9_-]{15,127}$/),
    accountId: z.string().min(1).max(160),
    nodeId: z.string().min(1).max(160),
    rootId: z.string().min(1).max(160),
    mode: WorkspaceSessionModeSchema,
    terminal: z.boolean(),
    userId: z.string().min(1).max(160).optional(),
    generation: z.string().min(16).max(128).optional(),
    authorizationVersion: z.number().int().positive().optional(),
    audience: z.literal("adc:workspace").optional(),
    issuedAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true })
  })
  .strict();
export type WorkspaceSessionBinding = z.infer<typeof WorkspaceSessionBindingSchema>;

export const WorkspaceEntrySchema = z
  .object({
    name: z.string().min(1).max(1024),
    path: z.string().max(32_767),
    kind: z.enum(["file", "directory", "symlink", "other"]),
    size: z.number().int().nonnegative(),
    modifiedAt: z.iso.datetime({ offset: true }),
    writable: z.boolean()
  })
  .strict();
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;

export const WorkspaceFileStatSchema = WorkspaceEntrySchema.extend({
  version: z.string().regex(/^v1:[A-Za-z0-9_-]{16,256}$/)
}).strict();
export type WorkspaceFileStat = z.infer<typeof WorkspaceFileStatSchema>;

const RequestBase = {
  requestId: z.string().regex(/^wrq_[a-z0-9][a-z0-9_-]{7,127}$/)
} as const;
const RelativePathSchema = z
  .string()
  .max(32_767)
  .refine((value) => !value.startsWith("/") && !value.startsWith("\\\\"), {
    message: "Workspace paths must be relative to the bound root."
  });
const Base64PayloadSchema = z
  .string()
  .max(1_500_000)
  .refine(
    (value) =>
      value.length % 4 === 0 &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value),
    "Payload must be canonical base64."
  );

export const WorkspaceRequestSchema = z.discriminatedUnion("type", [
  z.object({
    ...RequestBase, type: z.literal("file.upload.begin"), path: RelativePathSchema,
    size: z.number().int().nonnegative().max(64 * 1024 * 1024),
    ifMatch: z.string().regex(/^v1:[A-Za-z0-9_-]{16,256}$/).optional(),
    createOnly: z.boolean().default(false)
  }).strict(),
  z.object({
    ...RequestBase, type: z.literal("file.upload.chunk"),
    uploadId: z.string().regex(/^upl_[a-f0-9]{32}$/),
    offset: z.number().int().nonnegative(), dataBase64: Base64PayloadSchema
  }).strict(),
  z.object({
    ...RequestBase, type: z.literal("file.upload.commit"),
    uploadId: z.string().regex(/^upl_[a-f0-9]{32}$/)
  }).strict(),
  z.object({
    ...RequestBase, type: z.literal("file.upload.abort"),
    uploadId: z.string().regex(/^upl_[a-f0-9]{32}$/)
  }).strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("file.list"),
      path: RelativePathSchema.default(""),
      cursor: z.string().max(2048).optional(),
      limit: z.number().int().min(1).max(500).default(100)
    })
    .strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("file.stat"),
      path: RelativePathSchema
    })
    .strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("file.read"),
      path: RelativePathSchema,
      offset: z.number().int().nonnegative().default(0),
      length: z
        .number()
        .int()
        .min(1)
        .max(1024 * 1024)
    })
    .strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("file.write"),
      path: RelativePathSchema,
      dataBase64: Base64PayloadSchema,
      ifMatch: z
        .string()
        .regex(/^v1:[A-Za-z0-9_-]{16,256}$/)
        .optional(),
      createOnly: z.boolean().default(false)
    })
    .strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("terminal.create"),
      cwd: RelativePathSchema.default(""),
      columns: z.number().int().min(20).max(500).default(120),
      rows: z.number().int().min(5).max(300).default(32),
      backend: z.enum(["local", "managed-ssh"]).optional()
    })
    .strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("terminal.attach"),
      terminalId: z.string().regex(/^term_[a-z0-9][a-z0-9_-]{15,127}$/),
      afterSequence: z.number().int().nonnegative().default(0)
    })
    .strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("terminal.input"),
      terminalId: z.string().regex(/^term_[a-z0-9][a-z0-9_-]{15,127}$/),
      dataBase64: Base64PayloadSchema
    })
    .strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("terminal.resize"),
      terminalId: z.string().regex(/^term_[a-z0-9][a-z0-9_-]{15,127}$/),
      columns: z.number().int().min(20).max(500),
      rows: z.number().int().min(5).max(300)
    })
    .strict(),
  z
    .object({
      ...RequestBase,
      type: z.literal("terminal.close"),
      terminalId: z.string().regex(/^term_[a-z0-9][a-z0-9_-]{15,127}$/)
    })
    .strict()
]);
export type WorkspaceRequest = z.infer<typeof WorkspaceRequestSchema>;

export const WorkspaceResponseSchema = z.union([
  z
    .object({
      type: z.literal("session.ready"),
      session: WorkspaceSessionBindingSchema,
      feature: WorkspaceFeatureSchema
    })
    .strict(),
  z
    .object({
      type: z.literal("response"),
      requestId: RequestBase.requestId,
      ok: z.literal(true),
      result: z.unknown()
    })
    .strict(),
  z
    .object({
      type: z.literal("response"),
      requestId: RequestBase.requestId,
      ok: z.literal(false),
      error: z
        .object({
          code: z.enum([
            "invalid_request",
            "denied",
            "not_found",
            "conflict",
            "unavailable",
            "internal"
          ]),
          message: z.string().min(1).max(2000),
          retryable: z.boolean()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      type: z.literal("terminal.output"),
      terminalId: z.string().regex(/^term_[a-z0-9][a-z0-9_-]{15,127}$/),
      sequence: z.number().int().positive(),
      stream: z.enum(["stdout", "stderr"]),
      dataBase64: z.string().max(350_000)
    })
    .strict(),
  z
    .object({
      type: z.literal("terminal.exit"),
      terminalId: z.string().regex(/^term_[a-z0-9][a-z0-9_-]{15,127}$/),
      sequence: z.number().int().positive(),
      exitCode: z.number().int().nullable(),
      signal: z.string().max(64).nullable()
    })
    .strict(),
  z
    .object({
      type: z.literal("session.closed"),
      reason: z.string().min(1).max(500)
    })
    .strict()
]);
export type WorkspaceResponse = z.infer<typeof WorkspaceResponseSchema>;

export const WorkspaceNodeFrameSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("session.open"),
      session: WorkspaceSessionBindingSchema
    })
    .strict(),
  z
    .object({
      type: z.literal("session.close"),
      sessionId: WorkspaceSessionBindingSchema.shape.sessionId,
      reason: z.string().min(1).max(500)
    })
    .strict(),
  z
    .object({
      type: z.literal("request"),
      sessionId: WorkspaceSessionBindingSchema.shape.sessionId,
      request: WorkspaceRequestSchema
    })
    .strict(),
  z
    .object({
      type: z.literal("event"),
      sessionId: WorkspaceSessionBindingSchema.shape.sessionId,
      event: WorkspaceResponseSchema
    })
    .strict()
]);
export type WorkspaceNodeFrame = z.infer<typeof WorkspaceNodeFrameSchema>;

export const WorkspaceSessionCreateSchema = z
  .object({
    nodeId: z.string().min(1).max(160),
    rootId: z.string().min(1).max(160),
    mode: WorkspaceSessionModeSchema.default("read-only"),
    terminal: z.boolean().default(false),
    ttlSeconds: z.number().int().min(60).max(3600).default(900)
  })
  .strict();
export type WorkspaceSessionCreate = z.infer<typeof WorkspaceSessionCreateSchema>;

export const WorkspaceSessionCreatedSchema = z
  .object({
    session: WorkspaceSessionBindingSchema,
    ticket: z.string().regex(/^wst_[A-Za-z0-9_-]{32,256}$/),
    websocketPath: z.literal("/api/v1/workspace/connect"),
    protocol: z.literal("adc.workspace.v1")
  })
  .strict();
export type WorkspaceSessionCreated = z.infer<typeof WorkspaceSessionCreatedSchema>;
