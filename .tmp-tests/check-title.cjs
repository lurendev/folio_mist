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
  const pages = await getJson('http://127.0.0.1:9224/json');
  const page = pages.find(p => p.type === 'page');
  const ws = await connect(page.webSocketDebuggerUrl);
  await send(ws, 'Page.enable');
  await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4178' });
  await sleep(2500);
  const result = await send(ws, 'Runtime.evaluate', {
    expression: `JSON.stringify({ html: document.getElementById('deviceTitle').outerHTML, text: document.getElementById('deviceTitle').textContent, title: books[selectedIndex].title, textCodes: [...document.getElementById('deviceTitle').textContent].map(c => c.codePointAt(0).toString(16)).join(',') })`,
    returnByValue: true
  });
  console.log(result.result.value);
  ws.close();
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
