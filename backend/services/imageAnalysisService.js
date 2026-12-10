const aiService = require('./aiService');
const logger = require('../utils/logger');
const fs = require('fs');

class ImageAnalysisService {
  async analyze(filePath, mimeType, options = {}) {
    try {
      this.validateImageType(mimeType);
      const bytes = Buffer.isBuffer(filePath) ? filePath : fs.readFileSync(filePath);
      this.validateImageSignature(bytes, mimeType);
      if (bytes.length > 5 * 1024 * 1024) throw new Error('File too large. Maximum size is 5MB.');
      return await aiService.analyzeImage(filePath, mimeType, options);
    } catch (err) {
      logger.error('Image analysis error:', err.message);
      throw err;
    }
  }

  validateImageSignature(bytes, mimeType) {
    const signatures = {
      'image/jpeg': bytes => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
      'image/jpg': bytes => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
      'image/png': bytes => bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
      'image/webp': bytes => bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
    };
    if (!bytes?.length || !signatures[mimeType]?.(bytes)) {
      throw new Error('Image content does not match its file type. Choose a valid JPEG, PNG, or WebP image.');
    }
    return true;
  }

  async analyzePlantHealth(filePathOrBuffer, mimeType, options = {}) {
    return this.analyze(filePathOrBuffer, mimeType, options);
  }

  validateImageType(mimeType) {
    const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(mimeType)) {
      throw new Error('Invalid file type. Only JPEG, PNG, and WebP images are supported.');
    }
    return true;
  }

  validateImage(file) {
    this.validateImageType(file.mimetype);
    if (file.size > 5 * 1024 * 1024) {
      throw new Error('File too large. Maximum size is 5MB.');
    }
    return true;
  }
}

module.exports = new ImageAnalysisService();
