// 右下角状态/主题按钮验证：1440 双主题截图 + 1000 宽重叠检测。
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

async function shot(ws, name) {
  const s = await send(ws, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(`d:/Git_CangKu_2026/shuben_wuhuaqi/.tmp-tests/${name}`, Buffer.from(s.data, 'base64'));
  console.log('saved', name);
}

async function forceTheme(ws, target) {
  await send(ws, 'Runtime.evaluate', {
    expression: `if (document.body.dataset.theme !== '${target}') document.getElementById('themeToggle').click()`
  });
  await sleep(1100);
  const t = await send(ws, 'Runtime.evaluate', { expression: `document.body.dataset.theme`, returnByValue: true });
  if (t.result.value !== target) throw new Error(`theme is ${t.result.value}, want ${target}`);
}

function overlap(a, b) {
  return !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
}

async function main() {
  const pages = await getJson('http://127.0.0.1:9225/json');
  const page = pages.find(p => p.type === 'page');
  const ws = await connect(page.webSocketDebuggerUrl);
  await send(ws, 'Page.enable');
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 1440, height: 760, deviceScaleFactor: 1, mobile: false });
  await send(ws, 'Page.navigate', { url: 'http://127.0.0.1:4173' });
  await sleep(2400);

  await forceTheme(ws, 'day');
  await shot(ws, 'corner-day.png');

  await forceTheme(ws, 'night');
  await shot(ws, 'corner-night.png');

  // 1000×700：检测右下角按钮与底部控制条 / footer 文案是否重叠
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false });
  await sleep(800);
  const rects = await send(ws, 'Runtime.evaluate', {
    expression: `(() => {
      const r = s => { const el = document.querySelector(s); if (!el) return null; const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
      return { actions: r('.header-actions'), controls: r('.controls'), footer: r('footer'), status: r('.header-status') };
    })()`,
    returnByValue: true
  });
  const v = rects.result.value;
  const check = (name, a, b) => {
    if (!a || !b) { console.log(name, ': missing element'); return; }
    const ov = overlap(a, b);
    console.log(`${name} overlap: ${ov}`, JSON.stringify(a), JSON.stringify(b));
  };
  check('actions-vs-controls', v.actions, v.controls);
  check('actions-vs-footer', v.actions, v.footer);
  await shot(ws, 'corner-1000.png');

  ws.close();
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
