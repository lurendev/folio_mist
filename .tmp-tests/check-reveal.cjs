// 验证：刷新后选中的书卡（列表末尾）自动滚入可视区。
const http = require('http');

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
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 1440, height: 800, deviceScaleFactor: 1, mobile: false });
  await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4173' });
  await sleep(2500);
  const result = await send(ws, 'Runtime.evaluate', { returnByValue: true, expression: `(() => {
    const list = document.getElementById('bookList');
    const active = document.querySelector('.book-card.active');
    const lr = list.getBoundingClientRect();
    const ar = active.getBoundingClientRect();
    return {
      total: document.querySelectorAll('.book-card').length,
      activeTitle: active.querySelector('.book-name').textContent,
      visible: ar.top >= lr.top - 1 && ar.bottom <= lr.bottom + 1,
      deviceTitle: document.getElementById('deviceTitle').textContent
    };
  })()` });
  console.log(JSON.stringify(result.result.value));
  const pass = result.result.value.visible && result.result.value.total === 5;
  console.log(pass ? 'PASS: 选中书卡自动滚入可视区' : 'FAIL: 书卡仍不可见');
  ws.close();
  process.exit(pass ? 0 : 1);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(2); });
