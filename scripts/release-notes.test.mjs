// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatReleaseNotes, parseCommitSubject } from "./release-notes.mjs";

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
});
