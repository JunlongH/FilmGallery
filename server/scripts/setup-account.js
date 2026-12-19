'use strict';
const { createAuthStore } = require('../utils/auth-account');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  input += chunk;
  if (input.length > 16384) { console.error('Input too large'); process.exit(1); }
});
process.stdin.on('end', () => {
  try {
    const { username, password } = JSON.parse(input);
    createAuthStore().createAccount(password, username);
    console.log('Account created');
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'Account already exists; no changes made' : `Account creation failed: ${error.message}`);
    process.exitCode = 1;
  }
});
