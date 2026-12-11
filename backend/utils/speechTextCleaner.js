'use strict';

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

function detectDevanagariLanguage(text) {
  const mrMarkers = /[ळऱॅ]|(?:^|\s)(?:आहे|आहेत|नाही|करावे|करा|तुम्ही|तुमच्या|पिकाची|शेतकरी|पाणी|फवारणी|साठी|किंवा|मध्ये|येते|होते|असते|शकता|द्या|घ्या|माहिती|उपाय|आपण)(?=\s|[.,!?;:।]|$)/g;
  const hiMarkers = /(?:^|\s)(?:है|हैं|नहीं|करें|आप|आपके|फसल|किसान|पानी|छिड़काव|लिए|या|में|होता|सकता|सकते|दें|लें|जानकारी|उपाय|कृपया|कीजिए)(?=\s|[.,!?;:।]|$)/g;
  const mrHits = (String(text || '').match(mrMarkers) || []).length;
  const hiHits = (String(text || '').match(hiMarkers) || []).length;
  return mrHits >= hiHits ? 'mr' : 'hi';
}

function splitUtf8Chunks(text, maxBytes = 3800) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return [clean];

  const segments = clean
    .split(/\n+|(?<=[.!?।])\s+/)
    .map(s => s.trim())
    .filter(Boolean);

  const chunks = [];
  let current = '';

  const pushPiece = piece => {
    if (!piece) return;
    const candidate = current ? `${current} ${piece}` : piece;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = piece;
    }
  };

  for (const segment of segments) {
    if (Buffer.byteLength(segment, 'utf8') <= maxBytes) {
      pushPiece(segment);
      continue;
    }
    const words = segment.split(/\s+/);
    for (const word of words) {
      if (Buffer.byteLength(word, 'utf8') <= maxBytes) {
        pushPiece(word);
        continue;
      }
      if (current) { chunks.push(current); current = ''; }
      let partial = '';
      for (const ch of word) {
        if (Buffer.byteLength(partial + ch, 'utf8') > maxBytes) {
          if (partial) chunks.push(partial);
          partial = ch;
        } else {
          partial += ch;
        }
      }
      if (partial) current = partial;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

module.exports = {
  cleanTextForSpeech,
  detectDevanagariLanguage,
  splitUtf8Chunks
};
