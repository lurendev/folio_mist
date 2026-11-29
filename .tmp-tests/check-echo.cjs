// 回声字验证：起雾 14 秒，统计主字/回声字数量并截图；结束后精确还原进度。
const http = require('http');
const fs = require('fs');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => resolve(JSON.parse(data)));
    }).on('error', reject);
  });
}

function patch(id, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(`http://127.0.0.1:4173/api/books/${id}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, res => {
      let s = '';
      res.on('data', c => (s += c));
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = reject;
  });
}

let messageId = 0;
function send(ws, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    const onMessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.id === id) {
        ws.removeEventListener('message', onMessage);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  // 0. 记录测试前进度（实际选中的书，不写死某一本）
  const libBefore = await getJson('http://127.0.0.1:4173/api/library');
  const targetId = libBefore.selectedId;
  const before = libBefore.books.find(b => b.id === targetId);
  console.log('before:', JSON.stringify({ words: before.words, pages: before.pages, elapsed: before.elapsed }));

  const pages = await getJson('http://127.0.0.1:9225/json');
  const page = pages.find(p => p.type === 'page');
  const ws = await connect(page.webSocketDebuggerUrl);
  await send(ws, 'Page.enable');
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 1440, height: 760, deviceScaleFactor: 1, mobile: false });
  await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4173' });
  await sleep(2400);

  // 1. 切夜间（贴近用户截图场景），检查 JS 是否报错
  await send(ws, 'Runtime.evaluate', { expression: `if (document.body.dataset.theme !== 'night') document.getElementById('themeToggle').click()` });
  await sleep(1000);
  const errCheck = await send(ws, 'Runtime.evaluate', { expression: `typeof spawnEcho === 'function' && typeof spawnWord === 'function'`, returnByValue: true });
  console.log('functions ok:', errCheck.result.value);

  // 2. 起雾 28 秒（接近稳态）
  await send(ws, 'Runtime.evaluate', { expression: `document.getElementById('powerButton').click()` });
  await sleep(28000);
  const counts = await send(ws, 'Runtime.evaluate', {
    expression: `({total: document.querySelectorAll('.word-particle').length, echo: document.querySelectorAll('.word-particle.echo').length})`,
    returnByValue: true
  });
  console.log('particles:', JSON.stringify(counts.result.value));
  const shot = await send(ws, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('d:/Git_CangKu_2026/shuben_wuhuaqi/.tmp-tests/echo-night.png', Buffer.from(shot.data, 'base64'));
  console.log('saved echo-night.png');

  // 3. 停止 + 清场 + 还原进度
  await send(ws, 'Runtime.evaluate', { expression: `document.getElementById('powerButton').click()` });
  await sleep(1600);
  await send(ws, 'Page.navigate', { url: 'about:blank' });
  await sleep(3000);
  ws.close();
  await patch(targetId, { words: before.words, pages: before.pages, elapsed: before.elapsed, selected: true });
  const libAfter = await getJson('http://127.0.0.1:4173/api/library');
  const after = libAfter.books.find(b => b.id === targetId);
  const ok = after.words === before.words && after.pages === before.pages && after.elapsed === before.elapsed;
  console.log('restored:', JSON.stringify({ words: after.words, pages: after.pages, elapsed: after.elapsed }), ok ? 'OK' : 'MISMATCH');
  process.exit(ok ? 0 : 1);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
