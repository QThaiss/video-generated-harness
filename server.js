#!/usr/bin/env node
"use strict";

require("dotenv").config();

const express = require("express");
const fs = require("fs");
const multer = require("multer");
const path = require("path");
const sharp = require("sharp");
const { spawn } = require("child_process");

const { evaluateHarnessHealth } = require("./tools/check_harness");
const {
  CONTRACT_PATH,
  computeSha256,
  loadWorkContract,
  verifyImage,
} = require("./guards/verify");
const { LEDGER_PATH, loadLedger, saveLedger } = require("./pipeline");

const ROOT_DIR = __dirname;
const UI_DIR = path.join(ROOT_DIR, "ui");
const TEMP_PUBLIC_DIR = path.join(ROOT_DIR, "public", "temp");
const OUT_DIR = path.join(ROOT_DIR, "out");
const TMP_DIR = path.join(ROOT_DIR, "_tmp");
const RULES_PATH = path.join(ROOT_DIR, "specs", "video_rules.md");
const PORT = Number(process.env.PORT || 3456);
const WIDTH = Number(process.env.POLLINATIONS_WIDTH || 1080);
const HEIGHT = Number(process.env.POLLINATIONS_HEIGHT || 1920);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

function buildToolDiagnostics(health) {
  const missingSet = new Set(health.missingTools || []);
  const isWin = process.platform === "win32";
  return [
    {
      id: "node",
      name: "Node.js Runtime",
      ok: true,
      detail: `${process.version} (${process.platform})`,
      installCmd: isWin ? "winget install OpenJS.NodeJS.LTS" : "brew install node",
    },
    {
      id: "ffmpeg",
      name: "FFmpeg / FFprobe",
      ok: !missingSet.has("ffmpeg"),
      detail: !missingSet.has("ffmpeg") ? "Có sẵn trên PATH" : "Chưa tìm thấy ffmpeg",
      installCmd: isWin ? "winget install Gyan.FFmpeg" : "brew install ffmpeg",
    },
    {
      id: "edge-tts",
      name: "Python Edge-TTS",
      ok: !missingSet.has("edge-tts"),
      detail: !missingSet.has("edge-tts") ? "Có sẵn trên PATH" : "Chưa tìm thấy edge-tts",
      installCmd: "pip install edge-tts",
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      ok: !missingSet.has("gemini"),
      detail: !missingSet.has("gemini") ? "Có sẵn trên PATH" : "Chưa cài @google/gemini-cli",
      installCmd: "npm install -g @google/gemini-cli && gemini",
    },
  ];
}

