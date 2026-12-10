(function () {
  'use strict';

  let activeButton = null;
  const locales = { en: 'en-IN', mr: 'mr-IN', hi: 'hi-IN' };

  function stop() {
    const button = activeButton;
    activeButton = null;
    if (button) {
      button.textContent = button.dataset.playLabel || '🔊 Listen';
      button.setAttribute('aria-pressed', 'false');
    }
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  }

  window.SpeechReader = {
    attach(container, getText, language) {
      if (!container || !window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
      const lang = language || window.I18n?.getCurrentLanguage?.() || 'en';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-sm speech-reader-btn';
      button.dataset.playLabel = lang === 'mr' ? '🔊 ऐका' : lang === 'hi' ? '🔊 सुनें' : '🔊 Listen';
      button.textContent = button.dataset.playLabel;
      button.setAttribute('aria-label', button.dataset.playLabel.replace('🔊 ', ''));
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => {
        if (activeButton === button && window.speechSynthesis.speaking) { stop(); return; }
        stop();
        const text = String(typeof getText === 'function' ? getText() : getText || '').trim();
        if (!text) return;
        const utterance = new SpeechSynthesisUtterance(text.slice(0, 12000));
        utterance.lang = locales[lang] || 'en-IN';
        const voice = window.speechSynthesis.getVoices().find(item => item.lang.toLowerCase().startsWith(utterance.lang.slice(0, 2)));
        if (voice) utterance.voice = voice;
        activeButton = button;
        button.textContent = lang === 'mr' ? '⏹ थांबवा' : lang === 'hi' ? '⏹ रोकें' : '⏹ Stop';
        button.setAttribute('aria-pressed', 'true');
        utterance.onend = () => { if (activeButton === button) stop(); };
        utterance.onerror = () => { if (activeButton === button) stop(); };
        window.speechSynthesis.speak(utterance);
      });
      container.prepend(button);
    }
  };
})();
