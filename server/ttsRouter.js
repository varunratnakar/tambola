const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const router = express.Router();

// Middleware to ensure JSON body parsing (if parent app forgot)
router.use(express.json());

const ELEVEN_API_KEY = process.env.ELEVENLABS_API_KEY;
// Default voice (Rachel). Override via env var ELEVENLABS_VOICE_ID
const ELEVEN_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';

// Simple on-disk cache folder
const CACHE_DIR = path.join(__dirname, 'tts-cache');
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR);
}

function cachePathFor(text) {
  const hash = crypto.createHash('sha1').update(text).digest('hex');
  return path.join(CACHE_DIR, `${hash}.mp3`);
}

if (!ELEVEN_API_KEY) {
  console.warn('[ttsRouter] ELEVENLABS_API_KEY not set – TTS endpoint will return 501');
}

// Requests to ElevenLabs in progress. All players ask for a new number at the same moment;
// sharing one request avoids hitting the API's concurrency limit (which left players in silence).
const inFlight = new Map(); // text -> Promise<Buffer>

async function generateSpeech(text, filePath) {
  const { data } = await axios({
    method: 'POST',
    url: `https://api.elevenlabs.io/v1/text-to-speech/${ELEVEN_VOICE_ID}`,
    headers: {
      'xi-api-key': ELEVEN_API_KEY,
      'Content-Type': 'application/json'
    },
    data: {
      model_id: 'eleven_multilingual_v2',
      text,
      voice_settings: {
        stability: 0.35,
        similarity_boost: 0.85
      }
    },
    responseType: 'arraybuffer',
    timeout: 15000
  });

  // Save to cache (best-effort)
  try {
    fs.writeFileSync(filePath, data);
  } catch (e) {
    console.warn('[ttsRouter] Failed to write cache', e.message);
  }
  return data;
}

// POST /api/tts/speech { text: "..." }
router.post('/speech', async (req, res) => {
  const { text } = req.body || {};
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text missing' });
  // The endpoint is public and uses a paid API: announcements are always short
  if (text.length > 200) return res.status(400).json({ error: 'text too long' });

  try {
    const filePath = cachePathFor(text);

    // Serve from cache if exists (an empty file is a failed write)
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
      return res.type('audio/mpeg').send(fs.readFileSync(filePath));
    }
    if (!ELEVEN_API_KEY) return res.status(501).json({ error: 'TTS not configured' });

    if (!inFlight.has(text)) {
      inFlight.set(text, generateSpeech(text, filePath).finally(() => inFlight.delete(text)));
    }
    res.type('audio/mpeg').send(await inFlight.get(text));
  } catch (err) {
    // The error body arrives as a buffer because of responseType above
    const detail = err?.response?.data ? Buffer.from(err.response.data).toString() : err.message;
    console.error('[ttsRouter] ElevenLabs error', err?.response?.status || '', detail);
    res.status(500).json({ error: 'TTS generation failed' });
  }
});

module.exports = router; 