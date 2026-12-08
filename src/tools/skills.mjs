/**
 * Layer 2 — Opt-in Local Agent Skills Reader (`skill_list`, `skill_read`).
 * Zero runtime dependencies.
 *
 * Security invariants:
 * - Exposes ZERO skills by default! Only skills explicitly opted in via `allowSkills` are visible.
 * - `skill_read` is strictly confined via `realpathSync` to `SKILL.md` and `references/**`.
 * - Output is scrubbed through `redactor.mjs` before returning.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ToolSandboxError,
  isDeniedCredentialPath,
  readBoundedTextFile,
} from "./sandbox.mjs";
import { redactSecrets } from "./redactor.mjs";

function parseSkillDescription(skillMdPath) {
  try {
    const res = readBoundedTextFile(skillMdPath, { startLine: 1, maxLines: 40, maxBytes: 4096 });
    const fmMatch = res.text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fmMatch) {
      const descLine = fmMatch[1].match(/^description\s*:\s*(.+)$/m);
      if (descLine) {
        return descLine[1].trim().replace(/^["']|["']$/g, "").slice(0, 180);
      }
    }
    const firstNonEmpty = res.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("---"));
    return (firstNonEmpty || "").slice(0, 180);
  } catch {
    return "";
  }
}

function listReferenceFiles(skillRootReal) {
  const refDir = path.join(skillRootReal, "references");
  if (!fs.existsSync(refDir)) return [];
  const files = [];

  function walk(dirReal, relPrefix) {
    if (files.length >= 60) return;
    let entries;
    try {
      entries = fs.readdirSync(dirReal, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= 60) return;
      if (entry.isSymbolicLink()) continue;
      const childRel = `${relPrefix}/${entry.name}`;
      const childReal = path.join(dirReal, entry.name);
      if (isDeniedCredentialPath(childReal, childRel)) continue;
      if (entry.isDirectory()) {
        walk(childReal, childRel);
      } else if (entry.isFile()) {
        files.push(childRel);
      }
    }
  }

  try {
    const realRef = fs.realpathSync(refDir);
    const rel = path.relative(skillRootReal, realRef);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      walk(realRef, "references");
    }
  } catch {
    return [];
  }
  return files;
}

function discoverAllowedSkills({ allowSkills = [], skillDirs = [], homeDir = os.homedir() } = {}) {
  const allowedSet = new Set(
    (Array.isArray(allowSkills) ? allowSkills : [])
      .map((s) => String(s || "").trim())
      .filter(Boolean)
  );
  if (allowedSet.size === 0) return new Map();

  const candidateRoots = [
    ...(Array.isArray(skillDirs) ? skillDirs : []),
    path.join(homeDir, ".agents", "skills"),
    path.join(homeDir, ".gemini", "config", "skills"),
  ]
    .map((d) => String(d || "").trim())
    .filter(Boolean);

  const skillMap = new Map();

  for (const rawDir of candidateRoots) {
    let dirReal;
    try {
      dirReal = fs.realpathSync(path.resolve(rawDir));
    } catch {
      continue;
    }

    // Case A: rawDir itself is a skill directory containing SKILL.md
    const directSkillMd = path.join(dirReal, "SKILL.md");
    const directName = path.basename(dirReal);
    if (allowedSet.has(directName) && !skillMap.has(directName) && fs.existsSync(directSkillMd)) {
      skillMap.set(directName, {
        name: directName,
        rootReal: dirReal,
        description: parseSkillDescription(directSkillMd),
        references: listReferenceFiles(dirReal),
      });
    }

    // Case B: rawDir is a parent directory containing `<skillName>/SKILL.md`
    for (const skillName of allowedSet) {
      if (skillMap.has(skillName)) continue;
      if (skillName.includes("/") || skillName.includes("\\") || skillName.includes("..")) continue;
      const subDir = path.join(dirReal, skillName);
      const skillMd = path.join(subDir, "SKILL.md");
      if (!fs.existsSync(skillMd)) continue;
      try {
        const subReal = fs.realpathSync(subDir);
        skillMap.set(skillName, {
          name: skillName,
          rootReal: subReal,
          description: parseSkillDescription(path.join(subReal, "SKILL.md")),
          references: listReferenceFiles(subReal),
        });
      } catch {
        // skip unreadable skill dir
      }
    }
  }

  return skillMap;
}

/**
 * Create allowlisted `skill_list` and `skill_read` tools (`risk: "read"`).
 * Returns `[]` when `allowSkills` is empty (zero skills exposed by default).
 */
