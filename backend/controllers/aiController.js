const { success, error } = require('../utils/apiResponse');
const logger = require('../utils/logger');
const mongoose = require('mongoose');
const aiService = require('../services/aiService');
const imageAnalysisService = require('../services/imageAnalysisService');
const ttsService = require('../services/ttsService');
const AIConversation = require('../models/AIConversation');
const { randomUUID } = require('crypto');
const faqService = require('../services/faqService');

exports.transcribeAudio = async (req, res) => {
  try {
    const { audio, mimeType, language = 'en' } = req.body || {};
    const supportedTypes = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/aac', 'audio/flac']);
    const normalizedMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
    if (typeof audio !== 'string' || !audio || !supportedTypes.has(normalizedMime)) {
      return res.status(400).json(error('A supported audio recording is required.'));
    }
    const encoded = audio.replace(/^data:[^,]+,/, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      return res.status(400).json(error('The audio recording could not be read. Please record again.'));
    }
    const audioBuffer = Buffer.from(encoded, 'base64');
    if (!audioBuffer.length || audioBuffer.length > 5 * 1024 * 1024) {
      return res.status(audioBuffer.length ? 413 : 400).json(error(audioBuffer.length ? 'Audio must be under 5 MB.' : 'No audio was captured. Please try again.'));
    }
    const transcript = await aiService.transcribeAudio(audioBuffer, normalizedMime, ['en', 'mr', 'hi'].includes(language) ? language : 'en');
    return res.json({ success: true, transcript });
  } catch (err) {
    logger.error(`AI audio transcription failed: ${err.message}`);
    const isUnconfigured = err.message.includes('not configured');
    const status = isUnconfigured ? 503 : (err.response?.status === 429 ? 429 : 502);
    return res.status(status).json(error(isUnconfigured ? err.message : 'Voice transcription is temporarily unavailable. Please try again or type your message.'));
  }
};

exports.chat = async (req, res) => {
  const requestId = randomUUID();
  const startedAt = Date.now();
  try {
    const { message, conversationId, language } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json(error('Message is required'));
    }

    if (message.trim().length > 2000) {
      return res.status(400).json(error('Message must not exceed 2000 characters'));
    }

    const faqAnswer = faqService.findAnswer(message.trim());
    if (faqAnswer) {
      return res.json({ success: true, message: 'Local FAQ response', response: faqAnswer, reply: faqAnswer, conversationId: null, source: 'faq', requestId, timings: { totalMs: Date.now() - startedAt } });
    }

    if (!aiService.isConfigured()) {
      return res.status(503).json(error('AI service is not configured. Please set AI_API_KEY in environment variables.'));
    }

    let conversation = null;
    if (mongoose.connection.readyState === 1) {
      try {
        if (conversationId) {
          conversation = await AIConversation.findOne({ _id: conversationId, user: req.user._id });
        }
        if (!conversation) {
          conversation = await AIConversation.create({ user: req.user._id, messages: [] });
        }
      } catch (dbErr) {
        logger.warn('Could not load AI conversation from DB:', dbErr.message);
      }
    }

    if (conversation) {
      conversation.messages.push({ role: 'user', content: message.trim() });
    }
    
    const userLang = language || req.user?.preferredLanguage || 'en';
    const recentMessages = conversation ? conversation.messages.slice(-6) : [{ role: 'user', content: message.trim() }];
    const providerStartedAt = Date.now();
    const responseText = await aiService.chat(recentMessages, { language: userLang });
    const providerMs = Date.now() - providerStartedAt;
    
    if (conversation) {
      try {
        conversation.messages.push({ role: 'assistant', content: responseText });
        await conversation.save();
      } catch (saveErr) {
        logger.warn('Could not save AI conversation reply to DB:', saveErr.message);
      }
    }

    const conversationIdVal = conversation ? conversation._id : null;

    return res.json({
      success: true,
      message: 'Response',
      response: responseText,
      reply: responseText,
      conversationId: conversationIdVal,
      requestId,
      timings: { providerMs, totalMs: Date.now() - startedAt },
      data: {
        response: responseText,
        reply: responseText,
        conversationId: conversationIdVal 
      }
    });
  } catch (err) {
    logger.error(`AI chat failed requestId=${requestId} durationMs=${Date.now() - startedAt}: ${err.message}`);
    const isUnconfigured = err.message.includes('not configured');
    const isBusy = err.message.includes('busy') || err.message.includes('quota') || err.message.includes('rate limited');
    const isAuth = err.message.includes('authentication failed');
    const status = isUnconfigured ? 503 : (isAuth ? 401 : (isBusy ? 429 : 500));
    return res.status(status).json(error(err.message));
  }
};

