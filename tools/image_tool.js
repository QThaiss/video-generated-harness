"use strict";

const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const { verifyImage, loadWorkContract } = require("../guards/verify");
sharp.cache(false);

const usedStockUrls = new Set();
let pollinationsBlocked = false;
let aiHordeBusy = false;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const STOP_WORDS = new Set([
  "vertical", "cinematic", "scientific", "documentary", "illustration",
  "realistic", "detailed", "dramatic", "lighting", "showing", "close",
  "with", "from", "into", "that", "this", "the", "and", "for", "of",
  "in", "on", "to", "no", "text", "watermark", "look", "background",
  "visualization", "luminous", "glowing", "softly", "vibrant", "ethereal",
  "hyperrealistic", "photorealistic", "futuristic", "aesthetic", "macro",
  "studio", "render", "digital", "art", "concept", "shot", "angle", "high",
  "resolution", "style", "dark", "bright", "ultra", "aspect", "ratio",
]);

function buildSearchQueries(prompt) {
  const words = String(prompt || "human brain")
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));

  const queries = [];
  if (words.length >= 2) queries.push(words.slice(0, 2).join(" "));
  if (words.length >= 1) queries.push(words[0]);
  queries.push("science nature");
  return [...new Set(queries)];
}

async function writeSharpBufferSafely(sharpPipeline, imageAbs) {
  fs.mkdirSync(path.dirname(imageAbs), { recursive: true });
  const outBuf = await sharpPipeline.jpeg({ quality: 92 }).toBuffer();
  const tmpFile = `${imageAbs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, outBuf);
  try {
    fs.renameSync(tmpFile, imageAbs);
  } catch (err) {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    throw err;
  }
}

async function saveAndVerifyBuffer(rawBuf, imageAbs, width, height) {
  await writeSharpBufferSafely(
    sharp(rawBuf).resize(width, height, { fit: "cover", position: "attention" }),
    imageAbs
  );

  const check = await verifyImage(imageAbs);
  if (!check.valid && fs.existsSync(imageAbs)) {
    fs.unlinkSync(imageAbs);
  }
  return check;
}

async function generateProceduralFallback(imageAbs, width, height) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const wave = Math.sin(x / 90) * Math.cos(y / 120);
      const grid = x % 48 < 2 || y % 48 < 2 ? 22 : 0;
      const grain = ((x * 73 + y * 139) % 29) - 14;
      pixels[idx] = Math.max(0, Math.min(255, Math.round(28 + 38 * (1 + wave) + grid + grain)));
      pixels[idx + 1] = Math.max(0, Math.min(255, Math.round(42 + 48 * (1 - wave) + grid + grain)));
      pixels[idx + 2] = Math.max(0, Math.min(255, Math.round(68 + 64 * (1 + Math.sin((x + y) / 150)) + grid + grain)));
    }
  }
  await writeSharpBufferSafely(
    sharp(pixels, { raw: { width, height, channels: 3 } }),
    imageAbs
  );
  const check = await verifyImage(imageAbs);
  console.log(`[Image Fallback] Procedural studio backdrop (${Math.round(check.sizeBytes / 1024)}KB, colorStdDev=${check.colorStdDev})`);
  return check;
}

async function fetchCloudflareImage(prompt, imageAbs, width, height) {
  const accountId = (process.env.CF_ACCOUNT_ID || "").trim();
  const apiToken = (process.env.CF_API_TOKEN || "").trim();
  if (!accountId || !apiToken || accountId.includes("your_") || apiToken.includes("your_")) {
    return null;
  }

  const model = (process.env.CF_IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell").trim();
  try {
    console.log(`[Image] Generating via Cloudflare Workers AI (${model})...`);
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt, steps: 4 }),
        signal: AbortSignal.timeout(45000),
      }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const b64 = data?.result?.image;
    if (!b64) throw new Error("Empty Cloudflare result.image");

    const check = await saveAndVerifyBuffer(Buffer.from(b64, "base64"), imageAbs, width, height);
    if (check.valid) {
      console.log(`[Image] Verified via Cloudflare AI (${Math.round(check.sizeBytes / 1024)}KB, colorStdDev=${check.colorStdDev}).`);
      return check;
    }
  } catch (err) {
    console.warn(`[Image] Cloudflare Workers AI failed: ${err.message}`);
  }
  return null;
}

async function fetchAiHordeImage(prompt, imageAbs, width, height) {
  const apiKey = (process.env.AI_HORDE_API_KEY || "0000000000").trim();
  const maxWaitSec = Number(process.env.AI_HORDE_MAX_WAIT_SEC || 45);
  const headers = {
    apikey: apiKey,
    "Content-Type": "application/json",
    "Client-Agent": "ZeroTouchVideoHarness:1.0:github",
  };

  try {
    console.log(`[Image] Requesting AI Horde (${apiKey === "0000000000" ? "anonymous zero-key" : "custom key"})...`);
    // 384x640 stays inside AI Horde's 0-kudos anonymous budget before sharp resizes to 1080x1920
    const initRes = await fetch("https://aihorde.net/api/v2/generate/async", {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: `${prompt} ### ugly, blurry, watermark, text, low quality`,
        params: {
          width: 384,
          height: 640,
          steps: 20,
          cfg_scale: 7,
          sampler_name: "k_euler_a",
          n: 1,
        },
        nsfw: false,
        censor_nsfw: true,
        r2: true,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!initRes.ok) {
      const errTxt = await initRes.text().catch(() => "");
      throw new Error(`HTTP ${initRes.status} ${errTxt.slice(0, 120)}`);
    }

    const init = await initRes.json();
    if (!init?.id) throw new Error("Missing AI Horde job ID");

    const startedAt = Date.now();
    while (Date.now() - startedAt < maxWaitSec * 1000) {
      await sleep(2500);
      const chkRes = await fetch(`https://aihorde.net/api/v2/generate/check/${init.id}`, {
        headers: { "Client-Agent": "ZeroTouchVideoHarness:1.0:github" },
        signal: AbortSignal.timeout(10000),
      });
      if (!chkRes.ok) continue;
      const chk = await chkRes.json();

      if (chk.faulted) {
        throw new Error("AI Horde worker faulted");
      }
      if (!chk.done && typeof chk.wait_time === "number" && chk.wait_time > maxWaitSec && Date.now() - startedAt > 2000) {
        aiHordeBusy = true;
        throw new Error(`Queue wait ${chk.wait_time}s exceeds ${maxWaitSec}s cap (use stock fallback)`);
      }
      if (chk.done) {
        const stRes = await fetch(`https://aihorde.net/api/v2/generate/status/${init.id}`, {
          headers: { "Client-Agent": "ZeroTouchVideoHarness:1.0:github" },
          signal: AbortSignal.timeout(15000),
        });
        if (!stRes.ok) throw new Error(`Status HTTP ${stRes.status}`);
        const st = await stRes.json();
        const imgField = st?.generations?.[0]?.img;
        if (!imgField) throw new Error("AI Horde returned empty generations");

        let rawBuf;
        if (/^https?:\/\//i.test(imgField)) {
          const dl = await fetch(imgField, { signal: AbortSignal.timeout(20000) });
          if (!dl.ok) throw new Error(`R2 download HTTP ${dl.status}`);
          rawBuf = Buffer.from(await dl.arrayBuffer());
        } else {
          rawBuf = Buffer.from(imgField, "base64");
        }

        const check = await saveAndVerifyBuffer(rawBuf, imageAbs, width, height);
        if (check.valid) {
          console.log(
            `[Image] Verified via AI Horde (${st.generations[0].model || "sd"}, ${Math.round(check.sizeBytes / 1024)}KB, colorStdDev=${check.colorStdDev}).`
          );
          return check;
        }
        throw new Error(check.error || "AI Horde image rejected by verifyImage");
      }
    }
    throw new Error(`Timed out after ${maxWaitSec}s`);
  } catch (err) {
    console.warn(`[Image] AI Horde skipped: ${err.message}`);
    return null;
  }
}

