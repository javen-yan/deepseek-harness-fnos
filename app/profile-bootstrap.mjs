#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const runtimeDir = process.env.RUNTIME_DIR;
const dshHome = process.env.DSH_HOME;
const logFile = process.env.PROFILE_BOOTSTRAP_LOGFILE;
const buildPolicy = process.env.DSH_PLUGIN_BUILD_POLICY || "allow-all";
const npmRegistry = process.env.NPM_CONFIG_REGISTRY || process.env.npm_config_registry || "https://registry.npmmirror.com";
const githubDownloadProxy = process.env.FNOS_GITHUB_DOWNLOAD_PROXY || process.env.GITHUB_DOWNLOAD_PROXY || "";
const githubDownloadShim = process.env.FNOS_GITHUB_DOWNLOAD_SHIM || "";

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, line);
  } else {
    process.stderr.write(line);
  }
}

function fail(message) {
  log(`ERROR ${message}`);
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function ensureExecutableWrapper(file, nodeBin, targetBin, options = {}) {
  const shimBlock = options.githubDownloadShim
    ? `if [ -n "\${FNOS_GITHUB_DOWNLOAD_PROXY:-}" ] && [ -f "${options.githubDownloadShim}" ]; then
  if [ -n "\${NODE_OPTIONS:-}" ]; then
    export NODE_OPTIONS="--require=${options.githubDownloadShim} $NODE_OPTIONS"
  else
    export NODE_OPTIONS="--require=${options.githubDownloadShim}"
  fi
fi
`
    : "";
  const content = `#!/bin/sh\n${shimBlock}exec "${nodeBin}" "${targetBin}" "$@"\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) {
    fs.writeFileSync(file, content, { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    log(`updated wrapper ${file}`);
  }
}

function normalizeWorkspaceYaml(yaml, yamlText) {
  const current = yamlText.trim()
    ? yaml.load(yamlText) || {}
    : {};
  if (typeof current !== "object" || Array.isArray(current)) {
    throw new Error("pnpm-workspace.yaml must contain a mapping");
  }

  const next = { ...current };
  if (!Array.isArray(next.packages)) {
    next.packages = ["."];
  } else if (!next.packages.includes(".")) {
    next.packages = [".", ...next.packages];
  }
  next.nodeLinker = "hoisted";
  next.autoInstallPeers = false;

  if (buildPolicy === "allow-all") {
    next.dangerouslyAllowAllBuilds = true;
  } else if (Object.prototype.hasOwnProperty.call(next, "dangerouslyAllowAllBuilds")) {
    delete next.dangerouslyAllowAllBuilds;
  }

  return yaml.dump(next, {
    lineWidth: 120,
    noRefs: true,
    sortKeys: false,
  });
}

if (!runtimeDir) fail("RUNTIME_DIR is not set.");
if (!dshHome) fail("DSH_HOME is not set.");

const runtimePackage = path.join(runtimeDir, "package.json");
if (!fs.existsSync(runtimePackage)) fail(`Runtime package.json is missing: ${runtimePackage}`);

const runtimeRequire = createRequire(runtimePackage);
const dshPackage = runtimeRequire.resolve("@deepseek-ai/dsh/package.json");
const dshRequire = createRequire(dshPackage);
const nodeBin = process.env.NODE_BIN || process.execPath;
const binDir = process.env.DSH_TOOL_BIN_DIR;
const dshBin = path.join(runtimeDir, "node_modules", ".bin", "dsh");
const pnpmBin = path.join(runtimeDir, "node_modules", "pnpm", "bin", "pnpm.mjs");

for (const [label, file] of [
  ["dsh", dshBin],
  ["pnpm", pnpmBin],
]) {
  if (!fs.existsSync(file)) fail(`Runtime is missing ${label}: ${file}`);
}

if (binDir) {
  ensureExecutableWrapper(path.join(binDir, "pnpm"), nodeBin, pnpmBin, { githubDownloadShim });
  ensureExecutableWrapper(path.join(binDir, "dsh"), nodeBin, dshBin);
}

function resolveRuntimeModule(name) {
  try {
    return runtimeRequire.resolve(name);
  } catch (rootError) {
    try {
      return dshRequire.resolve(name);
    } catch {
      throw rootError;
    }
  }
}

const appBootUrl = pathToFileURL(resolveRuntimeModule("@deepseek-ai/dsh-app-boot")).href;
const appBoot = await import(appBootUrl);
const {
  initProfile,
  readProfileManifest,
  resolveProfileDir,
  writeProfileManifest,
} = appBoot;

// DSH 0.2.1-rc.2+ moved PROFILE_TEMPLATES out of @deepseek-ai/dsh-app-boot
// into @deepseek-ai/dsh-official-bundles.
let PROFILE_TEMPLATES = appBoot.PROFILE_TEMPLATES;
if (!PROFILE_TEMPLATES) {
  const officialBundlesUrl = pathToFileURL(resolveRuntimeModule("@deepseek-ai/dsh-official-bundles")).href;
  const officialBundles = await import(officialBundlesUrl);
  PROFILE_TEMPLATES = officialBundles.PROFILE_TEMPLATES;
}
if (!PROFILE_TEMPLATES?.web) {
  fail("Unable to resolve PROFILE_TEMPLATES.web from @deepseek-ai/dsh-official-bundles or @deepseek-ai/dsh-app-boot.");
}

// app-boot <= 0.1.5 projects bundle-carried packages into the profile with
// `healProfilesModuleFallback`. 0.1.7 replaces it with `removeLinkProjections`,
// which deletes the projections the old backend left behind.
const healProfilesModuleFallback = appBoot.healProfilesModuleFallback;
const removeLinkProjections = appBoot.removeLinkProjections;
const writeProfileBundles = appBoot.writeProfileBundles;

const yaml = runtimeRequire("js-yaml");

async function healModuleFallback(heal, installAnchor, home) {
  const source = Function.prototype.toString.call(heal);
  if (/healProfilesModuleFallback\s*\(\s*options\s*\)/.test(source)) {
    await heal({ installAnchor, home });
  } else {
    await heal(installAnchor, home);
  }
}

async function migrateLegacyModuleLayout(profileDir, installAnchor, home) {
  if (typeof healProfilesModuleFallback === "function") {
    await healModuleFallback(healProfilesModuleFallback, installAnchor, home);
    return;
  }
  if (typeof removeLinkProjections === "function") {
    removeLinkProjections(profileDir);
    log("removed legacy profile link projections");
  }
}

function initProfileCompat(init, dir, template) {
  if (Array.isArray(template)) {
    init(dir, template);
  } else {
    // The third argument was dropped in app-boot 0.1.7; passing it is harmless
    // there and required by 0.1.2 - 0.1.5.
    init(dir, template.bundles, template.patchReload);
  }
}

function writeProfileCompat(dir, manifest) {
  if (typeof writeProfileBundles === "function") {
    writeProfileBundles(dir, manifest, manifest.dsh?.profile?.bundles ?? []);
  } else {
    writeProfileManifest(dir, manifest);
  }
}

// Earlier fnOS releases linked a bundled dshmarket into
// $DSH_HOME/profiles/node_modules. Now that upstream DSH ships native plugin
// management and custom plugin indexes, remove that legacy runtime symlink
// while preserving any real user-installed package directory.
function removeLegacySharedBundleLink(bundleName) {
  const segments = bundleName.split("/");
  const sharedModules = path.join(dshHome, "profiles", "node_modules");
  const target = path.join(sharedModules, ...segments);
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (!stat.isSymbolicLink()) return;
  const linkTarget = path.resolve(path.dirname(target), fs.readlinkSync(target));
  if (linkTarget.startsWith(path.join(runtimeDir, "node_modules"))) {
    fs.unlinkSync(target);
    log(`removed legacy bundled plugin symlink ${target}`);
  }
}

// Older fnOS releases installed legacy gateway bundles into the profile with
// `dsh plugin --profile web add`. Remove those stale copies while leaving
// user-installed plugins untouched.
function removeStaleProfileCopy(profileDir, bundleName) {
  const segments = bundleName.split("/");
  const target = path.join(profileDir, "node_modules", ...segments);
  if (!fs.existsSync(target) && !(() => { try { fs.lstatSync(target); return true; } catch { return false; } })()) {
    return;
  }
  fs.rmSync(target, { recursive: true, force: true });
  log(`removed stale profile copy of ${bundleName}: ${target}`);
}

// DSH 0.4.0 upgrades storages/workspace.json to version 3 in place, which
// older DSH releases refuse to read. Preserve a one-time backup before boot.
function backupLegacyStorages(home) {
  const storagesDir = path.join(home, "storages");
  const workspaceFile = path.join(storagesDir, "workspace.json");
  if (!fs.existsSync(workspaceFile)) return;
  try {
    const data = readJson(workspaceFile);
    if (typeof data?.version === "number" && data.version < 3) {
      const existing = fs.readdirSync(home).filter((name) => name.startsWith("storages.pre-v3-backup-"));
      if (existing.length === 0) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const backupDir = path.join(home, `storages.pre-v3-backup-${stamp}`);
        fs.cpSync(storagesDir, backupDir, { recursive: true });
        log(`backed up pre-v3 storages to ${backupDir}`);
      }
    }
  } catch (error) {
    log(`warning: could not inspect/backup storages before v3 migration: ${error.message}`);
  }
}

backupLegacyStorages(dshHome);

const profileDir = resolveProfileDir("web", dshHome);
await migrateLegacyModuleLayout(profileDir, runtimePackage, dshHome);
initProfileCompat(initProfile, profileDir, PROFILE_TEMPLATES.web);

for (const legacyBundle of ["@fnos/deepseek-harness-gateway", "@fnos/dsh-fnos-access"]) {
  removeStaleProfileCopy(profileDir, legacyBundle);
}
removeLegacySharedBundleLink("dshmarket");

const manifestBefore = readProfileManifest("deepseek-harness-fnos", profileDir);
const manifest = structuredClone(manifestBefore);
manifest.dependencies ||= {};
delete manifest.dependencies["@fnos/deepseek-harness-gateway"];
delete manifest.dependencies["@fnos/dsh-fnos-access"];

manifest.dsh ||= {};
manifest.dsh.profile ||= {};
const hasUserInstalledDshmarket = Boolean(manifest.dependencies.dshmarket);
const bundles = Array.isArray(manifest.dsh.profile.bundles)
  ? manifest.dsh.profile.bundles
  : [...PROFILE_TEMPLATES.web];
manifest.dsh.profile.bundles = bundles.filter((name) => {
  if (name === "@fnos/deepseek-harness-gateway" || name === "@fnos/dsh-fnos-access") {
    return false;
  }
  if (name === "dshmarket" && !hasUserInstalledDshmarket) {
    return false;
  }
  return true;
});

if (!sameJson(manifestBefore, manifest)) {
  writeProfileCompat(profileDir, manifest);
  log(`updated web profile manifest ${path.join(profileDir, "package.json")}`);
}

const workspaceFile = path.join(profileDir, "pnpm-workspace.yaml");
const workspaceBefore = fs.existsSync(workspaceFile)
  ? fs.readFileSync(workspaceFile, "utf8")
  : "";
const workspaceAfter = normalizeWorkspaceYaml(yaml, workspaceBefore);
if (workspaceBefore !== workspaceAfter) {
  fs.writeFileSync(workspaceFile, workspaceAfter);
  log(`updated pnpm workspace settings ${workspaceFile}`);
}

const npmrcFile = path.join(profileDir, ".npmrc");
const npmrcLines = [`registry=${npmRegistry}`];
if (process.env.npm_config_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
  npmrcLines.push(`proxy=${process.env.npm_config_proxy || process.env.HTTP_PROXY || process.env.http_proxy}`);
}
if (process.env.npm_config_https_proxy || process.env.HTTPS_PROXY || process.env.https_proxy) {
  npmrcLines.push(`https-proxy=${process.env.npm_config_https_proxy || process.env.HTTPS_PROXY || process.env.https_proxy}`);
}
if (process.env.npm_config_noproxy || process.env.NO_PROXY || process.env.no_proxy) {
  npmrcLines.push(`noproxy=${process.env.npm_config_noproxy || process.env.NO_PROXY || process.env.no_proxy}`);
}
npmrcLines.push("fetch-retries=3");
npmrcLines.push("fetch-retry-mintimeout=10000");
npmrcLines.push("fetch-retry-maxtimeout=60000");
if (githubDownloadProxy) {
  npmrcLines.push(`# GitHub downloads are accelerated by ${githubDownloadProxy} through the private pnpm wrapper.`);
}
const npmrcContent = `${npmrcLines.join("\n")}\n`;
if (!fs.existsSync(npmrcFile) || fs.readFileSync(npmrcFile, "utf8") !== npmrcContent) {
  fs.writeFileSync(npmrcFile, npmrcContent, { mode: 0o600 });
  fs.chmodSync(npmrcFile, 0o600);
  log(`updated profile npm registry ${npmRegistry}`);
}

log(`profile bootstrap completed for ${profileDir}`);
