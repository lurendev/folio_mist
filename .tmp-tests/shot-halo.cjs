// 日间光圈验证：起雾 20 秒截图看墨晕效果，结束还原进度。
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

async function patch(id, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(`http://127.0.0.1:4173/api/books/${id}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, res => { res.on('end', () => resolve(res.statusCode)); });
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
  const libBefore = await getJson('http://127.0.0.1:4173/api/library');
  // 测试消耗的是当前选中的书，还原也必须针对它，不能写死某一本
  const targetId = libBefore.selectedId;
  const before = libBefore.books.find(b => b.id === targetId);

  const pages = await getJson('http://127.0.0.1:9225/json');
  const page = pages.find(p => p.type === 'page');
  const ws = await connect(page.webSocketDebuggerUrl);
  await send(ws, 'Page.enable');
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 1440, height: 760, deviceScaleFactor: 1, mobile: false });
  await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4173' });
  await sleep(2400);

  // 强制日间
  await send(ws, 'Runtime.evaluate', { expression: `if (document.body.dataset.theme !== 'day') document.getElementById('themeToggle').click()` });
  await sleep(1100);

  await send(ws, 'Runtime.evaluate', { expression: `document.getElementById('powerButton').click()` });
  await sleep(20000);
  const shot = await send(ws, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('d:/Git_CangKu_2026/shuben_wuhuaqi/.tmp-tests/halo-day.png', Buffer.from(shot.data, 'base64'));
  console.log('saved halo-day.png');

  await send(ws, 'Runtime.evaluate', { expression: `document.getElementById('powerButton').click()` });
  await sleep(1600);
  await send(ws, 'Page.navigate', { url: 'about:blank' });
  await sleep(3000);
  ws.close();
  await patch(targetId, { words: before.words, pages: before.pages, elapsed: before.elapsed, selected: true });
  const libAfter = await getJson('http://127.0.0.1:4173/api/library');
  const after = libAfter.books.find(b => b.id === targetId);
  const ok = after.words === before.words && after.elapsed === before.elapsed;
  console.log('restored:', ok ? 'OK' : 'MISMATCH', JSON.stringify({ words: after.words, pages: after.pages, elapsed: after.elapsed }));
  process.exit(ok ? 0 : 1);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
