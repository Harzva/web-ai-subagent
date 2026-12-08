/**
 * Barrel exports for v2.3.0 Bidirectional Local Skill & Tool-Call Bridge (`src/tools/*`).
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
export { createSkillTools } from "./skills.mjs";
export {
  loadBridgeConfig,
  probeBinaryAvailable,
  buildScrubbedChildEnv,
  execBridgeCommand,
  createBridgeTools,
} from "./bridge.mjs";
export { createToolRegistry } from "./registry.mjs";
