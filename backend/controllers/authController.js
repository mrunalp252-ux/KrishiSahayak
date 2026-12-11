const logger = require('../utils/logger');
const mongoose = require('mongoose');
const authService = require('../services/authService');
const googleAuthService = require('../services/googleAuthService');
const auditService = require('../services/auditService');
const emailService = require('../services/emailService');

exports.register = async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        success: false,
        message: 'Database service is currently unavailable. Please verify MONGODB_URI and MongoDB Atlas network access.'
      });
    }

    const payload = { ...req.body };
    if (!payload.mobile && payload.phone) {
      payload.mobile = payload.phone;
    }
    if (!payload.mobile || typeof payload.mobile !== 'string' || payload.mobile.trim() === '') {
      delete payload.mobile;
    } else {
      payload.mobile = payload.mobile.trim();
    }
    delete payload.phone;
    if (payload.preferredLanguage && !payload.language) {
      payload.language = payload.preferredLanguage;
    }
    delete payload.confirmPassword;
    delete payload.confirm_password;

    const user = await authService.register(payload);
    const accessToken = authService.generateAccessToken(user);
    const refreshToken = authService.generateRefreshToken(user);

    // Store refresh token
    const User = require('../models/User');
    const dbUser = await User.findById(user._id);
    dbUser.addRefreshToken(refreshToken, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
    await dbUser.save();

    await auditService.log({
      user: user._id,
      userName: user.name,
      action: 'login',
      resource: 'User',
      details: 'New user registered',
      ip: req.ip,
      userAgent: req.get('User-Agent')
    });

    emailService.sendWelcome(user.email, user.name).catch(err => {
      logger.error('Failed to send welcome email:', err);
    });

    return res.status(201).json({
      success: true,
      message: 'Registration successful',
      token: accessToken,
      accessToken,
      refreshToken,
      user,
      data: { user, accessToken, refreshToken }
    });
  } catch (err) {
    logger.error('Registration error:', err);
    const statusCode = err.statusCode || 400;
    return res.status(statusCode).json({ success: false, message: err.message });
  }
};

exports.login = async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        success: false,
        message: 'Database service is currently unavailable. Please verify MONGODB_URI and MongoDB Atlas network access.'
      });
    }

    const { email, password } = req.body;
    const result = await authService.login(email, password);

    await auditService.log({
      user: result.user._id,
      userName: result.user.name,
      action: 'login',
      resource: 'Auth',
      details: 'User logged in',
      ip: req.ip,
      userAgent: req.get('User-Agent')
    });

    return res.json({
      success: true,
      message: 'Login successful',
      token: result.accessToken,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      user: result.user,
      data: result
    });
  } catch (err) {
    // Log failed login attempt
    await auditService.log({
      action: 'login_failed',
      resource: 'Auth',
      details: `Failed login attempt for: ${req.body.email}`,
      ip: req.ip,
      userAgent: req.get('User-Agent')
    }).catch(() => {});

    const statusCode = err.statusCode || 401;
    return res.status(statusCode).json({ success: false, message: err.message });
  }
};

exports.refreshToken = async (req, res) => {
  try {
    const token = req.body.token || req.body.refreshToken;
    if (!token) {
      return res.status(400).json({ success: false, message: 'Refresh token is required' });
    }
    const result = await authService.refreshToken(token);
    return res.json({
      success: true,
      message: 'Token refreshed',
      data: result
    });
  } catch (err) {
    const statusCode = err.statusCode || 401;
    return res.status(statusCode).json({ success: false, message: err.message });
  }
};

exports.logout = async (req, res) => {
  try {
    if (req.user) {
      await authService.logout(req.user._id, req.body.refreshToken).catch(() => {});

      await auditService.log({
        user: req.user._id,
        userName: req.user.name,
        action: 'logout',
        resource: 'Auth',
        details: 'User logged out',
        ip: req.ip,
        userAgent: req.get('User-Agent')
      }).catch(() => {});
    }

    return res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) {
    logger.error('Logout error:', err);
    return res.json({ success: true, message: 'Logged out successfully' });
  }
};

