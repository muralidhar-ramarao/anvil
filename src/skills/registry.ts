import fs from "node:fs";
import path from "node:path";
import { getGlobalConfigDir } from "../config/loader.js";
import type { AnvilConfig, SkillProfile } from "../types.js";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function normalizeSkillSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "custom-skill";
}

export function getSkillsDir(scope: "global" | "project", cwd: string): string {
  return scope === "project"
    ? path.join(path.resolve(cwd), ".anvil", "skills")
    : path.join(getGlobalConfigDir(), "skills");
}

function parseFrontmatter(raw: string): {
  meta: Record<string, string | string[]>;
  body: string;
} {
  const trimmed = raw.replace(/^\uFEFF/, "");
  const match = trimmed.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: trimmed.trim() };
  }
  const yamlBlock = match[1];
  const body = match[2].trim();
  const meta: Record<string, string | string[]> = {};

  for (const line of yamlBlock.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    let val = line.slice(colon + 1).trim();
    if (!key) continue;

    if (val.startsWith("[") && val.endsWith("]")) {
      const items = val
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      meta[key] = items;
    } else {
      val = val.replace(/^["']|["']$/g, "");
      meta[key] = val;
    }
  }
  return { meta, body };
}

export function parseSkillMarkdown(
  raw: string,
  fallbackSlug: string,
  source: "global" | "project",
  filePath: string
): SkillProfile {
  const { meta, body } = parseFrontmatter(raw);
  const headingMatch = body.match(/^#\s+(.+)$/m);
  const name =
    (typeof meta.name === "string" && meta.name.trim()) ||
    headingMatch?.[1]?.trim() ||
    fallbackSlug;
  const slug = normalizeSkillSlug(
    (typeof meta.slug === "string" && meta.slug.trim()) ||
      (typeof meta.name === "string" && meta.name.trim()) ||
      fallbackSlug
  );

  let description = typeof meta.description === "string" ? meta.description.trim() : "";
  if (!description) {
    const firstPara = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("```"));
    description = firstPara ? firstPara.slice(0, 180) : `Portable skill: ${name}`;
  }

  let tags: string[] = [];
  if (Array.isArray(meta.tags)) {
    tags = meta.tags;
  } else if (typeof meta.tags === "string" && meta.tags.trim()) {
    tags = meta.tags
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const version = typeof meta.version === "string" && meta.version.trim() ? meta.version.trim() : undefined;

  return {
    name,
    slug,
    description,
    instructions: body,
    tags,
    version,
    source,
    filePath,
    enabled: true,
  };
}

export function formatSkillMarkdown(skill: {
  name: string;
  description: string;
  instructions: string;
  tags?: string[];
  version?: string;
}): string {
  const lines = [
    "---",
    `name: ${skill.name.trim()}`,
    `description: ${skill.description.trim().replace(/\r?\n/g, " ")}`,
  ];
  if (skill.tags && skill.tags.length > 0) {
    lines.push(`tags: [${skill.tags.map((t) => t.trim()).filter(Boolean).join(", ")}]`);
  }
  if (skill.version?.trim()) {
    lines.push(`version: ${skill.version.trim()}`);
  }
  lines.push("---", "", skill.instructions.trim(), "");
  return lines.join("\n");
}

export function saveSkillToDisk(
  input: {
    name: string;
    slug?: string;
    description: string;
    instructions: string;
    tags?: string[];
    version?: string;
  },
  scope: "global" | "project",
  cwd: string
): SkillProfile {
  const slug = normalizeSkillSlug(input.slug || input.name);
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Invalid skill slug "${slug}"`);
  }
  const baseDir = getSkillsDir(scope, cwd);
  const skillDir = path.join(baseDir, slug);
  fs.mkdirSync(skillDir, { recursive: true, mode: 0o755 });
  const filePath = path.join(skillDir, "SKILL.md");
  const content = formatSkillMarkdown({
    name: input.name.trim() || slug,
    description: input.description.trim() || `Portable skill: ${input.name}`,
    instructions: input.instructions,
    tags: input.tags,
    version: input.version,
  });
  fs.writeFileSync(filePath, content, "utf8");
  return parseSkillMarkdown(content, slug, scope, filePath);
}

export function importSkillMarkdownToDisk(
  rawMarkdown: string,
  scope: "global" | "project",
  cwd: string,
  fallbackName?: string
): SkillProfile {
  const parsed = parseSkillMarkdown(
    rawMarkdown,
    normalizeSkillSlug(fallbackName || "imported-skill"),
    scope,
    ""
  );
  return saveSkillToDisk(
    {
      name: parsed.name,
      slug: parsed.slug,
      description: parsed.description,
      instructions: parsed.instructions,
      tags: parsed.tags,
      version: parsed.version,
    },
    scope,
    cwd
  );
}

export function deleteSkillFromDisk(
  slug: string,
  scope: "global" | "project",
  cwd: string
): boolean {
  const cleanSlug = normalizeSkillSlug(slug);
  if (!SLUG_RE.test(cleanSlug)) {
    throw new Error(`Invalid skill slug "${slug}"`);
  }
  const baseDir = getSkillsDir(scope, cwd);
  const folderPath = path.join(baseDir, cleanSlug);
  const flatFile = path.join(baseDir, `${cleanSlug}.md`);
  let removed = false;
  if (fs.existsSync(folderPath) && fs.statSync(folderPath).isDirectory()) {
    fs.rmSync(folderPath, { recursive: true, force: true });
    removed = true;
  }
  if (fs.existsSync(flatFile) && fs.statSync(flatFile).isFile()) {
    fs.unlinkSync(flatFile);
    removed = true;
  }
  return removed;
}

export class SkillRegistry {
  private skills = new Map<string, SkillProfile>();

  constructor(
    private readonly cwd: string,
    private config: AnvilConfig
  ) {
    this.reload();
  }

  updateConfig(config: AnvilConfig): void {
    this.config = config;
    this.reload();
  }

  reload(): SkillProfile[] {
    this.skills.clear();

    const sources: Array<{ dir: string; source: "global" | "project" }> = [
      { dir: getSkillsDir("global", this.cwd), source: "global" },
      { dir: getSkillsDir("project", this.cwd), source: "project" },
    ];

    for (const { dir, source } of sources) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      for (const entry of fs.readdirSync(dir).sort()) {
        if (entry.startsWith(".") || entry.startsWith("_")) continue;
        const full = path.join(dir, entry);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        let skillFile: string | null = null;
        let fallbackSlug = entry;
        if (stat.isDirectory()) {
          const candidate = path.join(full, "SKILL.md");
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            skillFile = candidate;
          }
        } else if (stat.isFile() && entry.toLowerCase().endsWith(".md")) {
          skillFile = full;
          fallbackSlug = path.basename(entry, path.extname(entry));
        }

        if (!skillFile) continue;
        try {
          const raw = fs.readFileSync(skillFile, "utf8");
          const parsed = parseSkillMarkdown(raw, fallbackSlug, source, skillFile);
          const override = this.config.skills?.[parsed.slug];
          if (override && typeof override.enabled === "boolean") {
            parsed.enabled = override.enabled;
          }
          this.skills.set(parsed.slug, parsed);
        } catch {
          // ignore unreadable skill file
        }
      }
    }

    return this.list();
  }

  list(): SkillProfile[] {
    return Array.from(this.skills.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  listEnabled(): SkillProfile[] {
    return this.list().filter((s) => s.enabled);
  }

  get(nameOrSlug: string): SkillProfile | undefined {
    const key = normalizeSkillSlug(nameOrSlug);
    const direct = this.skills.get(key);
    if (direct) return direct;
    const lower = nameOrSlug.trim().toLowerCase();
    for (const s of this.skills.values()) {
      if (s.name.toLowerCase() === lower || s.slug === lower) return s;
    }
    return undefined;
  }

  /**
   * Produces a compact, model-agnostic, byte-stable index for the system prompt.
   * Works identically across Anthropic, OpenAI, Google Gemini, xAI, OpenRouter, and local models.
   */
  buildSystemPromptIndex(): string {
    const enabled = this.listEnabled();
    if (enabled.length === 0) return "";
    const lines = enabled.map(
      (s) =>
        `- \`${s.slug}\` (${s.name}): ${s.description}${s.tags.length ? ` [${s.tags.join(", ")}]` : ""}`
    );
    return [
      `## Portable Skills (${enabled.length} available)`,
      "These skills are model-agnostic reusable playbooks. When a user task matches one, call `load_skill` with its slug to read its full instructions before proceeding:",
      ...lines,
    ].join("\n");
  }
}
