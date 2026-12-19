/** API key storage: Electron safeStorage or AES-GCM with a local key file. */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getDbPath } = require('../config/db-config');

function localKey(create = true) {
  const filename = path.join(path.dirname(getDbPath()), '.ai-key');
  if (create) {
    try { fs.writeFileSync(filename, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const key = fs.readFileSync(filename);
  if (key.length !== 32) throw new Error('Invalid AI encryption key file');
  return key;
}

let _safeStorage = null;
let _safeStorageAvailable = null;

function getSafeStorage() {
  if (_safeStorageAvailable !== null) return _safeStorage;
  try {
    const electron = require('electron');
    if (electron.safeStorage && electron.safeStorage.isEncryptionAvailable()) {
      _safeStorage = electron.safeStorage;
      _safeStorageAvailable = true;
    } else {
      _safeStorageAvailable = false;
    }
  } catch {
    _safeStorageAvailable = false;
  }
  return _safeStorageAvailable;
}

/**
 * 加密 API key（仅在 safeStorage 可用时调用）
 * @param {string} plaintext
 * @returns {string} base64 编码的密文，带 'enc:' 前缀标识
 */
function encryptApiKey(plaintext) {
  if (!plaintext) return null;
  if (!getSafeStorage()) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', localKey(), iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return 'aes:' + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
  }
  const encrypted = _safeStorage.encryptString(plaintext);
  return 'enc:' + Buffer.from(encrypted).toString('base64');
}

/**
 * 解密 API key
 * @param {string} stored — DB 中存储的值（可能带 'enc:' 前缀，也可能是历史明文）
 * @returns {string} 明文 key
 */
function decryptApiKey(stored) {
  if (!stored) return null;
  if (stored.startsWith('aes:')) {
    const data = Buffer.from(stored.slice(4), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', localKey(false), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  }
  // Legacy plaintext remains readable until it can be migrated.
  if (!stored.startsWith('enc:')) return stored;
  if (!getSafeStorage()) return null; // 密文但无法解密（环境变化）
  try {
    const buf = Buffer.from(stored.slice(4), 'base64');
    return _safeStorage.decryptString(buf);
  } catch {
    return null;
  }
}

/**
 * 当前是否支持 safeStorage 加密
 */
function isEncryptionAvailable() {
  return getSafeStorage();
}

module.exports = { encryptApiKey, decryptApiKey, isEncryptionAvailable };
