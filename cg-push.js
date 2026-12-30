// ALERTA DO CG — aviso de chuva no celular (Web Push). npm install web-push pngjs
const fs = require('fs'), webpush = require('web-push'), { PNG } = require('pngjs');
const PUB = process.env.CG_VAPID_PUBLIC, PRI = process.env.CG_VAPID_PRIVATE;
const KEY = process.env.REDEMET_API_KEY || '7qwre4IVDPRVlfPMxLyh25wFBnExIT0XictqRqLt', FILE = process.env.CG_PUSH_FILE || './cg-push-subs.json';
const SITE = 'https://cloudgod-gif-foto.onrender.com/';
if (PUB && PRI) webpush.setVapidDetails(SITE, PUB, PRI); else console.warn('[CG] faltam as chaves CG_VAPID_*');

let subs = {};
try { subs = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) {}
const save = () => fs.writeFile(FILE, JSON.stringify(subs), e => e && console.warn('[CG]', e.message));
const okHost = u => { try { const x = new URL(u); return x.protocol === 'https:' &&
  /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/.test(x.hostname); } catch (_) { return false; } };

async function send(s, title, body) {
  try { await webpush.sendNotification(s.sub, JSON.stringify({ title, body }), { TTL: 1800, urgency: 'high' }); return true; }
  catch (e) { if (e.statusCode === 404 || e.statusCode === 410) { delete subs[s.sub.endpoint]; save(); } console.warn('[CG] envio', e.statusCode || e.message); return false; }
}

// ---------- RADAR REDEMET (MAXCAPPI) ----------
const stamp = h => new Date(Date.now() - h * 3600e3).toISOString().replace(/\D/g, '').slice(0, 10);
async function radarFrames() {
  const radars = {};
  for (const h of [1, 0]) {
    const r = await fetch(`https://api-redemet.decea.mil.br/produtos/radar/maxcappi?api_key=${KEY}&data=${stamp(h)}&anima=8`, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw Error('REDEMET ' + r.status);
    (function walk(n) {
      if (!n || typeof n !== 'object') return;
      if (n.path && n.lat_min != null) {
        const t = Date.parse(String(n.data).replace(' ', 'T') + 'Z'), id = n.localidade || n.nome;
        if (t) (radars[id] ||= new Map()).set(t, { t, url: new URL(n.path, 'https://api-redemet.decea.mil.br').href,
          s: +n.lat_min, n: +n.lat_max, w: +n.lon_min, e: +n.lon_max });
      } else Object.values(n).forEach(walk);
    })((await r.json()).data);
  }
  return Object.values(radars).map(m => [...m.values()].sort((a, b) => a.t - b.t));
}
const images = new Map();
function image(url) {
  if (!images.has(url)) images.set(url, fetch(url, { signal: AbortSignal.timeout(20000) })
    .then(async r => { if (!r.ok) throw Error('imagem ' + r.status); return PNG.sync.read(Buffer.from(await r.arrayBuffer())); })
    .catch(e => { images.delete(url); throw e; }));
  return images.get(url);
}

// cor -> dBZ (mesma conversão do painel)
const SRC = [[0,45],[15,42],[30,38],[45,34],[60,31],[80,26],[106,19],[120,17],[150,12],[180,8],[200,10],[212,11.5],[225,12.5],[240,13.5],[255,14],[275,56],[300,62],[330,56],[360,45]];
function dbz(r, g, b) {
  const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
  if (!mx || d / mx < 0.22) return 0;
  let h = 60 * (mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4);
  if (h < 0) h += 360;
  const i = SRC.findIndex((a, k) => k < SRC.length - 1 && h >= a[0] && h <= SRC[k + 1][0]);
  if (i < 0) return 8;
  const a = SRC[i], c = SRC[i + 1];
  return a[1] + (c[1] - a[1]) * (h - a[0]) / (c[0] - a[0]);
}

// grade de 2 km, 61x61, centrada na pessoa (x = leste, y = norte)
const R = 30, N = 61;
function grid(img, f, lat, lon) {
  const g = new Float32Array(N * N);
  for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) {
    const la = lat + y * 2 / 111, lo = lon + x * 2 / (111 * Math.cos(lat * Math.PI / 180));
    const px = Math.floor((lo - f.w) / (f.e - f.w) * img.width), py = Math.floor((f.n - la) / (f.n - f.s) * img.height);
    if (px < 0 || py < 0 || px >= img.width || py >= img.height) continue;
    const i = (py * img.width + px) * 4, d = img.data;
    if (d[i + 3] > 40) { const v = dbz(d[i], d[i + 1], d[i + 2]); if (v >= 20) g[(y + R) * N + x + R] = v; }
  }
  return g;
}

