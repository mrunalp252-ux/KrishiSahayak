const test = require('node:test');
const assert = require('node:assert/strict');

function makeElement(tagName = 'div', props = {}) {
  return {
    tagName,
    nodeType: 1,
    className: props.className || '',
    children: [],
    childNodes: [],
    dataset: {},
    listeners: {},
    attributes: {},
    classList: { add() {}, remove() {} },
    disabled: false,
    hidden: false,
    textContent: props.textContent || '',
    value: '',
    checked: false,
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, handler) { this.listeners[name] = handler; },
    append(element) { this.children.push(element); this.childNodes.push(element); },
    prepend(element) { this.children.unshift(element); this.childNodes.unshift(element); },
    remove() { this.removed = true; },
    querySelector(selector) {
      if (selector === '.speech-controls') {
        return this.children.find(child => child.className === 'speech-controls') || null;
      }
      return null;
    },
    click() { this.listeners.click?.(); }
  };
}

function loadSpeechReader(options = {}) {
  const storage = new Map();
  const settings = { 'speech-auto-read': makeElement('input'), 'speech-rate': makeElement('select') };
  const spoken = [];
  const toasts = [];
  const windowListeners = {};
  const voices = options.voices ?? [
    { lang: 'en-GB', name: 'Microsoft George - English (United Kingdom)', default: true },
    { lang: 'en-IN', name: 'Microsoft Neerja Online (Natural) - English (India)' },
    { lang: 'mr-IN', name: 'Microsoft Aarohi Online (Natural) - Marathi (India)' },
    { lang: 'hi-IN', name: 'Google हिन्दी' }
  ];

  const synthesis = options.synthesisDisabled ? null : {
    speaking: false,
    paused: false,
    cancelCount: 0,
    getVoices: () => (typeof voices === 'function' ? voices() : voices),
    addEventListener: options.onVoicesEvent || (() => {}),
    speak(utterance) { spoken.push(utterance); this.speaking = true; },
    cancel() { this.speaking = false; this.paused = false; this.cancelCount += 1; },
    pause() { this.paused = true; },
    resume() { this.paused = false; }
  };

  global.window = {
    speechSynthesis: synthesis,
    SpeechSynthesisUtterance: options.synthesisDisabled ? undefined : class {
      constructor(text) { this.text = text; }
    },
    Audio: options.Audio,
    URL: options.URL,
    API: options.API,
    location: options.location,
    I18n: options.uiLang ? { getCurrentLanguage: () => options.uiLang } : undefined,
    Utils: { showToast(message, type) { toasts.push({ message, type }); } },
    addEventListener(name, handler) { (windowListeners[name] ||= []).push(handler); },
    dispatchEvent(event) { (windowListeners[event.type] || []).forEach(fn => fn(event)); }
  };
  if (options.fetch) global.fetch = options.fetch;
  else delete global.fetch;
  global.document = {
    createElement: tag => makeElement(tag),
    getElementById: id => settings[id] || null,
    addEventListener() {}
  };
  global.localStorage = {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value)
  };

  const speechReaderPath = require.resolve('../../../frontend/js/speech-reader.js');
  delete require.cache[speechReaderPath];
  require(speechReaderPath);

  return { storage, settings, spoken, toasts, synthesis, windowListeners };
}