async function fetchOpenverseFallback(queries, imageAbs, width, height) {
  for (const query of queries) {
    try {
      const apiUrl = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(
        query
      )}&page_size=6&license_type=commercial,modification`;
      const res = await fetch(apiUrl, {
        headers: { "User-Agent": "ZeroTouchHarness/1.0" },
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      for (const item of data?.results || []) {
        if (!item?.url || usedStockUrls.has(item.url)) continue;
        if ((item.width && item.width < 320) || (item.height && item.height < 320)) continue;
        usedStockUrls.add(item.url);
        const imgRes = await fetch(item.url, {
          headers: { "User-Agent": "ZeroTouchHarness/1.0" },
          signal: AbortSignal.timeout(8000),
        });
        if (!imgRes.ok) continue;
        const rawBuf = Buffer.from(await imgRes.arrayBuffer());
        const check = await saveAndVerifyBuffer(rawBuf, imageAbs, width, height);
        if (check.valid) {
          console.log(
            `[Image Fallback] Openverse OK ("${query}", ${Math.round(check.sizeBytes / 1024)}KB, colorStdDev=${check.colorStdDev})`
          );
          return check;
        }
      }
    } catch (_) {
      // Try next query or Wikimedia
    }
  }
  return null;
}

async function fetchWikimediaFallback(prompt, imageAbs, width, height) {
  const queries = buildSearchQueries(prompt);

  const openverseCheck = await fetchOpenverseFallback(queries, imageAbs, width, height);
  if (openverseCheck) return openverseCheck;

  for (const query of queries) {
    try {
      const apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
        query
      )}&gsrnamespace=6&gsrlimit=8&prop=imageinfo&iiprop=url|mime&format=json`;

      const res = await fetch(apiUrl, {
        headers: { "User-Agent": "ZeroTouchHarness/1.0" },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) continue;

      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {});

      for (const pg of pages) {
        const info = pg?.imageinfo?.[0];
        if (!info?.url || usedStockUrls.has(info.url) || (info.mime !== "image/jpeg" && info.mime !== "image/png")) {
          continue;
        }
        usedStockUrls.add(info.url);
        const imgRes = await fetch(info.url, {
          headers: { "User-Agent": "ZeroTouchHarness/1.0" },
          signal: AbortSignal.timeout(15000),
        });
        if (!imgRes.ok) continue;

        const rawBuf = Buffer.from(await imgRes.arrayBuffer());
        const check = await saveAndVerifyBuffer(rawBuf, imageAbs, width, height);
        if (check.valid) {
          console.log(
            `[Image Fallback] Wikimedia OK ("${query}", ${Math.round(check.sizeBytes / 1024)}KB, colorStdDev=${check.colorStdDev})`
          );
          return check;
        }
      }
    } catch (_) {
      // Try next broader query
    }
  }

  return await generateProceduralFallback(imageAbs, width, height);
}

async function fetchVerifiedImage(prompt, imageAbs, opts = {}) {
  const width = opts.width || 1080;
  const height = opts.height || 1920;
  const fastMode = Boolean(opts.fast);

  // 1. Cloudflare Workers AI (if user configured free CF_ACCOUNT_ID + CF_API_TOKEN)
  const cfCheck = await fetchCloudflareImage(prompt, imageAbs, width, height);
  if (cfCheck) return cfCheck;

  if (fastMode) {
    return await fetchWikimediaFallback(prompt, imageAbs, width, height);
  }

  // 2. Pollinations (authenticated gen.pollinations.ai if key set, else legacy public endpoint)
  const contract = loadWorkContract();
  const [primaryImgModel, fallbackImgModel] = contract.imageModels;
  const pollAttempts = Math.min(2, Math.max(1, contract.thresholds.maxRetries));
  const pollKey = (process.env.POLLINATIONS_API_KEY || "").trim();

  if (!pollinationsBlocked || pollKey) {
    for (let i = 0; i < pollAttempts; i++) {
      const model = i === 0 ? primaryImgModel : fallbackImgModel || primaryImgModel;
      const label = i === 0 ? `Pollinations ${model}` : `Pollinations ${model} (retry ${i})`;
      const seed = Math.floor(Math.random() * 1000000);
      const url = pollKey
        ? `https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}?width=${width}&height=${height}&nologo=true&model=${model}&seed=${seed}&key=${encodeURIComponent(pollKey)}`
        : `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&nologo=true&model=${model}&seed=${seed}`;

      try {
        console.log(`[Image] Downloading via ${label}...`);
        const res = await fetch(url, {
          headers: { "User-Agent": "ZeroTouchHarness/1.0" },
          signal: AbortSignal.timeout(18000),
        });
        if (res.status === 402) {
          if (!pollKey) pollinationsBlocked = true;
          console.warn(`[Image] ${label} returned HTTP 402 Payment Required; switching to free fallback.`);
          break;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        fs.writeFileSync(imageAbs, buf);

        const check = await verifyImage(imageAbs);
        if (check.valid) {
          console.log(
            `[Image] Verified via ${model} (${Math.round(check.sizeBytes / 1024)}KB, colorStdDev=${check.colorStdDev}).`
          );
          return check;
        }
        console.warn(`[Image Guard] Rejected ${model} image: ${check.error}`);
        if (fs.existsSync(imageAbs)) fs.unlinkSync(imageAbs);
      } catch (err) {
        console.warn(`[Image] ${label} failed: ${err.message}`);
        if (fs.existsSync(imageAbs)) fs.unlinkSync(imageAbs);
      }

      if (i < pollAttempts - 1) await sleep(500);
    }
  }

  // 3. AI Horde zero-key community GPU queue (skips automatically if queue > 45s or already known busy)
  if (!aiHordeBusy) {
    const hordeCheck = await fetchAiHordeImage(prompt, imageAbs, width, height);
    if (hordeCheck) return hordeCheck;
  }

  // 4. Zero-key Openverse + Wikimedia Commons + Procedural studio fallback
  return await fetchWikimediaFallback(prompt, imageAbs, width, height);
}

module.exports = {
  buildSearchQueries,
  fetchAiHordeImage,
  fetchCloudflareImage,
  fetchOpenverseFallback,
  fetchVerifiedImage,
  fetchWikimediaFallback,
  generateProceduralFallback,
};
