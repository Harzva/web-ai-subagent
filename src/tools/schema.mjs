/**
 * Zero-dependency strict tool-argument schema validator + canonical JSON hashing.
 * Enforces `additionalProperties: false` and `allowLeadingDash: false` by default
 * on all string parameters to block argument/flag smuggling.
 */

import crypto from "node:crypto";

export class ToolSchemaError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = "ToolSchemaError";
    this.code = "INVALID_TOOL_ARGS";
    this.category = "PRECONDITION_ERROR";
    this.exitCode = 2;
    this.errors = errors;
  }
}

function validateValue(key, rawVal, prop, errors) {
  let val = rawVal;
  if (val === undefined) {
    if (prop.default !== undefined) val = prop.default;
    else return undefined;
  }

  const expectedType = prop.type;
  if (expectedType === "string") {
    if (typeof val !== "string") {
      errors.push(`${key} must be a string.`);
      return val;
    }
    if (val.includes("\0")) {
      errors.push(`${key} must not contain NUL bytes.`);
    }
    const allowLeadingDash = prop.allowLeadingDash === true;
    if (!allowLeadingDash && val.trimStart().startsWith("-")) {
      errors.push(`${key} must not start with "-" (flag smuggling blocked).`);
    }
    if (prop.minLength !== undefined && val.length < prop.minLength) {
      errors.push(`${key} length must be >= ${prop.minLength}.`);
    }
    if (prop.maxLength !== undefined && val.length > prop.maxLength) {
      errors.push(`${key} length must be <= ${prop.maxLength}.`);
    }
    if (prop.pattern !== undefined) {
      const rx = prop.pattern instanceof RegExp ? prop.pattern : new RegExp(prop.pattern);
      if (!rx.test(val)) {
        errors.push(`${key} does not match required pattern.`);
      }
    }
  } else if (expectedType === "integer" || expectedType === "number") {
    if (typeof val !== "number" || !Number.isFinite(val)) {
      errors.push(`${key} must be a finite ${expectedType}.`);
      return val;
    }
    if (expectedType === "integer" && !Number.isInteger(val)) {
      errors.push(`${key} must be an integer.`);
    }
    const min = prop.min ?? prop.minimum;
    const max = prop.max ?? prop.maximum;
    if (min !== undefined && val < min) errors.push(`${key} must be >= ${min}.`);
    if (max !== undefined && val > max) errors.push(`${key} must be <= ${max}.`);
  } else if (expectedType === "boolean") {
    if (typeof val !== "boolean") {
      errors.push(`${key} must be a boolean.`);
      return val;
    }
  } else if (expectedType === "array") {
    if (!Array.isArray(val)) {
      errors.push(`${key} must be an array.`);
      return val;
    }
    if (prop.maxItems !== undefined && val.length > prop.maxItems) {
      errors.push(`${key} must contain at most ${prop.maxItems} items.`);
    }
    if (prop.items) {
      val = val.map((item, idx) => validateValue(`${key}[${idx}]`, item, prop.items, errors));
    }
  }

  if (Array.isArray(prop.enum) && !prop.enum.includes(val)) {
    errors.push(`${key} must be one of: ${prop.enum.join(", ")}.`);
  }
  return val;
}

/**
 * Validate tool arguments against a JSON-schema-like ToolSpec schema.
 * Always enforces `additionalProperties: false` unless explicitly set to `true`.
 */
export function validateToolArgs(schema = {}, rawArgs = {}) {
  const errors = [];
  const input = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["Tool args must be a JSON object."], value: null };
  }

  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const allowAdditional = schema.additionalProperties === true;

  if (!allowAdditional) {
    for (const k of Object.keys(input)) {
      if (!Object.prototype.hasOwnProperty.call(props, k)) {
        errors.push(`Unexpected argument "${k}" (additionalProperties is false).`);
      }
    }
  }

  for (const reqKey of required) {
    if (input[reqKey] === undefined || input[reqKey] === null || input[reqKey] === "") {
      errors.push(`Missing required argument "${reqKey}".`);
    }
  }

  const out = {};
  for (const [k, prop] of Object.entries(props)) {
    const val = validateValue(k, input[k], prop, errors);
    if (val !== undefined) out[k] = val;
  }
  if (allowAdditional) {
    for (const [k, v] of Object.entries(input)) {
      if (!Object.prototype.hasOwnProperty.call(props, k) && v !== undefined) {
        out[k] = v;
      }
    }
  }

  return errors.length === 0 ? { ok: true, errors: [], value: out } : { ok: false, errors, value: null };
}

/**
 * Deterministic canonical JSON stringification with lexicographically sorted object keys.
 */
export function canonicalJson(val) {
  if (val === null || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const keys = Object.keys(val)
    .filter((k) => val[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(",")}}`;
}

/**
 * Compute deterministic SHA-256 hex digest of `(tool, canonicalJson(args))`
 * for duplicate-call loop breaking and approval TOCTOU verification.
 */
export function hashCanonicalArgs(tool, args = {}) {
  const payload = canonicalJson({ tool: String(tool || ""), args: args ?? {} });
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}
