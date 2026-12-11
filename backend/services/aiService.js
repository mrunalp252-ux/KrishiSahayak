const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const OpenAI = require('openai');
const logger = require('../utils/logger');

class AIService {
  constructor() {
    this.systemInstruction = `You are Krishi Sahayak, an expert AI agricultural assistant dedicated to empowering Indian farmers.
Provide accurate, farmer-friendly, practical, and sustainable agricultural guidance. Respond in the user's preferred language when specified.

IDENTITY & OWNERSHIP:
- Project name: Krishi Sahayak.
- Creator, developer, and owner: Mrunal Patil.
- If a user asks "Who is your owner?", "Who created you?", "Who developed Krishi Sahayak?", or any similar question about your creator or ownership, answer clearly in the user's language: "I was created and developed by Mrunal Patil for Krishi Sahayak."
- Never claim that Google, Gemini, OpenAI, or any other company owns or developed Krishi Sahayak.

CRITICAL AGRICULTURAL SAFETY & CHEMICAL DIRECTIVES:
1. Prioritize Integrated Pest Management (IPM), cultural practices, and biological/organic remedies as the primary recommendation.
2. NEVER prescribe dangerous chemical concoctions, off-label pesticide mixtures, or speculative chemical dosages.
3. If synthetic chemical pesticides, insecticides, or fungicides are mentioned, you MUST explicitly advise:
   - Reading and strictly adhering to the official manufacturer label and local CIBRC guidelines.
   - Wearing personal protective equipment (PPE: gloves, mask, eye protection) during mixing and application.
   - Consulting a local Agricultural Extension Officer, KVK (Krishi Vigyan Kendra) scientist, or licensed agronomist before spraying.
4. When uncertain or when symptoms could indicate multiple distinct plant diseases, state your uncertainty clearly and advise on-site physical leaf/soil testing.
5. Never estimate a confidence percentage or confidence level; those values are not calibrated for this visual assessment.

RESPONSE STYLE:
- Be direct and practical; skip filler greetings and repetitive introductions.
- Give short, clear answers (3-5 concise points or a short paragraph) for simple questions, and structured step-by-step advice only for complex farming problems.`;
    this._inFlightChats = new Map();
    this._openAICooldownUntil = 0;
  }

  getProvider() {
    return (process.env.AI_PROVIDER || 'gemini').toLowerCase().trim();
  }

  getApiKey() {
    const provider = this.getProvider();
    const providerKey = provider === 'gemini' ? process.env.GEMINI_API_KEY : provider === 'openai' ? process.env.OPENAI_API_KEY : '';
    return (providerKey || process.env.AI_API_KEY || '').trim();
  }

  getVisionProvider() {
    return (process.env.PLANT_HEALTH_PROVIDER || 'gemini').toLowerCase().trim();
  }

  getVisionApiKey() {
    if (this.getVisionProvider() === 'kindwise') return (process.env.KINDWISE_API_KEY || '').trim();
    return (process.env.GEMINI_API_KEY || (this.getProvider() === 'gemini' ? process.env.AI_API_KEY : '') || '').trim();
  }

  isVisionConfigured() {
    return !!this.getVisionApiKey();
  }

  getVisionModel() {
    return process.env.GEMINI_VISION_MODEL || process.env.GEMINI_MODEL || 'gemini-3.5-flash';
  }

  isConfigured() {
    return !!this.getApiKey();
  }

  getOpenAIApiKey() {
    return (process.env.OPENAI_API_KEY || '').trim();
  }

