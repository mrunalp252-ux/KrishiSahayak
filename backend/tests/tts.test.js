const crypto = require('crypto');
const request = require('supertest');
const axios = require('axios');
const app = require('./setup');
const User = require('../models/User');
const ttsService = require('../services/ttsService');
const { GoogleCloudTTSService } = ttsService;
const { cleanTextForSpeech, splitUtf8Chunks } = require('../utils/speechTextCleaner');

describe('Google Cloud Text-to-Speech API & Service', () => {
  let farmerToken;
  const envBackup = {};
  const ENV_KEYS = [
    'GOOGLE_TTS_CREDENTIALS_JSON',
    'GOOGLE_APPLICATION_CREDENTIALS_JSON',
    'GOOGLE_TTS_CREDENTIALS_FILE',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_TTS_API_KEY',
    'GOOGLE_TTS_API_KEY',
    'GEMINI_API_KEY',
    'AI_API_KEY'
  ];

  beforeAll(async () => {
    await User.deleteMany({ email: 'ttstest@test.com' });
    const userRes = await request(app).post('/api/auth/register').send({
      name: 'TTS Farmer',
      email: 'ttstest@test.com',
      password: 'Password@123',
      phone: '9876543211',
      role: 'farmer'
    });
    farmerToken = userRes.body.token;
  });

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      envBackup[k] = process.env[k];
      delete process.env[k];
    }
    ttsService.tokenCache = null;
    ttsService.voiceCache.clear();
    ttsService.audioCache.clear();
    ttsService.audioCacheBytes = 0;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (envBackup[k] === undefined) delete process.env[k];
      else process.env[k] = envBackup[k];
    }
  });

  it('requires authentication for /api/ai/tts and /api/ai/tts/status', async () => {
    const res1 = await request(app).post('/api/ai/tts').send({ text: 'नमस्कार', language: 'mr' });
    expect(res1.statusCode).toBe(401);

    const res2 = await request(app).get('/api/ai/tts/status');
    expect(res2.statusCode).toBe(401);
  });

  it('reports unconfigured status and returns 503 when credentials are missing', async () => {
    const statusRes = await request(app)
      .get('/api/ai/tts/status')
      .set('Authorization', `Bearer ${farmerToken}`);
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.body.configured).toBe(false);

    const ttsRes = await request(app)
      .post('/api/ai/tts')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ text: 'कापसाची काळजी कशी घ्यावी?', language: 'mr' });
    expect(ttsRes.statusCode).toBe(503);
    expect(ttsRes.body.code).toBe('TTS_NOT_CONFIGURED');
  });

  it('validates text and language inputs', async () => {
    const emptyRes = await request(app)
      .post('/api/ai/tts')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ text: '   ', language: 'mr' });
    expect(emptyRes.statusCode).toBe(400);

    const badLangRes = await request(app)
      .post('/api/ai/tts')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ text: 'Hello', language: 'fr' });
    expect(badLangRes.statusCode).toBe(400);
  });

  it('synthesizes Marathi, Hindi, and Indian English with Chirp 3 HD priority and Markdown cleaning', async () => {
    process.env.GOOGLE_CLOUD_TTS_API_KEY = 'fake-google-tts-api-key';

    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x01, 0xFF, 0xFB, 0x90, 0x64]);
    const fakeMp3Base64 = fakeMp3.toString('base64');

    const getSpy = jest.spyOn(axios, 'get').mockImplementation(async (url, config) => {
      const lang = config?.params?.languageCode;
      return {
        data: {
          voices: [
            { name: `${lang}-Standard-A`, languageCodes: [lang] },
            { name: `${lang}-Wavenet-A`, languageCodes: [lang] },
            { name: `${lang}-Chirp3-HD-Achernar`, languageCodes: [lang] }
          ]
        }
      };
    });

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      data: { audioContent: fakeMp3Base64 }
    });

    const marathiMarkdown = [
      '## 🌱 कापसावरील पिवळी पाने',
      '1. **नत्र कमतरता**: [युरिया खत](https://krishi.gov.in/urea) **25 किलो** प्रति एकर द्या.',
      '2. `NPK 19:19:19` 1.5 ग्रॅम प्रति लिटर फवारणी करा.'
    ].join('\n');

    const mrRes = await request(app)
      .post('/api/ai/tts')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ text: marathiMarkdown, language: 'mr', rate: 1 });

    expect(mrRes.statusCode).toBe(200);
    expect(mrRes.headers['content-type']).toContain('audio/mpeg');
    expect(mrRes.headers['x-tts-language']).toBe('mr-IN');
    expect(mrRes.headers['x-tts-voice']).toBe('mr-IN-Chirp3-HD-Achernar');
    expect(Buffer.compare(mrRes.body, fakeMp3)).toBe(0);

    const mrCallBody = postSpy.mock.calls[0][1];
    expect(mrCallBody.voice.languageCode).toBe('mr-IN');
    expect(mrCallBody.voice.name).toBe('mr-IN-Chirp3-HD-Achernar');
    expect(mrCallBody.input.text).not.toContain('#');
    expect(mrCallBody.input.text).not.toContain('*');
    expect(mrCallBody.input.text).not.toContain('1. ');
    expect(mrCallBody.input.text).not.toContain('2. ');
    expect(mrCallBody.input.text).not.toContain('https://');
    expect(mrCallBody.input.text).toContain('युरिया खत 25 किलो');
    expect(mrCallBody.input.text).toContain('NPK 19:19:19 1.5 ग्रॅम');
    expect(postSpy.mock.calls[0][2].headers['x-goog-api-key']).toBe('fake-google-tts-api-key');

    const hiRes = await request(app)
      .post('/api/ai/tts')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ text: '१. **गेहूँ की सिंचाई** समय पर करें।', language: 'hi', rate: 1.2 });
    expect(hiRes.statusCode).toBe(200);
    expect(hiRes.headers['x-tts-language']).toBe('hi-IN');
    expect(hiRes.headers['x-tts-voice']).toBe('hi-IN-Chirp3-HD-Achernar');
    expect(postSpy.mock.calls[1][1].audioConfig.speakingRate).toBe(1.2);

    const enRes = await request(app)
      .post('/api/ai/tts')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ text: '### Soil Test\n- Apply **20 kg** potash.', language: 'en', rate: 1 });
    expect(enRes.statusCode).toBe(200);
    expect(enRes.headers['x-tts-language']).toBe('en-IN');
    expect(enRes.headers['x-tts-voice']).toBe('en-IN-Chirp3-HD-Achernar');
    expect(getSpy).toHaveBeenCalledTimes(3);
  });

  it('falls back to WaveNet when Chirp 3 HD voice is unsupported', async () => {
    process.env.GOOGLE_CLOUD_TTS_API_KEY = 'fake-key';
    const fakeMp3Base64 = Buffer.from('mp3-wavenet').toString('base64');

    jest.spyOn(axios, 'get').mockRejectedValue(new Error('list skipped'));
    const postSpy = jest.spyOn(axios, 'post').mockImplementation(async (url, body) => {
      if (body.voice.name.includes('Chirp3-HD')) {
        const err = new Error('Voice not found');
        err.response = { status: 400, data: { error: { message: 'Voice not available' } } };
        throw err;
      }
      return { data: { audioContent: fakeMp3Base64 } };
    });

    const result = await ttsService.synthesize({ text: 'शेतात पाणी द्या.', language: 'mr', rate: 1 });
    expect(result.voiceName).toBe('mr-IN-Wavenet-A');
    expect(result.audioBuffer.toString()).toBe('mp3-wavenet');
    expect(postSpy).toHaveBeenCalled();
  });

  it('supports Service Account JSON credentials with OAuth2 JWT assertion', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    process.env.GOOGLE_TTS_CREDENTIALS_JSON = JSON.stringify({
      client_email: 'tts-bot@example.iam.gserviceaccount.com',
      private_key: privateKey
    });

    const service = new GoogleCloudTTSService();
    expect(service.isConfigured()).toBe(true);
    expect(service.getAuthMode()).toBe('service_account');

    jest.spyOn(axios, 'get').mockResolvedValue({ data: { voices: [{ name: 'mr-IN-Wavenet-A', languageCodes: ['mr-IN'] }] } });
    const postSpy = jest.spyOn(axios, 'post').mockImplementation(async (url) => {
      if (url.includes('oauth2.googleapis.com')) {
        return { data: { access_token: 'oauth-token-123', expires_in: 3600 } };
      }
      return { data: { audioContent: Buffer.from('sa-audio').toString('base64') } };
    });

    const res = await service.synthesize({ text: 'पाऊस पडणार आहे.', language: 'mr' });
    expect(res.audioBuffer.toString()).toBe('sa-audio');
    const synthCall = postSpy.mock.calls.find(c => c[0].includes('text:synthesize'));
    expect(synthCall[2].headers.Authorization).toBe('Bearer oauth-token-123');
  });

  it('splits long Devanagari paragraphs into UTF-8 byte-safe chunks under 3800 bytes', () => {
    const sentence = 'कापसाच्या पिकावर फवारणी करण्यापूर्वी जमिनीतील ओलावा तपासा आणि योग्य प्रमाण वापरा. ';
    const longMarathi = sentence.repeat(50);
    const cleaned = cleanTextForSpeech(longMarathi);
    const chunks = splitUtf8Chunks(cleaned, 3800);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(3800);
    }
  });

  it('uses configured GEMINI_API_KEY for Marathi, Hindi, and Indian English TTS and wraps PCM into WAV', async () => {
    process.env.GEMINI_API_KEY = 'fake-gemini-key';
    const rawPcm = Buffer.alloc(64, 0x2A);

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      data: {
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: rawPcm.toString('base64') } }]
          }
        }]
      }
    });

    const mrRes = await request(app)
      .post('/api/ai/tts')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ text: '## कापूस सल्ला\n1. **पाणी द्या**.', language: 'mr', rate: 1.2 });

    expect(mrRes.statusCode).toBe(200);
    expect(mrRes.headers['content-type']).toContain('audio/wav');
    expect(mrRes.headers['x-tts-language']).toBe('mr-IN');
    expect(mrRes.headers['x-tts-provider']).toBe('gemini-tts');
    expect(mrRes.body.slice(0, 4).toString()).toBe('RIFF');
    expect(mrRes.body.slice(8, 12).toString()).toBe('WAVE');
    expect(mrRes.body.length).toBe(44 + rawPcm.length);
    expect(postSpy.mock.calls[0][2].headers['x-goog-api-key']).toBe('fake-gemini-key');
  });
});