exports.chatStream = async (req, res) => {
  const requestId = randomUUID();
  const startedAt = Date.now();
  const { message, conversationId, language } = req.body || {};

  if (!message || !message.trim()) {
    return res.status(400).json(error('Message is required'));
  }
  if (message.trim().length > 2000) {
    return res.status(400).json(error('Message must not exceed 2000 characters'));
  }

  const sendSse = (event, data) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const abortController = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) abortController.abort();
  });

  try {
    const trimmedMessage = message.trim();
    const faqAnswer = faqService.findAnswer(trimmedMessage);
    if (faqAnswer) {
      sendSse('meta', { conversationId: null, requestId, source: 'faq' });
      sendSse('chunk', { text: faqAnswer });
      sendSse('done', {
        reply: faqAnswer,
        conversationId: null,
        requestId,
        source: 'faq',
        timings: { firstTokenMs: Date.now() - startedAt, totalMs: Date.now() - startedAt }
      });
      return res.end();
    }

    if (!aiService.isConfigured()) {
      sendSse('error', { message: 'AI service is not configured. Please set AI_API_KEY in environment variables.' });
      return res.end();
    }

    let conversation = null;
    if (mongoose.connection.readyState === 1) {
      try {
        if (conversationId) {
          conversation = await AIConversation.findOne({ _id: conversationId, user: req.user._id });
        }
        if (!conversation) {
          conversation = new AIConversation({ user: req.user._id, messages: [] });
        }
      } catch (dbErr) {
        logger.warn('Could not load AI conversation from DB:', dbErr.message);
      }
    }

    const conversationIdVal = conversation ? conversation._id : null;
    sendSse('meta', { conversationId: conversationIdVal, requestId });

    const historyMessages = conversation ? conversation.messages.slice(-5) : [];
    const recentMessages = [...historyMessages, { role: 'user', content: trimmedMessage }];
    const userLang = language || req.user?.preferredLanguage || 'en';

    let firstTokenMs = null;
    const responseText = await aiService.chatStream(
      recentMessages,
      { language: userLang, signal: abortController.signal },
      chunk => {
        if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
        sendSse('chunk', { text: chunk });
      }
    );

    if (conversation && responseText) {
      conversation.messages.push({ role: 'user', content: trimmedMessage });
      conversation.messages.push({ role: 'assistant', content: responseText });
      await conversation.save().catch(saveErr => {
        logger.warn('Could not save AI conversation reply to DB:', saveErr.message);
      });
    }

    sendSse('done', {
      reply: responseText,
      conversationId: conversationIdVal,
      requestId,
      timings: { firstTokenMs: firstTokenMs ?? (Date.now() - startedAt), totalMs: Date.now() - startedAt }
    });
    return res.end();
  } catch (err) {
    if (abortController.signal.aborted) {
      return res.end();
    }
    logger.error(`AI chat stream failed requestId=${requestId} durationMs=${Date.now() - startedAt}: ${err.message}`);
    sendSse('error', { message: err.message || 'Unable to process request' });
    return res.end();
  }
};

exports.getConversations = async (req, res) => {
  try {
    const docs = await AIConversation.find({ user: req.user._id }).select('-messages').sort({ updatedAt: -1 });
    return res.json(success('Conversations', docs));
  } catch (err) {
    return res.status(500).json(error(err.message));
  }
};

exports.getConversation = async (req, res) => {
  try {
    const doc = await AIConversation.findOne({ _id: req.params.id, user: req.user._id });
    if (!doc) return res.status(404).json(error('Conversation not found'));
    return res.json(success('Conversation', doc));
  } catch (err) {
    return res.status(500).json(error(err.message));
  }
};

