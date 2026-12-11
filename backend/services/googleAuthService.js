'use strict';

const crypto = require('crypto');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const jwtConfig = require('../config/jwt');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const EXCHANGE_CODE_TTL_MS = 2 * 60 * 1000;

class GoogleAuthService {
  constructor() {
    this.exchangeStore = new Map();
  }

  getClientId() {
    return (process.env.GOOGLE_CLIENT_ID || '').trim();
  }

  getClientSecret() {
    return (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  }

  isConfigured() {
    return Boolean(this.getClientId() && this.getClientSecret());
  }

  getRedirectUri(req) {
    const explicit = (process.env.GOOGLE_CALLBACK_URL || '').trim();
    if (explicit) return explicit;
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.get('host') || 'localhost:5000').split(',')[0].trim();
    return `${proto}://${host}/api/auth/google/callback`;
  }

  createStateToken({ originPage = 'login', language = 'en' } = {}) {
    const safeOrigin = originPage === 'register' ? 'register' : 'login';
    const safeLang = ['en', 'mr', 'hi'].includes(language) ? language : 'en';
    return jwt.sign(
      {
        type: 'google_oauth_state',
        nonce: crypto.randomBytes(16).toString('hex'),
        originPage: safeOrigin,
        language: safeLang
      },
      jwtConfig.secret,
      { expiresIn: '10m' }
    );
  }

  verifyStateToken(state) {
    if (!state || typeof state !== 'string') {
      const err = new Error('Missing OAuth state parameter');
      err.statusCode = 400;
      throw err;
    }
    try {
      const decoded = jwt.verify(state, jwtConfig.secret);
      if (decoded.type !== 'google_oauth_state') {
        throw new Error('Invalid state type');
      }
      return {
        originPage: decoded.originPage === 'register' ? 'register' : 'login',
        language: ['en', 'mr', 'hi'].includes(decoded.language) ? decoded.language : 'en'
      };
    } catch (_) {
      const err = new Error('Invalid or expired OAuth state');
      err.statusCode = 400;
      throw err;
    }
  }

  buildAuthorizationUrl(req, { originPage = 'login', language = 'en' } = {}) {
    const clientId = this.getClientId();
    if (!this.isConfigured()) {
      const err = new Error('Google Sign-In is not configured on the server.');
      err.statusCode = 503;
      throw err;
    }

    const state = this.createStateToken({ originPage, language });
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.getRedirectUri(req),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
      access_type: 'online'
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCodeForProfile(code, req) {
    const clientId = this.getClientId();
    const clientSecret = this.getClientSecret();
    if (!clientId || !clientSecret) {
      const err = new Error('Google Sign-In is not configured on the server.');
      err.statusCode = 503;
      throw err;
    }

    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: this.getRedirectUri(req),
      grant_type: 'authorization_code'
    }).toString();

    const tokenRes = await axios.post(GOOGLE_TOKEN_URL, body, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 15000
    });

    const { id_token: idToken, access_token: accessToken } = tokenRes.data || {};
    let profile = null;

    if (idToken) {
      const infoRes = await axios.get(GOOGLE_TOKENINFO_URL, {
        params: { id_token: idToken },
        timeout: 10000
      });
      const info = infoRes.data || {};
      if (info.aud !== clientId) {
        const err = new Error('Google token audience mismatch');
        err.statusCode = 401;
        throw err;
      }
      profile = {
        googleId: info.sub,
        email: info.email,
        name: info.name,
        picture: info.picture,
        emailVerified: info.email_verified === true || info.email_verified === 'true'
      };
    } else if (accessToken) {
      const userInfoRes = await axios.get(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 10000
      });
      const info = userInfoRes.data || {};
      profile = {
        googleId: info.sub,
        email: info.email,
        name: info.name,
        picture: info.picture,
        emailVerified: info.email_verified === true || info.email_verified === 'true'
      };
    }

    if (!profile || !profile.googleId || !profile.email || !profile.emailVerified) {
      const err = new Error('Google account did not provide a verified email address.');
      err.statusCode = 401;
      throw err;
    }

    return profile;
  }

  createExchangeCode(payload) {
    const now = Date.now();
    for (const [key, entry] of this.exchangeStore.entries()) {
      if (entry.expiresAt <= now) this.exchangeStore.delete(key);
    }
    const code = crypto.randomBytes(32).toString('hex');
    this.exchangeStore.set(code, {
      payload,
      expiresAt: now + EXCHANGE_CODE_TTL_MS
    });
    return code;
  }

  consumeExchangeCode(code) {
    if (!code || typeof code !== 'string') return null;
    const entry = this.exchangeStore.get(code);
    this.exchangeStore.delete(code);
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return entry.payload;
  }
}

module.exports = new GoogleAuthService();
module.exports.GoogleAuthService = GoogleAuthService;
