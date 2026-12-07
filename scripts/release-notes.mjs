#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const CONVENTIONAL_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i;
const AUTO_BUMP_RE = /^chore\(release\):\s*bump version to\s+/i;

const DEFAULT_MAX_DIFF_CHARS = 60_000;
const DEFAULT_MAX_COMMIT_CHARS = 20_000;
const DEFAULT_MAX_STAT_CHARS = 8_000;
const AI_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 20 * 1024 * 1024;

export const DEFAULT_MODELS = {
  openai: "gpt-6-luna",
  anthropic: "claude-haiku-5-5",
};

const DIFF_EXCLUDE_PATHSPECS = [
  ":!Cargo.lock",
  ":!pnpm-lock.yaml",
  ":!*.png",
  ":!*.icns",
  ":!*.ico",
  ":!*.svg",
  ":!*.jpg",
  ":!*.jpeg",
  ":!*.woff2",
];

const SECTIONS = [
  { key: "features", title: "Features", types: new Set(["feat"]) },
  { key: "fixes", title: "Fixes", types: new Set(["fix"]) },
  { key: "security", title: "Security", types: new Set(["security", "sec"]) },
  { key: "docs", title: "Documentation", types: new Set(["docs"]) },
  {
    key: "infra",
    title: "Packaging, CI & Maintenance",
    types: new Set(["ci", "build", "chore", "refactor", "perf", "test", "spike"]),
  },
  { key: "other", title: "Other", types: new Set() },
];

export function parseCommitSubject(subject) {
  const trimmed = subject.trim();
  const match = trimmed.match(CONVENTIONAL_RE);
  if (!match) {
    return { type: "other", scope: null, breaking: false, description: trimmed };
  }
  return {
    type: match[1].toLowerCase(),
    scope: match[2]?.trim() || null,
    breaking: Boolean(match[3]),
    description: match[4].trim(),
  };
}

export function formatCompareLine({ tag, previousTag, repo }) {
  if (previousTag && tag && repo) {
    return `**Full Changelog**: https://github.com/${repo}/compare/${previousTag}...${tag}`;
  }
  return null;
}