function sendSseEvent(res, event, payload) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function createApp() {
  const app = express();
  let activeChild = null;

  app.use(express.json({ limit: "2mb" }));
  app.use("/", express.static(UI_DIR));
  app.use("/temp", express.static(TEMP_PUBLIC_DIR));
  app.use("/out", express.static(OUT_DIR));

  app.get("/api/health", (_req, res) => {
    const health = evaluateHarnessHealth({ rootDir: ROOT_DIR });
    const tools = buildToolDiagnostics(health);
    res.json({
      ok: health.exitCode !== 1,
      running: Boolean(activeChild),
      tools,
      health,
    });
  });

  function streamHarnessCommand(args, req, res) {
    if (activeChild) {
      return res.status(409).json({
        error: "Đang có tiến trình dựng video khác hoạt động. Vui lòng chờ hoàn tất.",
      });
    }

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    sendSseEvent(res, "log", {
      stream: "system",
      text: `$ node ${args.join(" ")}`,
    });

    const child = spawn(process.execPath, args, {
      cwd: ROOT_DIR,
      env: process.env,
    });
    activeChild = child;

    let closedByClient = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        closedByClient = true;
      }
    });

    const attachStream = (stream, name) => {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || "";
        for (const line of lines) {
          if (!closedByClient) sendSseEvent(res, "log", { stream: name, text: line });
        }
      });
      stream.on("end", () => {
        if (buf && !closedByClient) {
          sendSseEvent(res, "log", { stream: name, text: buf });
        }
      });
    };

    attachStream(child.stdout, "stdout");
    attachStream(child.stderr, "stderr");

    child.on("error", (err) => {
      if (activeChild === child) activeChild = null;
      if (!closedByClient) {
        sendSseEvent(res, "done", { code: 1, error: err.message });
        res.end();
      }
    });

    child.on("close", (code, signal) => {
      if (activeChild === child) activeChild = null;
      if (!closedByClient) {
        sendSseEvent(res, "done", {
          code: code ?? 1,
          signal: signal || null,
          ledgerAvailable: fs.existsSync(LEDGER_PATH),
        });
        res.end();
      }
    });
  }

  app.post("/api/run", (req, res) => {
    const topic = String(req.body?.topic || "").trim();
    const checkpoint = Boolean(req.body?.checkpoint);
    const force = Boolean(req.body?.force);
    const fast = Boolean(req.body?.fast);

    if (!topic) {
      return res.status(400).json({ error: "Vui lòng nhập chủ đề video." });
    }

    const args = ["harness.js"];
    if (force) args.push("--force");
    if (fast) args.push("--fast");
    if (checkpoint) args.push("--checkpoint");
    args.push(topic);

    return streamHarnessCommand(args, req, res);
  });

  app.post("/api/resume", (req, res) => {
    const ledger = loadLedger();
    if (!ledger || !Array.isArray(ledger.scenes) || ledger.scenes.length === 0) {
      return res.status(400).json({
        error: "Chưa có dữ liệu Checkpoint trong state/acceptance_ledger.json.",
      });
    }
    return streamHarnessCommand(["harness.js", "--resume"], req, res);
  });

  app.get("/api/ledger", (_req, res) => {
    const ledger = loadLedger();
    if (!ledger) {
      return res.json({ exists: false, status: "UNVERIFIED", scenes: [] });
    }

    const scenes = (ledger.scenes || []).map((sc, idx) => {
      const imageRel = sc.imageRel || `temp/scene_${idx}.jpg`;
      const audioRel = sc.audioRel || `temp/scene_${idx}.mp3`;
      const imageAbs = path.join(ROOT_DIR, "public", imageRel);
      const audioAbs = path.join(ROOT_DIR, "public", audioRel);

      const imageExists = fs.existsSync(imageAbs);
      const audioExists = fs.existsSync(audioAbs);
      const imgMtime = imageExists ? Math.floor(fs.statSync(imageAbs).mtimeMs) : 0;
      const audMtime = audioExists ? Math.floor(fs.statSync(audioAbs).mtimeMs) : 0;

      const diskImgChanged =
        imageExists &&
        Boolean(sc.imageOwnershipHash) &&
        computeSha256(imageAbs) !== sc.imageOwnershipHash;
      const diskAudioChanged =
        audioExists &&
        Boolean(sc.audioOwnershipHash) &&
        computeSha256(audioAbs) !== sc.audioOwnershipHash;

      return {
        index: idx,
        id: sc.id || `scene_${idx + 1}`,
        displayText: sc.displayText || "",
        ttsText: sc.ttsText || "",
        imagePrompt: sc.imagePrompt || "",
        colorStdDev: sc.colorStdDev ?? 0,
        imageBytes: sc.imageBytes ?? 0,
        audioDurationSec: sc.audioDurationSec ?? 0,
        durationInFrames: sc.durationInFrames ?? 0,
        ownershipHash: sc.ownershipHash || "",
        manualOverride: Boolean(sc.manualOverride || diskImgChanged || diskAudioChanged),
        status: sc.status || "UNVERIFIED",
        previewUrl: imageExists ? `/temp/${path.basename(imageRel)}?v=${imgMtime}` : null,
        audioUrl: audioExists ? `/temp/${path.basename(audioRel)}?v=${audMtime}` : null,
      };
    });

    res.json({
      exists: true,
      topic: ledger.topic || "",
      title: ledger.title || "",
      status: ledger.status || "UNVERIFIED",
      checkpoint: Boolean(ledger.checkpoint),
      updatedAt: ledger.updatedAt || null,
      scenes,
    });
  });

  app.post("/api/update-scene", upload.single("image"), async (req, res) => {
    try {
      const ledger = loadLedger();
      if (!ledger || !Array.isArray(ledger.scenes)) {
        return res.status(400).json({ error: "Chưa có sổ cái nghiệm thu để cập nhật." });
      }

      const idx = Number(req.body?.sceneIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= ledger.scenes.length) {
        return res.status(400).json({ error: "Chỉ số phân cảnh không hợp lệ." });
      }

      const entry = ledger.scenes[idx];
      if (typeof req.body?.displayText === "string" && req.body.displayText.trim()) {
        entry.displayText = req.body.displayText.trim();
        entry.manualOverride = true;
      }
      if (typeof req.body?.ttsText === "string" && req.body.ttsText.trim()) {
        entry.ttsText = req.body.ttsText.trim();
        entry.manualOverride = true;
      }

      if (req.file) {
        fs.mkdirSync(TEMP_PUBLIC_DIR, { recursive: true });
        const imageRel = entry.imageRel || `temp/scene_${idx}.jpg`;
        const imageAbs = path.join(ROOT_DIR, "public", imageRel);
        const outBuf = await sharp(req.file.buffer)
          .resize(WIDTH, HEIGHT, { fit: "cover", position: "attention" })
          .jpeg({ quality: 92 })
          .toBuffer();
        fs.writeFileSync(imageAbs, outBuf);

        const inspected = await verifyImage(imageAbs);
        entry.colorStdDev = inspected.colorStdDev;
        entry.imageBytes = inspected.sizeBytes;
        entry.manualOverride = true;
      }

      ledger.updatedAt = new Date().toISOString();
      saveLedger(ledger);

      // Keep _tmp/props.json synced if present
      const propsPath = path.join(TMP_DIR, "props.json");
      if (fs.existsSync(propsPath)) {
        try {
          const props = JSON.parse(fs.readFileSync(propsPath, "utf8"));
          if (Array.isArray(props.scenes) && props.scenes[idx]) {
            props.scenes[idx].displayText = entry.displayText;
            props.scenes[idx].ttsText = entry.ttsText;
            fs.writeFileSync(propsPath, JSON.stringify(props, null, 2), "utf8");
          }
        } catch (_) {
          // Non-fatal: --resume regenerates props.json before render
        }
      }

      res.json({
        ok: true,
        sceneIndex: idx,
        manualOverride: entry.manualOverride,
        colorStdDev: entry.colorStdDev,
        imageBytes: entry.imageBytes,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/videos", (_req, res) => {
    if (!fs.existsSync(OUT_DIR)) {
      return res.json({ videos: [] });
    }
    const videos = fs
      .readdirSync(OUT_DIR)
      .filter((name) => name.toLowerCase().endsWith(".mp4"))
      .map((name) => {
        const st = fs.statSync(path.join(OUT_DIR, name));
        return {
          name,
          sizeBytes: st.size,
          updatedAt: st.mtime.toISOString(),
          mtimeMs: st.mtimeMs,
          url: `/out/${encodeURIComponent(name)}`,
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    res.json({ videos });
  });

  const isSet = (k) => Boolean((process.env[k] || "").trim() && !String(process.env[k]).includes("your_"));

  app.get("/api/specs", (_req, res) => {
    const videoRules = fs.existsSync(RULES_PATH)
      ? fs.readFileSync(RULES_PATH, "utf8")
      : "";
    const workContract = loadWorkContract();
    res.json({
      videoRules,
      workContract,
      envStatus: {
        hasNineRouter: isSet("NINEROUTER_API_KEY") && isSet("NINEROUTER_BASE_URL"),
        nineRouterUrl: process.env.NINEROUTER_BASE_URL || "http://localhost:20128/v1",
        hasGeminiKey: isSet("GEMINI_API_KEY"),
        hasTokenRouter: isSet("TOKEN_ROUTER_API_KEY"),
        hasCloudflare: isSet("CF_ACCOUNT_ID") && isSet("CF_API_TOKEN"),
        hasPollinationsKey: isSet("POLLINATIONS_API_KEY"),
        hasLocalTts: isSet("LOCAL_TTS_URL"),
        localTtsUrl: process.env.LOCAL_TTS_URL || "",
      },
      voiceOptions: [
        { id: "vi-VN-NamMinhNeural", label: "Nam (vi-VN-NamMinhNeural)" },
        { id: "vi-VN-HoaiMyNeural", label: "Nữ (vi-VN-HoaiMyNeural)" },
      ],
    });
  });

  app.post("/api/env", (req, res) => {
    const allowedKeys = [
      "NINEROUTER_BASE_URL",
      "NINEROUTER_API_KEY",
      "GEMINI_API_KEY",
      "CF_ACCOUNT_ID",
      "CF_API_TOKEN",
      "POLLINATIONS_API_KEY",
      "LOCAL_TTS_URL",
    ];
    const envPath = path.join(ROOT_DIR, ".env");
    const examplePath = path.join(ROOT_DIR, ".env.example");
    let raw = fs.existsSync(envPath)
      ? fs.readFileSync(envPath, "utf8")
      : fs.existsSync(examplePath)
      ? fs.readFileSync(examplePath, "utf8")
      : "";

    const updated = [];
    for (const key of allowedKeys) {
      if (typeof req.body?.[key] !== "string") continue;
      const val = req.body[key].trim();
      if (!val) continue;
      process.env[key] = val;
      const re = new RegExp(`^#?\\s*${key}=.*$`, "m");
      if (re.test(raw)) {
        raw = raw.replace(re, `${key}=${val}`);
      } else {
        raw = raw.replace(/\s*$/, "") + `\n${key}=${val}\n`;
      }
      updated.push(key);
    }
    fs.writeFileSync(envPath, raw, "utf8");
    res.json({ ok: true, updated });
  });

  app.post("/api/specs", (req, res) => {
    try {
      const videoRules = String(req.body?.videoRules ?? "");
      const contractInput = req.body?.workContract;
      const parsedContract =
        typeof contractInput === "string" ? JSON.parse(contractInput) : contractInput;

      if (
        !parsedContract ||
        !parsedContract.primaryModel ||
        !parsedContract.fallbackModel ||
        !Array.isArray(parsedContract.imageModels) ||
        !parsedContract.thresholds
      ) {
        return res.status(400).json({
          error: "work_contract.json thiếu primaryModel, fallbackModel, imageModels hoặc thresholds.",
        });
      }

      fs.mkdirSync(path.dirname(RULES_PATH), { recursive: true });
      fs.writeFileSync(RULES_PATH, videoRules.trim() + "\n", "utf8");
      fs.writeFileSync(CONTRACT_PATH, JSON.stringify(parsedContract, null, 2) + "\n", "utf8");

      const wordCount = videoRules.trim().split(/\s+/).filter(Boolean).length;
      res.json({ ok: true, wordCount });
    } catch (err) {
      res.status(400).json({ error: `Lỗi lưu cấu hình: ${err.message}` });
    }
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  app.listen(PORT, "127.0.0.1", () => {
    console.log(`[Harness UI] Server đang chạy tại http://localhost:${PORT}`);
  });
}

module.exports = { PORT, createApp };
