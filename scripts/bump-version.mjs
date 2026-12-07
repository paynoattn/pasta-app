#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { readRepoVersions, validateVersions } from "./check-versions.mjs";

const SEMVER_PARTS_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

export function parseSemver(version) {
  if (typeof version !== "string") {
    throw new Error(`Invalid semver version: ${String(version)}`);
  }
  const match = version.match(SEMVER_PARTS_RE);
  if (!match) {
    throw new Error(`Invalid semver version: ${version}`);
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ? match[4].split(".") : [],
    build: match[5] ?? null,
  };
}

function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const ai = a[i];
    const bi = b[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum) {
      return -1;
    } else if (bNum) {
      return 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

export function bumpPatch(version) {
  const { major, minor, patch } = parseSemver(version);
  return `${major}.${minor}.${patch + 1}`;
}

export function findLatestTag(tags) {
  const parsed = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag.startsWith("v")) continue;
    const version = tag.slice(1);
    if (!SEMVER_PARTS_RE.test(version)) continue;
    parsed.push({ tag, version });
  }
  if (parsed.length === 0) {
    return null;
  }
  parsed.sort((a, b) => compareSemver(b.version, a.version));
  return parsed[0];
}

export function resolveReleaseVersion({ repoVersion, existingTags }) {
  parseSemver(repoVersion);
  const normalizedTags = existingTags.map((t) => t.trim()).filter(Boolean);
  const tagSet = new Set(normalizedTags);
  const latest = findLatestTag(normalizedTags);

  if (!latest) {
    return {
      version: repoVersion,
      tag: `v${repoVersion}`,
      bumped: false,
      previousTag: null,
    };
  }

  const repoTag = `v${repoVersion}`;
  if (compareSemver(repoVersion, latest.version) > 0 && !tagSet.has(repoTag)) {
    return {
      version: repoVersion,
      tag: repoTag,
      bumped: false,
      previousTag: latest.tag,
    };
  }

  const base = compareSemver(repoVersion, latest.version) >= 0 ? repoVersion : latest.version;
  let candidate = bumpPatch(base);
  while (tagSet.has(`v${candidate}`)) {
    candidate = bumpPatch(candidate);
  }

  return {
    version: candidate,
    tag: `v${candidate}`,
    bumped: true,
    previousTag: latest.tag,
  };
}