// mede o deslocamento entre dois quadros e projeta a chuva até a pessoa
function predict(before, now, dt) {
  const max = Math.min(20, Math.ceil(dt / 60 * 80 / 2));
  let best = 0.15, sx = 0, sy = 0;
  if (before.filter(v => v).length >= 5)
    for (let dy = -max; dy <= max; dy++) for (let dx = -max; dx <= max; dx++) {
      let both = 0, any = 0;
      for (let y = Math.max(0, -dy); y < Math.min(N, N - dy); y++) for (let x = Math.max(0, -dx); x < Math.min(N, N - dx); x++) {
        const a = before[y * N + x] > 0, b = now[(y + dy) * N + x + dx] > 0;
        if (a || b) any++;
        if (a && b) both++;
      }
      if (any && both / any > best) { best = both / any; sx = dx; sy = dy; }
    }
  for (let t = 0; t <= 45; t += 5) {
    const cx = Math.round(R - sx / dt * t), cy = Math.round(R - sy / dt * t), found = [];
    for (let y = cy - 2; y <= cy + 2; y++) for (let x = cx - 2; x <= cx + 2; x++)
      if (x >= 0 && y >= 0 && x < N && y < N && now[y * N + x]) found.push(now[y * N + x]);
    if (found.length >= 3) return { eta: t, dbz: found.sort((a, b) => b - a)[2] };
  }
  return null;
}

let busy = false;
async function check() {
  if (busy || !KEY || !Object.keys(subs).length) return;
  busy = true;
  try {
    const radars = await radarFrames(), used = new Set();
    for (const s of Object.values(subs)) {
      try {
        const near = radars.map(f => ({ f, last: f[f.length - 1] }))
          .filter(({ last: l }) => Date.now() - l.t < 30 * 60e3 && s.lat > l.s && s.lat < l.n && s.lon > l.w && s.lon < l.e)
          .sort((a, b) => Math.hypot((a.last.s + a.last.n) / 2 - s.lat, (a.last.w + a.last.e) / 2 - s.lon)
                        - Math.hypot((b.last.s + b.last.n) / 2 - s.lat, (b.last.w + b.last.e) / 2 - s.lon))[0];
        if (!near) continue; // sem radar recente nessa área
        const prev = [...near.f].reverse().find(f => near.last.t - f.t >= 9 * 60e3 && near.last.t - f.t <= 35 * 60e3);
        if (!prev) continue;
        const [a, b] = await Promise.all([image(prev.url), image(near.last.url)]);
        used.add(prev.url).add(near.last.url);
        const p = predict(grid(a, prev, s.lat, s.lon), grid(b, near.last, s.lat, s.lon), (near.last.t - prev.t) / 60e3);
        if (!p) { if (Date.now() - (s.seen || 0) > 30 * 60e3) s.level = 0; continue; }
        s.seen = Date.now();
        const level = p.dbz >= 45 ? 3 : p.dbz >= 30 ? 2 : 1;
        if (level <= (s.level || 0)) continue; // não repete o mesmo aviso
        const eta = Math.max(0, Math.round(p.eta - (Date.now() - near.last.t) / 60e3));
        if (await send(s, 'Alerta do CG: VEJA AGORA!!',
          `CHUVA ${['', 'FRACA', 'MODERADA', 'FORTE'][level]} AVANÇANDO SOBRE ${s.city.toUpperCase()} ` +
          `${eta ? `(em cerca de ${eta} min)` : '(chegando agora)'}. Se você vai sair, veja AGORA!!`)) s.level = level;
      } catch (e) { console.warn('[CG]', e.message); }
    }
    for (const u of images.keys()) if (!used.has(u)) images.delete(u);
    save();
  } catch (e) { console.warn('[CG]', e.message); } finally { busy = false; }
}
setInterval(check, 5 * 60e3);

