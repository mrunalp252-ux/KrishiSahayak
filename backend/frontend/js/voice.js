// Record locally and transcribe through the authenticated Gemini backend.
(function() {
    'use strict';

    const Voice = {
        recorder: null,
        stream: null,
        chunks: [],
        state: 'idle',
        isListening: false,
        activeLang: 'en',
        recordingTimer: null,
        cancelled: false,
        isStarting: false,
        recognition: null,
        liveTranscript: '',

        isSupported() {
            return typeof window !== 'undefined' &&
                Boolean(window.isSecureContext || location.hostname === 'localhost' || location.hostname === '127.0.0.1') &&
                Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && window.API?.post);
        },

        getLanguageCode(lang) {
            return ({ en: 'en-IN', hi: 'hi-IN', mr: 'mr-IN' })[lang] || 'en-IN';
        },

        getState() { return this.state; },

        setState(state, meta = {}) {
            this.state = state;
            this.isListening = state === 'listening';
            document.body?.classList.toggle('voice-listening', this.isListening);
            window.dispatchEvent(new CustomEvent('voiceStateChange', {
                detail: { state, isListening: this.isListening, uiLang: this.activeLang, ...meta }
            }));
            if (state === 'listening') window.dispatchEvent(new Event('voiceStart'));
            if (['idle', 'error', 'permission_denied'].includes(state)) window.dispatchEvent(new Event('voiceEnd'));
        },

        getLocalizedMessage(type, lang = this.activeLang) {
            const messages = {
                unsupported: {
                    en: 'Voice recording is not available in this browser. Please type your message.',
                    mr: 'या ब्राउझरमध्ये व्हॉइस रेकॉर्डिंग उपलब्ध नाही. कृपया संदेश टाइप करा.',
                    hi: 'इस ब्राउज़र में आवाज़ रिकॉर्डिंग उपलब्ध नहीं है। कृपया संदेश टाइप करें।'
                },
                denied: {
                    en: 'Microphone access was blocked. Allow microphone access in your browser settings, then try again.',
                    mr: 'मायक्रोफोनची परवानगी बंद आहे. ब्राउझर सेटिंग्जमध्ये परवानगी देऊन पुन्हा प्रयत्न करा.',
                    hi: 'माइक्रोफ़ोन की अनुमति बंद है। ब्राउज़र सेटिंग्स में अनुमति देकर फिर कोशिश करें।'
                },
                no_speech: {
                    en: 'No speech was recorded. Tap the microphone and speak, then tap it again to finish.',
                    mr: 'आवाज रेकॉर्ड झाला नाही. माइक टॅप करून बोला आणि पूर्ण झाल्यावर पुन्हा टॅप करा.',
                    hi: 'आवाज़ रिकॉर्ड नहीं हुई। माइक दबाकर बोलें और पूरा होने पर फिर दबाएँ।'
                },
                network: {
                    en: 'Could not transcribe this recording. Check your connection or type your message.',
                    mr: 'या रेकॉर्डिंगचे लिखाण करता आले नाही. इंटरनेट तपासा किंवा संदेश टाइप करा.',
                    hi: 'इस रिकॉर्डिंग को लिखित रूप में नहीं बदल सके। इंटरनेट जांचें या संदेश टाइप करें।'
                },
                listening: {
                    en: 'Recording… tap the microphone again when you are done.',
                    mr: 'रेकॉर्डिंग सुरू आहे… पूर्ण झाल्यावर माइक पुन्हा टॅप करा.',
                    hi: 'रिकॉर्डिंग जारी है… पूरा होने पर माइक फिर दबाएँ।'
                }
            };
            return messages[type]?.[lang] || messages[type]?.en || '';
        },

        async start(langCode, onResult, onError) {
            if (this.isStarting) return false;
            if (this.state === 'processing') return false;
            if (this.isListening && this.recorder) { this.stop(); return false; }
            if (!this.isSupported()) {
                const msg = this.getLocalizedMessage('unsupported', langCode);
                this.setState('unsupported');
                window.Utils?.showToast(msg, 'warning', 4500);
                onError?.(new Error(msg), 'unsupported');
                return false;
            }

            this.activeLang = langCode || window.I18n?.getCurrentLanguage?.() || 'en';
            this.cancelled = false;
            this.isStarting = true;
            this.chunks = [];
            this.liveTranscript = '';
            try {
                this.stream = await navigator.mediaDevices.getUserMedia({
                    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
                });
                const preferred = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4']
                    .find(type => MediaRecorder.isTypeSupported(type));
                this.recorder = preferred ? new MediaRecorder(this.stream, { mimeType: preferred }) : new MediaRecorder(this.stream);
                this.recorder.ondataavailable = event => { if (event.data?.size) this.chunks.push(event.data); };
                const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
                if (SpeechRecognition) {
                    try {
                        this.recognition = new SpeechRecognition();
                        this.recognition.lang = this.getLanguageCode(this.activeLang);
                        this.recognition.continuous = true;
                        this.recognition.interimResults = true;
                        this.recognition.onresult = event => {
                            let finalText = '';
                            let interimText = '';
                            for (let i = 0; i < event.results.length; i++) {
                                const result = event.results[i];
                                if (result.isFinal) finalText += result[0].transcript + ' ';
                                else interimText += result[0].transcript;
                            }
                            this.liveTranscript = `${finalText}${interimText}`.trim();
                            if (this.liveTranscript) onResult?.(this.liveTranscript, { interim: Boolean(interimText), source: 'live' });
                        };
                        // Keep recording so Gemini can transcribe if browser dictation is unavailable.
                        this.recognition.onerror = () => {};
                        this.recognition.onend = () => {};
                        this.recognition.start();
                    } catch (_) { this.recognition = null; }
                }
                this.recorder.onerror = event => {
                    const err = event.error || new Error('Recording failed');
                    this.releaseStream(); this.setState('error', { error: 'recording' });
                    window.Utils?.showToast(this.getLocalizedMessage('network'), 'error', 4500);
                    onError?.(err, 'error');
                };
                this.recorder.onstop = async () => {
                    const recorder = this.recorder;
                    const mimeType = (recorder?.mimeType || this.chunks[0]?.type || 'audio/webm').split(';')[0];
                    this.recorder = null;
                    this.releaseStream();
                    if (this.cancelled) { this.cancelled = false; this.setState('idle'); return; }
                    const blob = new Blob(this.chunks, { type: mimeType });
                    this.chunks = [];
                    if (!blob.size) {
                        this.setState('error', { error: 'no-speech' });
                        window.Utils?.showToast(this.getLocalizedMessage('no_speech'), 'info', 4000);
                        onError?.(new Error('No audio was recorded'), 'error');
                        return;
                    }
                    this.setState('processing');
                    // Give the browser's live recognizer a moment to deliver its final words.
                    await new Promise(resolve => setTimeout(resolve, 800));
                    if (this.liveTranscript) { this.setState('idle'); return; }
                    try {
                        const base64 = await new Promise((resolve, reject) => {
                            const reader = new FileReader();
                            reader.onerror = () => reject(new Error('Could not read the audio recording.'));
                            reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
                            reader.readAsDataURL(blob);
                        });
                        const response = await window.API.post('/ai/transcribe', {
                            audio: base64, mimeType, language: this.activeLang
                        }, { timeout: 45000 });
                        const transcript = response.transcript || response.data?.transcript || '';
                        if (!transcript.trim()) {
                            if (this.liveTranscript) { this.setState('idle'); return; }
                            throw new Error('No clear speech was found. Please try again or type your message.');
                        }
                        if (!this.liveTranscript) onResult?.(transcript.trim(), { interim: false, source: 'gemini' });
                        this.setState('idle');
                    } catch (err) {
                        if (this.liveTranscript) { this.setState('idle'); return; }
                        this.setState('error', { error: 'transcription' });
                        const message = err.message?.includes('No clear speech') ? err.message : this.getLocalizedMessage('network');
                        window.Utils?.showToast(message, 'error', 4500);
                        onError?.(err, 'error');
                    }
                };
                this.recorder.start(250);
                this.isStarting = false;
                this.setState('listening', { lang: this.getLanguageCode(this.activeLang) });
                this.recordingTimer = setTimeout(() => this.stop(), 30000);
                return true;
            } catch (err) {
                this.isStarting = false;
                this.releaseStream();
                const denied = ['NotAllowedError', 'SecurityError'].includes(err.name);
                this.setState(denied ? 'permission_denied' : 'error', { error: err.name || 'recording' });
                const msg = denied ? this.getLocalizedMessage('denied') : this.getLocalizedMessage('network');
                window.Utils?.showToast(msg, denied ? 'error' : 'warning', 4500);
                onError?.(err, denied ? 'permission_denied' : 'error');
                return false;
            }
        },

        stop() {
            clearTimeout(this.recordingTimer);
            this.recordingTimer = null;
            if (this.recorder?.state === 'recording') {
                this.setState('processing');
                try { this.recognition?.stop(); } catch (_) {}
                this.recognition = null;
                this.recorder.stop();
            } else if (this.isListening) {
                this.releaseStream(); this.setState('idle');
            }
        },

        cancel() {
            this.cancelled = true;
            try { this.recognition?.abort(); } catch (_) {}
            this.recognition = null;
            clearTimeout(this.recordingTimer);
            if (this.recorder?.state === 'recording') this.recorder.stop();
            else { this.releaseStream(); this.setState('idle'); }
        },

        releaseStream() {
            clearTimeout(this.recordingTimer);
            this.recordingTimer = null;
            this.stream?.getTracks().forEach(track => track.stop());
            this.stream = null;
        }
    };

    if (typeof window !== 'undefined') window.Voice = Voice;
    if (typeof module !== 'undefined' && module.exports) module.exports = Voice;
})();
