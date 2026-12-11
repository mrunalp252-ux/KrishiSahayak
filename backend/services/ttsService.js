'use strict';

const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const axios = require('axios');
const logger = require('../utils/logger');
const { cleanTextForSpeech, detectDevanagariLanguage, splitUtf8Chunks } = require('../utils/speechTextCleaner');

const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 10 });

const TTS_BASE_URL = 'https://texttospeech.googleapis.com/v1';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GEMINI_BASE_URL = (process.env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
const GEMINI_TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'];
const VOICE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const AUDIO_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_AUDIO_CACHE_ENTRIES = 30;
const MAX_AUDIO_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_SPEECH_CHARS = 12000;

const LANGUAGE_MAP = {
  mr: 'mr-IN',
  hi: 'hi-IN',
  en: 'en-IN'
};

const DEFAULT_VOICE_CANDIDATES = {
  'mr-IN': [
    'mr-IN-Chirp3-HD-Achernar',
    'mr-IN-Chirp3-HD-Aoede',
    'mr-IN-Wavenet-A',
    'mr-IN-Wavenet-C',
    'mr-IN-Standard-A',
    'mr-IN-Standard-C'
  ],
  'hi-IN': [
    'hi-IN-Chirp3-HD-Achernar',
    'hi-IN-Chirp3-HD-Aoede',
    'hi-IN-Neural2-A',
    'hi-IN-Wavenet-A',
    'hi-IN-Standard-A'
  ],
  'en-IN': [
    'en-IN-Chirp3-HD-Achernar',
    'en-IN-Chirp3-HD-Aoede',
    'en-IN-Neural2-A',
    'en-IN-Wavenet-A',
    'en-IN-Standard-A'
  ]
};

const PREFERRED_CHIRP_NAMES = ['achernar', 'aoede', 'kore', 'leda', 'zephyr', 'charon', 'fenrir'];

function pcmToWav(pcmBuffer, sampleRate = 24000, channels = 1, bitDepth = 16) {
  const byteRate = (sampleRate * channels * bitDepth) / 8;
  const blockAlign = (channels * bitDepth) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

function concatWavBuffers(wavBuffers) {
  if (wavBuffers.length === 1) return wavBuffers[0];
  const pcmParts = wavBuffers.map(buf => (buf.length > 44 && buf.slice(0, 4).toString() === 'RIFF' ? buf.slice(44) : buf));
  const sampleRate = wavBuffers[0].length >= 28 ? wavBuffers[0].readUInt32LE(24) : 24000;
  const channels = wavBuffers[0].length >= 24 ? wavBuffers[0].readUInt16LE(22) : 1;
  const bitDepth = wavBuffers[0].length >= 36 ? wavBuffers[0].readUInt16LE(34) : 16;
  return pcmToWav(Buffer.concat(pcmParts), sampleRate, channels, bitDepth);
}

class GoogleCloudTTSService {
  constructor() {
    this.tokenCache = null;
    this.voiceCache = new Map();
    this.audioCache = new Map();
    this.audioCacheBytes = 0;
  }

  _parseServiceAccountJson(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const candidates = [trimmed];
    if (!trimmed.startsWith('{')) {
      try {
        candidates.push(Buffer.from(trimmed, 'base64').toString('utf8'));
      } catch (_) { /* ignore non-base64 */ }
    }
    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && parsed.client_email && parsed.private_key) {
          return {
            clientEmail: parsed.client_email,
            privateKey: String(parsed.private_key).replace(/\\n/g, '\n'),
            tokenUri: parsed.token_uri || OAUTH_TOKEN_URL
          };
        }
      } catch (_) { /* try next */ }
    }
    return null;
  }

  _getGeminiApiKey() {
    const provider = (process.env.AI_PROVIDER || 'gemini').toLowerCase().trim();
    const key = (process.env.GEMINI_API_KEY || (provider === 'gemini' ? process.env.AI_API_KEY : '') || '').trim();
    return key;
  }

  _getCredentialConfig() {
    const inlineJson = process.env.GOOGLE_TTS_CREDENTIALS_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON || '';
    if (inlineJson.trim()) {
      const sa = this._parseServiceAccountJson(inlineJson);
      if (sa) return { type: 'service_account', ...sa };
    }

    const credPath = (process.env.GOOGLE_TTS_CREDENTIALS_FILE || process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
    if (credPath && fs.existsSync(credPath)) {
      try {
        const fileContent = fs.readFileSync(credPath, 'utf8');
        const sa = this._parseServiceAccountJson(fileContent);
        if (sa) return { type: 'service_account', ...sa };
      } catch (err) {
        logger.warn(`Unable to read Google TTS credentials file: ${err.message}`);
      }
    }

    const apiKey = (process.env.GOOGLE_CLOUD_TTS_API_KEY || process.env.GOOGLE_TTS_API_KEY || '').trim();
    if (apiKey) {
      return { type: 'api_key', apiKey };
    }

    const geminiKey = this._getGeminiApiKey();
    if (geminiKey) {
      return { type: 'gemini_tts', apiKey: geminiKey };
    }

    return null;
  }

  isConfigured() {
    return Boolean(this._getCredentialConfig());
  }

  getAuthMode() {
    const cfg = this._getCredentialConfig();
    return cfg ? cfg.type : 'none';
  }

  _sanitizeError(msg) {
    let out = String(msg || 'Text-to-Speech request failed');
    for (const secret of [
      process.env.GOOGLE_CLOUD_TTS_API_KEY,
      process.env.GOOGLE_TTS_API_KEY,
      process.env.GEMINI_API_KEY,
      process.env.AI_API_KEY
    ]) {
      const trimmed = (secret || '').trim();
      if (trimmed) out = out.split(trimmed).join('[REDACTED_KEY]');
    }
    out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED_TOKEN]');
    return out;
  }

  async _getAuthHeaders(credConfig) {
    if (credConfig.type === 'api_key') {
      return { 'x-goog-api-key': credConfig.apiKey };
    }

    const now = Math.floor(Date.now() / 1000);
    if (this.tokenCache && this.tokenCache.clientEmail === credConfig.clientEmail && this.tokenCache.expiresAt - 60 > now) {
      return { Authorization: `Bearer ${this.tokenCache.accessToken}` };
    }

    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
      iss: credConfig.clientEmail,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: credConfig.tokenUri || OAUTH_TOKEN_URL,
      iat: now,
      exp: now + 3600
    })).toString('base64url');

    const unsigned = `${header}.${payload}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const signature = signer.sign(credConfig.privateKey).toString('base64url');
    const assertion = `${unsigned}.${signature}`;

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    }).toString();

    const response = await axios.post(credConfig.tokenUri || OAUTH_TOKEN_URL, body, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 10000
    });

    const accessToken = response.data?.access_token;
    const expiresIn = Number(response.data?.expires_in) || 3600;
    if (!accessToken) {
      throw new Error('Google Cloud OAuth2 token exchange did not return an access token.');
    }

    this.tokenCache = {
      clientEmail: credConfig.clientEmail,
      accessToken,
      expiresAt: now + expiresIn
    };
    return { Authorization: `Bearer ${accessToken}` };
  }

  _rankVoiceName(name) {
    const lower = String(name || '').toLowerCase();
    let tierScore = 0;
    if (lower.includes('chirp3-hd')) {
      tierScore = 400;
      const idx = PREFERRED_CHIRP_NAMES.findIndex(speaker => lower.endsWith(`-${speaker}`));
      if (idx !== -1) tierScore += (PREFERRED_CHIRP_NAMES.length - idx) * 5;
    } else if (lower.includes('neural2')) {
      tierScore = 300;
    } else if (lower.includes('wavenet')) {
      tierScore = 200;
    } else if (lower.includes('standard')) {
      tierScore = 100;
    }
    return tierScore;
  }

  async _getOrderedVoiceCandidates(languageCode, headers) {
    const langShort = languageCode.split('-')[0].toUpperCase();
    const envOverride = (process.env[`GOOGLE_TTS_VOICE_${langShort}`] || '').trim();

    const cached = this.voiceCache.get(languageCode);
    let discovered = [];
    if (cached && cached.expiresAt > Date.now()) {
      discovered = cached.voices;
    } else {
      try {
        const res = await axios.get(`${TTS_BASE_URL}/voices`, {
          params: { languageCode },
          headers,
          timeout: 8000
        });
        const list = Array.isArray(res.data?.voices) ? res.data.voices : [];
        discovered = list
          .filter(v => Array.isArray(v.languageCodes) && v.languageCodes.some(c => c.toLowerCase() === languageCode.toLowerCase()))
          .map(v => v.name)
          .filter(Boolean)
          .sort((a, b) => this._rankVoiceName(b) - this._rankVoiceName(a));
        if (discovered.length) {
          this.voiceCache.set(languageCode, { voices: discovered, expiresAt: Date.now() + VOICE_CACHE_TTL_MS });
        }
      } catch (err) {
        logger.debug(`Google TTS voice list lookup skipped for ${languageCode}: ${this._sanitizeError(err.message)}`);
      }
    }

    const combined = [
      ...(envOverride ? [envOverride] : []),
      ...discovered,
      ...(DEFAULT_VOICE_CANDIDATES[languageCode] || [])
    ];
    return [...new Set(combined)];
  }

  resolveLanguage(language, cleanedText) {
    const normalized = String(language || '').trim().toLowerCase().split('-')[0];
    if (normalized === 'mr' || normalized === 'hi') return normalized;
    if (normalized === 'en') {
      return /[\u0900-\u097F]/.test(cleanedText) ? detectDevanagariLanguage(cleanedText) : 'en';
    }
    if (/[\u0900-\u097F]/.test(cleanedText)) return detectDevanagariLanguage(cleanedText);
    return 'en';
  }

  _getCachedAudio(cacheKey) {
    const entry = this.audioCache.get(cacheKey);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.audioCacheBytes -= entry.audioBuffer.length;
      this.audioCache.delete(cacheKey);
      return null;
    }
    this.audioCache.delete(cacheKey);
    this.audioCache.set(cacheKey, entry);
    return entry;
  }

  _setCachedAudio(cacheKey, value) {
    if (!value?.audioBuffer?.length || value.audioBuffer.length > MAX_AUDIO_CACHE_BYTES) return;
    while (this.audioCache.size >= MAX_AUDIO_CACHE_ENTRIES || (this.audioCacheBytes + value.audioBuffer.length) > MAX_AUDIO_CACHE_BYTES) {
      const oldestKey = this.audioCache.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.audioCache.get(oldestKey);
      this.audioCacheBytes -= oldest?.audioBuffer?.length || 0;
      this.audioCache.delete(oldestKey);
    }
    this.audioCacheBytes += value.audioBuffer.length;
    this.audioCache.set(cacheKey, { ...value, expiresAt: Date.now() + AUDIO_CACHE_TTL_MS });
  }

  async _synthesizeChunk(chunkText, languageCode, voiceCandidates, speakingRate, headers) {
    let lastVoiceError = null;
    for (const voiceName of voiceCandidates) {
      try {
        const res = await axios.post(`${TTS_BASE_URL}/text:synthesize`, {
          input: { text: chunkText },
          voice: { languageCode, name: voiceName },
          audioConfig: {
            audioEncoding: 'MP3',
            speakingRate
          }
        }, {
          headers: { ...headers, 'Content-Type': 'application/json' },
          timeout: 20000
        });
        const audioBase64 = res.data?.audioContent;
        if (!audioBase64) throw new Error('Google Cloud TTS returned empty audio content.');
        return { buffer: Buffer.from(audioBase64, 'base64'), voiceName };
      } catch (err) {
        const status = err.response?.status;
        if (status === 400 || status === 404) {
          lastVoiceError = err;
          continue;
        }
        throw err;
      }
    }

    if (lastVoiceError) {
      const res = await axios.post(`${TTS_BASE_URL}/text:synthesize`, {
        input: { text: chunkText },
        voice: { languageCode },
        audioConfig: {
          audioEncoding: 'MP3',
          speakingRate
        }
      }, {
        headers: { ...headers, 'Content-Type': 'application/json' },
        timeout: 20000
      });
      const audioBase64 = res.data?.audioContent;
      if (!audioBase64) throw new Error('Google Cloud TTS returned empty audio content.');
      return { buffer: Buffer.from(audioBase64, 'base64'), voiceName: `${languageCode}-default` };
    }

    throw new Error('No supported Google Cloud TTS voice succeeded.');
  }

  async _collectStreamedGeminiAudio(streamData) {
    return new Promise((resolve, reject) => {
      let buffer = '';
      const audioParts = [];
      let detectedMime = '';

      const processLine = rawLine => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr || jsonStr === '[DONE]') return;
        try {
          const parsed = JSON.parse(jsonStr);
          const parts = parsed?.candidates?.[0]?.content?.parts || [];
          for (const p of parts) {
            if (p?.inlineData?.data) {
              if (!detectedMime && p.inlineData.mimeType) detectedMime = String(p.inlineData.mimeType).toLowerCase();
              audioParts.push(Buffer.from(p.inlineData.data, 'base64'));
            }
          }
        } catch (_) { /* ignore partial heartbeat */ }
      };

      streamData.on('data', chunk => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) processLine(line);
      });
      streamData.on('end', () => {
        if (buffer.trim()) processLine(buffer);
        resolve({ audioParts, detectedMime });
      });
      streamData.on('error', reject);
    });
  }

  _normalizeGeminiAudioBuffer(rawBytes, mime) {
    if (mime.includes('wav')) {
      return rawBytes;
    }
    const rateMatch = mime.match(/rate=(\d+)/);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    return pcmToWav(rawBytes, sampleRate);
  }

  async _synthesizeWithGeminiChunk(chunkText, languageCode, apiKey) {
    const models = (process.env.GEMINI_TTS_MODEL || '').trim()
      ? [process.env.GEMINI_TTS_MODEL.trim(), ...GEMINI_TTS_MODELS]
      : GEMINI_TTS_MODELS;
    const uniqueModels = [...new Set(models)];

    const langPromptPrefix = languageCode === 'mr-IN'
      ? 'Read the following text aloud naturally and clearly in Marathi (mr-IN), without adding any extra words:\n'
      : languageCode === 'hi-IN'
        ? 'Read the following text aloud naturally and clearly in Hindi (hi-IN), without adding any extra words:\n'
        : 'Read the following text aloud naturally and clearly in Indian English (en-IN), without adding any extra words:\n';

    const payload = {
      contents: [{ parts: [{ text: `${langPromptPrefix}${chunkText}` }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: 'Kore' }
          }
        }
      }
    };

    let lastErr = null;
    for (const model of uniqueModels) {
      const streamEndpoint = `${GEMINI_BASE_URL}/models/${model}:streamGenerateContent?alt=sse`;
      try {
        const res = await axios.post(streamEndpoint, payload, {
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          responseType: 'stream',
          httpsAgent: keepAliveAgent,
          timeout: 25000
        });

        if (res?.data && typeof res.data.on === 'function') {
          const { audioParts, detectedMime } = await this._collectStreamedGeminiAudio(res.data);
          if (!audioParts.length) throw new Error('Gemini TTS stream returned empty audio content.');
          if (detectedMime.includes('wav')) {
            return { buffer: concatWavBuffers(audioParts), voiceName: `${model}:Kore` };
          }
          return { buffer: this._normalizeGeminiAudioBuffer(Buffer.concat(audioParts), detectedMime), voiceName: `${model}:Kore` };
        }

        const parts = res.data?.candidates?.[0]?.content?.parts || [];
        const audioPart = parts.find(p => p?.inlineData?.data);
        if (!audioPart) throw new Error('Gemini TTS returned empty audio content.');
        const rawBytes = Buffer.from(audioPart.inlineData.data, 'base64');
        const mime = String(audioPart.inlineData.mimeType || '').toLowerCase();
        return { buffer: this._normalizeGeminiAudioBuffer(rawBytes, mime), voiceName: `${model}:Kore` };
      } catch (err) {
        const status = err.response?.status;
        if ([400, 404, 429, 503].includes(status)) {
          lastErr = err;
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('Gemini TTS synthesis failed.');
  }

  async synthesize({ text, language, rate = 1 }) {
    const credConfig = this._getCredentialConfig();
    if (!credConfig) {
      const err = new Error('Text-to-Speech credentials are not configured.');
      err.code = 'TTS_NOT_CONFIGURED';
      err.status = 503;
      throw err;
    }

    const cleanedText = cleanTextForSpeech(String(text || '').slice(0, MAX_SPEECH_CHARS));
    if (!cleanedText) {
      const err = new Error('Speakable text is required.');
      err.status = 400;
      throw err;
    }

    const resolvedLang = this.resolveLanguage(language, cleanedText);
    const languageCode = LANGUAGE_MAP[resolvedLang] || LANGUAGE_MAP.en;
    const numericRate = Number(rate);
    const speakingRate = Number.isFinite(numericRate) ? Math.min(2.0, Math.max(0.5, numericRate)) : 1.0;

    const providerTag = credConfig.type === 'gemini_tts' ? 'gemini-tts' : 'google-cloud-tts';
    const cacheRate = providerTag === 'gemini-tts' ? 1 : speakingRate;
    const cacheKey = crypto.createHash('sha256').update(`${providerTag}|${languageCode}|${cacheRate}|${cleanedText}`).digest('hex');
    const cached = this._getCachedAudio(cacheKey);
    if (cached) {
      return {
        audioBuffer: cached.audioBuffer,
        contentType: cached.contentType,
        languageCode: cached.languageCode,
        voiceName: cached.voiceName,
        provider: cached.provider,
        cleanedText,
        cached: true
      };
    }

    try {
      if (credConfig.type === 'gemini_tts') {
        const chunks = splitUtf8Chunks(cleanedText, 1800);
        const wavBuffers = [];
        let selectedVoiceName = 'gemini-tts:Kore';
        for (const chunk of chunks) {
          const result = await this._synthesizeWithGeminiChunk(chunk, languageCode, credConfig.apiKey);
          wavBuffers.push(result.buffer);
          selectedVoiceName = result.voiceName;
        }
        const audioBuffer = concatWavBuffers(wavBuffers);
        const payload = {
          audioBuffer,
          contentType: 'audio/wav',
          languageCode,
          voiceName: selectedVoiceName,
          provider: 'gemini-tts'
        };
        this._setCachedAudio(cacheKey, payload);
        return { ...payload, cleanedText, cached: false };
      }

      const headers = await this._getAuthHeaders(credConfig);
      const voiceCandidates = await this._getOrderedVoiceCandidates(languageCode, headers);
      const chunks = splitUtf8Chunks(cleanedText, 3800);

      const audioBuffers = [];
      let selectedVoiceName = voiceCandidates[0] || languageCode;

      for (const chunk of chunks) {
        const result = await this._synthesizeChunk(chunk, languageCode, voiceCandidates, speakingRate, headers);
        audioBuffers.push(result.buffer);
        selectedVoiceName = result.voiceName;
      }

      const audioBuffer = Buffer.concat(audioBuffers);
      const payload = {
        audioBuffer,
        contentType: 'audio/mpeg',
        languageCode,
        voiceName: selectedVoiceName,
        provider: 'google-cloud-tts'
      };
      this._setCachedAudio(cacheKey, payload);
      return { ...payload, cleanedText, cached: false };
    } catch (err) {
      const status = err.response?.status;
      const upstreamMessage = err.response?.data?.error?.message || err.message;
      const safeMsg = this._sanitizeError(upstreamMessage);
      logger.error(`TTS error provider=${providerTag} status=${status || 'unknown'}: ${safeMsg}`);
      const outErr = new Error(status === 401 || status === 403
        ? 'Text-to-Speech authentication failed.'
        : status === 429
          ? 'Text-to-Speech quota temporarily exceeded. Please try again shortly.'
          : 'Unable to generate speech audio right now.');
      outErr.status = status === 401 || status === 403 ? 502 : (status === 429 ? 429 : 502);
      throw outErr;
    }
  }
}

module.exports = new GoogleCloudTTSService();
module.exports.GoogleCloudTTSService = GoogleCloudTTSService;
module.exports.LANGUAGE_MAP = LANGUAGE_MAP;
module.exports.DEFAULT_VOICE_CANDIDATES = DEFAULT_VOICE_CANDIDATES;
module.exports.pcmToWav = pcmToWav;
