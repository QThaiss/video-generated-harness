#!/usr/bin/env node
"use strict";

require("dotenv").config({ override: true });

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFile, execFileSync, spawnSync } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);
const {
  generateScript,
  extractJsonScenes,
  computeTopicHash,
  saveScriptToCache,
  readRules,
} = require("./tools/llm_cli");
const { fetchVerifiedImage } = require("./tools/image_tool");
const {
  verifyScript,
  verifyImage,
  loadWorkContract,
  computeSha256,
} = require("./guards/verify");

const ROOT_DIR = __dirname;
const ASSETS_DIR = path.join(ROOT_DIR, "assets");
const OUT_DIR = path.join(ROOT_DIR, "out");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const TEMP_PUBLIC_DIR = path.join(PUBLIC_DIR, "temp");
const TMP_DIR = path.join(ROOT_DIR, "_tmp");
const LEDGER_PATH = path.join(ROOT_DIR, "state", "acceptance_ledger.json");

const FPS = 30;
const WIDTH = Number(process.env.POLLINATIONS_WIDTH || 1080);
const HEIGHT = Number(process.env.POLLINATIONS_HEIGHT || 1920);
const TTS_VOICE = process.env.TTS_VOICE || "vi-VN-NamMinhNeural";

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function slugify(input) {
  const ascii = String(input || "video")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ascii || "auto-video";
}

function loadLedger() {
  if (!fs.existsSync(LEDGER_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(LEDGER_PATH, "utf8"));
  } catch (_) {
    return null;
  }
}

function saveLedger(ledger) {
  ensureDir(path.dirname(LEDGER_PATH));
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");
}

function combineOwnershipHash(imageHash, audioHash) {
  return crypto
    .createHash("sha256")
    .update(`${imageHash}:${audioHash}`, "utf8")
    .digest("hex");
}

function probeAudioDuration(audioAbs) {
  const contract = loadWorkContract();
  const minAudioSec = contract.thresholds.minAudioSec;
  const rawDur = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      audioAbs,
    ],
    { encoding: "utf8" }
  ).trim();

  const durSec = parseFloat(rawDur);
  if (!Number.isFinite(durSec) || durSec < minAudioSec) {
    throw new Error(`Invalid/short audio duration (${durSec}s < ${minAudioSec}s) for ${audioAbs}`);
  }
  return {
    durSec: Number(durSec.toFixed(2)),
    durationInFrames: Math.ceil((durSec + 0.35) * FPS),
  };
}