test('speech controls honor language, speed, pause, resume, stop and opt-in auto-read', async () => {
  const { storage, settings, spoken, synthesis } = loadSpeechReader({
    voices: [{ lang: 'en-IN', default: true }, { lang: 'mr-IN' }, { lang: 'hi-IN' }]
  });

  window.SpeechReader.configure();
  assert.equal(settings['speech-auto-read'].checked, false, 'auto-read starts disabled');
  assert.equal(settings['speech-rate'].value, '1');
  settings['speech-rate'].value = '1.2';
  settings['speech-rate'].listeners.change();
  settings['speech-auto-read'].checked = true;
  settings['speech-auto-read'].listeners.change();
  assert.deepEqual(JSON.parse(storage.get('krishiSpeechPreferences')), { autoRead: true, rate: 1.2 });

  for (const [lang, expectedVoice] of [['en', 'en-IN'], ['mr', 'mr-IN'], ['hi', 'hi-IN']]) {
    const container = makeElement();
    window.SpeechReader.attach(container, `Answer in ${lang}`, lang);
    const controls = container.children[0].children;
    controls[0].click();
    await new Promise(resolve => setImmediate(resolve));
    const utterance = spoken.at(-1);
    assert.equal(utterance.lang, `${lang}-IN`);
    assert.equal(utterance.voice.lang, expectedVoice);
    assert.equal(utterance.rate, 1.2);
    controls[1].click();
    assert.equal(synthesis.paused, true);
    controls[2].click();
    assert.equal(synthesis.paused, false);
    controls[3].click();
    assert.equal(synthesis.speaking, false);
  }

  const autoContainer = makeElement();
  window.SpeechReader.attach(autoContainer, 'Automatic answer', 'en', { autoRead: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spoken.at(-1).text, 'Automatic answer');
  assert.equal(spoken.length, 4);
});

test('cleanTextForSpeech removes Markdown, URLs and symbols while preserving meaning and numbers', () => {
  loadSpeechReader();

  const marathiMarkdown = [
    '## 🌱 कापसावरील पिवळी पाने',
    '',
    '1. **नत्र कमतरता**: पानांवर पिवळेपणा दिसल्यास [युरिया खत](https://krishi.gov.in/urea) **25 किलो** प्रति एकर द्या.',
    '2. **फवारणी प्रमाण**: `NPK 19:19:19` **1.5 ग्रॅम** प्रति लिटर पाण्यात मिसळा.',
    '- अधिक माहितीसाठी https://pmkisan.gov.in/FarmerLogin पहा.',
    '• कीड नियंत्रण — शेताची नियमित पाहणी करा.'
  ].join('\n');

  const cleanedMr = window.SpeechReader.cleanTextForSpeech(marathiMarkdown);
  assert.ok(!cleanedMr.includes('#'), 'should strip # symbols');
  assert.ok(!cleanedMr.includes('*'), 'should strip * symbols');
  assert.ok(!cleanedMr.includes('`'), 'should strip backticks');
  assert.ok(!cleanedMr.includes('1. '), 'should strip numbered list prefix');
  assert.ok(!cleanedMr.includes('2. '), 'should strip numbered list prefix');
  assert.ok(!cleanedMr.includes('https://'), 'should strip raw URL protocol');
  assert.ok(!cleanedMr.includes('/urea'), 'should not speak raw link URL');
  assert.ok(!cleanedMr.includes('/FarmerLogin'), 'should not speak raw URL path');
  assert.ok(cleanedMr.includes('कापसावरील पिवळी पाने.'), 'heading gets natural pause');
  assert.ok(cleanedMr.includes('युरिया खत 25 किलो'), 'link text and numbers preserved');
  assert.ok(cleanedMr.includes('NPK 19:19:19 1.5 ग्रॅम'), 'decimal numbers and mixed language preserved');
  assert.ok(cleanedMr.includes('pmkisan.gov.in'), 'domain remains readable without raw URL path');

  const hindiMarkdown = [
    '### धान की फसल में रोग प्रबंधन',
    '१. **झुलसा रोग**: *ट्राइसाइक्लाज़ोल* 0.6 ग्राम प्रति लीटर पानी में मिलाएँ।',
    '२) [किसान पोर्टल](https://agricoop.nic.in/hi) देखें।'
  ].join('\n');
  const cleanedHi = window.SpeechReader.cleanTextForSpeech(hindiMarkdown);
  assert.ok(!cleanedHi.includes('#'));
  assert.ok(!cleanedHi.includes('१.'));
  assert.ok(!cleanedHi.includes('२)'));
  assert.ok(!cleanedHi.includes('https://'));
  assert.ok(cleanedHi.includes('धान की फसल में रोग प्रबंधन.'));
  assert.ok(cleanedHi.includes('झुलसा रोग: ट्राइसाइक्लाज़ोल 0.6 ग्राम'));
  assert.ok(cleanedHi.includes('किसान पोर्टल देखें।'));

  const htmlAndTable = [
    '<p><strong>Summary</strong>: Visit <a href="https://example.com/a/b">Crop Advisory</a></p>',
    '| Crop | Dose |',
    '| --- | --- |',
    '| Wheat | 45 kg |'
  ].join('\n');
  const cleanedEn = window.SpeechReader.cleanTextForSpeech(htmlAndTable);
  assert.ok(!cleanedEn.includes('<p>') && !cleanedEn.includes('<strong>') && !cleanedEn.includes('|'));
  assert.ok(cleanedEn.includes('Summary: Visit Crop Advisory.'));
  assert.ok(cleanedEn.includes('Wheat, 45 kg.'));
});

test('never falls back to en-GB for Marathi or Hindi and shows fallback notice when voice unavailable', async () => {
  const { spoken, toasts } = loadSpeechReader({
    voices: [
      { lang: 'en-GB', name: 'Microsoft George - English (United Kingdom)', default: true },
      { lang: 'en-US', name: 'Google US English' }
    ]
  });

  const mrContainer = makeElement();
  window.SpeechReader.attach(mrContainer, '## कापूस सल्ला\n1. पाणी द्या.', 'mr');
  const mrControls = mrContainer.children[0].children;
  mrControls[0].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(spoken.length, 0, 'must NOT call speak with en-GB for Marathi');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].type, 'warning');
  assert.ok(toasts[0].message.includes('मराठी आवाज'));
  assert.equal(mrControls[3].disabled, true, 'stop button returns to idle');

  const hiContainer = makeElement();
  window.SpeechReader.attach(hiContainer, '1. फसल की सिंचाई करें।', 'hi');
  hiContainer.children[0].children[0].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(spoken.length, 0, 'must NOT call speak with en-GB for Hindi');
  assert.equal(toasts.length, 2);
  assert.ok(toasts[1].message.includes('हिंदी आवाज़'));
});

