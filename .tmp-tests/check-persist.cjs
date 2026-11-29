// CDP 验证：雾化几秒 -> 刷新页面 -> 进度应保留（words 减少且刷新后不重置）。
const http = require('http');

const DEBUG_PORT = 9224;
const TARGET = 'http://127.0.0.1:4178';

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
  const pages = await getJson(`http://127.0.0.1:${DEBUG_PORT}/json`);
  const page = pages.find(p => p.type === 'page');
  if (!page) throw new Error('没有可用页面');
  const ws = await connect(page.webSocketDebuggerUrl);

  await send(ws, 'Page.enable');
  await send(ws, 'Runtime.enable');
  await send(ws, 'Page.navigate', { url: TARGET });
  await sleep(2500);

  const evaluate = async expression => {
    const result = await send(ws, 'Runtime.evaluate', { expression, returnByValue: true });
    return result.result.value;
  };

  const before = await evaluate(`(() => {
    const book = books[selectedIndex];
    return { count: books.length, title: book.title, words: book.words, original: book.originalWords, elapsed, warning: !document.getElementById('backendWarning').hidden, cards: document.querySelectorAll('.book-card').length, deviceTitle: document.getElementById('deviceTitle').textContent };
  })()`);
  console.log('初始状态:', JSON.stringify(before));

  await evaluate(`document.getElementById('powerButton').click()`);
  await sleep(4200);
  await evaluate(`document.getElementById('powerButton').click()`);
  await sleep(1600); // 等防抖保存落盘

  const midRun = await evaluate(`(() => {
    const book = books[selectedIndex];
    return { words: book.words, elapsed };
  })()`);
  console.log('雾化 4 秒后:', JSON.stringify(midRun));

  await send(ws, 'Page.reload');
  await sleep(2500);

  const after = await evaluate(`(() => {
    const book = books[selectedIndex];
    return { count: books.length, title: book.title, words: book.words, elapsed, deviceTitle: document.getElementById('deviceTitle').textContent, warning: !document.getElementById('backendWarning').hidden };
  })()`);
  console.log('刷新之后:', JSON.stringify(after));

  const persisted = after.words <= midRun.words && after.words < before.original && after.elapsed >= midRun.elapsed;
  console.log(persisted ? 'PASS: 刷新后进度保留' : 'FAIL: 刷新后进度被重置');
  ws.close();
  process.exit(persisted ? 0 : 1);
}

main().catch(error => { console.error('ERROR:', error.message); process.exit(2); });
