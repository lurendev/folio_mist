// 还原进度：先让无头页导航到 about:blank（触发关页保存，吐掉内存中的旧状态），
// 等落盘后再 PATCH 正确进度，最后验证。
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

function patch(body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request('http://127.0.0.1:4173/api/books/prince/progress', {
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
  // 1. 无头页导航到空白页，触发 beforeunload 的 keepalive 保存（写回旧状态）
  try {
    const pages = await getJson('http://127.0.0.1:9225/json');
    const page = pages.find(p => p.type === 'page');
    if (page) {
      const ws = await connect(page.webSocketDebuggerUrl);
      await send(ws, 'Page.enable');
      await send(ws, 'Page.navigate', { url: 'about:blank' });
      await sleep(3000); // 等 keepalive PATCH 落盘
      ws.close();
      console.log('blank page navigated, unload save flushed');
    }
  } catch (e) { console.log('cdp skip:', e.message); }

  // 2. 还原正确进度
  const code = await patch({ words: 32789, pages: 320, elapsed: 4, selected: true });
  console.log('restore PATCH HTTP', code);

  // 3. 验证
  const lib = await getJson('http://127.0.0.1:4173/api/library');
  const b = lib.books.find(x => x.id === 'prince');
  console.log('prince:', JSON.stringify({ words: b.words, pages: b.pages, elapsed: b.elapsed }));
  const ok = b.words === 32789 && b.pages === 320 && b.elapsed === 4;
  console.log(ok ? 'RESTORE OK' : 'RESTORE MISMATCH');
  process.exit(ok ? 0 : 1);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
