/**
 * Barrel exports for v2.4.0 Bidirectional Local Skill, Controlled Write & Git Audit Bridge (`src/tools/*`).
 */

export {
  ToolSandboxError,
  assertValidWorkspaceRoot,
  resolveWorkspacePath,
  isDeniedCredentialPath,
  getDeniedCredentialReason,
  assertReadableWorkspaceFile,
  readBoundedTextFile,
} from "./sandbox.mjs";

export {
  redactSecrets,
  defangToolOutput,
  prepareToolResultPayload,
} from "./redactor.mjs";

export {
  ToolSchemaError,
  validateToolArgs,
  canonicalJson,
  hashCanonicalArgs,
} from "./schema.mjs";

export {
  TOOL_CALL_SCHEMA,
  generateHopNonce,
  generateBoundaryTag,
  buildToolManifestPrompt,
  parseToolCallFromMarkdown,
  formatToolResultEnvelope,
} from "./protocol.mjs";

export { createBuiltinFsTools } from "./builtin-fs.mjs";
export {
  NEW_FILE_SENTINEL,
  MAX_WRITE_BYTES,
  buildUnifiedDiff,
  resolveWritableWorkspacePath,
  buildWriteApprovalPreview,
  createBuiltinWriteTools,
} from "./builtin-write.mjs";
export {
  captureWorkspaceBaseline,
  computeWorkspaceChanges,
} from "./git-audit.mjs";
export { createSkillTools } from "./skills.mjs";
export {
  loadBridgeConfig,
  probeBinaryAvailable,
  buildScrubbedChildEnv,
  execBridgeCommand,
  createBridgeTools,
} from "./bridge.mjs";
export { createToolRegistry } from "./registry.mjs";
