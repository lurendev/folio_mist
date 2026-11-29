// 验证：书架滚动时书卡不再出现在导入面板后面。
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
  const pages = await getJson('http://127.0.0.1:9224/json');
  const page = pages.find(p => p.type === 'page');
  const ws = await connect(page.webSocketDebuggerUrl);
  await send(ws, 'Page.enable');
  await send(ws, 'Runtime.enable');
  // 缩小视口高度，保证书列表溢出可滚动
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 1440, height: 640, deviceScaleFactor: 1, mobile: false });
  await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4178' });
  await sleep(2500);

  const evaluate = async expression => {
    const result = await send(ws, 'Runtime.evaluate', { expression, returnByValue: true });
    return result.result.value;
  };

  const check = `(() => {
    const list = document.getElementById('bookList');
    list.scrollTop = list.scrollHeight; // 滚到最底
    const panel = document.getElementById('importCard').getBoundingClientRect();
    const overlaps = [];
    document.querySelectorAll('.book-card').forEach((card, i) => {
      const r = card.getBoundingClientRect();
      const intersect = !(r.bottom <= panel.top || r.top >= panel.bottom || r.right <= panel.left || r.left >= panel.right);
      if (intersect) overlaps.push({ index: i, title: card.querySelector('.book-name').textContent });
    });
    return { scrollable: list.scrollHeight > list.clientHeight, scrollTop: list.scrollTop, panelTop: Math.round(panel.top), panelBottom: Math.round(panel.bottom), overlaps };
  })()`;

  const closed = await evaluate(check);
  console.log('面板收起 + 滚动到底:', JSON.stringify(closed));

  const opened = await evaluate(`(() => {
    document.getElementById('importCard').open = true;
    const list = document.getElementById('bookList');
    list.scrollTop = list.scrollHeight;
    const panel = document.getElementById('importCard').getBoundingClientRect();
    const overlaps = [];
    document.querySelectorAll('.book-card').forEach((card, i) => {
      const r = card.getBoundingClientRect();
      const intersect = !(r.bottom <= panel.top || r.top >= panel.bottom || r.right <= panel.left || r.left >= panel.right);
      if (intersect) overlaps.push(i);
    });
    return { overlaps, panelTop: Math.round(panel.top), listScrollable: list.scrollHeight > list.clientHeight };
  })()`);
  console.log('面板展开 + 滚动到底:', JSON.stringify(opened));

  await evaluate(`document.getElementById('importCard').open = false; document.getElementById('bookList').scrollTop = document.getElementById('bookList').scrollHeight;`);
  await sleep(400);
  const shot1 = await send(ws, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('d:/Git_CangKu_2026/shuben_wuhuaqi/.tmp-tests/overlap-check.png', Buffer.from(shot1.data, 'base64'));
  console.log('截图: .tmp-tests/overlap-check.png');

  const pass = closed.overlaps.length === 0 && closed.scrollable && opened.overlaps.length === 0;
  console.log(pass ? 'PASS: 书卡不再与导入面板重叠' : 'FAIL: 仍有重叠');
  ws.close();
  process.exit(pass ? 0 : 1);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(2); });
