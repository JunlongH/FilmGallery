const { chromium } = require('playwright');
(async () => {
  const origin = `http://127.0.0.1:${process.env.FG_TEST_PORT || '3000'}`;
  const browser = await chromium.launch({ headless: true, ...(process.env.FG_TEST_BROWSER ? { executablePath: process.env.FG_TEST_BROWSER } : {}) });
  try {
    const page = await browser.newPage(); const calls = [];
    await page.route('http://127.0.0.1:4001/**', async route => {
      const req = route.request(), url = new URL(req.url()); calls.push([req.method(), url.pathname]);
      let body = {};
      if (url.pathname === '/api/auth/status') body = { ok: true, configured: false, can_setup: true };
      else if (url.pathname === '/api/auth/setup') body = { ok: true };
      else if (url.pathname === '/api/auth/login') body = { ok: true, token: 'interaction-test-token' };
      await route.fulfill({ status: url.pathname === '/api/auth/setup' ? 201 : 200,
        headers: { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Headers': 'content-type,authorization', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' },
        contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    const user = page.locator('input[autocomplete="username"]'), password = page.locator('input[type="password"]');
    await user.waitFor({ timeout: 30000 }); await user.fill('alice'); await password.fill('test-password-123');
    await page.getByRole('button', { name: /设置并登录/ }).click();
    await page.waitForFunction(() => Object.entries(localStorage).some(([key, value]) => key.startsWith('__fg_auth_token:') && value === 'interaction-test-token'));
    if (!calls.some(([m,p]) => m === 'POST' && p === '/api/auth/setup') || !calls.some(([m,p]) => m === 'POST' && p === '/api/auth/login')) throw new Error('Setup or login request missing');
    console.log('PASS desktop setup and login interaction');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });


