#!/usr/bin/env node
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;

/**
 * Maps a signed updater artifact filename to the `tauri-plugin-updater` platform keys
 * it serves.
 *
 * Linux intentionally registers only `linux-x86_64-appimage` (not bare `linux-x86_64`)
 * so `.deb`, Arch, and AUR installs never fall back to downloading an AppImage.
 */
export function classifyUpdaterArtifact(filename) {
  if (filename.endsWith(".app.tar.gz")) {
    return ["darwin-aarch64", "darwin-x86_64", "darwin-aarch64-app", "darwin-x86_64-app"];
  }
  if (filename.endsWith("-setup.exe") || filename.endsWith(".nsis.zip")) {
    return ["windows-x86_64", "windows-x86_64-nsis"];
  }
  if (filename.endsWith(".AppImage") || filename.endsWith(".AppImage.tar.gz")) {
    return ["linux-x86_64-appimage"];
  }
  return [];
}

function decodeBase64Strict(value, label) {
  if (!value || !BASE64_RE.test(value) || value.length % 4 !== 0) {
    throw new Error(`Invalid base64 encoding for ${label}`);
  }
  const buf = Buffer.from(value, "base64");
  if (buf.toString("base64") !== value) {
    throw new Error(`Invalid base64 encoding for ${label}`);
  }
  return buf;
}

/**
 * Parses a Tauri minisign public key (either the base64-wrapped single-line string used in
 * `tauri.conf.json` / `PASTA_UPDATER_PUBKEY`, or a raw two-line `.pub` file).
 */
export function parseMinisignPublicKey(rawPubkey) {
  if (!rawPubkey || !rawPubkey.trim()) {
    throw new Error("Empty minisign public key");
  }
  const trimmedStart = rawPubkey.trimStart();
  const text = trimmedStart.startsWith("untrusted comment:")
    ? trimmedStart
    : decodeBase64Strict(rawPubkey.trim(), "public key").toString("utf8");
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length < 2 || !lines[0].startsWith("untrusted comment:")) {
    throw new Error("Invalid minisign public key format");
  }
  const keyBuf = decodeBase64Strict(lines[1], "public key payload");
  if (keyBuf.length !== 42 || keyBuf.subarray(0, 2).toString("ascii") !== "Ed") {
    throw new Error("Unsupported or invalid minisign Ed25519 public key");
  }
  const keyId = keyBuf.subarray(2, 10);
  const rawKey = keyBuf.subarray(10, 42);
  const keyObject = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
    format: "der",
    type: "spki",
  });
  return { keyId, keyObject };
}

/**
 * Parses a Tauri minisign `.sig` payload (base64-encoded minisign file) and extracts
 * the signature bytes, key ID, algorithm, trusted comment, and global signature.
 */
export function parseMinisignSignature(rawSignature, filename = "artifact") {
  const trimmed = rawSignature.trim();
  if (!trimmed) {
    throw new Error(`Empty signature for ${filename}`);
  }
  const decoded = decodeBase64Strict(trimmed, `signature for ${filename}`).toString("utf8");
  const lines = decoded.replace(/\r?\n$/, "").split(/\r?\n/);
  if (
    lines.length !== 4 ||
    !lines[0].startsWith("untrusted comment:") ||
    !lines[1] ||
    !lines[2].startsWith("trusted comment: ") ||
    !lines[3]
  ) {
    throw new Error(`Invalid minisign signature format for ${filename}`);
  }
  const sigBuf = decodeBase64Strict(lines[1], `signature payload for ${filename}`);
  const alg = sigBuf.subarray(0, 2).toString("ascii");
  if (sigBuf.length !== 74 || (alg !== "Ed" && alg !== "ED")) {
    throw new Error(`Invalid minisign signature payload for ${filename}`);
  }
  const globalSig = decodeBase64Strict(lines[3], `global signature for ${filename}`);
  if (globalSig.length !== 64) {
    throw new Error(`Invalid minisign global signature for ${filename}`);
  }
  return {
    raw: trimmed,
    alg,
    keyId: sigBuf.subarray(2, 10),
    signatureBytes: sigBuf.subarray(10, 74),
    trustedComment: lines[2].slice("trusted comment: ".length),
    globalSig,
  };
}

/**
 * Extracts the `version:` field from a tab-delimited Tauri minisign trusted comment,
 * matching `tauri-plugin-updater`'s `signed_version` parser.
 */
export function extractSignedVersion(trustedComment) {
  const fields = trustedComment.split("\t");
  const versionFields = fields.filter((field) => field.startsWith("version:"));
  if (versionFields.length === 0) {
    return null;
  }
  if (versionFields.length > 1) {
    throw new Error("Trusted comment contains duplicate version fields");
  }
  const value = versionFields[0].slice("version:".length);
  return value || null;
}

/**
 * Validates a base64-encoded Tauri minisign `.sig` payload:
 * - Strict minisign structure and binary lengths
 * - Tab-delimited `version:` matching `expectedVersion` when provided
 * - When `publicKey` and `artifactBytes` are provided, cryptographically verifies
 *   key ID, Ed25519 artifact signature (with BLAKE2b-512 prehash for `ED`), and
 *   Ed25519 global signature over the trusted comment.
 */