export function formatReleaseNotes({ subjects, tag, previousTag, repo }) {
  const buckets = new Map(SECTIONS.map((section) => [section.key, []]));

  for (const raw of subjects) {
    const line = raw.trim();
    if (
      !line ||
      line.startsWith("Merge pull request ") ||
      line.startsWith("Merge branch ") ||
      AUTO_BUMP_RE.test(line)
    ) {
      continue;
    }
    const parsed = parseCommitSubject(line);
    const section = SECTIONS.find((s) => s.types.has(parsed.type)) ?? SECTIONS[SECTIONS.length - 1];
    const prefix = parsed.scope ? `**${parsed.scope}:** ` : "";
    const breaking = parsed.breaking ? "**BREAKING:** " : "";
    buckets.get(section.key).push(`- ${breaking}${prefix}${parsed.description}`);
  }

  const lines = [];
  for (const section of SECTIONS) {
    const items = buckets.get(section.key);
    if (items.length === 0) {
      continue;
    }
    lines.push(`### ${section.title}`, "", ...items, "");
  }

  if (lines.length === 0) {
    lines.push("Maintenance release.", "");
  }

  const compareLine = formatCompareLine({ tag, previousTag, repo });
  if (compareLine) {
    lines.push(compareLine);
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n\n[truncated after ${maxChars} characters]`;
}

export function resolveAiConfig(env = process.env) {
  const requested = env.CHANGELOG_PROVIDER?.trim().toLowerCase() || "";
  const openaiKey = env.OPENAI_API_KEY?.trim() || "";
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim() || "";
  const modelOverride = env.CHANGELOG_MODEL?.trim() || "";

  if (
    requested === "none" ||
    requested === "off" ||
    requested === "false" ||
    requested === "claude-code" ||
    requested === "claude"
  ) {
    return { provider: null, apiKey: null, model: null, warning: null };
  }

  if (requested === "openai") {
    if (!openaiKey) {
      return {
        provider: null,
        apiKey: null,
        model: null,
        warning: "CHANGELOG_PROVIDER is set to 'openai' but OPENAI_API_KEY is not configured.",
      };
    }
    return {
      provider: "openai",
      apiKey: openaiKey,
      model: modelOverride || DEFAULT_MODELS.openai,
      warning: null,
    };
  }

  if (requested === "anthropic") {
    if (!anthropicKey) {
      return {
        provider: null,
        apiKey: null,
        model: null,
        warning:
          "CHANGELOG_PROVIDER is set to 'anthropic' but ANTHROPIC_API_KEY is not configured.",
      };
    }
    return {
      provider: "anthropic",
      apiKey: anthropicKey,
      model: modelOverride || DEFAULT_MODELS.anthropic,
      warning: null,
    };
  }

  if (requested) {
    return {
      provider: null,
      apiKey: null,
      model: null,
      warning: `Unsupported CHANGELOG_PROVIDER '${requested}'. Expected 'openai', 'anthropic', or 'none'.`,
    };
  }

  if (openaiKey) {
    return {
      provider: "openai",
      apiKey: openaiKey,
      model: modelOverride || DEFAULT_MODELS.openai,
      warning: null,
    };
  }

  if (anthropicKey) {
    return {
      provider: "anthropic",
      apiKey: anthropicKey,
      model: modelOverride || DEFAULT_MODELS.anthropic,
      warning: null,
    };
  }

  return { provider: null, apiKey: null, model: null, warning: null };
}

export function buildChangelogPrompt({
  tag,
  previousTag,
  subjects,
  commitDetails,
  diffStat,
  diff,
  readme,
}) {
  const system = [
    "You write concise, accurate GitHub Release notes for Pasta, a cross-platform clipboard sync desktop app (macOS, Windows, and KDE Plasma over Tailscale, built with Tauri, Rust, and React).",
    "Inspect the actual code diff and commit history to explain what changed for users and maintainers.",
    "Rules:",
    "- Do NOT include a top-level title (e.g., no '# Pasta v0.1.0' or '## Release ...') — GitHub displays the release title separately.",
    "- Group changes under clean Markdown '###' headings as applicable: '### Highlights', '### Features', '### Fixes', '### Security', '### Packaging & Maintenance'. Omit empty sections.",
    "- Write crisp, user-friendly bullet points based on the actual code changes, not just raw commit subjects.",
    "- Preserve issue/PR references like '(#56)' when present.",
    "- Do NOT invent features, fixes, or platforms that are not evidenced in the provided commits or diff.",
    "- Do NOT include a 'Full Changelog' link; it will be appended automatically.",
  ].join("\n");

  const parts = [];
  parts.push(`Release tag: ${tag ?? "(untagged)"}`);
  parts.push(
    previousTag
      ? `Previous release tag: ${previousTag}`
      : "This is the initial public release (no previous release tag).",
  );

  if (subjects?.length) {
    parts.push("", "## Commit subjects", ...subjects.map((s) => `- ${s}`));
  }

  if (commitDetails) {
    parts.push("", "## Commit details", truncateText(commitDetails, DEFAULT_MAX_COMMIT_CHARS));
  }

  if (diffStat) {
    parts.push("", "## Diff stat", "```", truncateText(diffStat, DEFAULT_MAX_STAT_CHARS), "```");
  }

  if (readme) {
    parts.push("", "## README excerpt", truncateText(readme, 6_000));
  }

  if (diff) {
    parts.push("", "## Code diff", "```diff", truncateText(diff, DEFAULT_MAX_DIFF_CHARS), "```");
  }

  return { system, user: parts.join("\n") };
}

export function cleanAiMarkdown(raw, { tag, previousTag, repo } = {}) {
  let text = String(raw ?? "").trim();
  const fenceMatch = text.match(/^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  text = text.replace(/\n*\*\*Full Changelog\*\*:.*$/im, "").trimEnd();
  if (!text) {
    throw new Error("AI provider returned an empty changelog.");
  }
  const compareLine = formatCompareLine({ tag, previousTag, repo });
  if (compareLine) {
    return `${text}\n\n${compareLine}\n`;
  }
  return `${text}\n`;
}

export async function generateAiReleaseNotes({
  config,
  prompt,
  tag,
  previousTag,
  repo,
  fetchImpl = fetch,
}) {
  if (!config?.provider || !config?.apiKey) {
    throw new Error("AI provider configuration is incomplete.");
  }

  const signal = AbortSignal.timeout(AI_TIMEOUT_MS);
  let rawText = "";

  if (config.provider === "openai") {
    const response = await fetchImpl("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        max_completion_tokens: 16384,
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
      }),
      signal,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      throw new Error(
        `OpenAI API error (${response.status}): ${errBody.slice(0, 400) || response.statusText}`,
      );
    }

    const data = await response.json();
    rawText = data?.choices?.[0]?.message?.content ?? "";
  } else if (config.provider === "anthropic") {
    const response = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": config.apiKey,
        "anthropic-version": "2026-10-21",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: 4096,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
      }),
      signal,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      throw new Error(
        `Anthropic API error (${response.status}): ${errBody.slice(0, 400) || response.statusText}`,
      );
    }

    const data = await response.json();
    if (Array.isArray(data?.content)) {
      rawText = data.content
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n");
    }
  } else {
    throw new Error(`Unsupported AI provider: ${config.provider}`);
  }

  return cleanAiMarkdown(rawText, { tag, previousTag, repo });
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  }).trim();
}

function findPreviousTag(cwd, currentTag, toRef) {
  const output = git(["tag", "--merged", toRef, "--list", "v*", "--sort=-v:refname"], cwd);
  if (!output) {
    return null;
  }
  const tags = output.split(/\r?\n/).filter(Boolean);
  return tags.find((tag) => tag !== currentTag) ?? null;
}

function collectGitContext(rootDir, previousTag, toRef) {
  const range = previousTag ? `${previousTag}..${toRef}` : toRef;
  const log = git(["log", "--no-merges", "--pretty=format:%s", range], rootDir);
  const subjects = log
    ? log
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !AUTO_BUMP_RE.test(s))
    : [];

  const commitDetails = git(
    ["log", "--no-merges", "-n", "100", "--pretty=format:%h %s%n%b---", range],
    rootDir,
  );

  let diffStat = "";
  let diff = "";
  let readme = "";

  if (previousTag) {
    diffStat = git(["diff", "--stat", `${previousTag}..${toRef}`], rootDir);
    diff = git(["diff", `${previousTag}..${toRef}`, "--", ".", ...DIFF_EXCLUDE_PATHSPECS], rootDir);
  } else {
    diffStat = git(["log", "--no-merges", "--stat", "-n", "25", toRef], rootDir);
    diff = git(
      ["log", "-p", "--no-merges", "-n", "10", toRef, "--", ".", ...DIFF_EXCLUDE_PATHSPECS],
      rootDir,
    );
    const readmePath = resolve(rootDir, "README.md");
    if (existsSync(readmePath)) {
      readme = readFileSync(readmePath, "utf8");
    }
  }

  return { subjects, commitDetails, diffStat, diff, readme };
}

function parseArgs(argv) {
  const opts = { to: "HEAD", repo: "paynoattn/pasta-app", ai: true, finalizeFile: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--no-ai") {
      opts.ai = false;
      continue;
    }
    const value = argv[i + 1];
    if (flag === "--finalize-file") {
      if (!value) {
        throw new Error("--finalize-file requires a value");
      }
      opts.finalizeFile = value;
      i += 1;
    } else if (["--tag", "--from", "--to", "--repo", "--out"].includes(flag)) {
      if (!value) {
        throw new Error(`${flag} requires a value`);
      }
      opts[flag.slice(2)] = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rootDir = resolve(fileURLToPath(import.meta.url), "../..");
  const previousTag = opts.from ?? findPreviousTag(rootDir, opts.tag, opts.to);

  if (opts.finalizeFile) {
    const filePath = resolve(opts.finalizeFile);
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, "utf8");
      if (existing.trim()) {
        const cleaned = cleanAiMarkdown(existing, {
          tag: opts.tag,
          previousTag,
          repo: opts.repo,
        });
        if (opts.out) {
          writeFileSync(resolve(opts.out), cleaned, "utf8");
        } else {
          process.stdout.write(cleaned);
        }
        return;
      }
    }
    console.error(
      `::warning::Release notes file '${opts.finalizeFile}' is missing or empty; generating fallback release notes.`,
    );
  }

  const context = collectGitContext(rootDir, previousTag, opts.to);

  let notes = null;
  if (opts.ai) {
    const aiConfig = resolveAiConfig(process.env);
    if (aiConfig.warning) {
      console.error(`::warning::${aiConfig.warning} Falling back to commit-based release notes.`);
    }
    if (aiConfig.provider) {
      try {
        console.error(
          `Generating AI release notes via ${aiConfig.provider} (${aiConfig.model})...`,
        );
        const prompt = buildChangelogPrompt({
          tag: opts.tag,
          previousTag,
          ...context,
        });
        notes = await generateAiReleaseNotes({
          config: aiConfig,
          prompt,
          tag: opts.tag,
          previousTag,
          repo: opts.repo,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          `::warning::AI changelog generation failed (${message}); falling back to commit-based release notes.`,
        );
      }
    }
  }

  if (!notes) {
    notes = formatReleaseNotes({
      subjects: context.subjects,
      tag: opts.tag,
      previousTag,
      repo: opts.repo,
    });
  }

  if (opts.out) {
    writeFileSync(resolve(opts.out), notes, "utf8");
  } else {
    process.stdout.write(notes);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
