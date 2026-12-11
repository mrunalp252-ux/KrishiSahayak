const request = require('supertest');
const axios = require('axios');
const app = require('./setup');
const User = require('../models/User');
const googleAuthService = require('../services/googleAuthService');

describe('Google OAuth Authentication', () => {
  const envBackup = {};
  const ENV_KEYS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL'];

  beforeEach(async () => {
    await User.deleteMany({});
    googleAuthService.exchangeStore.clear();
    for (const key of ENV_KEYS) {
      envBackup[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (envBackup[key] === undefined) delete process.env[key];
      else process.env[key] = envBackup[key];
    }
  });

  it('reports unconfigured status and redirects safely when Google OAuth env vars are missing', async () => {
    const statusRes = await request(app).get('/api/auth/google/status');
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.body.configured).toBe(false);

    const startRes = await request(app).get('/api/auth/google?origin=login');
    expect(startRes.statusCode).toBe(302);
    expect(startRes.headers.location).toBe('/pages/login.html?auth_error=google_not_configured');
  });

  it('handles first-time Google registration, returning Google login, protected route, and logout', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'super-secret-google-client-secret';

    const statusRes = await request(app).get('/api/auth/google/status');
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.body.configured).toBe(true);

    const startRes = await request(app).get('/api/auth/google?origin=register&language=mr');
    expect(startRes.statusCode).toBe(302);
    const redirectUrl = new URL(startRes.headers.location);
    expect(redirectUrl.origin).toBe('https://accounts.google.com');
    expect(redirectUrl.searchParams.get('client_id')).toBe('test-google-client-id.apps.googleusercontent.com');
    const state = redirectUrl.searchParams.get('state');
    expect(state).toBeTruthy();

    jest.spyOn(axios, 'post').mockResolvedValue({
      data: { id_token: 'mock-id-token', access_token: 'mock-google-access' }
    });
    jest.spyOn(axios, 'get').mockResolvedValue({
      data: {
        aud: 'test-google-client-id.apps.googleusercontent.com',
        sub: 'google-sub-12345',
        email: 'ramesh.patil@gmail.com',
        name: 'Ramesh Patil',
        picture: 'https://example.com/avatar.jpg',
        email_verified: 'true'
      }
    });

    // 1. First-time Google registration callback
    const cbRes = await request(app).get(`/api/auth/google/callback?code=auth-code-1&state=${encodeURIComponent(state)}`);
    expect(cbRes.statusCode).toBe(302);
    expect(cbRes.headers.location).toMatch(/^\/pages\/register\.html#oauth_code=/);
    const exchangeCode = decodeURIComponent(cbRes.headers.location.split('#oauth_code=')[1]);

    // 2. Exchange one-time code for JWTs
    const exRes = await request(app).post('/api/auth/google/exchange').send({ code: exchangeCode });
    expect(exRes.statusCode).toBe(200);
    expect(exRes.body.isNewUser).toBe(true);
    expect(exRes.body.accessToken).toBeTruthy();
    expect(exRes.body.refreshToken).toBeTruthy();
    expect(exRes.body.user.email).toBe('ramesh.patil@gmail.com');
    expect(exRes.body.user.language).toBe('mr');
    expect(JSON.stringify(exRes.body)).not.toContain('super-secret-google-client-secret');

    // Replay of one-time code must fail
    const replayRes = await request(app).post('/api/auth/google/exchange').send({ code: exchangeCode });
    expect(replayRes.statusCode).toBe(401);

    // 3. Access protected route with Google-issued JWT
    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${exRes.body.accessToken}`);
    expect(meRes.statusCode).toBe(200);
    expect(meRes.body.user.email).toBe('ramesh.patil@gmail.com');

    // 4. Google-only user attempting password login gets clean 401
    const pwdLoginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'ramesh.patil@gmail.com', password: 'SomePassword123' });
    expect(pwdLoginRes.statusCode).toBe(401);

    // 5. Returning Google user login reuses existing MongoDB record
    const state2 = googleAuthService.createStateToken({ originPage: 'login', language: 'en' });
    const cbRes2 = await request(app).get(`/api/auth/google/callback?code=auth-code-2&state=${encodeURIComponent(state2)}`);
    const exchangeCode2 = decodeURIComponent(cbRes2.headers.location.split('#oauth_code=')[1]);
    const exRes2 = await request(app).post('/api/auth/google/exchange').send({ code: exchangeCode2 });
    expect(exRes2.statusCode).toBe(200);
    expect(exRes2.body.isNewUser).toBe(false);
    expect(exRes2.body.user._id).toBe(exRes.body.user._id);
    expect(await User.countDocuments({ email: 'ramesh.patil@gmail.com' })).toBe(1);

    // 6. Logout revokes refresh token
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${exRes2.body.accessToken}`)
      .send({ refreshToken: exRes2.body.refreshToken });
    expect(logoutRes.statusCode).toBe(200);

    const refreshAfterLogout = await request(app)
      .post('/api/auth/refresh-token')
      .send({ refreshToken: exRes2.body.refreshToken });
    expect(refreshAfterLogout.statusCode).toBe(401);
  });

  it('links Google sign-in to an existing email/password user while preserving password login', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'super-secret-google-client-secret';

    await request(app).post('/api/auth/register').send({
      name: 'Existing Farmer',
      email: 'existing@gmail.com',
      password: 'Password123!',
      role: 'farmer'
    });

    jest.spyOn(axios, 'post').mockResolvedValue({ data: { id_token: 'mock-id-token' } });
    jest.spyOn(axios, 'get').mockResolvedValue({
      data: {
        aud: 'test-google-client-id.apps.googleusercontent.com',
        sub: 'google-sub-existing',
        email: 'existing@gmail.com',
        name: 'Existing Farmer',
        email_verified: true
      }
    });

    const state = googleAuthService.createStateToken({ originPage: 'login', language: 'en' });
    const cbRes = await request(app).get(`/api/auth/google/callback?code=code-existing&state=${encodeURIComponent(state)}`);
    const exchangeCode = decodeURIComponent(cbRes.headers.location.split('#oauth_code=')[1]);
    const exRes = await request(app).post('/api/auth/google/exchange').send({ code: exchangeCode });

    expect(exRes.statusCode).toBe(200);
    expect(exRes.body.isNewUser).toBe(false);

    // Local email/password login still works
    const localLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'existing@gmail.com', password: 'Password123!' });
    expect(localLogin.statusCode).toBe(200);
    expect(localLogin.body.accessToken).toBeTruthy();
  });

  it('rejects invalid OAuth state and cancelled Google consent safely', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'super-secret-google-client-secret';

    const cancelledRes = await request(app).get('/api/auth/google/callback?error=access_denied');
    expect(cancelledRes.statusCode).toBe(302);
    expect(cancelledRes.headers.location).toBe('/pages/login.html?auth_error=google_cancelled');

    const badStateRes = await request(app).get('/api/auth/google/callback?code=abc&state=tampered-state');
    expect(badStateRes.statusCode).toBe(302);
    expect(badStateRes.headers.location).toBe('/pages/login.html?auth_error=google_failed');
  });
});