test('selects best regional voice (mr-IN, hi-IN, en-IN), detects Devanagari when UI is en, and stops previous playback', async () => {
  const { spoken, synthesis, windowListeners } = loadSpeechReader({
    uiLang: 'en',
    voices: [
      { lang: 'en-GB', name: 'Microsoft George - English (United Kingdom)', default: true },
      { lang: 'en-IN', name: 'Microsoft Neerja Online (Natural) - English (India)' },
      { lang: 'mr_IN', name: 'Google मराठी' },
      { lang: 'hi-IN', name: 'Google हिन्दी' }
    ]
  });

  // Auto-detects Marathi Devanagari even when UI language is still 'en'
  const mrBubble = makeElement();
  window.SpeechReader.attach(mrBubble, '## पिकाची काळजी\n1. तुमच्या शेतात पाणी साचू देऊ नका.');
  mrBubble.children[0].children[0].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].lang, 'mr-IN');
  assert.equal(spoken[0].voice.name, 'Google मराठी');

  // Playing a second answer stops the first and resets its controls
  const enBubble = makeElement();
  window.SpeechReader.attach(enBubble, 'Apply balanced NPK fertilizer based on soil test.', 'en');
  const prevCancels = synthesis.cancelCount;
  enBubble.children[0].children[0].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(synthesis.cancelCount > prevCancels, 'cancels previous speech');
  assert.equal(spoken.at(-1).lang, 'en-IN');
  assert.equal(spoken.at(-1).voice.lang, 'en-IN');
  assert.equal(mrBubble.children[0].children[3].disabled, true, 'previous answer controls reset to idle');

  // Voice recording start event on window stops active TTS playback
  window.SpeechReader.configure();
  windowListeners.voiceStart?.forEach(fn => fn({ type: 'voiceStart' }));
  assert.equal(synthesis.speaking, false);
});