export function createSkillTools({ allowSkills = [], skillDirs = [], homeDir = os.homedir() } = {}) {
  const skillMap = discoverAllowedSkills({ allowSkills, skillDirs, homeDir });
  if (skillMap.size === 0) return [];

  const allowedNames = Array.from(skillMap.keys()).sort();

  const skillListTool = {
    name: "skill_list",
    description: `List explicitly allowlisted local skills (${allowedNames.join(", ")}) and their reference files.`,
    risk: "read",
    schema: {
      additionalProperties: false,
      properties: {},
    },
    async execute() {
      const lines = allowedNames.map((name) => {
        const info = skillMap.get(name);
        const refs = info.references.length > 0 ? ` | refs: ${info.references.slice(0, 8).join(", ")}` : "";
        return `- ${name}: ${info.description || "(no description)"}${refs}`;
      });
      const scrubbed = redactSecrets(lines.join("\n"));
      return {
        text: `Allowlisted local skills (${allowedNames.length}):\n${scrubbed.text}`,
        truncated: false,
        redactionsCount: scrubbed.redactionsCount,
        kinds: scrubbed.kinds,
      };
    },
  };

  const skillReadTool = {
    name: "skill_read",
    description: "Read SKILL.md or a file under references/** from an explicitly allowlisted local skill.",
    risk: "read",
    schema: {
      additionalProperties: false,
      required: ["skill"],
      properties: {
        skill: { type: "string", enum: allowedNames, allowLeadingDash: false },
        file: { type: "string", default: "SKILL.md", maxLength: 256, allowLeadingDash: false },
        start_line: { type: "integer", default: 1, min: 1, max: 10000 },
        max_lines: { type: "integer", default: 200, min: 1, max: 300 },
      },
    },
    async execute(args) {
      const info = skillMap.get(args.skill);
      if (!info) {
        throw new ToolSandboxError("SKILL_NOT_ALLOWED", `Skill "${args.skill}" is not allowlisted.`);
      }

      const requestedFile = String(args.file || "SKILL.md").replace(/\\/g, "/").replace(/^\.\//, "");
      const isAllowedRel =
        requestedFile === "SKILL.md" ||
        (requestedFile.startsWith("references/") && !requestedFile.includes(".."));
      if (!isAllowedRel) {
        throw new ToolSandboxError(
          "SKILL_PATH_DENIED",
          `skill_read only allows "SKILL.md" or "references/**" (received "${args.file}").`
        );
      }

      const candidate = path.resolve(info.rootReal, requestedFile);
      let realPath;
      try {
        realPath = fs.realpathSync(candidate);
      } catch {
        throw new ToolSandboxError("PATH_NOT_FOUND", `Skill file not found: ${args.skill}/${requestedFile}`);
      }

      const relFromRoot = path.relative(info.rootReal, realPath).replace(/\\/g, "/");
      const confined =
        relFromRoot === "SKILL.md" ||
        (relFromRoot.startsWith("references/") && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot));
      if (!confined) {
        throw new ToolSandboxError(
          "SKILL_PATH_DENIED",
          `Symlink or path escapes skill SKILL.md / references/** boundary: ${args.file}`
        );
      }

      if (isDeniedCredentialPath(realPath, relFromRoot)) {
        throw new ToolSandboxError("CREDENTIAL_PATH_DENIED", `Refused to read credential artifact in skill: ${relFromRoot}`);
      }

      const readRes = readBoundedTextFile(realPath, {
        startLine: args.start_line ?? 1,
        maxLines: args.max_lines ?? 200,
        maxBytes: 15_000,
      });
      const scrubbed = redactSecrets(readRes.text);
      return {
        text: `Skill: ${args.skill} | File: ${relFromRoot} (lines ${readRes.startLine}-${readRes.endLine})\n${scrubbed.text}`,
        truncated: readRes.truncated,
        redactionsCount: scrubbed.redactionsCount,
        kinds: scrubbed.kinds,
      };
    },
  };

  return [skillListTool, skillReadTool];
}
