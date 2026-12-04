#!/usr/bin/env node
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const REQUIRED_TOOLS = ["ffmpeg", "edge-tts", "gemini"];
const CORE_FILES = [
  "package.json",
  "specs/work_contract.json",
  "specs/video_rules.md",
  "guards/verify.js",
  "tools/llm_cli.js",
  "tools/image_tool.js",
  "tools/check_harness.js",
  "pipeline.js",
  "harness.js",
  "src/index.ts",
  "src/Root.tsx",
  "src/VideoTemplate.tsx",
];

function isToolOnPath(toolName) {
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const out = execFileSync(finder, [toolName], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return Boolean(out);
  } catch (_) {
    return false;
  }
}

function evaluateHarnessHealth(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, "..");
  const checkTool = options.checkTool || isToolOnPath;
  const missingTools = REQUIRED_TOOLS.filter((tool) => !checkTool(tool));
  const missingFiles = CORE_FILES.filter(
    (rel) => !fs.existsSync(path.join(rootDir, rel))
  );

  let contractValid = false;
  const contractPath = path.join(rootDir, "specs", "work_contract.json");
  if (fs.existsSync(contractPath)) {
    try {
      const c = JSON.parse(fs.readFileSync(contractPath, "utf-8"));
      contractValid = Boolean(
        c && c.primaryModel && c.fallbackModel && Array.isArray(c.imageModels) && c.thresholds
      );
    } catch (_) {
      contractValid = false;
    }
  }

  if (missingTools.length > 0 || missingFiles.length > 0 || !contractValid) {
    return {
      exitCode: 1,
      missingTools,
      missingFiles,
      contractValid,
      ledgerStatus: "NOT_CHECKED",
      message: [
        missingTools.length ? `Missing PATH tools: ${missingTools.join(", ")}` : null,
        missingFiles.length ? `Missing core files: ${missingFiles.join(", ")}` : null,
        !contractValid ? "Invalid specs/work_contract.json" : null,
      ]
        .filter(Boolean)
        .join(" | "),
    };
  }

  const ledgerPath = path.join(rootDir, "state", "acceptance_ledger.json");
  if (!fs.existsSync(ledgerPath)) {
    return {
      exitCode: 2,
      missingTools: [],
      missingFiles: [],
      contractValid: true,
      ledgerStatus: "UNVERIFIED",
      message: "Acceptance ledger missing: state/acceptance_ledger.json (UNVERIFIED).",
    };
  }

  let ledger;
  try {
    ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf-8"));
  } catch (err) {
    return {
      exitCode: 2,
      missingTools: [],
      missingFiles: [],
      contractValid: true,
      ledgerStatus: "UNVERIFIED",
      message: `Invalid state/acceptance_ledger.json: ${err.message}`,
    };
  }

  const scenes = Array.isArray(ledger?.scenes) ? ledger.scenes : [];
  const failedScenes = scenes.filter(
    (sc) => !sc || sc.status !== "ACCEPTED" || !sc.ownershipHash
  );

  if (ledger?.status !== "ACCEPTED" || scenes.length === 0 || failedScenes.length > 0) {
    return {
      exitCode: 2,
      missingTools: [],
      missingFiles: [],
      contractValid: true,
      ledgerStatus: ledger?.status || "UNVERIFIED",
      message: `Acceptance ledger incomplete (status=${ledger?.status || "UNVERIFIED"}, scenes=${scenes.length}, unaccepted=${failedScenes.length}).`,
    };
  }

  return {
    exitCode: 0,
    missingTools: [],
    missingFiles: [],
    contractValid: true,
    ledgerStatus: "ACCEPTED",
    sceneCount: scenes.length,
    message: `OK: Tools (${REQUIRED_TOOLS.join(", ")}), core structure, work_contract, and acceptance_ledger ACCEPTED (${scenes.length} scenes).`,
  };
}

if (require.main === module) {
  const res = evaluateHarnessHealth();
  if (res.exitCode === 0) {
    console.log(`[CHECK PASS] ${res.message}`);
  } else {
    console.error(`[CHECK EXIT ${res.exitCode}] ${res.message}`);
  }
  process.exit(res.exitCode);
}

module.exports = {
  CORE_FILES,
  REQUIRED_TOOLS,
  evaluateHarnessHealth,
  isToolOnPath,
};
