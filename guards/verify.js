"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
sharp.cache(false);

const ROOT_DIR = path.resolve(__dirname, "..");
const CONTRACT_PATH = path.join(ROOT_DIR, "specs", "work_contract.json");

const DEFAULT_CONTRACT = {
  primaryModel: "gemini-3-flash-preview",
  fallbackModel: "gemini-2.5-flash",
  ttsVoice: "vi-VN-NamMinhNeural",
  ttsRate: "+15%",
  imageModels: ["flux", "turbo"],
  thresholds: {
    minImageBytes: 15360,
    minColorStdDev: 15,
    minAudioSec: 0.5,
    maxRetries: 3,
  },
};

function loadWorkContract() {
  if (!fs.existsSync(CONTRACT_PATH)) {
    return DEFAULT_CONTRACT;
  }
  const parsed = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf-8"));
  return {
    ...DEFAULT_CONTRACT,
    ...parsed,
    thresholds: {
      ...DEFAULT_CONTRACT.thresholds,
      ...(parsed.thresholds || {}),
    },
  };
}

function computeSha256(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function tokenizeVietnamese(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1);
}

function jaccardSimilarity(aWords, bWords) {
  const a = new Set(aWords);
  const b = new Set(bWords);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) {
    if (b.has(w)) inter++;
  }
  return inter / (a.size + b.size - inter);
}

function extractRequestedCount(topic) {
  const s = String(topic || "").trim();
  const m =
    s.match(/\b(\d+)\s+(?:sự thật|điều|bí mật|dấu hiệu|nguyên nhân|cách|bước|lý do|loại|thói quen|fact|facts)\b/i) ||
    s.match(/^\s*(\d+)\b/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 && n <= 20 ? n : null;
}

function verifyScript(data, topic = "") {
  const scenes = Array.isArray(data) ? data : data?.scenes;
  const errors = [];
  if (!Array.isArray(scenes) || scenes.length < 3) {
    return { valid: false, errors: ["Script must contain a scenes array with at least 3 scenes."] };
  }

  const expectedCount = extractRequestedCount(topic);
  if (expectedCount !== null && scenes.length !== expectedCount + 2) {
    errors.push(
      `Topic specifies count ${expectedCount}, so script must have exactly ${expectedCount + 2} scenes (1 intro + ${expectedCount} facts + 1 outro), got ${scenes.length}.`
    );
  }

  const normalizedDisplay = [];
  const tokenSets = [];

  scenes.forEach((sc, idx) => {
    if (!sc || typeof sc !== "object") {
      errors.push(`Scene ${idx + 1} is not an object.`);
      return;
    }
    const disp = typeof sc.displayText === "string" ? sc.displayText.trim() : "";
    const tts = typeof sc.ttsText === "string" ? sc.ttsText.trim() : "";
    const imgP = typeof sc.imagePrompt === "string" ? sc.imagePrompt.trim() : "";

    if (!disp) errors.push(`Scene ${idx + 1} missing non-empty displayText.`);
    if (!tts) errors.push(`Scene ${idx + 1} missing non-empty ttsText.`);
    if (!imgP) errors.push(`Scene ${idx + 1} missing non-empty imagePrompt.`);

    const norm = disp.toLowerCase().replace(/\s+/g, " ");
    if (norm && normalizedDisplay.includes(norm)) {
      errors.push(`Scene ${idx + 1} has duplicate displayText.`);
    }
    normalizedDisplay.push(norm);
    tokenSets.push(tokenizeVietnamese(disp));
  });

  for (let i = 0; i < tokenSets.length; i++) {
    for (let j = i + 1; j < tokenSets.length; j++) {
      const sim = jaccardSimilarity(tokenSets[i], tokenSets[j]);
      if (sim >= 0.65) {
        errors.push(`Scene ${i + 1} and Scene ${j + 1} overlap too heavily (similarity ${(sim * 100).toFixed(0)}%).`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

async function verifyImage(filePath) {
  const { thresholds } = loadWorkContract();
  const minBytes = thresholds.minImageBytes;
  const minStdDev = thresholds.minColorStdDev;

  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, sizeBytes: 0, colorStdDev: 0, error: "File does not exist" };
  }
  const sizeBytes = fs.statSync(filePath).size;
  if (sizeBytes <= minBytes) {
    return {
      valid: false,
      sizeBytes,
      colorStdDev: 0,
      error: `File size ${sizeBytes} bytes is not above minimum ${minBytes} bytes`,
    };
  }

  try {
    const stats = await sharp(fs.readFileSync(filePath)).stats();
    const rgbChannels = stats.channels.slice(0, 3);
    const colorStdDev = Number(
      (
        rgbChannels.reduce((sum, ch) => sum + (ch.stdev || 0), 0) /
        Math.max(1, rgbChannels.length)
      ).toFixed(2)
    );

    if (colorStdDev <= minStdDev) {
      return {
        valid: false,
        sizeBytes,
        colorStdDev,
        error: `Image colorStdDev ${colorStdDev} <= ${minStdDev} (monochrome/flat gradient)`,
      };
    }

    return { valid: true, sizeBytes, colorStdDev, error: null };
  } catch (err) {
    return {
      valid: false,
      sizeBytes,
      colorStdDev: 0,
      error: `Image decode failed: ${err.message}`,
    };
  }
}

module.exports = {
  CONTRACT_PATH,
  computeSha256,
  extractRequestedCount,
  loadWorkContract,
  verifyImage,
  verifyScript,
};
