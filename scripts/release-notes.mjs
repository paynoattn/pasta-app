#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const CONVENTIONAL_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i;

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

export function formatReleaseNotes({ subjects, tag, previousTag, repo }) {
  const buckets = new Map(SECTIONS.map((section) => [section.key, []]));

  for (const raw of subjects) {
    const line = raw.trim();
    if (!line || line.startsWith("Merge pull request ") || line.startsWith("Merge branch ")) {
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

  if (previousTag && tag && repo) {
    lines.push(`**Full Changelog**: https://github.com/${repo}/compare/${previousTag}...${tag}`);
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function findPreviousTag(cwd, currentTag, toRef) {
  const output = git(["tag", "--merged", toRef, "--list", "v*", "--sort=-v:refname"], cwd);
  if (!output) {
    return null;
  }
  const tags = output.split(/\r?\n/).filter(Boolean);
  return tags.find((tag) => tag !== currentTag) ?? null;
}

function parseArgs(argv) {
  const opts = { to: "HEAD", repo: "paynoattn/pasta-app" };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (["--tag", "--from", "--to", "--repo", "--out"].includes(flag)) {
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

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const rootDir = resolve(fileURLToPath(import.meta.url), "../..");
    const previousTag = opts.from ?? findPreviousTag(rootDir, opts.tag, opts.to);
    const range = previousTag ? `${previousTag}..${opts.to}` : opts.to;
    const log = git(["log", "--no-merges", "--pretty=format:%s", range], rootDir);
    const subjects = log ? log.split(/\r?\n/) : [];
    const notes = formatReleaseNotes({
      subjects,
      tag: opts.tag,
      previousTag,
      repo: opts.repo,
    });
    if (opts.out) {
      writeFileSync(resolve(opts.out), notes, "utf8");
    } else {
      process.stdout.write(notes);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
