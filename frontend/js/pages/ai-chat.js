// js/pages/ai-chat.js - AI Assistant Chat & Crop Diagnosis Controller

(function() {
    'use strict';

    const AiChatModule = {
        conversationId: null,
        isProcessing: false,

        async init() {
            this.setupEventListeners();
            this.conversationId = localStorage.getItem('aiConversationId');
            if (this.conversationId && window.API?.get) {
                try {
                    const result = await window.API.get(`/ai/conversations/${encodeURIComponent(this.conversationId)}`);
                    const conversation = result.data || result.conversation;
                    (conversation?.messages || []).forEach(message => this.appendMessage(message.role, message.content));
                } catch (_) {
                    this.conversationId = null;
                    localStorage.removeItem('aiConversationId');
                }
            }
        },

        setupEventListeners() {
            const sendBtn = document.getElementById('chat-send-btn') || document.getElementById('ai-send-btn');
            const input = document.getElementById('chat-input') || document.getElementById('ai-input');
            const voiceBtn = document.getElementById('chat-voice-btn') || document.getElementById('ai-voice-btn');
            const imageBtn = document.getElementById('chat-image-btn') || document.getElementById('ai-image-btn');
            const fileInput = document.getElementById('chat-image-input') || document.getElementById('ai-file-input');

            const syncLangButtons = activeLang => {
                document.querySelectorAll('.assistant-lang-btn').forEach(btn => {
                    const isActive = btn.getAttribute('data-lang') === activeLang;
                    btn.classList.toggle('active', isActive);
                    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
                });
            };
            syncLangButtons((window.I18n && window.I18n.getCurrentLanguage()) || 'en');
            window.addEventListener('languageChanged', e => {
                if (e.detail?.lang) syncLangButtons(e.detail.lang);
            });
            document.querySelectorAll('.assistant-lang-btn').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const targetLang = btn.getAttribute('data-lang');
                    if (!targetLang || !window.I18n) return;
                    await window.I18n.setLanguage(targetLang);
                    const topSelector = document.querySelector('.language-selector');
                    if (topSelector) topSelector.value = targetLang;
                    syncLangButtons(targetLang);
                });
            });

            document.querySelectorAll('[data-chat-prompt]').forEach(button => {
                button.addEventListener('click', () => {
                    if (!input) return;
                    input.value = button.textContent.trim();
                    input.focus();
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                });
            });

            if (sendBtn && input) {
                sendBtn.addEventListener('click', () => this.sendMessage());
                input.addEventListener('input', () => {
                    input.style.height = 'auto';
                    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
                });
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        this.sendMessage();
                    }
                });
            }

            // Voice input integration with clear states and active locale sync
            if (voiceBtn) {
                const updateVoiceBtnUI = (state, lang) => {
                    const currentLang = (window.I18n && window.I18n.getCurrentLanguage()) || 'en';
                    if (state === 'listening') {
                        voiceBtn.classList.add('active');
                        voiceBtn.setAttribute('aria-pressed', 'true');
                        voiceBtn.title = currentLang === 'mr' ? 'रेकॉर्डिंग थांबवा' : (currentLang === 'hi' ? 'रिकॉर्डिंग रोकें' : 'Stop recording');
                        this.showVoiceStatus(window.Voice ? window.Voice.getLocalizedMessage('listening', currentLang) : 'Listening...');
                    } else if (state === 'processing') {
                        voiceBtn.classList.remove('active');
                        voiceBtn.classList.add('processing');
                        voiceBtn.setAttribute('aria-pressed', 'false');
                        voiceBtn.title = currentLang === 'mr' ? 'आवाजाचे लिखाण होत आहे' : (currentLang === 'hi' ? 'आवाज़ का लिप्यंतरण हो रहा है' : 'Transcribing voice');
                        this.showVoiceStatus(currentLang === 'mr' ? 'आवाज प्रक्रिया सुरू आहे...' : (currentLang === 'hi' ? 'वॉयस प्रोसेस हो रहा है...' : 'Processing speech...'));
                    } else {
                        voiceBtn.classList.remove('active', 'processing');
                        voiceBtn.setAttribute('aria-pressed', 'false');
                        voiceBtn.title = currentLang === 'mr' ? 'व्हॉइस संदेश रेकॉर्ड करा' : (currentLang === 'hi' ? 'वॉइस संदेश रिकॉर्ड करें' : 'Record a voice message');
                        this.hideVoiceStatus();
                    }
                };

                window.addEventListener('voiceStateChange', (e) => {
                    const detail = e.detail || {};
                    updateVoiceBtnUI(detail.state, detail.uiLang);
                });

                voiceBtn.addEventListener('click', () => {
                    if (!window.Voice || !window.Voice.isSupported()) {
                        const currentLang = (window.I18n && window.I18n.getCurrentLanguage()) || 'en';
                        const msg = window.Voice && window.Voice.getLocalizedMessage 
                            ? window.Voice.getLocalizedMessage('unsupported', currentLang)
                            : 'Voice recognition not supported in this browser. You can type your message.';
                        if (window.Utils && window.Utils.showToast) {
                            window.Utils.showToast(msg, 'warning', 4000);
                        }
                        return;
                    }

                    if (window.Voice.isListening) {
                        window.Voice.stop();
                    } else {
                        const lang = (window.I18n && window.I18n.getCurrentLanguage()) || 'en';
                        const draftBeforeRecording = input?.value || '';
                        window.Voice.start(lang, (transcript, meta = {}) => {
                            if (input) {
                                const prefix = draftBeforeRecording.trim();
                                input.value = prefix ? `${prefix}${prefix.endsWith(' ') ? '' : ' '}${transcript}` : transcript;
                                input.focus();
                                input.setAttribute('aria-label', meta.interim
                                    ? (lang === 'mr' ? 'बोललेले शब्द दिसत आहेत; थांबल्यावर तपासून दुरुस्त करा' : lang === 'hi' ? 'बोले गए शब्द दिख रहे हैं; रुकने पर जाँचें और सुधारें' : 'Speech appears here live; review and edit when done')
                                    : (lang === 'mr' ? 'पाठवण्यापूर्वी बोललेले शब्द तपासा आणि दुरुस्त करा' : lang === 'hi' ? 'भेजने से पहले बोले गए शब्द जाँचें और सुधारें' : 'Review and edit the transcript before sending'));
                            }
                            if (!meta.interim && meta.source === 'gemini' && window.Utils?.showToast) {
                                const cue = lang === 'mr' ? 'आवाजाचे लिखाण झाले. पाठवण्यापूर्वी तपासा व दुरुस्त करा.' : (lang === 'hi' ? 'आवाज़ लिख दी गई है। भेजने से पहले जाँचें और सुधारें।' : 'Transcription ready. Review and edit before sending.');
                                window.Utils.showToast(cue, 'info', 2500);
                            }
                        });
                    }
                });
            }

            // Image analysis integration
            if (imageBtn && fileInput) {
                imageBtn.addEventListener('click', () => fileInput.click());
                fileInput.addEventListener('change', async (e) => {
                    if (e.target.files && e.target.files[0]) {
                        await this.analyzeCropImage(e.target.files[0]);
                        fileInput.value = '';
                    }
                });
            }
        },

        showVoiceStatus(message) {
            let banner = document.getElementById('voice-status-banner');
            if (!banner) {
                banner = document.createElement('div');
                banner.id = 'voice-status-banner';
                banner.className = 'chat-status';
                banner.setAttribute('role', 'status');
                banner.setAttribute('aria-live', 'polite');
                const container = document.querySelector('.chat-container');
                if (container) container.insertBefore(banner, container.querySelector('.chat-input'));
            }
            banner.textContent = message;
            banner.classList.toggle('is-recording', window.Voice?.isListening === true);
            banner.style.display = 'flex';
        },

        hideVoiceStatus() {
            const banner = document.getElementById('voice-status-banner');
            if (banner) banner.style.display = 'none';
        },

        async streamChat(text, lang, onChunk) {
            const apiBase = window.API?.BASE_URL || `${window.location.origin}/api`;
            let token = window.API?.getToken?.() || localStorage.getItem('token') || '';
            const doFetch = authToken => fetch(`${apiBase}/ai/chat/stream`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
                },
                body: JSON.stringify({
                    message: text,
                    conversationId: this.conversationId,
                    language: lang
                })
            });

            let response = await doFetch(token);
            if (response.status === 401 && window.API?.refreshAccessToken) {
                const refreshed = await window.API.refreshAccessToken();
                if (refreshed) {
                    token = window.API?.getToken?.() || localStorage.getItem('token') || '';
                    response = await doFetch(token);
                }
            }
            if (!response.ok || !response.body) {
                let errMessage = 'Unable to process request';
                try {
                    const errJson = await response.json();
                    if (errJson?.message) errMessage = errJson.message;
                } catch (_) {}
                throw new Error(errMessage);
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let buffer = '';
            let currentEvent = 'message';
            let fullReply = '';
            let doneMeta = null;

            const handleLine = rawLine => {
                const line = rawLine.trimEnd();
                if (!line) {
                    currentEvent = 'message';
                    return;
                }
                if (line.startsWith('event:')) {
                    currentEvent = line.slice(6).trim();
                    return;
                }
                if (!line.startsWith('data:')) return;
                const payloadStr = line.slice(5).trim();
                if (!payloadStr) return;
                let data;
                try { data = JSON.parse(payloadStr); } catch (_) { return; }

                if (currentEvent === 'meta' && data.conversationId) {
                    this.conversationId = data.conversationId;
                    localStorage.setItem('aiConversationId', this.conversationId);
                } else if (currentEvent === 'chunk' && data.text) {
                    fullReply += data.text;
                    onChunk(fullReply);
                } else if (currentEvent === 'done') {
                    doneMeta = data;
                    if (data.conversationId) {
                        this.conversationId = data.conversationId;
                        localStorage.setItem('aiConversationId', this.conversationId);
                    }
                    if (data.reply && !fullReply) fullReply = data.reply;
                } else if (currentEvent === 'error') {
                    throw new Error(data.message || 'Unable to process request');
                }
            };

            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() || '';
                for (const line of lines) handleLine(line);
            }
            if (buffer.trim()) handleLine(buffer);

            return { reply: (doneMeta?.reply || fullReply || '').trim() };
        },

        async sendMessage() {
            if (this.isProcessing) return;

            const input = document.getElementById('chat-input') || document.getElementById('ai-input');
            if (!input) return;
            const text = input.value.trim();
            if (!text) return;

            window.SpeechReader?.stop();
            input.value = '';
            input.style.height = 'auto';
            this.appendMessage('user', text);

            const sendBtn = document.getElementById('chat-send-btn') || document.getElementById('ai-send-btn');
            if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '...'; }
            this.isProcessing = true;

            const streaming = this.appendStreamingBubble();
            const lang = (window.I18n && window.I18n.getCurrentLanguage()) || 'en';
            const speechStream = window.SpeechReader?.createStreamSession?.(lang) || null;

            try {
                let reply = '';
                if (typeof fetch === 'function' && typeof ReadableStream !== 'undefined') {
                    const streamRes = await this.streamChat(text, lang, partial => {
                        streaming.update(partial);
                        speechStream?.pushText(partial);
                    });
                    reply = streamRes.reply;
                } else {
                    const res = await window.API.post('/ai/chat', {
                        message: text,
                        conversationId: this.conversationId,
                        language: lang
                    }, { timeout: 45000 });
                    reply = res.reply || res.response || (res.data && (res.data.reply || res.data.response)) || res.message || '';
                    if (res.conversationId || (res.data && res.data.conversationId)) {
                        this.conversationId = res.conversationId || res.data.conversationId;
                        localStorage.setItem('aiConversationId', this.conversationId);
                    }
                }

                const finalReply = reply || 'The assistant returned an empty response. Please try again.';
                streaming.finalize(finalReply, lang, { autoRead: true, preflight: speechStream?.getPreflight?.() || null });
            } catch (err) {
                streaming.remove();
                const rawErr = err.message || 'Unable to process request';
                const cleanErr = window.Utils && window.Utils.cleanErrorMessage ? window.Utils.cleanErrorMessage(rawErr) : rawErr;
                const errorBubble = this.appendMessage('assistant', `⚠️ ${cleanErr}`);
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'btn btn-sm btn-outline-primary chat-retry-btn';
                retry.textContent = lang === 'mr' ? 'पुन्हा प्रयत्न करा' : (lang === 'hi' ? 'फिर कोशिश करें' : 'Retry');
                retry.addEventListener('click', () => { input.value = text; this.sendMessage(); });
                errorBubble?.appendChild(retry);
            } finally {
                this.isProcessing = false;
                const currentLang = (window.I18n && window.I18n.getCurrentLanguage()) || 'en';
                const sendBtnText = currentLang === 'mr' ? 'पाठवा' : (currentLang === 'hi' ? 'भेजें' : 'Send');
                if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = sendBtnText; }
            }
        },

        async analyzeCropImage(file) {
            try {
                if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Choose a JPEG, PNG, or WebP image.');
                if (file.size > 5 * 1024 * 1024) {
                    const bitmap = await createImageBitmap(file);
                    const scale = Math.min(1, 2600 / Math.max(bitmap.width, bitmap.height));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.round(bitmap.width * scale);
                    canvas.height = Math.round(bitmap.height * scale);
                    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                    bitmap.close?.();
                    let compressed = null;
                    for (const quality of [0.92, 0.87, 0.82, 0.76]) {
                        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
                        if (blob && blob.size <= 5 * 1024 * 1024) {
                            compressed = new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
                            break;
                        }
                    }
                    if (!compressed) throw new Error('This image is too large to process. Choose a smaller photo.');
                    file = compressed;
                }
            } catch (imageError) {
                this.appendMessage('assistant', imageError.message || 'The selected image could not be processed.');
                return;
            }
            const formData = new FormData();
            formData.append('image', file);
            const userLang = (window.I18n && window.I18n.getCurrentLanguage()) || 'en';
            formData.append('language', userLang);

            const userNotice = userLang === 'mr' ? `📷 [अपलोड केलेली प्रतिमा: ${file.name}] कृपया या पिकाच्या रोगाचे किंवा किडीचे निदान करा.` : (userLang === 'hi' ? `📷 [अपलोड की गई छवि: ${file.name}] कृपया इस फसल के रोग या कीट का निदान करें।` : `📷 [Uploaded Image: ${file.name}] Please diagnose this crop disease or pest.`);
            this.appendMessage('user', userNotice);
            const loadingBubble = this.appendLoading(userLang === 'mr' ? 'कृत्रिम बुद्धिमत्ता (AI) पिकाच्या पानाचे विश्लेषण करत आहे...' : (userLang === 'hi' ? 'कृत्रिम बुद्धिमत्ता (AI) फसल की पत्ती का विश्लेषण कर रही है...' : 'AI Plant Doctor is analyzing crop image...'));

            try {
                const res = await (window.API.upload ? window.API.upload('/ai/analyze-crop', formData, { timeout: 45000 }) : window.API.post('/ai/analyze-crop', formData, { timeout: 45000 }));
                if (loadingBubble) loadingBubble.remove();

                const d = res.data?.data || res.data || res.analysis || {};
                const isUnclear = Boolean(d.isUnclear || res.isUnclear);
                const cropName = d.plantIdentified || 'Not identified';
                const problem = d.possibleProblem || res.diagnosis || 'The provider could not identify a problem from this photo.';
                const confidence = typeof d.confidenceScore === 'number' && Number.isFinite(d.confidenceScore) ? d.confidenceScore : null;
                const severity = d.severity || null;

                const badgeColors = {
                    low: '#10b981',
                    moderate: '#f59e0b',
                    high: '#ef4444',
                    critical: '#b91c1c'
                };
                const sevColor = badgeColors[severity] || '#6b7280';
                const safe = value => window.Utils?.sanitizeHtml ? window.Utils.sanitizeHtml(String(value ?? '')) : String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
                const confidenceLabel = confidence === null ? 'Not provided' : `${confidence}%`;

                let cardHtml = '';
                if (isUnclear) {
                    cardHtml = `
                        <div class="diagnosis-card" style="background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:14px; margin-top:6px;">
                            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                                <h4 style="margin:0; color:#b45309; font-size:1rem;">⚠️ ${userLang === 'mr' ? 'फोटो अस्पष्ट / कमी खात्री' : (userLang === 'hi' ? 'तस्वीर अस्पष्ट / कम आत्मविश्वास' : 'Image Unclear / Low Confidence')}</h4>
                                <span class="badge" style="background:#fef3c7; color:#92400e; font-size:0.75rem; padding:2px 8px; border-radius:12px;">Confidence: ${confidenceLabel}</span>
                            </div>
                            <p style="margin:0 0 8px 0; font-size:0.9rem; color:#78350f;">${safe(problem)}</p>
                            <div style="font-size:0.85rem; color:#451a03; margin-bottom:10px;">
                                <strong>${userLang === 'mr' ? 'शेतकरी बंधूंसाठी सूचना:' : (userLang === 'hi' ? 'किसान भाइयों के लिए सुझाव:' : 'Guidance for Farmer:')}</strong>
                                <ul style="margin:4px 0 0 16px; padding:0;">
                                    <li>${userLang === 'mr' ? 'चांगल्या सूर्यप्रकाशात जवळून स्पष्ट फोटो काढा.' : (userLang === 'hi' ? 'अच्छी धूप में पास से स्पष्ट तस्वीर खींचें।' : 'Take a clear close-up in natural daylight.')}</li>
                                    <li>${userLang === 'mr' ? 'बाधित भाग आणि निरोगी पान दोन्ही दिसेल असा फोटो घ्या.' : (userLang === 'hi' ? 'प्रभावित भाग और स्वस्थ पत्ती दोनों दिखे ऐसा फोटो लें।' : 'Capture both affected and healthy portions of the leaf.')}</li>
                                    <li>${userLang === 'mr' ? 'पिकाचे नाव व लक्षणे लिहून विचारा.' : (userLang === 'hi' ? 'फसल का नाम व लक्षण लिखकर पूछें।' : 'Provide crop name and observed symptoms in text.')}</li>
                                </ul>
                            </div>
                            <div data-speech-ignore="true" style="border-top:1px dashed #fcd34d; padding-top:8px; display:flex; justify-content:space-between; align-items:center;">
                                <span style="font-size:0.8rem; color:#92400e;">${userLang === 'mr' ? 'कृषी तज्ज्ञांशी संपर्क साधायचा आहे का?' : (userLang === 'hi' ? 'कृषि विशेषज्ञ से पूछना चाहते हैं?' : 'Need a human agronomist?')}</span>
                                <a href="expert-dashboard.html" class="btn btn-sm btn-outline-primary" style="text-decoration:none;">${userLang === 'mr' ? 'कृषी तज्ज्ञांना विचारा 🎓' : (userLang === 'hi' ? 'कृषि विशेषज्ञ से पूछें 🎓' : 'Ask Expert 🎓')}</a>
                            </div>
                        </div>
                    `;
                } else {
                    const immediateHtml = Array.isArray(d.immediateActions) && d.immediateActions.length > 0 
                        ? `<ol style="margin:4px 0 8px 18px; padding:0; font-size:0.88rem; color:#374151;">${d.immediateActions.map(a => `<li>${safe(a)}</li>`).join('')}</ol>`
                        : '';
                    const symptomsHtml = Array.isArray(d.symptomsDetected) && d.symptomsDetected.length > 0
                        ? `<p style="margin:0 0 6px 0; font-size:0.88rem; color:#4b5563;"><strong>🔍 ${userLang === 'mr' ? 'दिसणारी लक्षणे:' : (userLang === 'hi' ? 'लक्षण:' : 'Symptoms Detected:')}</strong> ${safe(d.symptomsDetected.join(', '))}</p>`
                        : '';

                    cardHtml = `
                        <div class="diagnosis-card" style="background:var(--surface, #ffffff); border:1px solid rgba(0,0,0,0.08); border-radius:10px; padding:14px; margin-top:6px; box-shadow:0 2px 8px rgba(0,0,0,0.04);">
                            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; border-bottom:1px solid #f3f4f6; padding-bottom:6px;">
                                <h4 style="margin:0; color:var(--primary-dark, #065f46); font-size:1.05rem;">🩺 ${userLang === 'mr' ? 'पीक रोग निदान अहवाल' : (userLang === 'hi' ? 'फसल रोग निदान रिपोर्ट' : 'AI Plant Doctor Diagnosis')}</h4>
                                <span class="badge" style="background:${sevColor}; color:white; font-size:0.75rem; padding:2px 8px; border-radius:12px; text-transform:uppercase;">${safe(severity || 'Not provided')}</span>
                            </div>
                            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px; font-size:0.88rem;">
                                <div><strong>🌱 ${userLang === 'mr' ? 'पीक:' : (userLang === 'hi' ? 'फसल:' : 'Crop:')}</strong> ${safe(cropName)}</div>
                                <div><strong>📊 ${userLang === 'mr' ? 'अचूकता खात्री:' : (userLang === 'hi' ? 'आत्मविश्वास:' : 'Confidence:')}</strong> ${confidenceLabel}</div>
                            </div>
                            <div style="background:#ecfdf5; border-left:3px solid #10b981; padding:8px 10px; border-radius:4px; margin-bottom:8px;">
                                <strong style="color:#065f46; font-size:0.92rem;">⚠️ ${userLang === 'mr' ? 'संभाव्य समस्या / रोग:' : (userLang === 'hi' ? 'संभावित समस्या / रोग:' : 'Possible Problem:')}</strong>
                                <div style="font-size:0.95rem; font-weight:600; color:#047857; margin-top:2px;">${safe(problem)}</div>
                            </div>
                            ${symptomsHtml}
                            ${immediateHtml ? `<div style="margin-top:6px;"><strong style="font-size:0.88rem; color:#1f2937;">⚡ ${userLang === 'mr' ? 'तात्काळ काय करावे:' : (userLang === 'hi' ? 'तत्काल क्या करें:' : 'Immediate Actions:')}</strong>${immediateHtml}</div>` : ''}
                            ${d.treatmentGuidance ? `<div style="background:#f9fafb; padding:8px 10px; border-radius:6px; margin-bottom:8px; font-size:0.85rem; line-height:1.5; color:#374151;"><strong>🛡️ ${userLang === 'mr' ? 'उपचार व नियंत्रण मार्गदर्शन:' : (userLang === 'hi' ? 'उपचार एवं नियंत्रण मार्गदर्शन:' : 'Treatment Guidance:')}</strong> ${safe(d.treatmentGuidance)}</div>` : ''}
                            ${d.plantCare ? `<div style="font-size:0.85rem; color:#4b5563; margin-bottom:8px;"><strong>🌿 ${userLang === 'mr' ? 'पीक निगा व काळजी:' : (userLang === 'hi' ? 'पौधे की देखभाल:' : 'Plant Care:')}</strong> ${safe(d.plantCare)}</div>` : ''}
                            ${Array.isArray(d.possibleCauses) && d.possibleCauses.length ? `<p><strong>Other possible causes:</strong> ${safe(d.possibleCauses.join(', '))}</p>` : ''}
                            <div style="border-top:1px dashed #e5e7eb; padding-top:8px; margin-top:8px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
                                <span style="font-size:0.78rem; color:#6b7280;">⚠️ ${userLang === 'mr' ? 'निदान संभाव्य आहे. आवश्यकतेनुसार कृषी तज्ज्ञांचा सल्ला घ्या.' : (userLang === 'hi' ? 'निदान संभावित है। आवश्यकतानुसार कृषि विशेषज्ञ से सलाह लें।' : 'Probabilistic diagnosis. Follow product label & consult agronomist.')}</span>
                                <a href="expert-dashboard.html" class="btn btn-sm btn-outline-primary" style="text-decoration:none;">${userLang === 'mr' ? 'तज्ज्ञांना विचारा 🎓' : (userLang === 'hi' ? 'विशेषज्ञ से पूछें 🎓' : 'Ask Expert 🎓')}</a>
                            </div>
                        </div>
                    `;
                }

                this.appendDiagnosisCard(cardHtml);
            } catch (err) {
                if (loadingBubble) loadingBubble.remove();
                const cleanErr = window.Utils && window.Utils.cleanErrorMessage ? window.Utils.cleanErrorMessage(err.message) : err.message;
                const errNotice = userLang === 'mr' 
                    ? `फोटो निदान सध्या उपलब्ध नाही: ${cleanErr}. आपण लक्षणांचे वर्णन लिहू शकता किंवा कृषी तज्ज्ञांशी संपर्क साधू शकता.` 
                    : (userLang === 'hi' 
                        ? `तस्वीर निदान वर्तमान में उपलब्ध नहीं है: ${cleanErr}। आप लक्षणों का वर्णन लिखकर पूछ सकते हैं या विशेषज्ञ से संपर्क कर सकते हैं।` 
                        : `Visual diagnosis unavailable: ${cleanErr}. You can describe symptoms in text or consult our expert board.`);
                this.appendMessage('assistant', errNotice);
            }
        },

        escapeHtml(str) {
            return String(str ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
        },

        formatInlineMarkdown(escapedLine) {
            return escapedLine
                .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
                .replace(/`([^`]+)`/g, '<code>$1</code>')
                .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
                .replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
        },

        renderMarkdown(rawText) {
            const lines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
            const out = [];
            let listType = null;

            const closeList = () => {
                if (listType) { out.push(`</${listType}>`); listType = null; }
            };

            for (const rawLine of lines) {
                const trimmed = rawLine.trim();
                if (!trimmed) {
                    closeList();
                    continue;
                }
                const escaped = this.escapeHtml(trimmed);
                if (/^#{1,6}\s+/.test(escaped)) {
                    closeList();
                    const headingText = this.formatInlineMarkdown(escaped.replace(/^#{1,6}\s+/, ''));
                    out.push(`<h4 class="chat-md-heading">${headingText}</h4>`);
                } else if (/^[-*•]\s+/.test(escaped)) {
                    if (listType !== 'ul') { closeList(); listType = 'ul'; out.push('<ul class="chat-md-list">'); }
                    out.push(`<li>${this.formatInlineMarkdown(escaped.replace(/^[-*•]\s+/, ''))}</li>`);
                } else if (/^(?:\d+|[०-९]+)[.)]\s+/.test(escaped)) {
                    if (listType !== 'ol') { closeList(); listType = 'ol'; out.push('<ol class="chat-md-list">'); }
                    out.push(`<li>${this.formatInlineMarkdown(escaped.replace(/^(?:\d+|[०-९]+)[.)]\s+/, ''))}</li>`);
                } else {
                    closeList();
                    out.push(`<p class="chat-md-p">${this.formatInlineMarkdown(escaped)}</p>`);
                }
            }
            closeList();
            return out.join('');
        },

        appendStreamingBubble() {
            const container = document.getElementById('chat-messages') || document.getElementById('ai-messages');
            const bubble = document.createElement('div');
            bubble.className = 'chat-bubble assistant is-streaming';

            const meta = document.createElement('div');
            meta.className = 'chat-bubble-meta';
            meta.innerHTML = '<span class="chat-avatar">🌱</span><span class="chat-sender">Krishi Sahayak AI</span>';

            const body = document.createElement('div');
            body.className = 'chat-bubble-body';
            body.innerHTML = '<div class="typing-dots" aria-label="AI is typing"><span></span><span></span><span></span></div>';

            bubble.append(meta, body);
            container?.appendChild(bubble);
            if (container) container.scrollTop = container.scrollHeight;

            return {
                update: partialText => {
                    body.innerHTML = this.renderMarkdown(partialText);
                    if (container) container.scrollTop = container.scrollHeight;
                },
                finalize: (finalText, lang, options = {}) => {
                    bubble.classList.remove('is-streaming');
                    body.innerHTML = this.renderMarkdown(finalText);
                    window.SpeechReader?.attach(bubble, finalText, lang, {
                        autoRead: options.autoRead === true,
                        preflight: options.preflight || null
                    });
                    if (container) container.scrollTop = container.scrollHeight;
                },
                remove: () => bubble.remove()
            };
        },

        appendMessage(sender, text, options = {}) {
            const container = document.getElementById('chat-messages') || document.getElementById('ai-messages');
            if (!container) return null;

            const bubble = document.createElement('div');
            bubble.className = `chat-bubble ${sender}`;

            if (sender === 'assistant') {
                const meta = document.createElement('div');
                meta.className = 'chat-bubble-meta';
                meta.innerHTML = '<span class="chat-avatar">🌱</span><span class="chat-sender">Krishi Sahayak AI</span>';

                const body = document.createElement('div');
                body.className = 'chat-bubble-body';
                body.innerHTML = this.renderMarkdown(text);

                bubble.append(meta, body);
                window.SpeechReader?.attach(bubble, text, undefined, { autoRead: options.autoRead === true });
            } else {
                const body = document.createElement('div');
                body.className = 'chat-bubble-body';
                body.textContent = text;
                body.style.whiteSpace = 'pre-wrap';
                bubble.append(body);
            }

            container.appendChild(bubble);
            container.scrollTop = container.scrollHeight;
            return bubble;
        },

        appendDiagnosisCard(html) {
            const container = document.getElementById('chat-messages') || document.getElementById('ai-messages');
            if (!container) return;
            const wrapper = document.createElement('div');
            wrapper.className = 'chat-bubble assistant';
            wrapper.innerHTML = html;
            window.SpeechReader?.attach(wrapper, () => {
                if (window.SpeechReader?.extractElementText) {
                    return window.SpeechReader.extractElementText(wrapper);
                }
                const copy = wrapper.cloneNode(true);
                copy.querySelectorAll('.speech-controls, button, .btn, [data-speech-ignore]').forEach(el => el.remove());
                return copy.innerText || copy.textContent || '';
            }, undefined, { autoRead: true });
            container.appendChild(wrapper);
            container.scrollTop = container.scrollHeight;
        },

        appendLoading(text = 'Krishi Sahayak is thinking...') {
            const container = document.getElementById('chat-messages') || document.getElementById('ai-messages');
            if (!container) return null;

            const bubble = document.createElement('div');
            bubble.className = 'chat-bubble assistant';
            bubble.style.fontStyle = 'italic';
            bubble.style.color = '#6b7280';
            bubble.textContent = `⏳ ${text}`;
            container.appendChild(bubble);
            container.scrollTop = container.scrollHeight;
            return bubble;
        }
    };

    window.PageModules = window.PageModules || {};
    window.PageModules.aiChat = AiChatModule;
    window.PageModules['ai-chat'] = AiChatModule;
    window.PageModules['ai-assistant'] = AiChatModule;

})();
