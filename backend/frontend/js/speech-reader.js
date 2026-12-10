(function () {
  'use strict';

  const STORAGE_KEY = 'krishiSpeechPreferences';
  const LOCALES = { en: 'en-IN', mr: 'mr-IN', hi: 'hi-IN' };
  const MAX_SPEECH_CHARS = 12000;
  const CHUNK_TARGET_CHARS = 220;
  let activeUtterance = null;
  let activeControls = null;
  let playbackGeneration = 0;
  let playbackState = 'idle';
  let preferences = readPreferences();
  let globalListenersBound = false;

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
        mr: 'या डिव्हाइसवर मराठी आवाज (mr-IN) उपलब्ध नाही. चुकीच्या उच्चाराऐवजी कृपया लिखित उत्तर वाचा किंवा डिव्हाइस सेटिंग्जमध्ये मराठी आवाज सुरू करा.',
        hi: 'इस डिवाइस पर हिंदी आवाज़ (hi-IN) उपलब्ध नहीं है। गलत उच्चारण के बजाय कृपया लिखित उत्तर पढ़ें या डिवाइस सेटिंग्स में हिंदी आवाज़ चालू करें।'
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

    // Strip embedded non-speech HTML blocks first, then preserve structural breaks and link labels.
    text = text
      .replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, '$1')
      .replace(/<img\b[^>]*alt=["']([^"']*)["'][^>]*>/gi, '$1')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|section|article)>/gi, '\n')
      .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^>]*)?>/g, ' ');
    text = decodeHtmlEntities(text);

    // Strip code fences and inline backticks without speaking syntax tokens.
    text = text
      .replace(/```[a-zA-Z0-9_-]*[ \t]*\n?/g, '\n')
      .replace(/```/g, '')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/`/g, '');

    // Keep meaningful link/image labels and drop raw URLs.
    text = text
      .replace(/!\[([^\]]*)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
      .replace(/<((?:https?:\/\/|ftp:\/\/)[^>]+)>/gi, '$1')
      .replace(/\b(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>()]+/gi, cleanBareUrl);

    // Strip emojis and decorative symbols so TTS does not read symbol names aloud.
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

  function stopSpeech() {
    playbackGeneration++;
    playbackState = 'idle';
    const previous = activeControls;
    activeControls = null;
    activeUtterance = null;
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
  }

  async function availableVoices() {
    let voices = window.speechSynthesis?.getVoices?.() || [];
    if (voices.length) return voices;
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 1200);
      window.speechSynthesis.addEventListener?.('voiceschanged', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    return window.speechSynthesis?.getVoices?.() || [];
  }

  async function play(text, explicitLang, controls) {
    const cleanedText = cleanTextForSpeech(text).slice(0, MAX_SPEECH_CHARS);
    const lang = resolveSpeechLanguage(explicitLang, cleanedText);
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
      showNotice(translate('unavailable', lang), 'warning', controls);
      return;
    }
    stopSpeech();
    if (!cleanedText) return;

    clearInlineNotice(controls);
    const generation = playbackGeneration;
    activeControls = controls;
    playbackState = 'playing';
    updateControls(controls, 'playing');

    const voices = await availableVoices();
    if (generation !== playbackGeneration) return;

    const selection = selectVoiceForLanguage(voices, lang);
    if (!selection.voice) {
      stopSpeech();
      showNotice(translate('voiceMissing', lang), 'warning', controls);
      return;
    }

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
      const controls = { group };
      controls.listen = addButton(group, labels.listen, 'speech-listen', labels.listen.replace(/^🔊\s*/, ''), () => play(readText(), language, controls));
      controls.pause = addButton(group, labels.pause, 'speech-pause', labels.pause.replace(/^⏸\s*/, ''), () => {
        if (activeControls !== controls || playbackState !== 'playing') return;
        window.speechSynthesis?.pause?.();
        playbackState = 'paused';
        updateControls(controls, 'paused');
      });
      controls.resume = addButton(group, labels.resume, 'speech-resume', labels.resume.replace(/^[▶▶]\s*/, ''), () => {
        if (activeControls !== controls || playbackState !== 'paused') return;
        window.speechSynthesis?.resume?.();
        playbackState = 'playing';
        updateControls(controls, 'playing');
      });
      controls.stop = addButton(group, labels.stop, 'speech-stop', labels.stop.replace(/^⏹\s*/, ''), stopSpeech);
      if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
        controls.listen.disabled = controls.pause.disabled = controls.resume.disabled = controls.stop.disabled = true;
        controls.listen.title = translate('unavailable', lang);
      } else {
        updateControls(controls, 'idle');
      }
      container.prepend(group);
      if (options.autoRead && preferences.autoRead && window.speechSynthesis) play(readText(), language, controls);
    }
  };

  document.addEventListener('DOMContentLoaded', addSettings, { once: true });
})();