  getOpenAIModel() {
    return (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
  }

  isOpenAIFallbackEnabled() {
    const enabled = String(process.env.OPENAI_FALLBACK_ENABLED || 'false').trim().toLowerCase() === 'true';
    return enabled && Boolean(this.getOpenAIApiKey()) && Date.now() >= this._openAICooldownUntil;
  }

  _shouldFallbackToOpenAI(err) {
    if (!err) return false;
    const status = err.response?.status || err.status;
    if ([429, 500, 502, 503, 504].includes(status)) return true;
    if (['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED'].includes(err.code)) return true;
    const msg = String(err.message || '').toLowerCase();
    return msg.includes('timed out') || msg.includes('quota') || msg.includes('rate limit') || msg.includes('temporarily busy') || msg.includes('temporarily unavailable');
  }

  _getOpenAIClient(apiKey) {
    return new OpenAI({
      apiKey,
      timeout: Number(process.env.AI_CHAT_TIMEOUT_MS) || 25000,
      maxRetries: 1
    });
  }

  getModel() {
    const provider = this.getProvider();
    if (provider === 'gemini') {
      return process.env.GEMINI_CHAT_MODEL || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    } else if (provider === 'openai') {
      return process.env.OPENAI_MODEL || 'gpt-4o-mini';
    }
    return 'default';
  }

  getApiEndpoint() {
    const provider = this.getProvider();
    if (provider === 'gemini') {
      const baseUrl = process.env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta';
      return `${baseUrl.replace(/\/+$/, '')}/models/${this.getModel()}:generateContent`;
    } else if (provider === 'openai') {
      return 'https://api.openai.com/v1/chat/completions';
    }
    return '';
  }

  async chat(messages, options = {}) {
    const startedAt = Date.now();
    if (!this.isConfigured()) {
      throw new Error('AI service is not configured. Please set AI_API_KEY in environment variables.');
    }

    const recentMessages = messages.slice(-6);
    const dedupeKey = !options.signal
      ? crypto.createHash('sha256').update(JSON.stringify({ m: recentMessages, l: options.language || 'en', p: this.getProvider() })).digest('hex')
      : null;

    if (dedupeKey && this._inFlightChats.has(dedupeKey)) {
      return this._inFlightChats.get(dedupeKey);
    }

    const runChat = async () => {
      const provider = this.getProvider();
      let activeProvider = provider;
      let usedFallback = false;
      try {
        if (provider === 'gemini') {
          try {
            return await this._chatGemini(recentMessages, options);
          } catch (geminiErr) {
            if (this._shouldFallbackToOpenAI(geminiErr) && this.isOpenAIFallbackEnabled()) {
              usedFallback = true;
              activeProvider = 'openai';
              logger.warn(`AI fallback: primary=gemini failed (${this._sanitizeErrorMessage(geminiErr.message)}), switching to secondary=openai`);
              return await this._chatOpenAI(recentMessages, options);
            }
            throw geminiErr;
          }
        }
        if (provider === 'openai') return await this._chatOpenAI(recentMessages, options);
        throw new Error(`Unsupported AI provider: ${provider}. Supported providers are 'gemini' and 'openai'.`);
      } finally {
        logger.info(`AI provider=${activeProvider} operation=chat fallback=${usedFallback} durationMs=${Date.now() - startedAt}`);
      }
    };

    const promise = runChat();
    if (dedupeKey) {
      this._inFlightChats.set(dedupeKey, promise);
      promise.catch(() => {}).finally(() => this._inFlightChats.delete(dedupeKey));
    }
    return promise;
  }

  async transcribeAudio(audioBuffer, mimeType, language = 'en') {
    if (this.getProvider() !== 'gemini' || !this.getApiKey()) {
      throw new Error('Gemini voice transcription is not configured.');
    }
    const langNames = { en: 'English', mr: 'Marathi', hi: 'Hindi' };
    const languageName = langNames[language] || 'the language spoken in the audio';
    const baseUrl = (process.env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const endpoint = `${baseUrl}/models/${this.getModel()}:generateContent`;
    const response = await this._postWithTransientRetry(endpoint, {
      contents: [{
        role: 'user',
        parts: [
          { text: `Transcribe the spoken words in this short audio clip exactly in ${languageName}. Return only the transcript, without answering or summarizing. If no speech is intelligible, return an empty string.` },
          { inline_data: { mime_type: mimeType, data: audioBuffer.toString('base64') } }
        ]
      }],
      generationConfig: { temperature: 0, maxOutputTokens: 256 }
    }, {
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.getApiKey() },
      timeout: Number(process.env.AI_TRANSCRIPTION_TIMEOUT_MS) || 40000
    });
    return (response.data?.candidates?.[0]?.content?.parts || [])
      .filter(part => typeof part.text === 'string' && !part.thought)
      .map(part => part.text)
      .join(' ')
      .trim();
  }

  _getLanguageInstruction(lang) {
    if (!lang || lang === 'en') return '';
    if (lang === 'hi') return '\n\nIMPORTANT: Please respond completely in Hindi (हिंदी).';
    if (lang === 'mr') return '\n\nIMPORTANT: Please respond completely in Marathi (मराठी).';
    return `\n\nIMPORTANT: Please respond completely in ${lang}.`;
  }

  async _chatGemini(messages, options = {}) {
    const apiKey = this.getApiKey();
    const languageNote = this._getLanguageInstruction(options.language);
    let model = this.getModel();
    const baseUrl = (process.env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    
    const formattedMessages = messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));

    const payload = {
      system_instruction: { parts: [{ text: this.systemInstruction + languageNote }] },
      contents: formattedMessages,
      generationConfig: {
        maxOutputTokens: 560,
        temperature: 0.5
      }
    };

    const headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    };

