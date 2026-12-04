"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { verifyScript, loadWorkContract } = require("../guards/verify");

const ROOT_DIR = path.resolve(__dirname, "..");
const RULES_PATH = path.join(ROOT_DIR, "specs", "video_rules.md");
const FALLBACK_PATH = path.join(ROOT_DIR, "state", "fallback_script.json");
const CACHE_PATH = path.join(ROOT_DIR, "state", "script_cache.json");

const WORK_CONTRACT = loadWorkContract();
const PRIMARY_MODEL = WORK_CONTRACT.primaryModel;
const RETRY_MODEL = WORK_CONTRACT.fallbackModel;

function readRules() {
  if (!fs.existsSync(RULES_PATH)) {
    return 'Trả về DUY NHẤT JSON thuần dạng {"scenes":[{"displayText":"...","ttsText":"...","imagePrompt":"..."}]}.';
  }
  return fs.readFileSync(RULES_PATH, "utf-8").trim();
}

function computeTopicHash(topic, rulesText) {
  return crypto
    .createHash("md5")
    .update(`${String(topic || "").trim()}\n${rulesText}`, "utf8")
    .digest("hex");
}

function loadScriptCache() {
  if (!fs.existsSync(CACHE_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8")) || {};
  } catch (_) {
    return {};
  }
}

function saveScriptToCache(hash, topic, scenes, source) {
  const cache = loadScriptCache();
  cache[hash] = {
    topic,
    source,
    verified: true,
    updatedAt: new Date().toISOString(),
    scenes,
  };
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2), "utf-8");
}

function extractJsonScenes(rawOutput) {
  const cleaned = String(rawOutput || "")
    .replace(/\r/g, "")
    .replace(/```(?:json)?/gi, "")
    .trim();

  try {
    const direct = JSON.parse(cleaned);
    if (Array.isArray(direct) && direct.length > 0) return direct;
    if (direct && Array.isArray(direct.scenes) && direct.scenes.length > 0) {
      return direct.scenes;
    }
  } catch (_) {
    // Fall through to bracket extraction
  }

  const objStart = cleaned.indexOf("{");
  const objEnd = cleaned.lastIndexOf("}");
  if (objStart !== -1 && objEnd > objStart) {
    try {
      const parsedObj = JSON.parse(cleaned.slice(objStart, objEnd + 1));
      if (parsedObj && Array.isArray(parsedObj.scenes) && parsedObj.scenes.length > 0) {
        return parsedObj.scenes;
      }
    } catch (_) {
      // Try array extraction below
    }
  }

  const arrStart = cleaned.indexOf("[");
  const arrEnd = cleaned.lastIndexOf("]");
  if (arrStart !== -1 && arrEnd > arrStart) {
    const parsedArr = JSON.parse(cleaned.slice(arrStart, arrEnd + 1));
    if (Array.isArray(parsedArr) && parsedArr.length > 0) return parsedArr;
  }

  throw new Error("Could not extract valid JSON scenes from output.");
}

function loadFallbackScript(topic) {
  if (!fs.existsSync(FALLBACK_PATH)) {
    throw new Error(`Fallback script missing at: ${FALLBACK_PATH}`);
  }
  const scenes = JSON.parse(fs.readFileSync(FALLBACK_PATH, "utf-8"));
  return {
    source: "fallback",
    title: topic,
    scenes,
  };
}

function buildPrompt(topic, rulesText, retryError = "") {
  const parts = [rulesText, "", `CHỦ ĐỀ: ${topic}`];
  if (retryError) {
    parts.push("", `LỖI CẦN SỬA: ${retryError}`);
  }
  return parts.join("\n");
}

function runGeminiCli(fullPrompt, model = PRIMARY_MODEL, runner = spawnSync) {
  // Isolate cwd to os.tmpdir() so Gemini CLI never scans project tree or wastes context tokens
  const cliArgs = ["-m", model, "-p", "stdin", "--skip-trust", "-o", "text"];
  const isWin = process.platform === "win32";
  return runner(
    isWin ? process.env.ComSpec || "cmd.exe" : "gemini",
    isWin ? ["/d", "/s", "/c", "gemini", ...cliArgs] : cliArgs,
    {
      cwd: os.tmpdir(),
      input: fullPrompt,
      encoding: "utf-8",
      timeout: 60000,
    }
  );
}

function generateScript(topic, options = {}) {
  const force = Boolean(options.force);
  const runner = options.runner || spawnSync;
  const rulesText = readRules();
  const hash = computeTopicHash(topic, rulesText);
  const activeContract = loadWorkContract();
  const primary = activeContract.primaryModel || PRIMARY_MODEL;
  const retry = activeContract.fallbackModel || RETRY_MODEL;

  // Check MD5 hash cache first (zero token cost)
  if (!force) {
    const cache = loadScriptCache();
    const hit = cache[hash];
    if (hit && hit.verified && Array.isArray(hit.scenes)) {
      const check = verifyScript(hit.scenes, topic);
      if (check.valid) {
        console.log(`[LLM Cache] Hit MD5 ${hash.slice(0, 8)} (${hit.scenes.length} scenes, 0 tokens used).`);
        return { source: "cache", title: topic, scenes: hit.scenes };
      }
    }
  }

  // Router-prefixed models (ag/, cx/, deepseek/) belong to 9Router/API, not Gemini CLI
  if (!options.runner && /^(ag|cx|oc|mmf|deepseek)\//i.test(primary)) {
    return loadFallbackScript(topic);
  }

  const models = [primary, retry];
  let lastError = "";

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const prompt = buildPrompt(topic, rulesText, lastError);
    console.log(`[LLM CLI] Calling Gemini CLI (${model}, attempt ${i + 1}/${models.length})...`);

    const res = runGeminiCli(prompt, model, runner);
    if (res.error) {
      lastError = res.error.message;
      console.warn(`[LLM CLI] Spawn error (${model}): ${lastError}`);
      continue;
    }
    if (res.status !== 0) {
      const errOut = (res.stderr || res.stdout || "").trim().slice(-320);
      lastError = `Exit code ${res.status}: ${errOut}`;
      console.warn(`[LLM CLI] CLI failed (${model}): ${lastError}`);
      if (/no longer supported for Gemini Code Assist/i.test(errOut)) {
        break;
      }
      continue;
    }

    try {
      const scenes = extractJsonScenes(res.stdout);
      const check = verifyScript(scenes, topic);
      if (!check.valid) {
        throw new Error(check.errors.join("; "));
      }
      console.log(`[LLM CLI] Verified via ${model} (${scenes.length} scenes).`);
      if (!options.skipCacheWrite) {
        saveScriptToCache(hash, topic, scenes, `gemini-cli:${model}`);
      }
      return { source: `gemini-cli:${model}`, title: topic, scenes };
    } catch (err) {
      lastError = err.message;
      console.warn(`[LLM CLI] Verification/JSON failed on ${model}: ${lastError}`);
    }
  }

  console.warn(`[LLM CLI] Falling back to ${FALLBACK_PATH} (reason: ${lastError || "unavailable"})`);
  return loadFallbackScript(topic);
}

module.exports = {
  PRIMARY_MODEL,
  RETRY_MODEL,
  CACHE_PATH,
  buildPrompt,
  computeTopicHash,
  extractJsonScenes,
  generateScript,
  loadFallbackScript,
  loadScriptCache,
  readRules,
  runGeminiCli,
  saveScriptToCache,
};
