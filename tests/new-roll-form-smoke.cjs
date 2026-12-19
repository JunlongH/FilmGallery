// Run with npx electron tests/new-roll-form-smoke.cjs
const {app, BrowserWindow} = require('electron');
const {once} = require('events');
const http = require('http');
const assert = require('assert').strict;
const path = require('path');
const os = require('os');
const {bundle} = require('./fixtures/bundle-source-renderer.cjs');
app.setPath('userData',path.join(os.tmpdir(),`fg-new-roll-${process.pid}`));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const entry = `
 import React from 'react'; import {createRoot} from 'react-dom/client';
 import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
 import {MemoryRouter} from 'react-router-dom';
 import NewRollForm from './src/components/NewRollForm';
 const root=createRoot(document.getElementById('root'));
 root.render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter><NewRollForm /></MemoryRouter></QueryClientProvider>);
`;
app.whenReady().then(async () => {
  let writes=0, pending;
  const server=http.createServer((req,res) => {
    if(req.url==='/') return res.end('<div id="root"></div>');
    if(req.method==='POST' && req.url==='/api/rolls') { writes++; req.resume(); pending=res; return; }
    res.setHeader('Content-Type','application/json'); res.end(req.url.includes('film-items') ? '{"items":[]}' : '[]');
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const origin=`http://127.0.0.1:${server.address().port}`;
  const win=new BrowserWindow({show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  const js=src=>win.webContents.executeJavaScript(src);
  const wait=async predicate=>{ for(let i=0;i<200;i++){if(await js(`(${predicate})()`)) return; await new Promise(r=>setTimeout(r,25));} throw new Error(await js('document.body.innerText')); };
  try {
    await win.loadURL(origin); await js(await bundle(origin,entry));
    await wait("() => !!document.querySelector('form')");
    assert.doesNotMatch(await js('document.body.innerText'),/Two-step upload/);
    await js("const f=document.querySelector('form'); f.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); f.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));");
    await wait("() => document.querySelector('button[type=submit]').disabled");
    for(let i=0;i<100 && !pending;i++) await new Promise(r=>setTimeout(r,20));
    assert.equal(writes,1); assert.ok(pending);
    pending.writeHead(400,{'Content-Type':'application/json'}); pending.end(JSON.stringify({error:'Invalid scan',detail:'Unsupported format'}));
    await wait("() => document.body.innerText.includes('Unsupported format')");
    assert.match(await js('document.body.innerText'),/Invalid scan/);
    await wait("() => !document.querySelector('button[type=submit]').disabled");
    await win.loadURL(origin); await js(await bundle(origin,entry));
    await wait("() => !!document.querySelector('form')");
    pending = null;
    await js("document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
    for(let i=0;i<100 && !pending;i++) await new Promise(r=>setTimeout(r,20));
    assert.equal(writes,2); pending.writeHead(504, {'Content-Type':'application/json'}); pending.end(JSON.stringify({error:'Upload timeout'}));
    await wait("() => document.body.innerText.includes('\\u8bf7\\u5148\\u68c0\\u67e5\\u56fe\\u5e93')");
    assert.doesNotMatch(await js('document.body.innerText'),/OneDrive/);
    console.log('PASS new roll synchronous duplicate guard and server error detail');
  } finally { win.destroy(); await new Promise(resolve=>server.close(resolve)); }
}).then(()=>app.exit(0)).catch(error=>{console.error(error);app.exit(1)});
setTimeout(()=>app.exit(1),60000).unref();