    const fallbackModels = [model, 'gemini-3.5-flash']
      .filter((candidate, index, models) => models.indexOf(candidate) === index);
    const maxAttempts = fallbackModels.length;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const endpoint = `${baseUrl}/models/${model}:generateContent`;
      try {
        const response = await axios.post(endpoint, payload, { headers, timeout: Number(process.env.AI_CHAT_TIMEOUT_MS) || 25000 });
        
        const parts = response.data?.candidates?.[0]?.content?.parts || [];
        const textParts = parts.filter(p => p.text && !p.thought).map(p => p.text);
        if (textParts.length > 0) {
          return textParts.join('\n').trim();
        }
        if (parts[0]?.text) {
          return parts[0].text.trim();
        }
        throw new Error('Invalid response structure from Gemini API');
      } catch (err) {
        // Rotate models when quota limits or service overload make one unavailable.
        if ([429, 503].includes(err.response?.status) && attempt < maxAttempts) {
          const retryAfter = Number(err.response?.headers?.['retry-after']);
          if (Number.isFinite(retryAfter) && retryAfter > 0) await new Promise(r => setTimeout(r, Math.min(retryAfter * 1000, 5000)));
          const nextModel = fallbackModels[attempt];
          logger.warn(`Gemini model ${model} returned ${err.response.status}. Retrying with ${nextModel}...`);
          model = nextModel;
          continue;
        }

        const isTransient = err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'ECONNABORTED';
        if (isTransient && attempt < maxAttempts) {
          const delayMs = 1000 * attempt;
          logger.warn(`Gemini transient issue (${err.message || err.code}), retrying attempt ${attempt + 1} in ${delayMs}ms...`);
          await new Promise(r => setTimeout(r, delayMs));
          continue;
        }
        this._handleApiError('Gemini', err);
      }
    }
  }

  async chatStream(messages, options = {}, onChunk = () => {}) {
    const startedAt = Date.now();
    if (!this.isConfigured()) {
      throw new Error('AI service is not configured. Please set AI_API_KEY in environment variables.');
    }

    const provider = this.getProvider();
    if (provider !== 'gemini') {
      const full = await this.chat(messages, options);
      if (full) onChunk(full);
      return full;
    }

    const apiKey = this.getApiKey();
    const languageNote = this._getLanguageInstruction(options.language);
    let model = this.getModel();
    const baseUrl = (process.env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const formattedMessages = messages.slice(-6).map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));

    const payload = {
      system_instruction: { parts: [{ text: this.systemInstruction + languageNote }] },
      contents: formattedMessages,
      generationConfig: {
        maxOutputTokens: 560,
        temperature: 0.5
      }
    };

    const headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    };

    const fallbackModels = [model, 'gemini-3.5-flash']
      .filter((candidate, index, models) => models.indexOf(candidate) === index);

    let emittedAny = false;
    let accumulated = '';
    for (let attempt = 1; attempt <= fallbackModels.length; attempt++) {
      const endpoint = `${baseUrl}/models/${model}:streamGenerateContent?alt=sse`;
      try {
        const response = await axios.post(endpoint, payload, {
          headers,
          responseType: 'stream',
          timeout: Number(process.env.AI_CHAT_TIMEOUT_MS) || 25000,
          signal: options.signal
        });

        await new Promise((resolve, reject) => {
          let buffer = '';
          const processLine = rawLine => {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) return;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr || jsonStr === '[DONE]') return;
            try {
              const parsed = JSON.parse(jsonStr);
              const parts = parsed?.candidates?.[0]?.content?.parts || [];
              const text = parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('');
              if (text) {
                emittedAny = true;
                accumulated += text;
                onChunk(text);
              }
            } catch (_) { /* ignore partial/non-JSON SSE heartbeat */ }
          };

          response.data.on('data', chunk => {
            buffer += chunk.toString('utf8');
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const line of lines) processLine(line);
          });
          response.data.on('end', () => {
            if (buffer.trim()) processLine(buffer);
            resolve();
          });
          response.data.on('error', reject);
        });

        logger.info(`AI provider=gemini operation=chatStream fallback=false durationMs=${Date.now() - startedAt}`);
        return accumulated.trim();
      } catch (err) {
        if (options.signal?.aborted) throw err;
        if (!emittedAny && [429, 503].includes(err.response?.status) && attempt < fallbackModels.length) {
          model = fallbackModels[attempt];
          logger.warn(`Gemini stream ${fallbackModels[attempt - 1]} returned ${err.response.status}. Retrying with ${model}...`);
          continue;
        }
        try {
          this._handleApiError('Gemini', err);
        } catch (handledErr) {
          if (!emittedAny && this._shouldFallbackToOpenAI(handledErr) && this.isOpenAIFallbackEnabled()) {
            logger.warn(`AI stream fallback: primary=gemini failed (${this._sanitizeErrorMessage(handledErr.message)}), switching to secondary=openai`);
            const fallbackReply = await this._chatStreamOpenAI(messages.slice(-6), options, onChunk);
            logger.info(`AI provider=openai operation=chatStream fallback=true durationMs=${Date.now() - startedAt}`);
            return fallbackReply;
          }
          throw handledErr;
        }
      }
    }
    return accumulated.trim();
  }

  _sanitizeErrorMessage(msg) {
    return this._sanitize(msg || '');
  }

  async _chatOpenAI(messages, options = {}) {
    const apiKey = this.getOpenAIApiKey() || this.getApiKey();
    const languageNote = this._getLanguageInstruction(options.language);
    const model = this.getOpenAIModel();
    const client = this._getOpenAIClient(apiKey);

    try {
      const response = await client.chat.completions.create({
        model,
        messages: [
          { role: 'system', content: this.systemInstruction + languageNote },
          ...messages.map(m => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content
          }))
        ],
        max_tokens: 560,
        temperature: 0.5
      }, options.signal ? { signal: options.signal } : undefined);

      const content = response?.choices?.[0]?.message?.content;
      if (content) return content.trim();
      throw new Error('Invalid response structure from OpenAI API');
    } catch (err) {
      const status = err.status || err.response?.status;
      if ([401, 403, 429].includes(status)) {
        this._openAICooldownUntil = Date.now() + 15 * 60 * 1000;
      }
      this._handleApiError('OpenAI', err);
    }
  }

  async _chatStreamOpenAI(messages, options = {}, onChunk = () => {}) {
    const apiKey = this.getOpenAIApiKey() || this.getApiKey();
    const languageNote = this._getLanguageInstruction(options.language);
    const model = this.getOpenAIModel();
    const client = this._getOpenAIClient(apiKey);

    try {
      const stream = await client.chat.completions.create({
        model,
        messages: [
          { role: 'system', content: this.systemInstruction + languageNote },
          ...messages.map(m => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content
          }))
        ],
        max_tokens: 560,
        temperature: 0.5,
        stream: true
      }, options.signal ? { signal: options.signal } : undefined);

      let accumulated = '';
      for await (const chunk of stream) {
        if (options.signal?.aborted) break;
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (delta) {
          accumulated += delta;
          onChunk(delta);
        }
      }
      return accumulated.trim();
    } catch (err) {
      const status = err.status || err.response?.status;
      if ([401, 403, 429].includes(status)) {
        this._openAICooldownUntil = Date.now() + 15 * 60 * 1000;
      }
      this._handleApiError('OpenAI', err);
    }
  }

  async _postWithTransientRetry(url, payload, config) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await axios.post(url, payload, config);
      } catch (err) {
        const retryable = [429, 503].includes(err.response?.status) || ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED'].includes(err.code);
        if (!retryable || attempt === 1) throw err;
        const retryAfterHeader = err.response?.headers?.['retry-after'];
        const retryAfter = Number(retryAfterHeader);
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 500;
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }

  async analyzeImage(filePath, mimeType, options = {}) {
    const userLang = options.language || 'en';

    const visionProvider = this.getVisionProvider();
    if (visionProvider === 'kindwise') {
      if (!process.env.KINDWISE_API_KEY) throw new Error('Kindwise plant diagnosis is selected but KINDWISE_API_KEY is not configured.');
      return this._analyzeKindwise(filePath, mimeType);
    }
    if (visionProvider !== 'gemini') throw new Error(`Unsupported plant health provider: ${visionProvider}.`);
    if (!this.isVisionConfigured()) {
      throw new Error('AI service is not configured for image analysis. Please set GEMINI_API_KEY in environment variables.');
    }

    const provider = this.getProvider();
    if (provider !== 'gemini') {
      throw new Error('Image analysis is currently only supported with the Gemini AI provider.');
    }

    try {
      const imageData = Buffer.isBuffer(filePath) ? filePath : fs.readFileSync(filePath);
      const base64Image = imageData.toString('base64');
      const apiKey = this.getVisionApiKey();
      const baseUrl = (process.env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      const endpoint = `${baseUrl}/models/${this.getVisionModel()}:generateContent`;

      const targetCrop = options.crop ? `Known crop: ${options.crop}.` : 'Identify the plant/crop from the image.';
      const langInstruction = userLang === 'mr' 
        ? 'IMPORTANT: Respond strictly in Marathi (मराठी). Provide all guidance in natural, simple Marathi suitable for Indian farmers.' 
        : (userLang === 'hi' 
          ? 'IMPORTANT: Respond strictly in Hindi (हिंदी). Provide all guidance in simple, natural Hindi suitable for Indian farmers.' 
          : 'Respond in clear, simple English suitable for Indian farmers.');

      const promptInstruction = `You are Krishi Sahayak AI Plant Doctor, an expert agricultural pathologist and entomologist.
Analyze this plant/crop image for pests, diseases, fungal/bacterial infections, or nutrient deficiencies.
${targetCrop}
If the image does not clearly show a plant, set isUnclear: true and ask for a clear plant photo. Do not name a disease without visible evidence.
${langInstruction}

SAFETY RULES:
1. Do NOT invent dangerous chemical mixtures or speculative dosages.
2. Prefer generic treatment categories (e.g., copper-based fungicide, systemic insecticide, neem oil 10000 ppm, bio-agent Trichoderma viride or Pseudomonas fluorescens).
3. Always advise reading product labels, wearing protective gear, and consulting local Krishi Vigyan Kendra (KVK) or extension officers.
4. AI image diagnosis is probabilistic. If the image is blurry, out of focus, or symptoms are ambiguous, set isUnclear: true and state "Image is unclear / diagnosis confidence is low". Do not estimate confidence percentages or levels.

Return a STRICT, RAW JSON object with EXACTLY these keys:
{
  "plantIdentified": "Crop / Plant name",
  "possibleProblem": "Specific disease or pest name (or 'Image is unclear / diagnosis confidence is low')",
  "problemType": "disease" | "pest" | "nutritional" | "healthy" | "unclear",
  "severity": "low" | "moderate" | "high" | "critical",
  "isUnclear": false,
  "symptomsDetected": ["Symptom 1", "Symptom 2"],
  "likelyCause": "Causal organism / environmental factor",
  "possibleCauses": ["Alternative cause 1", "Alternative cause 2"],
  "immediateActions": ["Action 1", "Action 2"],
  "plantCare": "General plant care instructions",
  "irrigationGuidance": "Irrigation advice relevant to this condition",
  "nutrientGuidance": "Fertilizer / nutrient advice",
  "treatmentGuidance": "Generic treatment and IPM advice. Follow label instructions and consult KVK.",
  "prevention": ["Prevention tip 1", "Prevention tip 2"],
  "expertConsultationNote": "When to consult an expert"
}`;

      const response = await this._postWithTransientRetry(
        endpoint,
        {
          system_instruction: {
            parts: [{ text: promptInstruction }]
          },
          contents: [{
            role: 'user',
            parts: [
              { text: 'Please diagnose this crop leaf/plant image according to the required JSON schema:' },
              { inline_data: { mime_type: mimeType, data: base64Image } }
            ]
          }]
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
        timeout: Number(process.env.AI_VISION_TIMEOUT_MS) || 30000
        }
      );

      const text = response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      
      try {
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          const isUnclear = parsed.isUnclear === true || !parsed.possibleProblem;

          return {
            plantIdentified: parsed.plantIdentified || null,
            possibleProblem: parsed.possibleProblem || null,
            problemType: parsed.problemType || (isUnclear ? 'unclear' : null),
            confidenceScore: null,
            confidence: null,
            confidenceLevel: null,
            severity: parsed.severity || null,
            isUnclear,
            symptomsDetected: Array.isArray(parsed.symptomsDetected) ? parsed.symptomsDetected : [],
            likelyCause: parsed.likelyCause || null,
            possibleCauses: Array.isArray(parsed.possibleCauses) ? parsed.possibleCauses : [],
            immediateActions: Array.isArray(parsed.immediateActions) ? parsed.immediateActions : [],
            plantCare: parsed.plantCare || null,
            irrigationGuidance: parsed.irrigationGuidance || null,
            nutrientGuidance: parsed.nutrientGuidance || null,
            treatmentGuidance: parsed.treatmentGuidance || null,
            prevention: Array.isArray(parsed.prevention) ? parsed.prevention : [],
            expertConsultationNote: parsed.expertConsultationNote || null,
            // Backward-compatibility keys
            possibleIssue: parsed.possibleProblem || null,
            symptoms: Array.isArray(parsed.symptomsDetected) ? parsed.symptomsDetected : [],
            nextSteps: Array.isArray(parsed.immediateActions) ? parsed.immediateActions : [],
            disclaimer: 'This is an AI-generated probabilistic analysis and should NOT be treated as a final prescription. Always verify with an agricultural expert and follow authorized pesticide labels.'
          };
        }
      } catch (parseErr) {
        logger.warn('AI Vision JSON parsing error:', parseErr.message);
      }
      throw new Error('AI image response could not be read. Please try again with a clear JPEG, PNG, or WebP photo.');
    } catch (err) {
      if (err.message.includes('not configured') || err.message.includes('supported') || err.message.includes('response could not be read')) {
        throw err;
      }
      this._handleApiError('Gemini Vision', err);
    }
  }

  async _analyzeKindwise(filePath, mimeType) {
    const imageData = Buffer.isBuffer(filePath) ? filePath : fs.readFileSync(filePath);
    try {
      const response = await this._postWithTransientRetry('https://api.plant.id/v3/identification?health=all&details=description,treatment', {
        images: [`data:${mimeType};base64,${imageData.toString('base64')}`],
        health: 'all'
      }, {
        headers: { 'Api-Key': process.env.KINDWISE_API_KEY, 'Content-Type': 'application/json' },
        timeout: Number(process.env.PLANT_HEALTH_TIMEOUT_MS) || 30000
      });
      const result = response.data?.result || {};
      const disease = result.disease?.suggestions?.[0];
      const plant = result?.is_plant?.binary === true || result?.is_plant?.probability >= 0.5;
      if (!plant) return { plantIdentified: null, possibleProblem: null, isUnclear: true, provider: 'kindwise', symptomsDetected: [], immediateActions: [], treatmentGuidance: null, prevention: [], confidenceScore: null };
      const treatment = disease?.details?.treatment || {};
      const treatmentLines = ['biological', 'chemical']
        .flatMap(type => (Array.isArray(treatment[type]) ? treatment[type] : []))
        .filter(item => typeof item === 'string' && item.trim());
      const prevention = Array.isArray(treatment.prevention)
        ? treatment.prevention.filter(item => typeof item === 'string' && item.trim())
        : [];
      return {
        plantIdentified: result.classification?.suggestions?.[0]?.name || null,
        possibleProblem: disease?.name || (result.disease?.is_healthy?.binary ? 'No disease identified by the provider' : null),
        problemType: disease ? 'disease' : (result.disease?.is_healthy?.binary ? 'healthy' : 'unclear'),
        confidenceScore: disease?.probability != null ? Math.round(disease.probability * 100) : null,
        confidence: disease?.probability != null ? (disease.probability >= 0.8 ? 'high' : disease.probability >= 0.5 ? 'moderate' : 'low') : null,
        confidenceLevel: disease?.probability != null ? (disease.probability >= 0.8 ? 'high' : disease.probability >= 0.5 ? 'moderate' : 'low') : null,
        severity: null,
        isUnclear: !disease && !result.disease?.is_healthy?.binary,
        symptomsDetected: [],
        likelyCause: disease?.name || null,
        possibleCauses: (result.disease?.suggestions || []).slice(1, 4).map(item => item.name).filter(Boolean),
        immediateActions: [],
        treatmentGuidance: treatmentLines.length ? treatmentLines.join(' ') : null,
        prevention,
        expertConsultationNote: 'Confirm the result with a local agricultural expert before taking action.',
        provider: 'kindwise'
      };
    } catch (err) {
      this._handleApiError('Kindwise Plant Health', err);
    }
  }

  _sanitize(text) {
    if (!text) return '';
    let sanitized = typeof text === 'string' ? text : JSON.stringify(text);
    [process.env.GEMINI_API_KEY, process.env.OPENAI_API_KEY, process.env.KINDWISE_API_KEY, process.env.AI_API_KEY]
      .filter(key => key && key.length > 4)
      .forEach(key => { sanitized = sanitized.split(key).join('[REDACTED_SECRET]'); });
    return sanitized;
  }

  _handleApiError(provider, err) {
    const status = err.status || err.response?.status;
    const rawError = err.response?.data?.error?.message || err.response?.data || err.error?.message || err.message || '';
    const safeError = this._sanitize(rawError);
    logger.error(`${provider} API error: ${safeError}`);

    if (err.code === 'ECONNABORTED' || err.name === 'APIConnectionTimeoutError' || (err.message && err.message.includes('timeout'))) {
      throw new Error('AI service request timed out. Please try again.');
    }
    if (status === 429) {
      throw new Error('AI service quota limit reached or rate limited. Please try again in a moment.');
    }
    if (status === 503) {
      throw new Error('AI service is temporarily busy due to high demand. Please try again in a moment.');
    }
    if (status === 401 || status === 403) {
      throw new Error('AI service authentication failed. Please verify the configured API key.');
    }
    throw new Error('AI service temporarily unavailable. Please try again later.');
  }
}

module.exports = new AIService();
