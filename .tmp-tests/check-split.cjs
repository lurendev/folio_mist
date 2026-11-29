// 分文件存储回归：页面加载、雾化、刷新后进度恢复。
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
  await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4179' });
  await sleep(2500);

  const evaluate = async expression => {
    const result = await send(ws, 'Runtime.evaluate', { expression, returnByValue: true });
    return result.result.value;
  };

  const before = await evaluate(`(() => ({
    count: books.length,
    title: books[selectedIndex].title,
    words: books[selectedIndex].words,
    warning: !document.getElementById('backendWarning').hidden,
    deviceTitle: document.getElementById('deviceTitle').textContent
  }))()`);
  console.log('加载:', JSON.stringify(before));

  await evaluate(`document.getElementById('powerButton').click()`);
  await sleep(3800);
  await evaluate(`document.getElementById('powerButton').click()`);
  await sleep(1500);
  const mid = await evaluate(`({ words: books[selectedIndex].words, elapsed })`);
  console.log('雾化后:', JSON.stringify(mid));

  await send(ws, 'Page.reload');
  await sleep(2500);
  const after = await evaluate(`(() => ({
    count: books.length,
    title: books[selectedIndex].title,
    words: books[selectedIndex].words,
    elapsed,
    deviceTitle: document.getElementById('deviceTitle').textContent
  }))()`);
  console.log('刷新后:', JSON.stringify(after));

  const pass = after.count === before.count && after.words <= mid.words && after.elapsed >= mid.elapsed;
  console.log(pass ? 'PASS: 分文件存储一切正常' : 'FAIL: 有异常');
  ws.close();
  process.exit(pass ? 0 : 1);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(2); });
