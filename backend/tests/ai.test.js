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

    it('should identify Krishi Sahayak and Mrunal Patil as creator and owner in system instructions', () => {
      expect(aiService.systemInstruction).toContain('Krishi Sahayak');
      expect(aiService.systemInstruction).toContain('Mrunal Patil');
      expect(aiService.systemInstruction).toContain('I was created and developed by Mrunal Patil for Krishi Sahayak.');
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

    it('should enforce zero-cost protection by keeping OpenAI fallback disabled by default', async () => {
      const oldGemini = process.env.GEMINI_API_KEY;
      const oldOpenAI = process.env.OPENAI_API_KEY;
      const oldEnabled = process.env.OPENAI_FALLBACK_ENABLED;

      process.env.GEMINI_API_KEY = 'fake-gemini-key';
      process.env.OPENAI_API_KEY = 'sk-proj-fake-key-for-test';
      delete process.env.OPENAI_FALLBACK_ENABLED;

      expect(aiService.isOpenAIFallbackEnabled()).toBe(false);

      const postSpy = jest.spyOn(axios, 'post').mockRejectedValue({
        response: { status: 429, data: { error: { message: 'Gemini quota exceeded' } } }
      });
      const openAISpy = jest.spyOn(aiService, '_chatOpenAI');

      try {
        await expect(aiService.chat([{ role: 'user', content: 'Hello' }], { language: 'en' })).rejects.toThrow();
        expect(openAISpy).not.toHaveBeenCalled();
      } finally {
        postSpy.mockRestore();
        openAISpy.mockRestore();
        if (oldGemini === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = oldGemini;
        if (oldOpenAI === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = oldOpenAI;
        if (oldEnabled === undefined) delete process.env.OPENAI_FALLBACK_ENABLED;
        else process.env.OPENAI_FALLBACK_ENABLED = oldEnabled;
      }
    });

    it('should automatically fall back to OpenAI when Gemini fails and fallback is enabled, preserving language & context', async () => {
      const oldGemini = process.env.GEMINI_API_KEY;
      const oldOpenAI = process.env.OPENAI_API_KEY;
      const oldEnabled = process.env.OPENAI_FALLBACK_ENABLED;

      process.env.GEMINI_API_KEY = 'fake-gemini-key';
      process.env.OPENAI_API_KEY = 'sk-proj-fake-key-for-test';
      process.env.OPENAI_FALLBACK_ENABLED = 'true';
      aiService._openAICooldownUntil = 0;

      const postSpy = jest.spyOn(axios, 'post').mockRejectedValue({
        response: { status: 503, data: { error: { message: 'Gemini overloaded' } } }
      });

      const createMock = jest.fn().mockResolvedValue({
        choices: [{ message: { content: 'कापसासाठी संतुलित खत वापरा.' } }]
      });
      const clientSpy = jest.spyOn(aiService, '_getOpenAIClient').mockReturnValue({
        chat: { completions: { create: createMock } }
      });

      try {
        const reply = await aiService.chat(
          [{ role: 'user', content: 'कापसासाठी खत कोणते?' }],
          { language: 'mr' }
        );
        expect(reply).toBe('कापसासाठी संतुलित खत वापरा.');
        expect(createMock).toHaveBeenCalledTimes(1);
        const callArgs = createMock.mock.calls[0][0];
        expect(callArgs.messages[0].content).toContain('Marathi');
        expect(callArgs.messages[1].content).toBe('कापसासाठी खत कोणते?');
      } finally {
        postSpy.mockRestore();
        clientSpy.mockRestore();
        aiService._openAICooldownUntil = 0;
        if (oldGemini === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = oldGemini;
        if (oldOpenAI === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = oldOpenAI;
        if (oldEnabled === undefined) delete process.env.OPENAI_FALLBACK_ENABLED;
        else process.env.OPENAI_FALLBACK_ENABLED = oldEnabled;
      }
    });

    it('should deduplicate identical concurrent chat calls and sanitize OpenAI secrets', async () => {
      const oldGemini = process.env.GEMINI_API_KEY;
      const oldOpenAI = process.env.OPENAI_API_KEY;
      process.env.GEMINI_API_KEY = 'fake-gemini-key';
      process.env.OPENAI_API_KEY = 'sk-proj-secret-value-12345';

      let resolvePost;
      const postSpy = jest.spyOn(axios, 'post').mockImplementation(() => new Promise(resolve => {
        resolvePost = resolve;
      }));

      try {
        const p1 = aiService.chat([{ role: 'user', content: 'Duplicate test?' }], { language: 'en' });
        const p2 = aiService.chat([{ role: 'user', content: 'Duplicate test?' }], { language: 'en' });
        resolvePost({ data: { candidates: [{ content: { parts: [{ text: 'Single upstream call' }] } }] } });

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toBe('Single upstream call');
        expect(r2).toBe('Single upstream call');
        expect(postSpy).toHaveBeenCalledTimes(1);
        expect(aiService._sanitize('Error with sk-proj-secret-value-12345')).toBe('Error with [REDACTED_SECRET]');
      } finally {
        postSpy.mockRestore();
        if (oldGemini === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = oldGemini;
        if (oldOpenAI === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = oldOpenAI;
      }
    });
  });
});