exports.analyzeImage = async (req, res) => {
  const requestId = randomUUID();
  const startedAt = Date.now();
  try {
    if (!req.file) {
      return res.status(400).json(error('No image file provided'));
    }
    if (aiService.getVisionProvider() === 'gemini' && !aiService.isVisionConfigured()) {
      return res.status(503).json(error('AI service is not configured for image analysis. Please set AI_API_KEY in environment variables.'));
    }

    const options = {
      crop: req.body.crop || req.body.cropName,
      symptoms: req.body.symptoms,
      language: req.body.language || req.user?.preferredLanguage || req.user?.language || 'en'
    };

    const analysis = await imageAnalysisService.analyze(req.file.path, req.file.mimetype, options);
    return res.json(success('Analysis completed', { 
      data: analysis,
      analysis,
      diagnosis: analysis.possibleProblem || analysis.possibleIssue || null,
      isUnclear: Boolean(analysis.isUnclear),
      confidence: analysis.confidence || null,
      confidenceScore: analysis.confidenceScore,
      severity: analysis.severity || null,
      immediateActions: analysis.immediateActions || [],
      treatmentGuidance: analysis.treatmentGuidance || '',
      plantCare: analysis.plantCare || '',
      irrigationGuidance: analysis.irrigationGuidance || '',
      nutrientGuidance: analysis.nutrientGuidance || '',
      prevention: analysis.prevention || [],
      requestId,
      timings: { uploadMs: Math.max(0, startedAt - (req.aiUploadStartedAt || startedAt)), processingMs: Date.now() - startedAt, totalMs: Date.now() - (req.aiUploadStartedAt || startedAt) }
    }));
  } catch (err) {
    logger.error(`AI image analysis failed requestId=${requestId} durationMs=${Date.now() - startedAt}: ${err.message}`);
    const isUnconfigured = err.message.includes('not configured');
    const isInvalidImage = err.message.includes('Invalid file') || err.message.includes('Image content') || err.message.includes('File too large');
    const status = isUnconfigured ? 503 : (isInvalidImage ? 400 : 500);
    return res.status(status).json(error(err.message));
  } finally {
    if (req.file?.path) {
      try { require('fs').unlinkSync(req.file.path); } catch (cleanupErr) {
        logger.warn(`Could not remove uploaded image requestId=${requestId}: ${cleanupErr.message}`);
      }
    }
  }
};

exports.getTtsStatus = async (req, res) => {
  return res.json({
    success: true,
    configured: ttsService.isConfigured(),
    provider: ttsService.getAuthMode() === 'gemini_tts' ? 'gemini-tts' : 'google-cloud-tts',
    languages: ['mr-IN', 'hi-IN', 'en-IN']
  });
};

exports.synthesizeSpeech = async (req, res) => {
  try {
    const { text, language, rate } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) {
      return res.status(400).json(error('Text is required for speech synthesis.'));
    }
    if (text.length > 12000) {
      return res.status(400).json(error('Text must not exceed 12000 characters.'));
    }
    if (language !== undefined && language !== null && language !== '') {
      const normalized = String(language).trim().toLowerCase();
      if (!['en', 'mr', 'hi', 'en-in', 'mr-in', 'hi-in'].includes(normalized)) {
        return res.status(400).json(error('Unsupported speech language. Supported: mr, hi, en.'));
      }
    }

    const result = await ttsService.synthesize({ text, language, rate });
    res.set({
      'Content-Type': result.contentType || 'audio/mpeg',
      'Cache-Control': 'private, max-age=300',
      'X-TTS-Language': result.languageCode,
      'X-TTS-Voice': result.voiceName,
      'X-TTS-Provider': result.provider || 'google-cloud-tts'
    });
    return res.status(200).send(result.audioBuffer);
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({
      success: false,
      code: err.code || (status === 503 ? 'TTS_NOT_CONFIGURED' : 'TTS_ERROR'),
      message: err.message
    });
  }
};
