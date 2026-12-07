// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  buildChangelogPrompt,
  cleanAiMarkdown,
  DEFAULT_MODELS,
  formatReleaseNotes,
  generateAiReleaseNotes,
  parseCommitSubject,
  resolveAiConfig,
  truncateText,
} from "./release-notes.mjs";

describe("parseCommitSubject", () => {
  it("parses a plain type", () => {
    expect(parseCommitSubject("feat: add panel")).toEqual({
      type: "feat",
      scope: null,
      breaking: false,
      description: "add panel",
    });
  });

  it("parses a scope", () => {
    expect(parseCommitSubject("fix(net): retry dial")).toEqual({
      type: "fix",
      scope: "net",
      breaking: false,
      description: "retry dial",
    });
  });

  it("parses the breaking marker with and without a scope", () => {
    expect(parseCommitSubject("feat!: drop protocol v1")).toMatchObject({
      type: "feat",
      scope: null,
      breaking: true,
      description: "drop protocol v1",
    });
    expect(parseCommitSubject("refactor(core)!: rename config")).toMatchObject({
      type: "refactor",
      scope: "core",
      breaking: true,
    });
  });

  it("lowercases the type and trims whitespace", () => {
    expect(parseCommitSubject("  FIX:   spaced out  ")).toMatchObject({
      type: "fix",
      description: "spaced out",
    });
  });

  it("keeps the issue number in the description", () => {
    expect(parseCommitSubject("ci: build and test on all three OSes (#3)").description).toBe(
      "build and test on all three OSes (#3)",
    );
  });

  it("treats non-conventional subjects as other", () => {
    expect(parseCommitSubject("Update the readme")).toEqual({
      type: "other",
      scope: null,
      breaking: false,
      description: "Update the readme",
    });
    expect(parseCommitSubject("WIP")).toMatchObject({ type: "other", description: "WIP" });
  });
});

