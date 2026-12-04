#!/usr/bin/env node
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const {
  LEDGER_PATH,
  combineOwnershipHash,
  reconcileSceneAsset,
  runPipeline,
} = require("./pipeline");
const {
  PRIMARY_MODEL,
  RETRY_MODEL,
  CACHE_PATH,
  extractJsonScenes,
  computeTopicHash,
  readRules,
  generateScript,
} = require("./tools/llm_cli");
const {
  computeSha256,
  loadWorkContract,
  verifyImage,
  verifyScript,
} = require("./guards/verify");
const { evaluateHarnessHealth } = require("./tools/check_harness");

async function makeTestJpg(filePath, seedOffset = 0) {
  const w = 360;
  const h = 640;
  const raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < raw.length; i += 3) {
    raw[i] = (i * 37 + seedOffset) % 256;
    raw[i + 1] = (i * 73 + 90 + seedOffset) % 256;
    raw[i + 2] = (i * 19 + 170 + seedOffset) % 256;
  }
  await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
    .jpeg({ quality: 95 })
    .toFile(filePath);
}

async function runSelfTest() {
  // 1. Work contract & rules word budget (< 120 words)
  const contract = loadWorkContract();
  assert.ok(typeof contract.primaryModel === "string" && contract.primaryModel.length > 0);
  assert.ok(typeof contract.fallbackModel === "string" && contract.fallbackModel.length > 0);
  assert.deepStrictEqual(contract.imageModels, ["flux", "turbo"]);
  assert.ok(contract.thresholds.minImageBytes >= 15360);
  assert.ok(contract.thresholds.minColorStdDev >= 1);
  assert.ok(contract.thresholds.minAudioSec >= 0.1);
  assert.ok(contract.thresholds.maxRetries >= 1);

  const rulesText = readRules();
  const rulesWords = rulesText.split(/\s+/).filter(Boolean).length;
  assert.ok(rulesWords > 0 && rulesWords < 120, `video_rules.md should be < 120 words, got ${rulesWords}`);

  // 2. JSON extraction & verifyScript (object {scenes} + array)
  const sampleScenes = [
    {
      displayText: "Bạn có biết bộ não con người chỉ nặng khoảng 1,4 kg nhưng cực kỳ quyền năng?",
      ttsText: "Bạn có biết bộ não con người chỉ nặng khoảng một phẩy bốn kilôgam nhưng cực kỳ quyền năng?",
      imagePrompt: "Vertical 9:16 glowing human brain in dark medical lab, cinematic lighting, no text",
    },
    {
      displayText: "Sự thật 1: Bộ não chỉ chiếm 2% trọng lượng cơ thể nhưng tiêu thụ 20% năng lượng.",
      ttsText: "Sự thật một: Bộ não chỉ chiếm hai phần trăm trọng lượng cơ thể nhưng tiêu thụ hai mươi phần trăm năng lượng.",
      imagePrompt: "Vertical 9:16 luminous neural energy pathways inside cranium, 3D render, no text",
    },
    {
      displayText: "Sự thật 2: Khoảng 75% khối lượng của não bộ được cấu tạo từ nước tinh khiết mỗi ngày.",
      ttsText: "Sự thật hai: Khoảng bảy mươi lăm phần trăm khối lượng của não bộ được cấu tạo từ nước tinh khiết mỗi ngày.",
      imagePrompt: "Vertical 9:16 translucent blue liquid brain model, macro photography, no text",
    },
    {
      displayText: "Sự thật 3: Tín hiệu thần kinh có thể truyền đi với tốc độ hơn 400 km mỗi giờ.",
      ttsText: "Sự thật ba: Tín hiệu thần kinh có thể truyền đi với tốc độ hơn bốn trăm kilômét mỗi giờ.",
      imagePrompt: "Vertical 9:16 electric lightning impulses along axons, dark studio background, no text",
    },
    {
      displayText: "Hãy uống đủ nước và ngủ sâu giấc để bảo vệ trung tâm điều khiển tuyệt vời này nhé.",
      ttsText: "Hãy uống đủ nước và ngủ sâu giấc để bảo vệ trung tâm điều khiển tuyệt vời này nhé.",
      imagePrompt: "Vertical 9:16 serene silhouette meditating under starry cosmos, peaceful blue glow, no text",
    },
  ];

  const noisy = ["Loaded cached credentials.", "```json", JSON.stringify({ scenes: sampleScenes }), "```"].join("\n");
  const parsed = extractJsonScenes(noisy);
  assert.strictEqual(parsed.length, 5);
  assert.strictEqual(verifyScript({ scenes: parsed }, "3 sự thật thú vị về bộ não").valid, true);
  assert.strictEqual(verifyScript(sampleScenes.slice(0, 4), "3 sự thật thú vị về bộ não").valid, false);

  const dupScenes = [...sampleScenes];
  dupScenes[2] = { ...sampleScenes[1] };
  assert.strictEqual(verifyScript(dupScenes, "3 sự thật thú vị về bộ não").valid, false);

  const emptyTtsScenes = [...sampleScenes];
  emptyTtsScenes[1] = { ...sampleScenes[1], ttsText: "   " };
  assert.strictEqual(verifyScript(emptyTtsScenes, "3 sự thật thú vị về bộ não").valid, false);

  // 3. verifyImage returns { valid, sizeBytes, colorStdDev, error }
  const tmpDir = path.join(__dirname, "_tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  const flatPath = path.join(tmpDir, "_selftest_flat.png");
  const noisyPath = path.join(tmpDir, "_selftest_noisy.jpg");
  try {
    await sharp({
      create: { width: 320, height: 480, channels: 3, background: { r: 22, g: 38, b: 64 } },
    })
      .png()
      .toFile(flatPath);
    const flatCheck = await verifyImage(flatPath);
    assert.strictEqual(flatCheck.valid, false);
    assert.ok(typeof flatCheck.colorStdDev === "number" && typeof flatCheck.error === "string");

    await makeTestJpg(noisyPath, 0);
    const noisyCheck = await verifyImage(noisyPath);
    assert.strictEqual(noisyCheck.valid, true, `Expected valid noisy test image, got ${noisyCheck.error}`);
    assert.strictEqual(noisyCheck.error, null);
    assert.ok(noisyCheck.colorStdDev > 15 && noisyCheck.sizeBytes > 15360);
  } finally {
    if (fs.existsSync(flatPath)) fs.unlinkSync(flatPath);
    if (fs.existsSync(noisyPath)) fs.unlinkSync(noisyPath);
  }

  // 4. llm_cli cwd isolation, flash->hydrogen retry, MD5 cache, --force
  const testTopic = "3 sự thật test cache harness " + Date.now();
  const prevCacheRaw = fs.existsSync(CACHE_PATH) ? fs.readFileSync(CACHE_PATH, "utf8") : null;
  try {
    const modelsSeen = [];
    const retryOk = generateScript(testTopic, {
      force: true,
      runner: (_cmd, args, opts) => {
        assert.strictEqual(opts.cwd, os.tmpdir());
        const model = args[args.indexOf("-m") + 1];
        modelsSeen.push(model);
        if (modelsSeen.length === 1) {
          return { status: 0, stdout: "{ invalid json", stderr: "" };
        }
        return { status: 0, stdout: JSON.stringify({ scenes: sampleScenes }), stderr: "" };
      },
    });
    assert.deepStrictEqual(modelsSeen, [contract.primaryModel, contract.fallbackModel]);
    assert.strictEqual(retryOk.source, `gemini-cli:${contract.fallbackModel}`);

    let cacheRunnerCalled = false;
    const cachedRes = generateScript(testTopic, {
      runner: () => {
        cacheRunnerCalled = true;
        return { status: 1, stdout: "", stderr: "" };
      },
    });
    assert.strictEqual(cacheRunnerCalled, false);
    assert.strictEqual(cachedRes.source, "cache");
    assert.strictEqual(computeTopicHash(testTopic, rulesText).length, 32);

    let forceCalled = false;
    generateScript(testTopic, {
      force: true,
      runner: () => {
        forceCalled = true;
        return { status: 0, stdout: JSON.stringify({ scenes: sampleScenes }), stderr: "" };
      },
    });
    assert.strictEqual(forceCalled, true);
  } finally {
    if (prevCacheRaw === null) {
      if (fs.existsSync(CACHE_PATH)) fs.unlinkSync(CACHE_PATH);
    } else {
      fs.writeFileSync(CACHE_PATH, prevCacheRaw, "utf8");
    }
  }

  // 5. Ownership hash & --resume manualOverride protection in ./public/temp
  const tempPublicDir = path.join(__dirname, "public", "temp");
  fs.mkdirSync(tempPublicDir, { recursive: true });
  const testImgRel = "temp/_selftest_scene.jpg";
  const testAudioRel = "temp/_selftest_scene.mp3";
  const testImgAbs = path.join(__dirname, "public", testImgRel);
  const testAudioAbs = path.join(__dirname, "public", testAudioRel);
  try {
    await makeTestJpg(testImgAbs, 10);
    fs.writeFileSync(testAudioAbs, Buffer.from("FAKE_MP3_ORIGINAL"));
    const origImgHash = computeSha256(testImgAbs);
    const origAudioHash = computeSha256(testAudioAbs);

    // Simulate user manually replacing the image in ./public/temp before --resume
    await makeTestJpg(testImgAbs, 77);
    const userEditedImgHash = computeSha256(testImgAbs);
    assert.notStrictEqual(userEditedImgHash, origImgHash);

    let regeneratedImage = false;
    let regeneratedAudio = false;
    const reconciled = await reconcileSceneAsset(
      {
        displayText: sampleScenes[0].displayText,
        ttsText: sampleScenes[0].ttsText,
        imagePrompt: sampleScenes[0].imagePrompt,
        imageRel: testImgRel,
        audioRel: testAudioRel,
        imageOwnershipHash: origImgHash,
        audioOwnershipHash: origAudioHash,
        ownershipHash: combineOwnershipHash(origImgHash, origAudioHash),
        manualOverride: false,
        status: "ACCEPTED",
      },
      0,
      {
        fetchVerifiedImage: async () => {
          regeneratedImage = true;
          return { valid: true, sizeBytes: 20000, colorStdDev: 40, error: null };
        },
        generateEdgeTts: async () => {
          regeneratedAudio = true;
          return { durSec: 3.0, durationInFrames: 101 };
        },
        probeAudioDuration: () => ({ durSec: 2.5, durationInFrames: 86 }),
      }
    );

    assert.strictEqual(regeneratedImage, false, "User-edited image must NOT be overwritten");
    assert.strictEqual(regeneratedAudio, false, "Untouched accepted audio must NOT be regenerated");
    assert.strictEqual(reconciled.manualOverride, true, "Manual image swap must mark manualOverride: true");
    assert.strictEqual(reconciled.imageOwnershipHash, userEditedImgHash);
    assert.strictEqual(reconciled.status, "ACCEPTED");
  } finally {
    if (fs.existsSync(testImgAbs)) fs.unlinkSync(testImgAbs);
    if (fs.existsSync(testAudioAbs)) fs.unlinkSync(testAudioAbs);
  }

  // 6. check_harness.js exit codes (0 = OK, 1 = missing tool, 2 = unverified ledger)
  const missingToolHealth = evaluateHarnessHealth({ checkTool: () => false });
  assert.strictEqual(missingToolHealth.exitCode, 1);

  const prevLedgerRaw = fs.existsSync(LEDGER_PATH) ? fs.readFileSync(LEDGER_PATH, "utf8") : null;
  try {
    fs.mkdirSync(path.dirname(LEDGER_PATH), { recursive: true });
    fs.writeFileSync(
      LEDGER_PATH,
      JSON.stringify({ status: "UNVERIFIED", scenes: [] }),
      "utf8"
    );
    assert.strictEqual(evaluateHarnessHealth().exitCode, 2);

    fs.writeFileSync(
      LEDGER_PATH,
      JSON.stringify({
        status: "ACCEPTED",
        scenes: [{ id: "scene_1", ownershipHash: "abc123", status: "ACCEPTED" }],
      }),
      "utf8"
    );
    assert.strictEqual(evaluateHarnessHealth().exitCode, 0);
  } finally {
    if (prevLedgerRaw === null) {
      if (fs.existsSync(LEDGER_PATH)) fs.unlinkSync(LEDGER_PATH);
    } else {
      fs.writeFileSync(LEDGER_PATH, prevLedgerRaw, "utf8");
    }
  }

  console.log("HARNESS SELF-TEST PASSED: contract, guards, llm_cli, ownershipHash/--resume protection, and check_harness exit codes OK.");
}

(async () => {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--self-test")) {
    await runSelfTest();
    return;
  }
  const force = rawArgs.includes("--force");
  const fast = rawArgs.includes("--fast");
  const checkpoint = rawArgs.includes("--checkpoint");
  const resume = rawArgs.includes("--resume");
  const topic = rawArgs.filter((a) => !a.startsWith("--")).join(" ").trim();
  if (!topic && !resume) {
    console.error('Usage: node harness.js [--force] [--fast] [--checkpoint|--resume] "Chủ đề video"   (or: node harness.js --self-test)');
    process.exit(1);
  }
  await runPipeline(topic, { force, fast, checkpoint, resume });
})().catch((err) => {
  console.error(`\n[ERROR] ${err.message}`);
  process.exit(1);
});