test('extractElementText excludes speaker controls, buttons, and navigation prompts', () => {
  loadSpeechReader();

  const card = {
    cloneNode() {
      const removed = [];
      const nodes = [
        { className: 'speech-controls', selectorMatch: '.speech-controls' },
        { className: 'btn', selectorMatch: '.btn' },
        { selectorMatch: '[data-speech-ignore]' }
      ];
      const textNode = { nodeType: 3, nodeValue: 'Crop: Cotton. Immediate Actions: Remove affected leaves.' };
      return {
        nodeType: 1,
        tagName: 'DIV',
        childNodes: [textNode],
        querySelectorAll() {
          return nodes.map(n => ({ remove() { removed.push(n.selectorMatch); } }));
        },
        removed
      };
    }
  };

  const extracted = window.SpeechReader.extractElementText(card);
  assert.equal(extracted.trim(), 'Crop: Cotton. Immediate Actions: Remove affected leaves.');
});

test('chunks long text cleanly and aborts remaining chunks on stop', async () => {
  const { spoken } = loadSpeechReader();
  const longText = [
    '1. First important step for soil preparation and deep ploughing before monsoon arrival.',
    '2. Second important step for selecting certified disease resistant seeds for sowing.',
    '3. Third important step for applying basal dose of organic compost and phosphorus fertilizer.',
    '4. Fourth important step for timely weeding and proper drainage management in the field.'
  ].join('\n');

  const container = makeElement();
  window.SpeechReader.attach(container, longText, 'en');
  const controls = container.children[0].children;
  controls[0].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(spoken.length === 1, 'starts with first chunk');
  const firstUtterance = spoken[0];
  firstUtterance.onend();
  assert.equal(spoken.length, 2, 'advances to second chunk on onend');

  // Stop mid-playback and verify old utterance onend cannot trigger more chunks
  controls[3].click();
  spoken[1].onend();
  assert.equal(spoken.length, 2, 'does not speak further chunks after stop');
});

test('uses server Cloud TTS for Marathi/Hindi/English and supports pause, resume and stop without device mr-IN voice', async () => {
  const fetchCalls = [];
  const audioInstances = [];
  const revokedUrls = [];

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.paused = true;
      this.currentTime = 0;
      audioInstances.push(this);
    }
    async play() { this.paused = false; this.playCount = (this.playCount || 0) + 1; }
    pause() { this.paused = true; }
  }

  const { spoken } = loadSpeechReader({
    voices: [{ lang: 'en-GB', name: 'Microsoft George - English (United Kingdom)', default: true }],
    API: { BASE_URL: 'https://example.test/api', getToken: () => 'jwt-token' },
    Audio: FakeAudio,
    URL: {
      createObjectURL: blob => `blob:${blob.size}`,
      revokeObjectURL: url => revokedUrls.push(url)
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
      return {
        ok: true,
        status: 200,
        async blob() { return { size: 1024, type: 'audio/mpeg' }; }
      };
    }
  });

  const mrContainer = makeElement();
  window.SpeechReader.attach(mrContainer, '## कापूस सल्ला\n1. **पाणी द्या** [माहिती](https://example.com)', 'mr');
  const controls = mrContainer.children[0].children;
  controls[0].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(spoken.length, 0, 'does not use browser en-GB fallback');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://example.test/api/ai/tts');
  assert.equal(fetchCalls[0].auth, 'Bearer jwt-token');
  assert.equal(fetchCalls[0].body.language, 'mr');
  assert.ok(!fetchCalls[0].body.text.includes('#'));
  assert.ok(!fetchCalls[0].body.text.includes('https://'));

  const audio = audioInstances[0];
  assert.equal(audio.paused, false);
  controls[1].click();
  assert.equal(audio.paused, true, 'pause pauses server audio');
  controls[2].click();
  assert.equal(audio.paused, false, 'resume plays server audio');
  controls[3].click();
  assert.equal(audio.paused, true, 'stop halts server audio');
  assert.equal(revokedUrls.length, 1);
});