export function updateCargoToml(toml, newVersion) {
  const sectionMatch = toml.match(/(\[workspace\.package\])([\s\S]*?)(\n\[|$)/);
  if (!sectionMatch) {
    throw new Error("Could not find [workspace.package] in Cargo.toml");
  }
  const [fullMatch, header, body, tail] = sectionMatch;
  const versionRe = /^(\s*version\s*=\s*")([^"]+)(")/m;
  if (!versionRe.test(body)) {
    throw new Error("Could not find version under [workspace.package] in Cargo.toml");
  }
  const updatedBody = body.replace(versionRe, `$1${newVersion}$3`);
  return toml.replace(fullMatch, `${header}${updatedBody}${tail}`);
}

export function updateJsonVersion(jsonText, newVersion, label) {
  const versionRe = /^(\s*"version"\s*:\s*")([^"]+)(")/m;
  if (!versionRe.test(jsonText)) {
    throw new Error(`Could not find "version" in ${label}`);
  }
  return jsonText.replace(versionRe, `$1${newVersion}$3`);
}

export function updatePkgbuild(pkgbuild, newVersion, label) {
  const pkgverRe = /^(\s*pkgver=)(['"]?)([^\s#'"]+)(['"]?)/m;
  if (!pkgverRe.test(pkgbuild)) {
    throw new Error(`Could not find pkgver in ${label}`);
  }
  return pkgbuild.replace(pkgverRe, `$1$2${newVersion}$4`);
}

export function updateCargoLock(lockText, newVersion, workspacePackageNames) {
  const names = new Set(workspacePackageNames);
  if (names.size === 0) {
    return lockText;
  }
  const blocks = lockText.split(/(?=\[\[package\]\]\r?\n)/);
  const updated = blocks.map((block) => {
    if (!block.startsWith("[[package]]")) {
      return block;
    }
    const nameMatch = block.match(/^name\s*=\s*"([^"]+)"/m);
    if (!nameMatch || !names.has(nameMatch[1])) {
      return block;
    }
    if (/^source\s*=/m.test(block)) {
      return block;
    }
    return block.replace(/^(version\s*=\s*")([^"]+)(")/m, `$1${newVersion}$3`);
  });
  return updated.join("");
}

function readPackageName(cargoTomlPath) {
  const content = readFileSync(cargoTomlPath, "utf8");
  const pkgSection = content.match(/\[package\]([\s\S]*?)(?:\n\[|$)/);
  if (!pkgSection) {
    return null;
  }
  const nameMatch = pkgSection[1].match(/^\s*name\s*=\s*"([^"]+)"/m);
  return nameMatch ? nameMatch[1] : null;
}

export function discoverWorkspacePackageNames(rootDir) {
  const names = [];
  const tauriName = readPackageName(resolve(rootDir, "src-tauri/Cargo.toml"));
  if (tauriName) {
    names.push(tauriName);
  }
  const cratesDir = resolve(rootDir, "crates");
  for (const entry of readdirSync(cratesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const crateName = readPackageName(resolve(cratesDir, entry.name, "Cargo.toml"));
    if (crateName) {
      names.push(crateName);
    }
  }
  return names;
}

export function writeRepoVersions(rootDir, newVersion) {
  parseSemver(newVersion);

  const cargoPath = resolve(rootDir, "Cargo.toml");
  writeFileSync(cargoPath, updateCargoToml(readFileSync(cargoPath, "utf8"), newVersion), "utf8");

  const packageJsonPath = resolve(rootDir, "package.json");
  writeFileSync(
    packageJsonPath,
    updateJsonVersion(readFileSync(packageJsonPath, "utf8"), newVersion, "package.json"),
    "utf8",
  );

  const tauriConfPath = resolve(rootDir, "src-tauri/tauri.conf.json");
  writeFileSync(
    tauriConfPath,
    updateJsonVersion(readFileSync(tauriConfPath, "utf8"), newVersion, "src-tauri/tauri.conf.json"),
    "utf8",
  );

  const archPkgPath = resolve(rootDir, "packaging/arch/PKGBUILD");
  writeFileSync(
    archPkgPath,
    updatePkgbuild(readFileSync(archPkgPath, "utf8"), newVersion, "packaging/arch/PKGBUILD"),
    "utf8",
  );

  const aurPkgPath = resolve(rootDir, "packaging/aur/pasta-bin/PKGBUILD");
  writeFileSync(
    aurPkgPath,
    updatePkgbuild(
      readFileSync(aurPkgPath, "utf8"),
      newVersion,
      "packaging/aur/pasta-bin/PKGBUILD",
    ),
    "utf8",
  );

  const cargoLockPath = resolve(rootDir, "Cargo.lock");
  const workspacePackages = discoverWorkspacePackageNames(rootDir);
  writeFileSync(
    cargoLockPath,
    updateCargoLock(readFileSync(cargoLockPath, "utf8"), newVersion, workspacePackages),
    "utf8",
  );

  const result = validateVersions(readRepoVersions(rootDir), { tag: `v${newVersion}` });
  if (!result.ok) {
    throw new Error(`Post-bump validation failed:\n${result.errors.join("\n")}`);
  }
}

function listExistingTags(cwd) {
  const output = execFileSync("git", ["tag", "--list", "v*"], { cwd, encoding: "utf8" }).trim();
  return output ? output.split(/\r?\n/).filter(Boolean) : [];
}

function parseArgs(argv) {
  const opts = { resolve: false, apply: false, json: false, set: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--resolve") {
      opts.resolve = true;
    } else if (flag === "--apply") {
      opts.apply = true;
    } else if (flag === "--json") {
      opts.json = true;
    } else if (flag === "--set") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--set requires a version value");
      }
      opts.set = value;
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

    if (opts.set) {
      writeRepoVersions(rootDir, opts.set);
      if (opts.json) {
        console.log(JSON.stringify({ version: opts.set, tag: `v${opts.set}`, bumped: true }));
      } else {
        console.log(opts.set);
      }
      process.exit(0);
    }

    const versions = readRepoVersions(rootDir);
    const check = validateVersions(versions);
    if (!check.ok) {
      for (const error of check.errors) {
        console.error(error);
      }
      process.exit(1);
    }

    const resolved = resolveReleaseVersion({
      repoVersion: check.version,
      existingTags: listExistingTags(rootDir),
    });

    if (opts.apply && resolved.bumped) {
      writeRepoVersions(rootDir, resolved.version);
    }

    if (opts.json) {
      console.log(JSON.stringify(resolved));
    } else {
      console.log(resolved.version);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