function splitCsvModels(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveProviderForModel(model) {
  const m = String(model || "").trim();
  if (/^(ag|cx|oc|mmf)\//i.test(m)) {
    return {
      name: "9Router",
      baseURL: (process.env.NINEROUTER_BASE_URL || "").trim(),
      apiKey: (process.env.NINEROUTER_API_KEY || "").trim(),
      model: m,
    };
  }
  if (/^deepseek\//i.test(m)) {
    return {
      name: "Token Router",
      baseURL: (process.env.TOKEN_ROUTER_BASE_URL || "").trim(),
      apiKey: (process.env.TOKEN_ROUTER_API_KEY || "").trim(),
      model: m,
    };
  }
  return {
    name: "Gemini API",
    baseURL: (process.env.GEMINI_BASE_URL || "").trim(),
    apiKey: (process.env.GEMINI_API_KEY || "").trim(),
    model: m,
  };
}

async function generateScriptWithFallback(topic, options = {}) {
  const cliRes = generateScript(topic, options);
  if (cliRes.source.startsWith("gemini-cli") || cliRes.source === "cache") {
    return cliRes;
  }

  const rules = readRules();
  const contract = loadWorkContract();

  // Respect work_contract primary/fallback choice first, then other configured .env providers
  const candidateModels = [
    ...new Set([
      contract.primaryModel,
      contract.fallbackModel,
      ...splitCsvModels(process.env.NINEROUTER_MODEL || "cx/gpt-6-luna,ag/gemini-4-hydrogen"),
      ...splitCsvModels(process.env.GEMINI_MODEL || "gemini-3-flash-preview,gemini-2.5-flash"),
      ...splitCsvModels(process.env.TOKEN_ROUTER_MODEL || "deepseek/deepseek-v4.1-flash-1017-free"),
    ].filter(Boolean)),
  ];

  const providers = candidateModels.map(resolveProviderForModel);

  for (const p of providers) {
    if (!p.baseURL || !p.apiKey || p.apiKey.includes("your_")) continue;
    try {
      console.log(`[Script Fallback] Trying ${p.name} (${p.model})...`);
      const res = await fetch(`${p.baseURL.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${p.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: p.model,
          stream: false,
          temperature: 0.4,
          messages: [
            { role: "system", content: rules },
            {
              role: "user",
              content: `CHỦ ĐỀ VIDEO: ${topic}\nCHỈ TRẢ VỀ JSON HỢP LỆ ĐÚNG CẤU TRÚC {"scenes":[...]}.`,
            },
          ],
        }),
        signal: AbortSignal.timeout(55000),
      });
      if (!res.ok) {
        const errSnippet = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 140);
        throw new Error(`HTTP ${res.status}${errSnippet ? `: ${errSnippet}` : ""}`);
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      const scenes = extractJsonScenes(content);
      const check = verifyScript(scenes, topic);
      if (!check.valid) {
        throw new Error(`verifyScript failed: ${check.errors.join("; ")}`);
      }
      saveScriptToCache(computeTopicHash(topic, rules), topic, scenes, p.name);
      console.log(`[Script Fallback] Success via ${p.name} (${scenes.length} verified scenes).`);
      return { source: p.name, title: topic, scenes };
    } catch (err) {
      console.warn(`[Script Fallback] ${p.name} failed: ${err.message}`);
    }
  }

  return cliRes;
}

function splitTtsChunks(text, maxLen = 175) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const parts = clean.split(/(?<=[.,!?;:])\s+/);
  const chunks = [];
  let current = "";
  for (const part of parts) {
    if ((current + " " + part).trim().length <= maxLen) {
      current = (current + " " + part).trim();
    } else {
      if (current) chunks.push(current);
      if (part.length <= maxLen) {
        current = part;
      } else {
        for (const word of part.split(/\s+/)) {
          if ((current + " " + word).trim().length <= maxLen) {
            current = (current + " " + word).trim();
          } else {
            if (current) chunks.push(current);
            current = word;
          }
        }
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function generateGoogleTtsFallback(text, rawAudioAbs, audioAbs, index, rate = "+15%") {
  const chunks = splitTtsChunks(text, 175);
  if (chunks.length === 0) throw new Error("Empty text for Google TTS fallback.");

  const pct = parseInt(String(rate || "+15%").replace(/[^\d-]/g, ""), 10) || 15;
  const tempo = Math.max(0.75, Math.min(1.5, 1 + pct / 100)).toFixed(2);

  const partFiles = [];
  try {
    for (let c = 0; c < chunks.length; c++) {
      const url = `https://translate.googleapis.com/translate_tts?ie=UTF-8&client=gtx&tl=vi&q=${encodeURIComponent(
        chunks[c]
      )}`;
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`Google TTS HTTP ${res.status}`);
      const partPath = path.join(TMP_DIR, `scene_${index}_gpart_${c}.mp3`);
      fs.writeFileSync(partPath, Buffer.from(await res.arrayBuffer()));
      partFiles.push(partPath);
    }

    const concatInput = partFiles.map((f) => fs.readFileSync(f));
    fs.writeFileSync(rawAudioAbs, Buffer.concat(concatInput));
    await execFileAsync(
      "ffmpeg",
      ["-y", "-v", "error", "-i", rawAudioAbs, "-filter:a", `atempo=${tempo}`, "-c:a", "libmp3lame", "-ar", "44100", "-ac", "2", "-b:a", "128k", audioAbs],
      { encoding: "utf8", timeout: 15000 }
    );
    console.log(`[TTS Fallback] Scene ${index + 1} sử dụng Google Vietnamese TTS (${tempo}x, ${chunks.length} đoạn).`);
  } finally {
    if (fs.existsSync(rawAudioAbs)) fs.unlinkSync(rawAudioAbs);
    for (const pf of partFiles) {
      if (fs.existsSync(pf)) fs.unlinkSync(pf);
    }
  }
}

async function tryLocalTtsEndpoint(text, voice, rawAudioAbs, audioAbs, index) {
  const localUrl = (process.env.LOCAL_TTS_URL || "").trim();
  if (!localUrl) return false;
  try {
    console.log(`[TTS] Scene ${index + 1} trying Local TTS (${localUrl})...`);
    const headers = { "Content-Type": "application/json" };
    if (process.env.LOCAL_TTS_API_KEY) {
      headers.Authorization = `Bearer ${process.env.LOCAL_TTS_API_KEY.trim()}`;
    }
    const res = await fetch(localUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: (process.env.LOCAL_TTS_MODEL || "tts-1").trim(),
        input: text,
        voice,
        response_format: "mp3",
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    fs.writeFileSync(rawAudioAbs, Buffer.from(await res.arrayBuffer()));
    await execFileAsync(
      "ffmpeg",
      ["-y", "-v", "error", "-i", rawAudioAbs, "-c:a", "libmp3lame", "-ar", "44100", "-ac", "2", "-b:a", "128k", audioAbs],
      { encoding: "utf8", timeout: 15000 }
    );
    if (fs.existsSync(rawAudioAbs)) fs.unlinkSync(rawAudioAbs);
    probeAudioDuration(audioAbs);
    console.log(`[TTS] Scene ${index + 1} OK via Local TTS.`);
    return true;
  } catch (err) {
    console.warn(`[TTS] Local TTS skipped: ${err.message}`);
    return false;
  }
}

async function generateEdgeTts(text, index, opts = {}) {
  // Write UTF-8 text to a temp file and pass --file to avoid Windows CMD escaping issues
  const prefix = opts.runTag ? `${opts.runTag}_` : "";
  const txtPath = path.join(TMP_DIR, `${prefix}scene_${index}.txt`);
  const rawAudioAbs = path.join(TMP_DIR, `${prefix}scene_${index}_raw.mp3`);
  const audioRel = opts.audioRel || `temp/${prefix}scene_${index}.mp3`;
  const audioAbs = path.join(PUBLIC_DIR, audioRel);

  const cleanText = String(text || "").trim();
  fs.writeFileSync(txtPath, cleanText, "utf8");

  const contract = loadWorkContract();
  const primaryVoice = contract.ttsVoice || TTS_VOICE;
  const ttsRate = contract.ttsRate || process.env.TTS_RATE || "+15%";

  if (await tryLocalTtsEndpoint(cleanText, primaryVoice, rawAudioAbs, audioAbs, index)) {
    const { durSec, durationInFrames } = probeAudioDuration(audioAbs);
    return { audioRel, audioAbs, durSec, durationInFrames };
  }

  // Keep voice strictly consistent across every scene; never swap Nam <-> Nu on retry
  const maxRetries = Math.max(1, contract.thresholds.maxRetries);
  let lastErr = null;

  for (let attempt = 0; attempt < maxRetries + 1; attempt++) {
    try {
      if (attempt > 0) {
        const waitMs = Math.min(3500, 900 * attempt);
        console.warn(`[TTS] Scene ${index + 1} retry ${attempt}/${maxRetries} (${primaryVoice})...`);
        await sleep(waitMs);
      }
      if (fs.existsSync(rawAudioAbs)) fs.unlinkSync(rawAudioAbs);
      if (fs.existsSync(audioAbs)) fs.unlinkSync(audioAbs);

      await execFileAsync(
        "edge-tts",
        ["--voice", primaryVoice, `--rate=${ttsRate}`, "--file", txtPath, "--write-media", rawAudioAbs],
        { encoding: "utf8", timeout: 15000 }
      );
      if (!fs.existsSync(rawAudioAbs) || fs.statSync(rawAudioAbs).size <= 1000) {
        throw new Error("edge-tts produced empty or missing MP3.");
      }
      await execFileAsync(
        "ffmpeg",
        ["-y", "-v", "error", "-i", rawAudioAbs, "-c:a", "libmp3lame", "-ar", "44100", "-ac", "2", "-b:a", "128k", audioAbs],
        { encoding: "utf8", timeout: 15000 }
      );
      if (fs.existsSync(rawAudioAbs)) fs.unlinkSync(rawAudioAbs);
      probeAudioDuration(audioAbs);
      lastErr = null;
      break;
    } catch (err) {
      const shortMsg = String(err.stderr || err.message || "unknown")
        .trim()
        .split(/\r?\n/)
        .pop()
        .slice(0, 120);
      console.warn(`[TTS] Cảnh ${index + 1} lỗi tạm thời (${shortMsg}), thử lại...`);
      lastErr = err;
    }
  }

  if (lastErr) {
    console.warn(`[TTS] Edge-TTS bị gián đoạn liên tục ở cảnh ${index + 1}; chuyển sang Google Vietnamese TTS dự phòng...`);
    await generateGoogleTtsFallback(cleanText, rawAudioAbs, audioAbs, index, ttsRate);
  }

  const { durSec, durationInFrames } = probeAudioDuration(audioAbs);
  return { audioRel, audioAbs, durSec, durationInFrames };
}

function syncOptionalBgm() {
  const srcBgm = path.join(ASSETS_DIR, "bgm.mp3");
  const dstBgm = path.join(PUBLIC_DIR, "bgm.mp3");
  if (fs.existsSync(srcBgm)) {
    fs.copyFileSync(srcBgm, dstBgm);
    return true;
  }
  if (fs.existsSync(dstBgm)) {
    fs.unlinkSync(dstBgm);
  }
  return false;
}

async function reconcileSceneAsset(existingEntry, i, deps = {}) {
  const generateTtsFn = deps.generateEdgeTts || generateEdgeTts;
  const fetchImageFn = deps.fetchVerifiedImage || fetchVerifiedImage;
  const probeAudioFn = deps.probeAudioDuration || probeAudioDuration;

  const speechText = String(existingEntry.ttsText || existingEntry.displayText || "").trim();
  const displayText = String(existingEntry.displayText || existingEntry.ttsText || "").trim();

  const imageRel = existingEntry.imageRel || `temp/scene_${i}.jpg`;
  const imageAbs = path.join(PUBLIC_DIR, imageRel);
  const audioRel = existingEntry.audioRel || `temp/scene_${i}.mp3`;
  const audioAbs = path.join(PUBLIC_DIR, audioRel);

  let manualOverride = Boolean(existingEntry.manualOverride);

  // Check image ownership hash in ./public/temp before deciding to reuse or regenerate
  let imageOwnershipHash = existingEntry.imageOwnershipHash || "";
  let imgMeta = { colorStdDev: existingEntry.colorStdDev || 0, sizeBytes: existingEntry.imageBytes || 0 };
  if (fs.existsSync(imageAbs)) {
    const actualImgHash = computeSha256(imageAbs);
    const inspected = await verifyImage(imageAbs);
    imgMeta = { colorStdDev: inspected.colorStdDev, sizeBytes: inspected.sizeBytes };

    if (imageOwnershipHash && actualImgHash !== imageOwnershipHash) {
      manualOverride = true;
      imageOwnershipHash = actualImgHash;
      console.log(`[Resume] Scene ${i + 1} image manually edited (SHA-256 mismatch) -> manualOverride: true, preserving user file.`);
    } else if (manualOverride || (existingEntry.status === "ACCEPTED" && actualImgHash === imageOwnershipHash)) {
      imageOwnershipHash = actualImgHash;
    } else {
      const freshImg = await fetchImageFn(existingEntry.imagePrompt, imageAbs, { width: WIDTH, height: HEIGHT });
      imageOwnershipHash = computeSha256(imageAbs);
      imgMeta = { colorStdDev: freshImg.colorStdDev, sizeBytes: freshImg.sizeBytes };
    }
  } else {
    const freshImg = await fetchImageFn(existingEntry.imagePrompt, imageAbs, { width: WIDTH, height: HEIGHT });
    imageOwnershipHash = computeSha256(imageAbs);
    imgMeta = { colorStdDev: freshImg.colorStdDev, sizeBytes: freshImg.sizeBytes };
  }

  // Check audio ownership hash in ./public/temp before deciding to reuse or regenerate
  let audioOwnershipHash = existingEntry.audioOwnershipHash || "";
  let audioMeta;
  if (fs.existsSync(audioAbs)) {
    const actualAudioHash = computeSha256(audioAbs);
    if (audioOwnershipHash && actualAudioHash !== audioOwnershipHash) {
      manualOverride = true;
      audioOwnershipHash = actualAudioHash;
      audioMeta = probeAudioFn(audioAbs);
      console.log(`[Resume] Scene ${i + 1} audio manually edited (SHA-256 mismatch) -> manualOverride: true, preserving user file.`);
    } else if (manualOverride || (existingEntry.status === "ACCEPTED" && actualAudioHash === audioOwnershipHash)) {
      audioOwnershipHash = actualAudioHash;
      audioMeta = probeAudioFn(audioAbs);
    } else {
      const freshAudio = await generateTtsFn(speechText, i, { audioRel });
      audioOwnershipHash = computeSha256(audioAbs);
      audioMeta = { durSec: freshAudio.durSec, durationInFrames: freshAudio.durationInFrames };
    }
  } else {
    const freshAudio = await generateTtsFn(speechText, i, { audioRel });
    audioOwnershipHash = computeSha256(audioAbs);
    audioMeta = { durSec: freshAudio.durSec, durationInFrames: freshAudio.durationInFrames };
  }

  return {
    id: `scene_${i + 1}`,
    displayText,
    ttsText: speechText,
    imagePrompt: existingEntry.imagePrompt,
    imageRel,
    imagePath: path.posix.join("public", imageRel),
    imageOwnershipHash,
    colorStdDev: imgMeta.colorStdDev,
    imageBytes: imgMeta.sizeBytes,
    audioRel,
    audioPath: path.posix.join("public", audioRel),
    audioOwnershipHash,
    audioDurationSec: audioMeta.durSec,
    durationInFrames: audioMeta.durationInFrames,
    ownershipHash: combineOwnershipHash(imageOwnershipHash, audioOwnershipHash),
    manualOverride,
    status: "ACCEPTED",
  };
}

async function runPipeline(topic, options = {}) {
  ensureDir(ASSETS_DIR);
  ensureDir(OUT_DIR);
  ensureDir(TEMP_PUBLIC_DIR);
  ensureDir(TMP_DIR);

  const isResume = Boolean(options.resume);
  const isCheckpoint = Boolean(options.checkpoint);

  let resolvedTopic = topic;
  let scriptTitle = topic;
  let ledgerScenes = [];

  if (isResume) {
    const prevLedger = loadLedger();
    if (!prevLedger || !Array.isArray(prevLedger.scenes) || prevLedger.scenes.length === 0) {
      throw new Error("Cannot --resume: state/acceptance_ledger.json not found or empty. Run with --checkpoint first.");
    }
    resolvedTopic = resolvedTopic || prevLedger.topic;
    scriptTitle = prevLedger.title || resolvedTopic;
    console.log(`[Resume] Verifying ${prevLedger.scenes.length} scenes in ./public/temp via acceptance_ledger.json...`);

    for (let i = 0; i < prevLedger.scenes.length; i++) {
      const reconciled = await reconcileSceneAsset(prevLedger.scenes[i], i, options.deps);
      ledgerScenes.push(reconciled);
    }
  } else {
    const script = await generateScriptWithFallback(resolvedTopic, options);
    scriptTitle = script.title || resolvedTopic;

    saveLedger({
      topic: resolvedTopic,
      title: scriptTitle,
      status: "UNVERIFIED",
      checkpoint: isCheckpoint,
      updatedAt: new Date().toISOString(),
      scenes: [],
    });

    try {
      const fastMode = Boolean(options.fast);
      const runTag = Date.now().toString(36);
      // Prune stale temp files older than 15 minutes so concurrent runs never delete each other's assets
      const staleCutoff = Date.now() - 15 * 60 * 1000;
      for (const name of fs.readdirSync(TEMP_PUBLIC_DIR)) {
        try {
          const full = path.join(TEMP_PUBLIC_DIR, name);
          if (fs.statSync(full).mtimeMs < staleCutoff) fs.unlinkSync(full);
        } catch (_) {}
      }

      console.log(`[Pipeline] Đang tải ảnh song song & đọc giọng chuẩn cho ${script.scenes.length} cảnh${fastMode ? " (demo nhanh --fast)" : ""}...`);

      // Download all images concurrently while sequencing TTS politely so Microsoft never throttles concurrent sockets
      const imagesPromise = Promise.all(
        script.scenes.map(async (sc, i) => {
          const imageRel = `temp/${runTag}_scene_${i}.jpg`;
          const imageAbs = path.join(PUBLIC_DIR, imageRel);
          const imgCheck = await fetchVerifiedImage(sc.imagePrompt, imageAbs, {
            width: WIDTH,
            height: HEIGHT,
            fast: fastMode,
          });
          return { imageRel, imageAbs, imgCheck };
        })
      );

      const ttsResults = [];
      for (let i = 0; i < script.scenes.length; i++) {
        const sc = script.scenes[i];
        const speechText = String(sc.ttsText || sc.displayText || sc.text || "").trim();
        ttsResults.push(await generateEdgeTts(speechText, i, { fast: fastMode, runTag }));
        if (i < script.scenes.length - 1) await sleep(250);
      }

      const imageResults = await imagesPromise;

      ledgerScenes = script.scenes.map((sc, i) => {
        const speechText = String(sc.ttsText || sc.displayText || sc.text || "").trim();
        const displayText = String(sc.displayText || sc.text || sc.ttsText || "").trim();
        const { imageRel, imageAbs, imgCheck } = imageResults[i];
        const tts = ttsResults[i];

        const imageOwnershipHash = computeSha256(imageAbs);
        const audioOwnershipHash = computeSha256(tts.audioAbs);

        console.log(
          `[Scene ${i + 1}/${script.scenes.length}] ${tts.durSec.toFixed(2)}s -> ${tts.durationInFrames} frames | colorStdDev=${imgCheck.colorStdDev}`
        );

        return {
          id: `scene_${i + 1}`,
          displayText,
          ttsText: speechText,
          imagePrompt: sc.imagePrompt,
          imageRel,
          imagePath: path.posix.join("public", imageRel),
          imageOwnershipHash,
          colorStdDev: imgCheck.colorStdDev,
          imageBytes: imgCheck.sizeBytes,
          audioRel: tts.audioRel,
          audioPath: path.posix.join("public", tts.audioRel),
          audioOwnershipHash,
          audioDurationSec: tts.durSec,
          durationInFrames: tts.durationInFrames,
          ownershipHash: combineOwnershipHash(imageOwnershipHash, audioOwnershipHash),
          manualOverride: false,
          status: "ACCEPTED",
        };
      });
    } catch (err) {
      saveLedger({
        topic: resolvedTopic,
        title: scriptTitle,
        status: "UNVERIFIED",
        checkpoint: isCheckpoint,
        error: err.message,
        updatedAt: new Date().toISOString(),
        scenes: ledgerScenes,
      });
      throw err;
    }
  }

  saveLedger({
    topic: resolvedTopic,
    title: scriptTitle,
    status: "ACCEPTED",
    checkpoint: isCheckpoint,
    updatedAt: new Date().toISOString(),
    scenes: ledgerScenes,
  });

  const hasBgm = syncOptionalBgm();
  const propsPath = path.join(TMP_DIR, "props.json");
  const props = {
    title: scriptTitle,
    hasBgm,
    scenes: ledgerScenes.map((sc) => ({
      id: sc.id,
      displayText: sc.displayText,
      ttsText: sc.ttsText,
      image: sc.imageRel,
      audio: sc.audioRel,
      durationInFrames: sc.durationInFrames,
    })),
  };
  fs.writeFileSync(propsPath, JSON.stringify(props, null, 2), "utf8");

  if (isCheckpoint) {
    console.log(`\n[CHECKPOINT SAVED] Assets ready in ./public/temp and verified in state/acceptance_ledger.json.`);
    console.log(`Inspect or tweak any scene image/audio manually, then run: node harness.js --resume`);
    return { status: "CHECKPOINT", ledgerPath: LEDGER_PATH, scenes: ledgerScenes };
  }

  const outRel = `out/${slugify(resolvedTopic)}.mp4`;
  const outMp4 = path.join(ROOT_DIR, outRel);
  const remotionCli = path.join(ROOT_DIR, "node_modules", "@remotion", "cli", "remotion-cli.js");
  console.log(`[Render] Rendering AutoVideo -> ${outMp4}`);
  const renderRes = spawnSync(
    process.execPath,
    [
      remotionCli,
      "render",
      "AutoVideo",
      outRel,
      "--props=_tmp/props.json",
      "--codec=h264",
      "--crf=18",
    ],
    { cwd: ROOT_DIR, stdio: "inherit" }
  );

  if (renderRes.status !== 0) {
    throw new Error(`Remotion render failed with exit code ${renderRes.status}`);
  }
  console.log(`\nDONE! Video saved at: ${outMp4}`);
  return { status: "DONE", outMp4, scenes: ledgerScenes };
}

if (require.main === module) {
  const rawArgs = process.argv.slice(2);
  const force = rawArgs.includes("--force");
  const checkpoint = rawArgs.includes("--checkpoint");
  const resume = rawArgs.includes("--resume");
  const fast = rawArgs.includes("--fast");
  const topic = rawArgs.filter((a) => !a.startsWith("--")).join(" ").trim();
  if (!topic && !resume) {
    console.error('Usage: node pipeline.js [--force] [--fast] [--checkpoint|--resume] "Chủ đề video"');
    process.exit(1);
  }
  runPipeline(topic, { force, fast, checkpoint, resume }).catch((err) => {
    console.error(`\n[ERROR] ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  LEDGER_PATH,
  combineOwnershipHash,
  loadLedger,
  probeAudioDuration,
  reconcileSceneAsset,
  runPipeline,
  saveLedger,
  slugify,
};