describe("formatReleaseNotes", () => {
  const repo = "example/pasta";

  it("groups subjects into sections in a fixed order", () => {
    const notes = formatReleaseNotes({
      subjects: [
        "chore: bump deps",
        "docs: explain releases",
        "fix(net): retry dial",
        "feat: add panel",
        "security: pin the updater key",
        "Tidy up",
      ],
      repo,
    });
    const headings = notes.split("\n").filter((line) => line.startsWith("### "));
    expect(headings).toEqual([
      "### Features",
      "### Fixes",
      "### Security",
      "### Documentation",
      "### Packaging, CI & Maintenance",
      "### Other",
    ]);
    expect(notes).toContain("- add panel");
    expect(notes).toContain("- **net:** retry dial");
    expect(notes).toContain("- Tidy up");
  });

  it("maps every infra type and the sec alias to its section", () => {
    const notes = formatReleaseNotes({
      subjects: [
        "ci: a",
        "build: b",
        "chore: c",
        "refactor: d",
        "perf: e",
        "test: f",
        "spike: g",
        "sec: h",
      ],
    });
    const infra = notes.split("### Packaging, CI & Maintenance")[1];
    for (const item of ["- a", "- b", "- c", "- d", "- e", "- f", "- g"]) {
      expect(infra).toContain(item);
    }
    expect(notes.split("### Security")[1].split("###")[0]).toContain("- h");
  });

  it("puts unknown types in Other", () => {
    const notes = formatReleaseNotes({ subjects: ["wibble: odd one"] });
    expect(notes).toContain("### Other\n\n- odd one");
  });

  it("marks breaking changes", () => {
    const notes = formatReleaseNotes({ subjects: ["feat(core)!: new wire format"] });
    expect(notes).toContain("- **BREAKING:** **core:** new wire format");
  });

  it("skips merge commits and blank lines", () => {
    const notes = formatReleaseNotes({
      subjects: [
        "Merge pull request #79 from paynoattn/fix/x",
        "Merge branch 'main' into feat/y",
        "",
        "   ",
        "fix: real change",
      ],
    });
    expect(notes).not.toContain("Merge");
    expect(notes).toContain("- real change");
  });

  it("falls back to a maintenance release when nothing is left", () => {
    expect(formatReleaseNotes({ subjects: [] })).toBe("Maintenance release.\n");
    expect(formatReleaseNotes({ subjects: ["Merge pull request #1 from a/b"] })).toBe(
      "Maintenance release.\n",
    );
  });

  it("appends the compare URL when tag, previousTag and repo are all given", () => {
    const notes = formatReleaseNotes({
      subjects: ["feat: add panel"],
      tag: "v0.2.0",
      previousTag: "v0.1.0",
      repo,
    });
    expect(notes.trimEnd().split("\n").at(-1)).toBe(
      "**Full Changelog**: https://github.com/example/pasta/compare/v0.1.0...v0.2.0",
    );
  });

  it("adds the compare URL to the fallback text too", () => {
    const notes = formatReleaseNotes({
      subjects: [],
      tag: "v0.2.0",
      previousTag: "v0.1.0",
      repo,
    });
    expect(notes).toBe(
      "Maintenance release.\n\n**Full Changelog**: https://github.com/example/pasta/compare/v0.1.0...v0.2.0\n",
    );
  });

  it("omits the compare URL when any part is missing", () => {
    for (const extra of [
      { tag: "v0.2.0", repo },
      { previousTag: "v0.1.0", repo },
      { tag: "v0.2.0", previousTag: "v0.1.0" },
      { tag: "v0.2.0", previousTag: null, repo },
    ]) {
      expect(formatReleaseNotes({ subjects: ["fix: x"], ...extra })).not.toContain(
        "Full Changelog",
      );
    }
  });

  it("ends with exactly one trailing newline", () => {
    const notes = formatReleaseNotes({ subjects: ["fix: x"] });
    expect(notes.endsWith("\n")).toBe(true);
    expect(notes.endsWith("\n\n")).toBe(false);
  });

  it("skips automatic release version bump commits", () => {
    const notes = formatReleaseNotes({
      subjects: ["chore(release): bump version to 0.1.2", "fix: keep tray visible"],
    });
    expect(notes).not.toContain("bump version");
    expect(notes).toContain("- keep tray visible");
  });
});

