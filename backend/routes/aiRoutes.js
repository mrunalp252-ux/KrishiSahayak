const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { aiLimiter } = require('../middleware/rateLimiter');
const controller = require('../controllers/aiController');

router.post('/chat', auth, aiLimiter, controller.chat);
router.post('/chat/stream', auth, aiLimiter, controller.chatStream);
router.post('/transcribe', auth, aiLimiter, controller.transcribeAudio);
router.get('/tts/status', auth, controller.getTtsStatus);
router.post('/tts', auth, aiLimiter, controller.synthesizeSpeech);
router.get('/conversations', auth, controller.getConversations);
router.get('/conversations/:id', auth, controller.getConversation);
const trackImageUpload = (req, res, next) => { req.aiUploadStartedAt = Date.now(); next(); };
router.post('/analyze-image', auth, aiLimiter, trackImageUpload, upload.single('image'), controller.analyzeImage);
router.post('/analyze-crop', auth, aiLimiter, trackImageUpload, upload.single('image'), controller.analyzeImage);

module.exports = router;