// ---------- CÓDIGO QUE VAI PARA O CELULAR ----------
function worker() {
  self.addEventListener('push', e => { const d = e.data.json();
    e.waitUntil(self.registration.showNotification(d.title, { body: d.body, tag: 'cg-chuva', renotify: true, vibrate: [300, 100, 300], requireInteraction: true })); });
  self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(clients.openWindow('/')); });
}
function page() {
  const b = document.getElementById('cgAlertaBtn'), msg = document.getElementById('cgAlertaMsg');
  if (!b) return;
  const say = t => { msg.textContent = t; };
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    b.onclick = () => say('Este navegador não recebe alertas. Abra no Chrome; no iPhone, adicione o site à Tela de Início.');
    return;
  }
  const label = on => { b.textContent = on ? '🔕 Desativar alerta' : '🔔 Ativar alerta de chuva'; };
  const post = (url, data) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    .then(r => { if (!r.ok) throw Error('servidor ' + r.status); });
  const current = () => navigator.serviceWorker.register('/sw-cg.js').then(() => navigator.serviceWorker.ready).then(r => r.pushManager.getSubscription());
  b.onclick = async () => {
    b.disabled = true;
    try {
      if (Notification.permission === 'default') await Notification.requestPermission(); // logo no toque (iPhone exige)
      let sub = await current();
      if (sub) { await post('/api/push/unsubscribe', { sub }); await sub.unsubscribe(); localStorage.removeItem('cgPlace'); say('Alerta desativado.'); return label(false); }
      if (await Notification.requestPermission() !== 'granted') throw Error('permita as notificações do site');
      b.textContent = 'Ativando…';
      const pos = await new Promise((ok, no) => navigator.geolocation.getCurrentPosition(ok, no, { timeout: 15000 }));
      const place = { lat: +pos.coords.latitude.toFixed(2), lon: +pos.coords.longitude.toFixed(2), city: 'sua região' };
      try {
        const a = (await (await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=10&lat=${place.lat}&lon=${place.lon}`)).json()).address;
        place.city = a.city || a.town || a.village || a.municipality || place.city;
      } catch (_) {}
      const res = await fetch('/api/push/key');
      if (!res.ok) throw Error('faltam as chaves no servidor');
      const k = await res.text();
      const raw = atob(k.replace(/-/g, '+').replace(/_/g, '/'));
      const reg = await navigator.serviceWorker.ready;
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, c => c.charCodeAt(0)) });
      await post('/api/push/subscribe', { sub, ...place, hello: true });
      localStorage.setItem('cgPlace', JSON.stringify(place));
      label(true); say(`Alerta ativado para ${place.city}.`);
    } catch (e) { say('Não ativou: ' + e.message); label(false); }
    finally { b.disabled = false; }
  };
  label(false);
  current().then(sub => { // reenvia ao abrir o site (o servidor pode ter reiniciado)
    const place = JSON.parse(localStorage.getItem('cgPlace') || 'null');
    if (sub && place) { label(true); post('/api/push/subscribe', { sub, ...place }).catch(() => {}); }
  }).catch(e => console.warn('[CG]', e.message));
}

// ---------- ROTAS (funciona com Express ou http puro) ----------
module.exports = function cgPush(req, res, next) {
  const path = req.url.split('?')[0];
  const reply = (code, body = '', type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(body); return true; };
  if (path === '/sw-cg.js') return reply(200, `(${worker})()`, 'text/javascript');
  if (path === '/cg-push.js') return reply(200, `(${page})()`, 'text/javascript');
  if (path === '/api/push/key') return reply(PUB ? 200 : 503, PUB || 'sem chave');
  if (path === '/api/push/check') { check(); return reply(200, 'ok'); }
  if (req.method === 'POST' && (path === '/api/push/subscribe' || path === '/api/push/unsubscribe')) {
    const handle = async d => {
      const ep = d?.sub?.endpoint;
      if (!okHost(ep)) return reply(400);
      if (path.endsWith('unsubscribe')) { delete subs[ep]; save(); return reply(200); }
      if (!Number.isFinite(d.lat) || !Number.isFinite(d.lon) || (!subs[ep] && Object.keys(subs).length >= 5000)) return reply(400);
      subs[ep] = { ...subs[ep], sub: d.sub, lat: d.lat, lon: d.lon, city: String(d.city || 'sua região').slice(0, 60) };
      save();
      if (d.hello) await send(subs[ep], 'Alerta do CG ativado ✅', `Vou avisar quando a chuva avançar sobre ${subs[ep].city}.`);
      return reply(200);
    };
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) handle(req.body);
    else { let t = ''; req.on('data', c => { t += c; if (t.length > 5000) req.destroy(); });
      req.on('end', () => { let d; try { d = JSON.parse(t); } catch (_) { return reply(400); } handle(d); }); }
    return true;
  }
  if (typeof next === 'function') next();
  return false;
};
module.exports._test = { predict, dbz, N, R };