test('falls back to matching browser voice on 503 for Hindi/English, but never uses en-GB for Marathi', async () => {
  const { spoken, toasts } = loadSpeechReader({
    voices: [
      { lang: 'en-GB', name: 'Microsoft George', default: true },
      { lang: 'hi-IN', name: 'Google हिन्दी' }
    ],
    API: { BASE_URL: 'https://example.test/api', getToken: () => 'jwt-token' },
    Audio: class { async play() {} pause() {} },
    URL: { createObjectURL: () => 'blob:1', revokeObjectURL() {} },
    fetch: async () => ({
      ok: false,
      status: 503,
      async json() { return { code: 'TTS_NOT_CONFIGURED', message: 'Not configured' }; }
    })
  });

  // Marathi has no mr-IN local voice and server returned 503 -> must NOT play en-GB or hi-IN
  const mrContainer = makeElement();
  window.SpeechReader.attach(mrContainer, 'कापसाची काळजी घ्या.', 'mr');
  mrContainer.children[0].children[0].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spoken.length, 0);
  assert.equal(toasts.length, 1);

  // Hindi HAS hi-IN local voice -> falls back cleanly to browser hi-IN
  const hiContainer = makeElement();
  window.SpeechReader.attach(hiContainer, 'गेहूँ की सिंचाई करें।', 'hi');
  hiContainer.children[0].children[0].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].lang, 'hi-IN');
  assert.equal(spoken[0].voice.lang, 'hi-IN');
});

test('queues multi-sentence server audio, prefetches next chunk, and starts preflight during streaming', async () => {
  const fetchCalls = [];
  const audioInstances = [];

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.paused = true;
      this.playbackRate = 1;
      audioInstances.push(this);
    }
    async play() { this.paused = false; }
    pause() { this.paused = true; }
  }

  const { settings } = loadSpeechReader({
    voices: [],
    API: { BASE_URL: 'https://example.test/api', getToken: () => 'jwt-token' },
    Audio: FakeAudio,
    URL: { createObjectURL: blob => `blob:${blob.id}`, revokeObjectURL() {} },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const id = fetchCalls.length + 1;
      fetchCalls.push(body);
      return {
        ok: true,
        status: 200,
        headers: { get: name => (name === 'X-TTS-Provider' ? 'gemini-tts' : null) },
        async blob() { return { id, size: 512, type: 'audio/wav' }; }
      };
    }
  });

  window.SpeechReader.configure();
  settings['speech-rate'].value = '1.2';
  settings['speech-rate'].listeners.change();
  settings['speech-auto-read'].checked = true;
  settings['speech-auto-read'].listeners.change();

  // Simulate streaming text arrival: first sentence completes before the rest of the answer
  const session = window.SpeechReader.createStreamSession('mr');
  assert.ok(session, 'stream session created when auto-read is enabled');
  session.pushText('कापसासाठी नत्र आणि पालाश आवश्यक आहे. ');
  assert.equal(fetchCalls.length, 1, 'starts fetching chunk 1 immediately on first sentence');

  const fullText = 'कापसासाठी नत्र आणि पालाश आवश्यक आहे. पेरणीच्या वेळी संतुलित बेसल डोस द्यावा आणि पाण्याचा निचरा योग्य ठेवावा. पिक वाढीच्या अवस्थेत युरियाचा हप्ता विभागून द्यावा आणि नियमित पाहणी करावी.';
  const bubble = makeElement();
  window.SpeechReader.attach(bubble, fullText, 'mr', {
    autoRead: true,
    preflight: session.getPreflight()
  });

  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(audioInstances.length, 1, 'first chunk starts playing immediately');
  assert.equal(audioInstances[0].playbackRate, 1.2, 'respects speaking speed for gemini-tts');
  assert.equal(fetchCalls.length, 2, 'prefetched second chunk in background without re-fetching chunk 1');

  audioInstances[0].onended();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(audioInstances.length, 2, 'second chunk plays immediately after first ends');

  bubble.children[0].children[3].click();
  assert.equal(audioInstances[1].paused, true, 'stop halts active audio');
});
