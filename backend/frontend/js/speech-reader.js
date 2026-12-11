(function () {
  'use strict';

  const STORAGE_KEY = 'krishiSpeechPreferences';
  const LOCALES = { en: 'en-IN', mr: 'mr-IN', hi: 'hi-IN' };
  const MAX_SPEECH_CHARS = 12000;
  const CHUNK_TARGET_CHARS = 220;
  const MAX_AUDIO_CACHE_ENTRIES = 12;

  let activeUtterance = null;
  let activeAudio = null;
  let activeAudioUrl = null;
  const activeFetchControllers = new Set();
  let activeControls = null;
  let activePlaybackMode = null; // 'audio' | 'browser' | null
  let playbackGeneration = 0;
  let playbackState = 'idle';
  let preferences = readPreferences();
  let globalListenersBound = false;
  const audioBlobCache = new Map();

  function readPreferences() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return { autoRead: saved.autoRead === true, rate: [0.8, 1, 1.2, 1.4].includes(saved.rate) ? saved.rate : 1 };
    } catch (_) { return { autoRead: false, rate: 1 }; }
  }

  function savePreferences() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences)); } catch (_) { /* Optional preference only. */ }
  }

  function translate(label, lang) {
    const strings = {
      listen: { en: '🔊 Listen', mr: '🔊 ऐका', hi: '🔊 सुनें' },
      pause: { en: '⏸ Pause', mr: '⏸ थांबवा', hi: '⏸ रोकें' },
      resume: { en: '▶ Resume', mr: '▶ पुढे ऐका', hi: '▶ फिर सुनें' },
      stop: { en: '⏹ Stop', mr: '⏹ बंद करा', hi: '⏹ बंद करें' },
      unavailable: {
        en: 'Speech playback is not supported by this browser. The written answer is still available.',
        mr: 'या ब्राउझरमध्ये आवाज सुविधा उपलब्ध नाही. लिखित उत्तर येथे आहे.',
        hi: 'इस ब्राउज़र में बोलकर सुनाने की सुविधा उपलब्ध नहीं है। लिखित उत्तर यहाँ है।'
      },
      voiceMissing: {
        en: 'No matching English voice was found on this device. Please read the written answer.',
        mr: 'या डिव्हाइसवर मराठी आवाज (mr-IN) उपलब्ध नाही. चुकीच्या उच्चाराऐवजी कृपया लिखित उत्तर वाचा.',
        hi: 'इस डिवाइस पर हिंदी आवाज़ (hi-IN) उपलब्ध नहीं है। गलत उच्चारण के बजाय कृपया लिखित उत्तर पढ़ें।'
      },
      serverUnavailable: {
        en: 'Cloud voice playback is not configured yet and no local voice was found on this device. Please read the written answer.',
        mr: 'सर्व्हरवरील मराठी आवाज सेवा अद्याप सुरू केलेली नाही आणि या डिव्हाइसवर मराठी आवाज उपलब्ध नाही. कृपया लिखित उत्तर वाचा.',
        hi: 'सर्वर की हिंदी आवाज़ सेवा अभी कॉन्फ़िगर नहीं है और इस डिवाइस पर हिंदी आवाज़ उपलब्ध नहीं है। कृपया लिखित उत्तर पढ़ें।'
      },
      autoplayBlocked: {
        en: 'Tap Listen to hear this answer.',
        mr: 'हे उत्तर ऐकण्यासाठी "ऐका" बटण दाबा.',
        hi: 'यह उत्तर सुनने के लिए "सुनें" बटन दबाएँ।'
      },
      failed: {
        en: 'Could not play speech on this device. Please use the written answer.',
        mr: 'या उपकरणावर उत्तर ऐकवता आले नाही. कृपया लिखित उत्तर वाचा.',
        hi: 'इस डिवाइस पर उत्तर नहीं सुना सके। कृपया लिखित उत्तर पढ़ें।'
      }
    };
    return strings[label]?.[lang] || strings[label]?.en || '';
  }

  function decodeHtmlEntities(text) {
    const entities = {
      '&nbsp;': ' ',
      '&amp;': '&',
      '&lt;': '<',
      '&gt;': '>',
      '&quot;': '"',
      '&#39;': "'",
      '&apos;': "'"
    };
    return text.replace(/&(?:nbsp|amp|lt|gt|quot|#39|apos);/gi, match => entities[match.toLowerCase()] || match);
  }

  function cleanBareUrl(rawUrl) {
    const trimmed = rawUrl.replace(/[),.;:!?]+$/, '');
    const trailing = rawUrl.slice(trimmed.length);
    const withoutProtocol = trimmed.replace(/^(?:https?:\/\/|ftp:\/\/)/i, '').replace(/^www\./i, '');
    const domain = withoutProtocol.split(/[/?#]/)[0];
    return (domain || '') + trailing;
  }

  function cleanTextForSpeech(rawInput) {
    let text = String(rawInput || '').replace(/\r\n?/g, '\n');
    if (!text.trim()) return '';

    text = text
      .replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, '$1')
      .replace(/<img\b[^>]*alt=["']([^"']*)["'][^>]*>/gi, '$1')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|section|article)>/gi, '\n')
      .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^>]*)?>/g, ' ');
    text = decodeHtmlEntities(text);

    text = text
      .replace(/```[a-zA-Z0-9_-]*[ \t]*\n?/g, '\n')
      .replace(/```/g, '')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/`/g, '');

    text = text
      .replace(/!\[([^\]]*)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
      .replace(/<((?:https?:\/\/|ftp:\/\/)[^>]+)>/gi, '$1')
      .replace(/\b(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>()]+/gi, cleanBareUrl);

    text = text
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, ' ')
      .replace(/[•▪▫◦‣⁃→←↑↓↔⇒✓✔✕✖✗★☆♦◆■□▲△▼▽]/g, ' ');

    const rawLines = text.split('\n');
    const processedLines = [];
    for (const rawLine of rawLines) {
      let line = rawLine.trim();
      if (!line) continue;

      if (/^\[[^\]]+\]:\s*\S+/.test(line)) continue;
      if (/^(?:[-*_=\s]){3,}$/.test(line) && /[-*_=]{3,}/.test(line)) continue;
      if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*(?::?-{2,}:?\s*\|?)?$/.test(line)) continue;

      line = line.replace(/^(?:>\s*)+/, '').trim();
      if (!line) continue;

      let isHeadingOrList = false;

      if (/^#{2,6}\s*/.test(line) || /^#\s+/.test(line)) {
        line = line.replace(/^#{1,6}\s*/, '').replace(/\s+#+$/, '').trim();
        isHeadingOrList = true;
      }

      if (/^[-*+•▪▫◦‣⁃–—]\s+/.test(line)) {
        line = line.replace(/^[-*+•▪▫◦‣⁃–—]+\s+/, '').trim();
        isHeadingOrList = true;
      } else if (/^(?:\d+|[०-९]+)[.)](?:\s+|(?=[^\d०-९.\s]))/.test(line)) {
        line = line.replace(/^(?:\d+|[०-९]+)[.)]\s*/, '').trim();
        isHeadingOrList = true;
      } else if (/^[a-zA-Z][.)]\s+/.test(line)) {
        line = line.replace(/^[a-zA-Z][.)]\s+/, '').trim();
        isHeadingOrList = true;
      }

      if (line.includes('|')) {
        line = line.replace(/^\|\s*|\s*\|$/g, '').replace(/\s*\|\s*/g, ', ');
        isHeadingOrList = true;
      }

      line = line
        .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1')
        .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '$1')
        .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
        .replace(/\*([^\s*\n][^*\n]*?[^\s*\n]|[^\s*\n])\*/g, '$1')
        .replace(/___([^_\n]+?)___/g, '$1')
        .replace(/__([^_\n]+?)__/g, '$1')
        .replace(/(^|[\s(\["'‘“])_([^_\n]+?)_(?=$|[\s.,!?;:)\]"'’”।])/g, '$1$2')
        .replace(/~~([^~\n]+?)~~/g, '$1')
        .replace(/[*#~`]+/g, '')
        .replace(/\s+[–—-]{1,3}\s+/g, ', ')
        .replace(/\s+/g, ' ')
        .replace(/\s+([.,!?;:।])/g, '$1')
        .trim();

      if (!line) continue;

      if ((isHeadingOrList || rawLines.length > 1) && !/[.!?।,:;]$/.test(line)) {
        line += '.';
      }
      processedLines.push(line);
    }

    return processedLines.join('\n').trim();
  }

  function extractElementText(element) {
    if (!element) return '';
    if (typeof element.cloneNode !== 'function') return String(element.textContent || element.innerText || '');
    const copy = element.cloneNode(true);
    if (typeof copy.querySelectorAll === 'function') {
      copy.querySelectorAll('.speech-controls, .speech-notice, button, .btn, a.btn, [role="button"], [data-speech-ignore], nav, script, style, svg, [aria-hidden="true"]').forEach(node => node.remove());
    }
    const blockTags = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL']);
    const parts = [];
    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        const value = String(node.nodeValue || '').replace(/\s+/g, ' ');
        if (value.trim()) parts.push(value);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BR') { parts.push('\n'); return; }
      const isBlock = blockTags.has(tag);
      if (isBlock) parts.push('\n');
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i++) walk(children[i]);
      if (isBlock) parts.push('\n');
    }
    if (copy.childNodes && copy.childNodes.length) {
      walk(copy);
      return parts.join('').replace(/\n{2,}/g, '\n');
    }
    return String(copy.innerText || copy.textContent || '');
  }

  function detectDevanagariLanguage(text) {
    const mrMarkers = /[ळऱॅ]|(?:^|\s)(?:आहे|आहेत|नाही|करावे|करा|तुम्ही|तुमच्या|पिकाची|शेतकरी|पाणी|फवारणी|साठी|किंवा|मध्ये|येते|होते|असते|शकता|द्या|घ्या|माहिती|उपाय|आपण)(?=\s|[.,!?;:।]|$)/g;
    const hiMarkers = /(?:^|\s)(?:है|हैं|नहीं|करें|आप|आपके|फसल|किसान|पानी|छिड़काव|लिए|या|में|होता|सकता|सकते|दें|लें|जानकारी|उपाय|कृपया|कीजिए)(?=\s|[.,!?;:।]|$)/g;
    const mrHits = (text.match(mrMarkers) || []).length;
    const hiHits = (text.match(hiMarkers) || []).length;
    if (mrHits >= hiHits) return 'mr';
    return 'hi';
  }

  function resolveSpeechLanguage(explicitLang, cleanedText) {
    if (explicitLang && LOCALES[explicitLang]) return explicitLang;
    const uiLang = window.I18n?.getCurrentLanguage?.() || 'en';
    if (uiLang === 'mr' || uiLang === 'hi') return uiLang;
    if (/[\u0900-\u097F]/.test(cleanedText)) return detectDevanagariLanguage(cleanedText);
    return LOCALES[uiLang] ? uiLang : 'en';
  }

  function normalizeLocale(tag) {
    return String(tag || '').trim().replace(/_/g, '-').toLowerCase();
  }

  function getBaseLang(tag) {
    return normalizeLocale(tag).split('-')[0];
  }

  function scoreVoice(voice, lang, targetLocale) {
    if (!voice || !voice.lang) return -1;
    const normalized = normalizeLocale(voice.lang);
    const baseLang = getBaseLang(normalized);
    if (baseLang !== lang) return -1;
    const name = String(voice.name || '').toLowerCase();
    let score = normalized === targetLocale ? 100 : 60;
    if (/natural|neural|online|google/.test(name)) score += 20;
    if (/aarohi|manohar|swara|madhur|neerja|prabhat|heera|ravi|kalpana|hemant|lekha/.test(name)) score += 10;
    if (voice.localService === false) score += 5;
    if (voice.default) score += 2;
    return score;
  }

  function selectVoiceForLanguage(voices, lang) {
    const targetLocale = (LOCALES[lang] || LOCALES.en).toLowerCase();
    const list = Array.isArray(voices) ? voices : [];
    let best = null;
    let bestScore = -1;
    for (const voice of list) {
      const score = scoreVoice(voice, lang, targetLocale);
      if (score > bestScore) {
        bestScore = score;
        best = voice;
      }
    }
    if (!best) return { voice: null, exactLocale: false };
    return {
      voice: best,
      exactLocale: normalizeLocale(best.lang) === targetLocale
    };
  }

  function splitTextIntoChunks(text, maxChars = CHUNK_TARGET_CHARS) {
    if (!text) return [];
    if (text.length <= maxChars) return [text];

    const rawSegments = text
      .split(/\n+|(?<=[.!?।])\s+/)
      .map(s => s.trim())
      .filter(Boolean);

    const chunks = [];
    let current = '';

    const pushPiece = piece => {
      if (!piece) return;
      if (!current) {
        current = piece;
      } else if ((current.length + 1 + piece.length) <= maxChars) {
        current += ' ' + piece;
      } else {
        chunks.push(current);
        current = piece;
      }
    };

    for (const segment of rawSegments) {
      if (segment.length <= maxChars) {
        pushPiece(segment);
        continue;
      }
      const words = segment.split(/\s+/);
      for (const word of words) {
        if (word.length > maxChars) {
          if (current) { chunks.push(current); current = ''; }
          for (let i = 0; i < word.length; i += maxChars) {
            chunks.push(word.slice(i, i + maxChars));
          }
        } else {
          pushPiece(word);
        }
      }
    }
    if (current) chunks.push(current);
    return chunks;
  }

  function splitSpeechQueueChunks(text) {
    if (!text) return [];
    if (text.length <= 160) return [text];

    const sentences = text
      .split(/\n+|(?<=[.!?।])\s+/)
      .map(s => s.trim())
      .filter(Boolean);

    if (sentences.length <= 1) return splitTextIntoChunks(text, 420);

    // Keep the first chunk short (first sentence) so audio starts quickly,
    // then group remaining sentences into medium chunks prefetched in the background.
    const first = sentences[0].length <= 180 ? sentences[0] : splitTextIntoChunks(sentences[0], 140)[0];
    const restText = sentences[0].length <= 180
      ? sentences.slice(1).join(' ')
      : `${sentences[0].slice(first.length).trim()} ${sentences.slice(1).join(' ')}`.trim();

    const chunks = [first];
    if (restText) {
      chunks.push(...splitTextIntoChunks(restText, 420));
    }
    return chunks.filter(Boolean);
  }

  function getApiBaseUrl() {
    if (window.API?.BASE_URL) return window.API.BASE_URL;
    if (window.location?.origin && window.location.origin !== 'null' && String(window.location.protocol || '').startsWith('http')) {
      return `${window.location.origin}/api`;
    }
    return '';
  }

  function getAuthToken() {
    if (window.API?.getToken) return window.API.getToken() || '';
    try { return localStorage.getItem('token') || ''; } catch (_) { return ''; }
  }

  function canUseServerTts() {
    return Boolean(typeof fetch === 'function' && typeof window.Audio === 'function' && getApiBaseUrl() && getAuthToken());
  }

  function getCachedAudioBlob(cacheKey) {
    if (!audioBlobCache.has(cacheKey)) return null;
    const entry = audioBlobCache.get(cacheKey);
    audioBlobCache.delete(cacheKey);
    audioBlobCache.set(cacheKey, entry);
    return entry;
  }

  function setCachedAudioBlob(cacheKey, entry) {
    if (!entry?.blob) return;
    if (audioBlobCache.has(cacheKey)) audioBlobCache.delete(cacheKey);
    while (audioBlobCache.size >= MAX_AUDIO_CACHE_ENTRIES) {
      const oldest = audioBlobCache.keys().next().value;
      if (!oldest) break;
      audioBlobCache.delete(oldest);
    }
    audioBlobCache.set(cacheKey, entry);
  }

  function clearInlineNotice(controls) {
    if (controls?.notice) {
      controls.notice.textContent = '';
      controls.notice.hidden = true;
    }
  }

  function showNotice(message, type = 'info', controls = null) {
    window.Utils?.showToast?.(message, type, 5500);
    if (controls?.group && typeof document?.createElement === 'function') {
      if (!controls.notice) {
        const notice = document.createElement('div');
        notice.className = 'speech-notice';
        notice.setAttribute('role', 'status');
        notice.setAttribute('aria-live', 'polite');
        controls.group.append(notice);
        controls.notice = notice;
      }
      controls.notice.textContent = message;
      controls.notice.hidden = false;
    }
  }

  function releaseAudioElement() {
    for (const controller of activeFetchControllers) {
      try { controller.abort(); } catch (_) {}
    }
    activeFetchControllers.clear();
    if (activeAudio) {
      const audio = activeAudio;
      activeAudio = null;
      audio.onended = null;
      audio.onerror = null;
      try { audio.pause?.(); } catch (_) {}
      try { audio.currentTime = 0; } catch (_) {}
    }
    if (activeAudioUrl) {
      try { window.URL?.revokeObjectURL?.(activeAudioUrl); } catch (_) {}
      activeAudioUrl = null;
    }
  }

  function stopSpeech() {
    playbackGeneration++;
    playbackState = 'idle';
    activePlaybackMode = null;
    const previous = activeControls;
    activeControls = null;
    activeUtterance = null;
    releaseAudioElement();
    if (previous) updateControls(previous, 'idle');
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  }

  function updateControls(controls, state) {
    controls.pause.disabled = state !== 'playing';
    controls.resume.disabled = state !== 'paused';
    controls.stop.disabled = state === 'idle';
    controls.listen.setAttribute('aria-pressed', state === 'playing' || state === 'paused' ? 'true' : 'false');
    controls.pause.hidden = state === 'paused';
    controls.resume.hidden = state !== 'paused';
    if (state === 'idle' && controls.listenLabel) {
      controls.listen.textContent = controls.listenLabel;
      controls.listen.classList?.remove('is-loading');
    }
  }

  async function availableVoices() {
    let voices = window.speechSynthesis?.getVoices?.() || [];
    if (voices.length) return voices;
    if (!window.speechSynthesis) return [];
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 1200);
      window.speechSynthesis.addEventListener?.('voiceschanged', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    return window.speechSynthesis?.getVoices?.() || [];
  }

  async function fetchServerTtsAudio(cleanedText, lang, rate, signal) {
    const cacheKey = `${lang}|${rate}|${cleanedText}`;
    const cachedEntry = getCachedAudioBlob(cacheKey);
    if (cachedEntry) return { ok: true, blob: cachedEntry.blob, provider: cachedEntry.provider };

    const apiBase = getApiBaseUrl();
    let token = getAuthToken();
    const requestOnce = authToken => fetch(`${apiBase}/ai/tts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({ text: cleanedText, language: lang, rate }),
      signal
    });

    try {
      let response = await requestOnce(token);
      if (response.status === 401 && window.API?.refreshAccessToken) {
        const refreshed = await window.API.refreshAccessToken();
        if (refreshed) {
          token = getAuthToken();
          response = await requestOnce(token);
        }
      }
      if (!response.ok) {
        let code = response.status === 503 ? 'TTS_NOT_CONFIGURED' : 'TTS_ERROR';
        let message = '';
        try {
          const payload = await response.json();
          if (payload?.code) code = payload.code;
          if (payload?.message) message = payload.message;
        } catch (_) {}
        return { ok: false, status: response.status, code, message };
      }
      const provider = response.headers?.get?.('X-TTS-Provider') || 'google-cloud-tts';
      const blob = await response.blob();
      if (!blob || (typeof blob.size === 'number' && blob.size === 0)) {
        return { ok: false, status: 502, code: 'EMPTY_AUDIO', message: 'Empty audio response' };
      }
      setCachedAudioBlob(cacheKey, { blob, provider });
      return { ok: true, blob, provider };
    } catch (err) {
      if (err?.name === 'AbortError') {
        return { ok: false, aborted: true, code: 'ABORTED' };
      }
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: err?.message || 'Network error' };
    }
  }

  function startTrackedFetch(chunkText, lang, rate) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) activeFetchControllers.add(controller);
    return fetchServerTtsAudio(chunkText, lang, rate, controller?.signal).finally(() => {
      if (controller) activeFetchControllers.delete(controller);
    });
  }

  async function playAudioBlobElement(blob, provider, lang, controls, generation, onEnded) {
    if (generation !== playbackGeneration) return false;
    const objectUrl = window.URL?.createObjectURL ? window.URL.createObjectURL(blob) : '';
    if (!objectUrl) return false;

    if (activeAudioUrl) {
      try { window.URL?.revokeObjectURL?.(activeAudioUrl); } catch (_) {}
      activeAudioUrl = null;
    }

    const audio = new window.Audio(objectUrl);
    if (provider === 'gemini-tts') {
      audio.playbackRate = preferences.rate;
    }
    activePlaybackMode = 'audio';
    activeAudio = audio;
    activeAudioUrl = objectUrl;

    audio.onended = () => {
      if (generation !== playbackGeneration || activeAudio !== audio) return;
      if (typeof onEnded === 'function') onEnded();
      else stopSpeech();
    };
    audio.onerror = () => {
      if (generation !== playbackGeneration || activeAudio !== audio) return;
      stopSpeech();
      showNotice(translate('failed', lang), 'warning', controls);
    };

    try {
      await audio.play();
      return true;
    } catch (err) {
      if (generation !== playbackGeneration) return true;
      stopSpeech();
      const noticeKey = err?.name === 'NotAllowedError' ? 'autoplayBlocked' : 'failed';
      showNotice(translate(noticeKey, lang), err?.name === 'NotAllowedError' ? 'info' : 'warning', controls);
      return true;
    }
  }

  async function playServerAudioQueue(chunks, lang, controls, generation, firstChunkPromise = null) {
    if (!chunks.length || generation !== playbackGeneration) return { ok: false };

    const chunkPromises = new Array(chunks.length);
    chunkPromises[0] = firstChunkPromise || startTrackedFetch(chunks[0], lang, preferences.rate);

    const ensurePrefetch = idx => {
      if (idx < chunks.length && !chunkPromises[idx] && generation === playbackGeneration) {
        chunkPromises[idx] = startTrackedFetch(chunks[idx], lang, preferences.rate);
      }
    };

    const firstResult = await chunkPromises[0];
    if (generation !== playbackGeneration || firstResult.aborted) return { ok: true, aborted: true };
    if (!firstResult.ok) return { ok: false, failure: firstResult };

    controls.listen.classList?.remove('is-loading');
    if (controls.listenLabel) controls.listen.textContent = controls.listenLabel;

    // Immediately start prefetching the second chunk while the first plays.
    ensurePrefetch(1);

    const playIndex = async idx => {
      if (generation !== playbackGeneration) return;
      if (idx >= chunks.length) {
        if (activeControls === controls) stopSpeech();
        return;
      }

      ensurePrefetch(idx);
      const result = await chunkPromises[idx];
      if (generation !== playbackGeneration || result.aborted) return;
      if (!result.ok) {
        stopSpeech();
        showNotice(translate('failed', lang), 'warning', controls);
        return;
      }

      ensurePrefetch(idx + 1);
      await playAudioBlobElement(result.blob, result.provider, lang, controls, generation, () => {
        playIndex(idx + 1);
      });
    };

    await playIndex(0);
    return { ok: true };
  }

  async function playBrowserSpeech(cleanedText, lang, controls, generation, serverFailure) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
      stopSpeech();
      const msgKey = serverFailure?.code === 'TTS_NOT_CONFIGURED' ? 'serverUnavailable' : 'unavailable';
      showNotice(translate(msgKey, lang), 'warning', controls);
      return;
    }

    const voices = await availableVoices();
    if (generation !== playbackGeneration) return;

    const selection = selectVoiceForLanguage(voices, lang);
    if (!selection.voice) {
      stopSpeech();
      const msgKey = serverFailure?.code === 'TTS_NOT_CONFIGURED'
        ? 'serverUnavailable'
        : (serverFailure ? 'failed' : 'voiceMissing');
      showNotice(translate(msgKey, lang), 'warning', controls);
      return;
    }

    activePlaybackMode = 'browser';
    const chunks = splitTextIntoChunks(cleanedText, CHUNK_TARGET_CHARS);
    const targetLocale = LOCALES[lang] || LOCALES.en;

    const speakChunk = index => {
      if (generation !== playbackGeneration) return;
      if (index >= chunks.length) {
        if (activeControls === controls) stopSpeech();
        return;
      }
      const utterance = new window.SpeechSynthesisUtterance(chunks[index]);
      utterance.lang = targetLocale;
      utterance.voice = selection.voice;
      utterance.rate = preferences.rate;
      utterance.pitch = 1;
      utterance.volume = 1;
      activeUtterance = utterance;

      utterance.onend = () => {
        if (generation !== playbackGeneration || activeUtterance !== utterance) return;
        speakChunk(index + 1);
      };
      utterance.onerror = event => {
        if (generation !== playbackGeneration || activeUtterance !== utterance) return;
        stopSpeech();
        if (event?.error !== 'canceled' && event?.error !== 'interrupted') {
          showNotice(translate('failed', lang), 'warning', controls);
        }
      };
      window.speechSynthesis.speak(utterance);
    };

    speakChunk(0);
  }

  async function play(text, explicitLang, controls, preflight = null) {
    const cleanedText = cleanTextForSpeech(text).slice(0, MAX_SPEECH_CHARS);
    const lang = resolveSpeechLanguage(explicitLang, cleanedText);
    const hasBrowserTts = Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance);
    const hasServerTts = canUseServerTts();

    if (!hasServerTts && !hasBrowserTts) {
      showNotice(translate('unavailable', lang), 'warning', controls);
      return;
    }

    const keepPreflight = preflight && preflight.generation === playbackGeneration;
    if (!keepPreflight) stopSpeech();
    if (!cleanedText) return;

    clearInlineNotice(controls);
    const generation = playbackGeneration;
    activeControls = controls;
    playbackState = 'playing';
    updateControls(controls, 'playing');

    let serverFailure = null;
    if (hasServerTts) {
      controls.listen.classList?.add('is-loading');
      controls.listen.textContent = '⏳ ...';
      let chunks = splitSpeechQueueChunks(cleanedText);
      let firstChunkPromise = null;
      if (keepPreflight && preflight.firstChunk && preflight.firstPromise) {
        const remaining = cleanedText.startsWith(preflight.firstChunk)
          ? cleanedText.slice(preflight.firstChunk.length).trim()
          : '';
        if (cleanedText.startsWith(preflight.firstChunk)) {
          chunks = remaining ? [preflight.firstChunk, ...splitTextIntoChunks(remaining, 420)] : [preflight.firstChunk];
          firstChunkPromise = preflight.firstPromise;
        }
      }

      const queueResult = await playServerAudioQueue(chunks, lang, controls, generation, firstChunkPromise);
      controls.listen.classList?.remove('is-loading');
      if (controls.listenLabel) controls.listen.textContent = controls.listenLabel;
      if (generation !== playbackGeneration || queueResult.aborted) return;
      if (queueResult.ok) return;
      serverFailure = queueResult.failure;
    }

    await playBrowserSpeech(cleanedText, lang, controls, generation, serverFailure);
  }

  function createStreamSession(language) {
    if (!preferences.autoRead || !canUseServerTts()) return null;
    stopSpeech();
    const generation = playbackGeneration;
    let firstChunk = null;
    let firstPromise = null;

    return {
      pushText(partialRawText) {
        if (firstPromise || generation !== playbackGeneration) return;
        const cleaned = cleanTextForSpeech(partialRawText).slice(0, MAX_SPEECH_CHARS);
        if (!cleaned) return;
        const sentenceBreak = cleaned.search(/[.!?।]\s|\n/);
        const endsSentenceWithSpace = /[.!?।]\s+$/.test(String(partialRawText || ''));
        if (sentenceBreak > 18) {
          firstChunk = cleaned.slice(0, sentenceBreak + 1).trim();
        } else if (endsSentenceWithSpace && cleaned.length > 18) {
          firstChunk = cleaned;
        } else if (cleaned.length >= 130) {
          const spaceIdx = cleaned.lastIndexOf(' ', 130);
          if (spaceIdx > 40) firstChunk = cleaned.slice(0, spaceIdx).trim();
        }
        if (firstChunk) {
          const lang = resolveSpeechLanguage(language, firstChunk);
          firstPromise = startTrackedFetch(firstChunk, lang, preferences.rate);
        }
      },
      getPreflight() {
        if (!firstChunk || !firstPromise || generation !== playbackGeneration) return null;
        return { generation, firstChunk, firstPromise };
      }
    };
  }

  function addButton(group, text, className, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `btn btn-sm speech-control ${className}`;
    button.textContent = text;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', onClick);
    group.append(button);
    return button;
  }

  function addSettings() {
    const autoRead = document.getElementById('speech-auto-read');
    const rate = document.getElementById('speech-rate');
    if (autoRead) {
      autoRead.checked = preferences.autoRead;
      autoRead.addEventListener('change', () => { preferences.autoRead = autoRead.checked; savePreferences(); });
    }
    if (rate) {
      rate.value = String(preferences.rate);
      rate.addEventListener('change', () => { preferences.rate = Number(rate.value) || 1; savePreferences(); });
    }
    if (!globalListenersBound) {
      globalListenersBound = true;
      window.addEventListener?.('voiceStart', stopSpeech);
      document.addEventListener?.('voiceStart', stopSpeech);
      window.addEventListener?.('pagehide', stopSpeech, { once: true });
    }
  }

  window.SpeechReader = {
    configure: addSettings,
    stop: stopSpeech,
    isAutoReadEnabled: () => preferences.autoRead,
    cleanTextForSpeech,
    extractElementText,
    selectVoiceForLanguage,
    resolveSpeechLanguage,
    splitSpeechQueueChunks,
    createStreamSession,
    attach(container, getText, language, options = {}) {
      if (!container || container.querySelector('.speech-controls')) return;
      const lang = language || window.I18n?.getCurrentLanguage?.() || 'en';
      const group = document.createElement('div');
      group.className = 'speech-controls';
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', lang === 'mr' ? 'उत्तर ऐकण्याची नियंत्रणे' : lang === 'hi' ? 'उत्तर सुनने के नियंत्रण' : 'Answer audio controls');
      const readText = () => String(typeof getText === 'function' ? getText() : getText || '').trim();
      const labels = {
        listen: translate('listen', lang), pause: translate('pause', lang),
        resume: translate('resume', lang), stop: translate('stop', lang)
      };
      const controls = { group, listenLabel: labels.listen };
      controls.listen = addButton(group, labels.listen, 'speech-listen', labels.listen.replace(/^🔊\s*/, ''), () => play(readText(), language, controls));
      controls.pause = addButton(group, labels.pause, 'speech-pause', labels.pause.replace(/^⏸\s*/, ''), () => {
        if (activeControls !== controls || playbackState !== 'playing') return;
        if (activePlaybackMode === 'audio' && activeAudio) activeAudio.pause?.();
        else window.speechSynthesis?.pause?.();
        playbackState = 'paused';
        updateControls(controls, 'paused');
      });
      controls.resume = addButton(group, labels.resume, 'speech-resume', labels.resume.replace(/^[▶▶]\s*/, ''), () => {
        if (activeControls !== controls || playbackState !== 'paused') return;
        if (activePlaybackMode === 'audio' && activeAudio) {
          Promise.resolve(activeAudio.play?.()).catch(() => {
            if (activeControls === controls) {
              stopSpeech();
              showNotice(translate('failed', resolveSpeechLanguage(language, readText())), 'warning', controls);
            }
          });
        } else {
          window.speechSynthesis?.resume?.();
        }
        playbackState = 'playing';
        updateControls(controls, 'playing');
      });
      controls.stop = addButton(group, labels.stop, 'speech-stop', labels.stop.replace(/^⏹\s*/, ''), stopSpeech);

      const supported = Boolean((typeof fetch === 'function' && typeof window.Audio === 'function') || (window.speechSynthesis && window.SpeechSynthesisUtterance));
      if (!supported) {
        controls.listen.disabled = controls.pause.disabled = controls.resume.disabled = controls.stop.disabled = true;
        controls.listen.title = translate('unavailable', lang);
      } else {
        updateControls(controls, 'idle');
      }
      container.prepend(group);
      if (options.autoRead && preferences.autoRead && supported) play(readText(), language, controls, options.preflight || null);
    }
  };

  document.addEventListener('DOMContentLoaded', addSettings, { once: true });
})();