describe("resolveAiConfig", () => {
  it("returns null provider when no keys are configured", () => {
    expect(resolveAiConfig({})).toEqual({
      provider: null,
      apiKey: null,
      model: null,
      warning: null,
    });
  });

  it("auto-detects openai first when OPENAI_API_KEY is set", () => {
    expect(resolveAiConfig({ OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-ant" })).toEqual({
      provider: "openai",
      apiKey: "sk-test",
      model: DEFAULT_MODELS.openai,
      warning: null,
    });
  });

  it("auto-detects anthropic when only ANTHROPIC_API_KEY is set", () => {
    expect(resolveAiConfig({ ANTHROPIC_API_KEY: "sk-ant" })).toEqual({
      provider: "anthropic",
      apiKey: "sk-ant",
      model: DEFAULT_MODELS.anthropic,
      warning: null,
    });
  });

  it("respects explicit CHANGELOG_PROVIDER and CHANGELOG_MODEL overrides", () => {
    expect(
      resolveAiConfig({
        CHANGELOG_PROVIDER: "anthropic",
        CHANGELOG_MODEL: "claude-sonnet-5-5",
        OPENAI_API_KEY: "sk-openai",
        ANTHROPIC_API_KEY: "sk-ant",
      }),
    ).toEqual({
      provider: "anthropic",
      apiKey: "sk-ant",
      model: "claude-sonnet-5-5",
      warning: null,
    });
  });

  it("disables HTTP AI when CHANGELOG_PROVIDER is none or claude-code", () => {
    expect(
      resolveAiConfig({ CHANGELOG_PROVIDER: "none", OPENAI_API_KEY: "sk-openai" }),
    ).toMatchObject({ provider: null, warning: null });
    expect(
      resolveAiConfig({ CHANGELOG_PROVIDER: "claude-code", OPENAI_API_KEY: "sk-openai" }),
    ).toMatchObject({ provider: null, warning: null });
  });

  it("warns when explicit provider is missing its API key", () => {
    const res = resolveAiConfig({ CHANGELOG_PROVIDER: "openai" });
    expect(res.provider).toBeNull();
    expect(res.warning).toContain("OPENAI_API_KEY");
  });
});

describe("truncateText and cleanAiMarkdown", () => {
  it("truncates long strings with a marker", () => {
    expect(truncateText("abcdef", 4)).toBe("abcd\n\n[truncated after 4 characters]");
    expect(truncateText("abc", 4)).toBe("abc");
  });

  it("unwraps markdown fences and appends the canonical compare link", () => {
    const raw =
      "```markdown\n### Features\n\n- Better sync\n\n**Full Changelog**: https://wrong\n```";
    expect(
      cleanAiMarkdown(raw, { tag: "v0.1.1", previousTag: "v0.1.0", repo: "example/pasta" }),
    ).toBe(
      "### Features\n\n- Better sync\n\n**Full Changelog**: https://github.com/example/pasta/compare/v0.1.0...v0.1.1\n",
    );
  });

  it("builds a prompt containing diff and commit history", () => {
    const prompt = buildChangelogPrompt({
      tag: "v0.1.1",
      previousTag: "v0.1.0",
      subjects: ["fix: tray click"],
      commitDetails: "abc123 fix: tray click",
      diffStat: "1 file changed",
      diff: "+fn fixed() {}",
    });
    expect(prompt.system).toContain("Pasta");
    expect(prompt.user).toContain("v0.1.1");
    expect(prompt.user).toContain("+fn fixed() {}");
  });
});

describe("generateAiReleaseNotes", () => {
  const prompt = { system: "sys", user: "usr" };

  it("calls OpenAI chat completions and formats output", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "### Fixes\n\n- Fixed macOS tray" } }],
      }),
    });

    const notes = await generateAiReleaseNotes({
      config: { provider: "openai", apiKey: "sk-test", model: "gpt-6-luna" },
      prompt,
      tag: "v0.1.1",
      previousTag: "v0.1.0",
      repo: "example/pasta",
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer sk-test");
    expect(JSON.parse(init.body)).toMatchObject({
      model: "gpt-6-luna",
      max_completion_tokens: 16384,
    });
    expect(notes).toContain("### Fixes\n\n- Fixed macOS tray");
    expect(notes).toContain(
      "**Full Changelog**: https://github.com/example/pasta/compare/v0.1.0...v0.1.1",
    );
  });

  it("calls Anthropic messages API and formats output", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: "### Features\n\n- Added auto-release" }],
      }),
    });

    const notes = await generateAiReleaseNotes({
      config: { provider: "anthropic", apiKey: "sk-ant", model: "claude-haiku-5-5" },
      prompt,
      tag: "v0.1.0",
      previousTag: null,
      repo: "example/pasta",
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init.headers["x-api-key"]).toBe("sk-ant");
    expect(init.headers["anthropic-version"]).toBe("2026-10-21");
    expect(JSON.parse(init.body)).toMatchObject({
      model: "claude-haiku-5-5",
      max_tokens: 4096,
      system: "sys",
    });
    expect(notes).toBe("### Features\n\n- Added auto-release\n");
  });

  it("throws a clear error on non-2xx responses", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: async () => "invalid key",
    });

    await expect(
      generateAiReleaseNotes({
        config: { provider: "openai", apiKey: "bad", model: "gpt-6-luna" },
        prompt,
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/OpenAI API error \(401\): invalid key/);
  });
});