exports.forgotPassword = async (req, res) => {
  try {
    const token = await authService.forgotPassword(req.body.email);
    if (token) {
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      emailService.sendPasswordReset(req.body.email, token, frontendUrl).catch(err => {
        logger.error('Failed to send reset email:', err);
      });
    }
    // Always return same message to prevent email enumeration
    return res.json({
      success: true,
      message: 'If that email is registered, a password reset link has been sent.'
    });
  } catch (err) {
    logger.error('Forgot password error:', err);
    return res.json({
      success: true,
      message: 'If that email is registered, a password reset link has been sent.'
    });
  }
};

exports.resetPassword = async (req, res) => {
  try {
    await authService.resetPassword(req.body.token, req.body.password);

    await auditService.log({
      action: 'password_reset',
      resource: 'Auth',
      details: 'Password reset completed',
      ip: req.ip,
      userAgent: req.get('User-Agent')
    });

    return res.json({ success: true, message: 'Password reset successful' });
  } catch (err) {
    const statusCode = err.statusCode || 400;
    return res.status(statusCode).json({ success: false, message: err.message });
  }
};

exports.googleStatus = async (req, res) => {
  return res.json({
    success: true,
    configured: googleAuthService.isConfigured()
  });
};

exports.googleStart = async (req, res) => {
  const originPage = req.query.origin === 'register' ? 'register' : 'login';
  const language = ['en', 'mr', 'hi'].includes(req.query.language) ? req.query.language : 'en';
  try {
    if (!googleAuthService.isConfigured()) {
      return res.redirect(`/pages/${originPage}.html?auth_error=google_not_configured`);
    }
    const authUrl = googleAuthService.buildAuthorizationUrl(req, { originPage, language });
    return res.redirect(authUrl);
  } catch (err) {
    logger.error('Google OAuth start error:', err);
    return res.redirect(`/pages/${originPage}.html?auth_error=google_failed`);
  }
};

exports.googleCallback = async (req, res) => {
  let originPage = 'login';
  try {
    if (req.query.error) {
      return res.redirect(`/pages/${originPage}.html?auth_error=google_cancelled`);
    }
    if (mongoose.connection.readyState !== 1) {
      return res.redirect(`/pages/${originPage}.html?auth_error=service_unavailable`);
    }

    const stateData = googleAuthService.verifyStateToken(req.query.state);
    originPage = stateData.originPage;

    if (!req.query.code || typeof req.query.code !== 'string') {
      return res.redirect(`/pages/${originPage}.html?auth_error=google_failed`);
    }

    const profile = await googleAuthService.exchangeCodeForProfile(req.query.code, req);
    const result = await authService.loginWithGoogle({
      ...profile,
      language: stateData.language
    });

    await auditService.log({
      user: result.user._id,
      userName: result.user.name,
      action: 'login',
      resource: 'Auth',
      details: result.isNewUser ? 'New user registered via Google' : 'User logged in via Google',
      ip: req.ip,
      userAgent: req.get('User-Agent')
    }).catch(() => {});

    if (result.isNewUser) {
      emailService.sendWelcome(result.user.email, result.user.name).catch(err => {
        logger.error('Failed to send welcome email:', err);
      });
    }

    const exchangeCode = googleAuthService.createExchangeCode({
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      user: result.user,
      isNewUser: result.isNewUser
    });

    return res.redirect(`/pages/${originPage}.html#oauth_code=${encodeURIComponent(exchangeCode)}`);
  } catch (err) {
    logger.error('Google OAuth callback error:', err);
    const errorCode = err.statusCode === 403 ? 'account_disabled' : 'google_failed';
    return res.redirect(`/pages/${originPage}.html?auth_error=${errorCode}`);
  }
};

exports.googleExchange = async (req, res) => {
  try {
    const code = req.body?.code;
    const payload = googleAuthService.consumeExchangeCode(code);
    if (!payload) {
      return res.status(401).json({ success: false, message: 'Google sign-in session expired. Please try again.' });
    }
    return res.json({
      success: true,
      message: payload.isNewUser ? 'Registration successful' : 'Login successful',
      token: payload.accessToken,
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken,
      user: payload.user,
      isNewUser: payload.isNewUser,
      data: {
        user: payload.user,
        accessToken: payload.accessToken,
        refreshToken: payload.refreshToken,
        isNewUser: payload.isNewUser
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Unable to complete Google Sign-In.' });
  }
};