export function validateUpdaterSignature(
  rawSignature,
  { expectedVersion, publicKey, artifactBytes, filename = "artifact" } = {},
) {
  const parsed = parseMinisignSignature(rawSignature, filename);

  if (expectedVersion) {
    const signedVersion = extractSignedVersion(parsed.trustedComment);
    if (!signedVersion) {
      throw new Error(
        `Signature for ${filename} is missing a signed version in its trusted comment (required by requireSignedVersion)`,
      );
    }
    if (signedVersion !== expectedVersion) {
      throw new Error(
        `Signature for ${filename} was signed for version ${signedVersion}, expected ${expectedVersion}`,
      );
    }
  }

  if (publicKey !== undefined || artifactBytes !== undefined) {
    if (!publicKey || !artifactBytes) {
      throw new Error(
        `Both publicKey and artifactBytes are required for cryptographic verification of ${filename}`,
      );
    }
    const pub = typeof publicKey === "string" ? parseMinisignPublicKey(publicKey) : publicKey;
    if (!pub.keyId.equals(parsed.keyId)) {
      throw new Error(`Signature key ID for ${filename} does not match configured public key`);
    }
    const payload =
      parsed.alg === "ED" ? createHash("blake2b512").update(artifactBytes).digest() : artifactBytes;
    const artifactOk = cryptoVerify(null, payload, pub.keyObject, parsed.signatureBytes);
    if (!artifactOk) {
      throw new Error(`Detached signature verification failed for ${filename}`);
    }
    const globalPayload = Buffer.concat([
      parsed.signatureBytes,
      Buffer.from(parsed.trustedComment, "utf8"),
    ]);
    const globalOk = cryptoVerify(null, globalPayload, pub.keyObject, parsed.globalSig);
    if (!globalOk) {
      throw new Error(`Trusted-comment global signature verification failed for ${filename}`);
    }
  }

  return parsed.raw;
}

export function buildLatestManifest({
  version,
  tag,
  repo,
  notes = "",
  pubDate,
  artifacts,
  publicKey,
  requireSignedVersion = true,
}) {
  if (!version || !tag || !repo) {
    throw new Error("version, tag, and repo are required");
  }
  if (!pubDate) {
    throw new Error("pubDate is required for deterministic manifest generation");
  }
  const parsedPubkey = publicKey ? parseMinisignPublicKey(publicKey) : undefined;
  const platforms = {};

  for (const { filename, signature, bytes } of artifacts) {
    const targets = classifyUpdaterArtifact(filename);
    if (targets.length === 0) {
      continue;
    }
    const cleanSig = validateUpdaterSignature(signature, {
      expectedVersion: requireSignedVersion ? version : undefined,
      publicKey: parsedPubkey,
      artifactBytes: parsedPubkey ? bytes : undefined,
      filename,
    });
    const encodedName = encodeURIComponent(filename);
    const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodedName}`;
    for (const target of targets) {
      if (platforms[target]) {
        throw new Error(`Duplicate updater artifact for target "${target}": ${filename}`);
      }
      platforms[target] = { signature: cleanSig, url };
    }
  }

  if (Object.keys(platforms).length === 0) {
    throw new Error("No signed updater artifacts found");
  }

  return {
    version,
    notes: notes.trim(),
    pub_date: pubDate,
    platforms,
  };
}

function collectSignedArtifacts(dir) {
  const results = [];
  const entries = readdirSync(dir);
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    if (!statSync(fullPath).isFile() || !entry.endsWith(".sig")) {
      continue;
    }
    const artifactName = entry.slice(0, -".sig".length);
    const artifactPath = join(dir, artifactName);
    try {
      if (!statSync(artifactPath).isFile()) {
        continue;
      }
    } catch {
      throw new Error(`Signature ${entry} has no matching artifact ${artifactName}`);
    }
    results.push({
      filename: basename(artifactPath),
      signature: readFileSync(fullPath, "utf8"),
      bytes: readFileSync(artifactPath),
    });
  }
  return results.sort((a, b) => a.filename.localeCompare(b.filename));
}

function parseArgs(argv) {
  const opts = { requireSignedVersion: true };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--allow-unsigned-version") {
      opts.requireSignedVersion = false;
      continue;
    }
    const value = argv[i + 1];
    const map = {
      "--version": "version",
      "--tag": "tag",
      "--repo": "repo",
      "--artifacts-dir": "artifactsDir",
      "--notes-file": "notesFile",
      "--pub-date": "pubDate",
      "--pubkey": "pubkey",
      "--out": "out",
    };
    if (map[flag]) {
      if (!value) {
        throw new Error(`${flag} requires a value`);
      }
      opts[map[flag]] = value;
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
    if (!opts.artifactsDir || !opts.out || !opts.pubkey || !opts.pubDate) {
      throw new Error("--artifacts-dir, --out, --pubkey, and --pub-date are required");
    }
    const notes = opts.notesFile ? readFileSync(resolve(opts.notesFile), "utf8") : "";
    const artifacts = collectSignedArtifacts(resolve(opts.artifactsDir));
    const manifest = buildLatestManifest({
      version: opts.version,
      tag: opts.tag,
      repo: opts.repo,
      notes,
      pubDate: opts.pubDate,
      artifacts,
      publicKey: opts.pubkey,
      requireSignedVersion: opts.requireSignedVersion,
    });
    writeFileSync(resolve(opts.out), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    console.log(
      `Wrote ${opts.out} with targets: ${Object.keys(manifest.platforms).sort().join(", ")}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
