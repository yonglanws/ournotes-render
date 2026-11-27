import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const crateDir = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(crateDir, "Cargo.toml");
const mode = process.argv.includes("--test") ? "test" : "build";

function tryCargo(args) {
  const res = spawnSync("cargo", args, { stdio: "inherit", cwd: crateDir });
  return res.status === 0;
}

function findRustupToolchain() {
  const res = spawnSync("rustup", ["toolchain", "list"], { encoding: "utf8", cwd: crateDir });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/)[0])
    .filter(Boolean);
  const preferred = lines.find((t) => t.startsWith("1.98")) ?? lines[0];
  return preferred ?? null;
}

function copyNapiAddon(profileDir) {
  const libFile =
    process.platform === "win32"
      ? "ournotes_export_napi.dll"
      : process.platform === "darwin"
        ? "libournotes_export_napi.dylib"
        : "libournotes_export_napi.so";
  const outDir = path.join(crateDir, "target", profileDir);
  const srcPath = path.join(outDir, libFile);
  if (!fs.existsSync(srcPath)) return false;
  const dstPath = path.join(outDir, "ournotes-export-napi.node");
  for (const name of fs.readdirSync(outDir)) {
    if (name.startsWith("ournotes-export-napi.node.stale-")) {
      try { fs.unlinkSync(path.join(outDir, name)); } catch { /* still mapped */ }
    }
  }
  try {
    fs.copyFileSync(srcPath, dstPath);
  } catch (err) {
    if ((err?.code === "EBUSY" || err?.code === "EPERM") && fs.existsSync(dstPath)) {
      fs.renameSync(dstPath, `${dstPath}.stale-${Date.now()}`);
      fs.copyFileSync(srcPath, dstPath);
    } else {
      throw err;
    }
  }
  return true;
}

const subArgs =
  mode === "test"
    ? ["test", "--workspace", "--manifest-path", manifestPath]
    : ["build", "--release", "--workspace", "--manifest-path", manifestPath];

const probe = spawnSync("cargo", ["--version"], { stdio: "ignore" });
let ok = false;
if (probe.status === 0) {
  ok = tryCargo(subArgs);
} else {
  const toolchain = findRustupToolchain();
  if (!toolchain) {
    console.error("[ournotes-export-rs] No usable Rust toolchain found (cargo/rustup unavailable)");
    process.exit(1);
  }
  ok = tryCargo([`+${toolchain}`, ...subArgs]);
}

if (!ok) process.exit(1);

if (mode === "build") {
  if (!copyNapiAddon("release")) {
    console.error("[ournotes-export-rs] Failed to stage ournotes-export-napi.node in target/release");
    process.exit(1);
  }
  console.log("[ournotes-export-rs] Built release CLI + staged ournotes-export-napi.node");
}
