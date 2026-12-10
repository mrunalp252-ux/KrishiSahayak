const entries = require('../data/ai-faq.json');

function findAnswer(question) {
  const normalized = String(question || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  const match = entries
    .map(entry => ({ entry, score: entry.keywords.reduce((score, keyword) => score + (normalized.includes(keyword) ? keyword.split(' ').length : 0), 0) }))
    .sort((a, b) => b.score - a.score)[0];
  return match?.score ? match.entry.answer : null;
}

module.exports = { findAnswer };
