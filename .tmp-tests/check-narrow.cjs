// 复现用户场景：窄视口 + 导入面板展开，检测面板不再压到 book-info，书卡也不穿透面板。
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
  const pages = await getJson('http://127.0.0.1:9225/json');
  const page = pages.find(p => p.type === 'page');
  const ws = await connect(page.webSocketDebuggerUrl);
  await send(ws, 'Page.enable');
  await send(ws, 'Runtime.enable');

  const results = {};
  // 两种视口：用户手机比例 509x1349、桌面 1440x640
  for (const [name, width, height] of [['narrow', 509, 1349], ['desktop', 1440, 640]]) {
    await send(ws, 'Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 800 });
    await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4173' });
    await sleep(2200);
    const r = await send(ws, 'Runtime.evaluate', { returnByValue: true, expression: `(() => {
      document.getElementById('importCard').open = true; // 展开导入面板
      const panel = document.getElementById('importCard').getBoundingClientRect();
      const info = document.querySelector('.book-info').getBoundingClientRect();
      const shelf = document.querySelector('.shelf');
      const intersects = !(panel.bottom <= info.top || panel.top >= info.bottom || panel.right <= info.left || panel.left >= info.right);
      const list = document.getElementById('bookList');
      list.scrollTop = list.scrollHeight;
      let cardOverlap = 0;
      document.querySelectorAll('.book-card').forEach(card => {
        const cr = card.getBoundingClientRect();
        const hit = !(cr.bottom <= panel.top || cr.top >= panel.bottom || cr.right <= panel.left || cr.left >= panel.right);
        if (hit) cardOverlap++;
      });
      return { panelOverlapsInfo: intersects, panelBottom: Math.round(panel.bottom), infoTop: Math.round(info.top), shelfScrollable: shelf.scrollHeight > shelf.clientHeight, shelfScrollTop: shelf.scrollTop, cardOverlap };
    })()` });
    results[name] = r.result.value;
  }

  // 回到窄屏展开态截图
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 509, height: 1349, deviceScaleFactor: 1, mobile: true });
  await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4173' });
  await sleep(2200);
  await send(ws, 'Runtime.evaluate', { expression: `document.getElementById('importCard').open = true` });
  await sleep(400);
  const shot = await send(ws, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('d:/Git_CangKu_2026/shuben_wuhuaqi/.tmp-tests/narrow-open.png', Buffer.from(shot.data, 'base64'));

  console.log(JSON.stringify(results, null, 2));
  const pass = results.narrow.panelOverlapsInfo === false && results.narrow.cardOverlap === 0
    && results.desktop.panelOverlapsInfo === false && results.desktop.cardOverlap === 0;
  console.log(pass ? 'PASS: 两种视口都无重叠' : 'FAIL: 仍有重叠');
  ws.close();
  process.exit(pass ? 0 : 1);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(2); });
