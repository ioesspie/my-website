/**
 * Password hashing with Node's built-in scrypt (memory-hard KDF).
 * Used instead of the native `bcrypt` package so there are no native
 * build dependencies. Format: scrypt$<saltHex>$<hashHex>
 */
const crypto = require('crypto');

const KEYLEN = 64;
const PARAMS = { N: 16384, r: 8, p: 1 };

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, KEYLEN, PARAMS, (err, key) => {
      if (err) return reject(err);
      resolve(`scrypt$${salt.toString('hex')}$${key.toString('hex')}`);
    });
  });
}

function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return resolve(false);
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    crypto.scrypt(password, salt, expected.length, PARAMS, (err, key) => {
      if (err) return resolve(false);
      resolve(crypto.timingSafeEqual(key, expected));
    });
  });
}

module.exports = { hashPassword, verifyPassword };

