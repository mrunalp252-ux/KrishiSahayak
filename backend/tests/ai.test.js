const request = require('supertest');
const axios = require('axios');
const app = require('./setup');
const aiService = require('../services/aiService');
const User = require('../models/User');

describe('AI Assistant Configuration & Endpoints', () => {
  let farmerToken;

  beforeAll(async () => {
    // Create a test user for AI chat
    await User.deleteMany({ email: 'aitest@test.com' });
    const userRes = await request(app).post('/api/auth/register').send({
      name: 'AI Farmer',
      email: 'aitest@test.com',
      password: 'Password@123',
      phone: '9876543210',
      role: 'farmer'
    });
    farmerToken = userRes.body.token;
  });

  describe('AI Provider Abstraction', () => {
    it('should detect Gemini as default provider', () => {
      expect(aiService.getProvider()).toBe('gemini');
    });

    it('should detect default Gemini model', () => {
      expect(aiService.getModel()).toBe(process.env.GEMINI_CHAT_MODEL || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite');
    });

    it('should use the configured Gemini vision model independently from the chat provider', () => {
      const oldProvider = process.env.AI_PROVIDER;
      process.env.AI_PROVIDER = 'openai';
      process.env.GEMINI_API_KEY = 'vision-placeholder';
      expect(aiService.getVisionModel()).toBe(process.env.GEMINI_VISION_MODEL || process.env.GEMINI_MODEL || 'gemini-3.5-flash');
      expect(aiService.isVisionConfigured()).toBe(true);
      if (oldProvider === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = oldProvider;
      delete process.env.GEMINI_API_KEY;
    });

    it('should request Kindwise plant identification and map its treatment guidance', async () => {
      const previousProvider = process.env.PLANT_HEALTH_PROVIDER;
      const previousKey = process.env.KINDWISE_API_KEY;
      process.env.PLANT_HEALTH_PROVIDER = 'kindwise';
      process.env.KINDWISE_API_KEY = 'kindwise-test-key';
      const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { result: {
        is_plant: { binary: true, probability: 0.99 },
        classification: { suggestions: [{ name: 'Solanum lycopersicum', probability: 0.96 }] },
        disease: { is_healthy: { binary: false }, suggestions: [{
          name: 'Powdery mildew', probability: 0.91,
          details: { treatment: { biological: ['Remove affected leaves.'], chemical: ['Follow the approved product label.'], prevention: ['Improve airflow.'] } }
        }] }
      } } });

      try {
        const result = await aiService.analyzeImage(Buffer.from('sample'), 'image/jpeg');
        expect(post.mock.calls[0][0]).toContain('health=all');
        expect(post.mock.calls[0][1].health).toBe('all');
        expect(result.plantIdentified).toBe('Solanum lycopersicum');
        expect(result.possibleProblem).toBe('Powdery mildew');
        expect(result.treatmentGuidance).toContain('Remove affected leaves.');
        expect(result.treatmentGuidance).toContain('Follow the approved product label.');
        expect(result.prevention).toEqual(['Improve airflow.']);
      } finally {
        post.mockRestore();
        if (previousProvider === undefined) delete process.env.PLANT_HEALTH_PROVIDER;
        else process.env.PLANT_HEALTH_PROVIDER = previousProvider;
        if (previousKey === undefined) delete process.env.KINDWISE_API_KEY;
        else process.env.KINDWISE_API_KEY = previousKey;
      }
    });

    it('should construct correct Gemini API endpoint', () => {
      const endpoint = aiService.getApiEndpoint();
      expect(endpoint).toContain('generativelanguage.googleapis.com');
      expect(endpoint).toContain('generateContent');
    });

    it('should report unconfigured when AI_API_KEY is not set', () => {
      delete process.env.AI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      expect(aiService.isConfigured()).toBe(false);
    });

    it('should format language instructions for English, Hindi, and Marathi', () => {
      expect(aiService._getLanguageInstruction('en')).toBe('');
      expect(aiService._getLanguageInstruction('hi')).toContain('Hindi');
      expect(aiService._getLanguageInstruction('mr')).toContain('Marathi');
    });

    it('should sanitize and redact API key from error strings', () => {
      const fakeKey = 'TestApiKeySecret999888';
      process.env.AI_API_KEY = fakeKey;
      const sanitized = aiService._sanitize(`Error occurred with key ${fakeKey}`);
      expect(sanitized).not.toContain(fakeKey);
      expect(sanitized).toContain('[REDACTED_SECRET]');
      delete process.env.AI_API_KEY;
    });
  });

  describe('AI API Routes & Security', () => {
    it('should require authentication for AI chat (401 without token)', async () => {
      const res = await request(app)
        .post('/api/ai/chat')
        .send({ message: 'What crop should I grow?' });
      expect(res.statusCode).toBe(401);
    });

    it('should require a non-empty message (400 for empty message)', async () => {
      const res = await request(app)
        .post('/api/ai/chat')
        .set('Authorization', `Bearer ${farmerToken}`)
        .send({ message: '   ' });
      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('should return 503 when AI service is not configured', async () => {
      delete process.env.AI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      const res = await request(app)
        .post('/api/ai/chat')
        .set('Authorization', `Bearer ${farmerToken}`)
        .send({ message: 'How do I control cotton bollworm?' });
      expect(res.statusCode).toBe(503);
      expect(res.body.message).toContain('AI service is not configured. Please set AI_API_KEY in environment variables.');
    });

    it('should handle Hindi language chat queries', async () => {
      const res = await request(app)
        .post('/api/ai/chat')
        .set('Authorization', `Bearer ${farmerToken}`)
        .send({ message: 'कपास के लिए सबसे अच्छी खाद कौन सी है?', language: 'hi' });
      expect(res.statusCode).toBe(503);
      expect(res.body.message).toContain('AI service is not configured');
    });

    it('should handle Marathi language chat queries', async () => {
      const res = await request(app)
        .post('/api/ai/chat')
        .set('Authorization', `Bearer ${farmerToken}`)
        .send({ message: 'कापूस पिकासाठी योग्य खत कोणते?', language: 'mr' });
      expect(res.statusCode).toBe(503);
      expect(res.body.message).toContain('AI service is not configured');
    });

    it('should require image file for crop analysis (400 for missing file)', async () => {
      const res = await request(app)
        .post('/api/ai/analyze-crop')
        .set('Authorization', `Bearer ${farmerToken}`);
      expect(res.statusCode).toBe(400);
    });

    it('should answer supported FAQ questions without an AI key', async () => {
      delete process.env.AI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      const res = await request(app)
        .post('/api/ai/chat')
        .set('Authorization', `Bearer ${farmerToken}`)
        .send({ message: 'How do I take a good plant photo?' });
      expect(res.statusCode).toBe(200);
      expect(res.body.source).toBe('faq');
      expect(res.body.reply).toContain('natural daylight');
    });

    it('should never leak secret credentials or internal keys in response payload', async () => {
      const res = await request(app)
        .post('/api/ai/chat')
        .set('Authorization', `Bearer ${farmerToken}`)
        .send({ message: 'Security probe test' });
      const rawBody = JSON.stringify(res.body);
      expect(rawBody).not.toContain('AIza');
      expect(rawBody).not.toContain('sk-');
      expect(rawBody).not.toContain('Bearer');
    });

    it('should stream SSE chunks for /api/ai/chat/stream', async () => {
      const { PassThrough } = require('stream');
      const oldKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = 'fake-stream-key';

      const postSpy = jest.spyOn(axios, 'post').mockImplementation(async () => {
        const stream = new PassThrough();
        stream.write('data: {"candidates":[{"content":{"parts":[{"text":"कापसासाठी "}]}}]}\n\n');
        stream.write('data: {"candidates":[{"content":{"parts":[{"text":"युरिया वापरा."}]}}]}\n\n');
        stream.end();
        return { data: stream };
      });

      try {
        const res = await request(app)
          .post('/api/ai/chat/stream')
          .set('Authorization', `Bearer ${farmerToken}`)
          .send({ message: 'कापसासाठी कोणते खत चांगले?', language: 'mr' });

        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toContain('text/event-stream');
        expect(res.text).toContain('event: chunk');
        expect(res.text).toContain('कापसासाठी ');
        expect(res.text).toContain('युरिया वापरा.');
        expect(res.text).toContain('event: done');
      } finally {
        postSpy.mockRestore();
        if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = oldKey;
      }
    });
  });
});
