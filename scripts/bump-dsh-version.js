#!/usr/bin/env node

const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const dshVersion = process.argv[2];

if (!dshVersion || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(dshVersion)) {
  console.error("Usage: node scripts/bump-dsh-version.js <dsh-version> [app-revision]");
  console.error("Example: node scripts/bump-dsh-version.js 0.4.0-rc.2");
  process.exit(1);
}

const { blockedReason } = require("./dsh-version-policy");

const packageJsonPath = path.join(rootDir, "app", "package.json");
const packageLockPath = path.join(rootDir, "app", "package-lock.json");
const manifestPath = path.join(rootDir, "manifest");
const blocked = blockedReason(dshVersion);
if (blocked !== undefined) {
  console.error(`Refusing @deepseek-ai/dsh ${dshVersion}: ${blocked}`);
  process.exit(2);
}

const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
const currentAppVersion = packageJson.version || "";
const currentVersionMatch = currentAppVersion.match(/^(.*)-(\d+)$/);
const defaultAppRevision = currentVersionMatch && currentVersionMatch[1] === dshVersion
  ? String(Number(currentVersionMatch[2]) + 1)
  : "1";
const appRevision = process.argv[3] || defaultAppRevision;
if (!/^[1-9]\d*$/.test(appRevision)) {
  console.error("App revision must be a positive integer.");
  process.exit(1);
}
const appVersion = `${dshVersion}-${appRevision}`;

packageJson.version = appVersion;
packageJson.dependencies = packageJson.dependencies || {};
packageJson.dependencies["@deepseek-ai/dsh"] = dshVersion;
delete packageJson.dependencies.dshmarket;
fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);

if (fs.existsSync(packageLockPath)) {
  const packageLock = JSON.parse(fs.readFileSync(packageLockPath, "utf8"));
  packageLock.version = appVersion;
  packageLock.packages = packageLock.packages || {};
  packageLock.packages[""] = packageLock.packages[""] || {};
  packageLock.packages[""].version = appVersion;
  packageLock.packages[""].dependencies = packageLock.packages[""].dependencies || {};
  packageLock.packages[""].dependencies["@deepseek-ai/dsh"] = dshVersion;
  delete packageLock.packages[""].dependencies.dshmarket;
  fs.writeFileSync(packageLockPath, `${JSON.stringify(packageLock, null, 2)}\n`);
}

const changelog = `Update DeepSeek Harness to ${dshVersion}.`;
const manifest = fs.readFileSync(manifestPath, "utf8")
  .replace(/^version=.*$/m, `version=${appVersion}`)
  .replace(/^changelog=.*$/m, `changelog=${changelog}`);
fs.writeFileSync(manifestPath, manifest);

console.log(`Updated @deepseek-ai/dsh to ${dshVersion}`);
console.log(`Updated fnOS app version to ${appVersion}`);
