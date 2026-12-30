'use strict';

const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs/promises');
const dns = require('node:dns');
const https = require('node:https');
const httpPpivr = require('node:http');


// ---------- DECODIFICADOR JPEG EMBUTIDO (antigo jpeg.js) ----------
const cgJpeg = (() => {
const ZZ = [0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,
  35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
const AAN = [1,1.387039845,1.306562965,1.175875602,1,0.785694958,0.541196100,0.275899379];

function huffTable(counts, symbols) {
  const lut = new Int32Array(65536);          // (tamanho << 8) | símbolo
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < counts[len - 1]; i++) {
      const from = code << (16 - len);
      lut.fill((len << 8) | symbols[k++], from, from + (1 << (16 - len)));
      code++;
    }
    code <<= 1;
  }
  return lut;
}

function idct(coef, off, q, out, outPos, stride, ws) {
  for (let i = 0; i < 64; i++) ws[i] = coef[off + i] * q[i];
  for (let pass = 0; pass < 2; pass++) {
    const step = pass ? 1 : 8, next = pass ? 8 : 1;
    for (let n = 0, p = 0; n < 8; n++, p += next) {
      const v0 = ws[p], v1 = ws[p + step], v2 = ws[p + 2 * step], v3 = ws[p + 3 * step];
      const v4 = ws[p + 4 * step], v5 = ws[p + 5 * step], v6 = ws[p + 6 * step], v7 = ws[p + 7 * step];
      let t10 = v0 + v4, t11 = v0 - v4;
      const t13 = v2 + v6, t12 = (v2 - v6) * 1.414213562 - t13;
      const e0 = t10 + t13, e3 = t10 - t13, e1 = t11 + t12, e2 = t11 - t12;
      const z13 = v5 + v3, z10 = v5 - v3, z11 = v1 + v7, z12 = v1 - v7;
      const o7 = z11 + z13;
      t11 = (z11 - z13) * 1.414213562;
      const z5 = (z10 + z12) * 1.847759065;
      t10 = z5 - z12 * 1.082392200;
      const t14 = z5 - z10 * 2.613125930;
      const o6 = t14 - o7, o5 = t11 - o6, o4 = t10 - o5;
      ws[p] = e0 + o7; ws[p + 7 * step] = e0 - o7;
      ws[p + step] = e1 + o6; ws[p + 6 * step] = e1 - o6;
      ws[p + 2 * step] = e2 + o5; ws[p + 5 * step] = e2 - o5;
      ws[p + 3 * step] = e3 + o4; ws[p + 4 * step] = e3 - o4;
    }
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) out[outPos + y * stride + x] = ws[y * 8 + x] / 8 + 128.5;   // Uint8ClampedArray limita 0..255
  }
}

function decode(buf, options = {}) {
  if (!buf || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('Não é um JPEG.');
  const maxPixels = (options.maxResolutionInMP || 40) * 1e6;
  const quant = [], dc = [], ac = [];
  let frame = null, restart = 0, pos = 2, bits = 0, count = 0;
  const u16 = (p) => (buf[p] << 8) | buf[p + 1];

  const fill = () => {
    while (count <= 16) {
      let b = 0;
      if (pos < buf.length) {
        b = buf[pos];
        if (b !== 0xff) pos++;
        else if (buf[pos + 1] === 0) pos += 2;
        else b = 0;                                   // chegou num marcador: completa com zeros
      }
      bits = ((bits << 8) | b) & 0xffffff;
      count += 8;
    }
  };
  const receive = (n) => {
    if (!n) return 0;
    if (count < n) fill();
    count -= n;
    return (bits >>> count) & ((1 << n) - 1);
  };
  const huff = (lut) => {
    if (count < 16) fill();
    const e = lut[(bits >>> (count - 16)) & 0xffff];
    if (!e) throw new Error('JPEG corrompido (Huffman).');
    count -= e >> 8;
    return e & 255;
  };
  const extend = (v, n) => (n && v < (1 << (n - 1)) ? v - (1 << n) + 1 : v);

  function scan(comps, ss, se, ah, al) {
    bits = 0; count = 0;
    let eob = 0, todo = restart;
    const p1 = 1 << al;
    const refine = (d, i) => {
      if (receive(1) && !(d[i] & p1)) d[i] += d[i] > 0 ? p1 : -p1;
    };
    const block = (c, off) => {
      const d = c.coef;
      if (!frame.progressive) {
        const s = huff(c.dc);
        c.pred += extend(receive(s), s);
        d[off] = c.pred;
        for (let k = 1; k < 64; k++) {
          const rs = huff(c.ac), n = rs & 15, r = rs >> 4;
          if (!n) { if (r < 15) break; k += 15; continue; }
          k += r;
          d[off + ZZ[k]] = extend(receive(n), n);
        }
      } else if (ss === 0) {
        if (ah) { if (receive(1)) d[off] |= p1; }
        else {
          const s = huff(c.dc);
          c.pred += extend(receive(s), s);
          d[off] = c.pred * p1;
        }
      } else if (!ah) {
        if (eob > 0) { eob--; return; }
        for (let k = ss; k <= se; k++) {
          const rs = huff(c.ac), n = rs & 15, r = rs >> 4;
          if (!n) {
            if (r < 15) { eob = (1 << r) + receive(r) - 1; break; }
            k += 15; continue;
          }
          k += r;
          d[off + ZZ[k]] = extend(receive(n), n) * p1;
        }
      } else {
        let k = ss;
        if (!eob) {
          for (; k <= se; k++) {
            const rs = huff(c.ac), n = rs & 15;
            let r = rs >> 4, value = 0;
            if (n) value = receive(1) ? p1 : -p1;
            else if (r < 15) { eob = (1 << r) + receive(r); break; }
            for (; k <= se; k++) {
              const i = off + ZZ[k];
              if (d[i]) refine(d, i);
              else if (r-- === 0) break;
            }
            if (value && k <= se) d[off + ZZ[k]] = value;
          }
        }
        if (eob > 0) {
          for (; k <= se; k++) { const i = off + ZZ[k]; if (d[i]) refine(d, i); }
          eob--;
        }
      }
    };
    const single = comps.length === 1;
    const cols = single ? comps[0].cols : frame.mcuX, rows = single ? comps[0].rows : frame.mcuY;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        if (restart && todo === 0) {
          while (pos < buf.length && !(buf[pos] === 0xff && buf[pos + 1] >= 0xd0 && buf[pos + 1] <= 0xd7)) pos++;
          pos += 2; bits = 0; count = 0; eob = 0; todo = restart;
          comps.forEach((c) => { c.pred = 0; });
        }
        for (const c of comps) {
          if (single) block(c, (y * c.stride + x) * 64);
          else for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) block(c, ((y * c.v + v) * c.stride + x * c.h + h) * 64);
        }
        todo--;
      }
    }
  }

  while (pos < buf.length) {
    if (buf[pos] !== 0xff) { pos++; continue; }
    const marker = buf[pos + 1];
    if (marker === 0xff) { pos++; continue; }
    pos += 2;
    if (marker === 0xd9) break;
    if (marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const end = pos + u16(pos);
    let p = pos + 2;
    if (marker === 0xdb) {
      while (p < end) {
        const info = buf[p++], q = new Float32Array(64);
        for (let i = 0; i < 64; i++) {
          let v = buf[p++];
          if (info >> 4) v = (v << 8) | buf[p++];
          q[ZZ[i]] = v * AAN[ZZ[i] >> 3] * AAN[ZZ[i] & 7];
        }
        quant[info & 15] = q;
      }
    } else if (marker === 0xc4) {
      while (p < end) {
        const info = buf[p++], counts = buf.subarray(p, p + 16);
        p += 16;
        const total = counts.reduce((a, b) => a + b, 0);
        (info >> 4 ? ac : dc)[info & 15] = huffTable(counts, buf.subarray(p, p + total));
        p += total;
      }
    } else if (marker >= 0xc0 && marker <= 0xc2) {
      const height = u16(p + 1), width = u16(p + 3), n = buf[p + 5];
      if (!width || !height || width * height > maxPixels) throw new Error('JPEG grande demais ou inválido.');
      if (n !== 1 && n !== 3) throw new Error('JPEG com ' + n + ' componentes não suportado.');
      const comps = [];
      for (let i = 0; i < n; i++) {
        const o = p + 6 + i * 3;
        comps.push({ id: buf[o], h: buf[o + 1] >> 4, v: buf[o + 1] & 15, q: buf[o + 2], pred: 0 });
      }
      const maxH = Math.max(...comps.map((c) => c.h)), maxV = Math.max(...comps.map((c) => c.v));
      const mcuX = Math.ceil(width / (8 * maxH)), mcuY = Math.ceil(height / (8 * maxV));
      for (const c of comps) {
        c.cols = Math.ceil(Math.ceil(width * c.h / maxH) / 8);
        c.rows = Math.ceil(Math.ceil(height * c.v / maxV) / 8);
        c.stride = mcuX * c.h;
        c.total = c.stride * mcuY * c.v;
        c.coef = new Int16Array(c.total * 64);
      }
      frame = { width, height, comps, maxH, maxV, mcuX, mcuY, progressive: marker === 0xc2 };
    } else if (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc) {
      throw new Error('Tipo de JPEG não suportado.');
    } else if (marker === 0xdd) {
      restart = u16(p);
    } else if (marker === 0xda) {
      if (!frame) throw new Error('JPEG sem cabeçalho de quadro.');
      const n = buf[p++], comps = [];
      for (let i = 0; i < n; i++) {
        const c = frame.comps.find((k) => k.id === buf[p]);
        c.dc = dc[buf[p + 1] >> 4]; c.ac = ac[buf[p + 1] & 15]; c.pred = 0;
        comps.push(c); p += 2;
      }
      pos = end;
      scan(comps, buf[p], buf[p + 1], buf[p + 2] >> 4, buf[p + 2] & 15);
      continue;
    }
    pos = end;
  }
  if (!frame) throw new Error('JPEG sem imagem.');

  const { width, height, maxH, maxV } = frame;
  const ws = new Float32Array(64);
  const planes = frame.comps.map((c) => {
    const stride = c.stride * 8, data = new Uint8ClampedArray(c.total * 64);
    for (let b = 0; b < c.total; b++) {
      idct(c.coef, b * 64, quant[c.q], data, Math.floor(b / c.stride) * 8 * stride + (b % c.stride) * 8, stride, ws);
    }
    c.coef = null;
    const xs = new Int32Array(width);
    for (let x = 0; x < width; x++) xs[x] = Math.floor(x * c.h / maxH);
    return { data, stride, xs, v: c.v };
  });
  const out = new Uint8ClampedArray(width * height * 4);
  const [Y, Cb, Cr] = planes;
  for (let y = 0, o = 0; y < height; y++) {
    const rows = planes.map((c) => Math.floor(y * c.v / maxV) * c.stride);
    for (let x = 0; x < width; x++, o += 4) {
      const l = Y.data[rows[0] + Y.xs[x]];
      if (planes.length === 1) { out[o] = out[o + 1] = out[o + 2] = l; }
      else {
        const b = Cb.data[rows[1] + Cb.xs[x]] - 128, r = Cr.data[rows[2] + Cr.xs[x]] - 128;
        out[o] = l + 1.402 * r;
        out[o + 1] = l - 0.344136 * b - 0.714136 * r;
        out[o + 2] = l + 1.772 * b;
      }
      out[o + 3] = 255;
    }
  }
  return { width, height, data: new Uint8Array(out.buffer) };
}
  return { decode };
})();
// -----------------------------------------------------------------

const app = express();
const PORT = process.env.PORT || 3000;
const CPTEC_BASE = 'https://nowcasting.cptec.inpe.br/api/v1';
const ALLOWED_ORIGIN = (process.env.CLOUDGOD_ORIGIN || 'https://cloudgod-gif-foto.onrender.com').replace(/\/$/, '');

const NOAA_BUCKET = 'https://noaa-goes19.s3.amazonaws.com';
const GLM_PRODUCT = 'GLM-L2-LCFA';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_LIGHTNING_MINUTES = 60;
let h5wasmModulePromise;

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Alerta de chuva no celular (cg-push.js). Se falhar, o resto do site continua no ar.
try { app.use(require('./cg-push')); }
catch (e) { console.warn('[CG] alerta desligado:', e.message); }

app.get(['/', '/index.html'], (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'index.html'), (error) => {
    if (error && !res.headersSent) {
      res.status(500).type('text/plain').send('Não foi possível carregar o index.html. Verifique se ele está na raiz do serviço.');
    }
  });
});

function applyCors(req, res) {
  const origin = req.get('Origin');
  if (origin && origin === ALLOWED_ORIGIN) {
    res.set('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Accept');
  }
  return !origin || origin === ALLOWED_ORIGIN;
}

function setApiHeaders(res) {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  });
}

// O raster é público e o destino do proxy é rigidamente limitado à REDEMET.
// CORS aberto somente nesta rota de imagem evita falhas quando o dashboard
// é acessado por domínio próprio, domínio Render ou subdomínio alternativo.
function applyRadarImageCors(res) {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept',
    'Access-Control-Max-Age': '86400',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Timing-Allow-Origin': '*'
  });
}

function detectImageType(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return '';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)) return 'image/tiff';
  return '';
}

function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

// DNS de contingência exclusivo do Nowcasting/CPTEC.
// Primeiro usa o resolvedor normal do servidor; se falhar, tenta DNS públicos.
// A conexão HTTPS continua usando o hostname original para validar o certificado TLS.
const cptecDnsResolver = new dns.Resolver();
cptecDnsResolver.setServers(['1.1.1.1', '8.8.8.8']);
const cptecDnsCache = new Map();
const CPTEC_DNS_CACHE_MS = 10 * 60 * 1000;
const cptecHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });

function cptecLookup(hostname, options, callback) {
  const cached = cptecDnsCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) {
    const records = cached.records;
    if (options && options.all) return callback(null, records);
    return callback(null, records[0].address, records[0].family);
  }

  dns.lookup(hostname, { all: true, verbatim: true }, (systemError, records) => {
    const usable = (records || []).filter((item) => item && item.address);
    if (!systemError && usable.length) {
      cptecDnsCache.set(hostname, { records: usable, expiresAt: Date.now() + CPTEC_DNS_CACHE_MS });
      if (options && options.all) return callback(null, usable);
      return callback(null, usable[0].address, usable[0].family);
    }

    cptecDnsResolver.resolve4(hostname, (dnsError, addresses) => {
      if (dnsError || !addresses || !addresses.length) {
        console.error('[CLOUDGOD CPTEC DNS] Falha nos resolvedores do sistema e DNS alternativo:', {
          hostname,
          system: systemError?.code || systemError?.message,
          fallback: dnsError?.code || dnsError?.message
        });
        return callback(systemError || dnsError || new Error('Falha de resolução DNS do CPTEC.'));
      }
      const fallbackRecords = addresses.map((address) => ({ address, family: 4 }));
      cptecDnsCache.set(hostname, { records: fallbackRecords, expiresAt: Date.now() + CPTEC_DNS_CACHE_MS });
      if (options && options.all) return callback(null, fallbackRecords);
      return callback(null, fallbackRecords[0].address, 4);
    });
  });
}

// Cache curto para quadros recentes e cache longo para metadados estáveis.
// Em falha momentânea do upstream, o último conteúdo válido continua disponível.
const cptecResponseCache = new Map();
const CPTEC_CACHE_MAX_ENTRIES = 180;
function cptecCachePolicy(pathname) {
  if (/\/legend$/i.test(pathname)) return { ttl: 6 * 60 * 60 * 1000, stale: 24 * 60 * 60 * 1000 };
  if (/\/times$/i.test(pathname)) return { ttl: 20 * 1000, stale: 5 * 60 * 1000 };
  return { ttl: 12 * 1000, stale: 3 * 60 * 1000 };
}
function cptecResponseFromCache(entry) {
  return {
    ok: entry.status >= 200 && entry.status < 300,
    status: entry.status,
    headers: { get: (name) => entry.headers[String(name).toLowerCase()] ?? null },
    text: async () => entry.body.toString('utf8'),
    arrayBuffer: async () => entry.body.buffer.slice(entry.body.byteOffset, entry.body.byteOffset + entry.body.byteLength)
  };
}
function cptecCacheStore(key, status, headers, body, policy) {
  cptecResponseCache.delete(key);
  cptecResponseCache.set(key, {
    status,
    headers,
    body: Buffer.from(body),
    expiresAt: Date.now() + policy.ttl,
    staleUntil: Date.now() + policy.ttl + policy.stale
  });
  while (cptecResponseCache.size > CPTEC_CACHE_MAX_ENTRIES) {
    cptecResponseCache.delete(cptecResponseCache.keys().next().value);
  }
}

// Implementação HTTPS com lookup DNS customizado para a API CPTEC.
// Mantém a interface usada abaixo: ok/status/headers.get/text/arrayBuffer.
function fetchCptecWithDns(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.hostname !== 'nowcasting.cptec.inpe.br') {
      return reject(new Error('Destino HTTPS do CPTEC não permitido.'));
    }

    const cacheKey = target.pathname;
    const policy = cptecCachePolicy(target.pathname);
    const cached = cptecResponseCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      // Atualiza a posição no Map para manter os itens usados recentemente.
      cptecResponseCache.delete(cacheKey);
      cptecResponseCache.set(cacheKey, cached);
      return resolve(cptecResponseFromCache(cached));
    }

    let settled = false;
    const useStaleOrReject = (error) => {
      if (settled) return;
      settled = true;
      const stale = cptecResponseCache.get(cacheKey);
      if (stale && stale.staleUntil > Date.now()) {
        console.warn('[CLOUDGOD CPTEC] Upstream indisponível; servindo cache anterior:', target.pathname, error?.message || error);
        return resolve(cptecResponseFromCache(stale));
      }
      reject(error);
    };

    const request = https.request(target, {
      method: 'GET',
      headers: options.headers || {},
      lookup: cptecLookup,
      agent: cptecHttpsAgent,
      servername: target.hostname,
      timeout: timeoutMs
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('error', useStaleOrReject);
      response.on('end', () => {
        if (settled) return;
        settled = true;
        const body = Buffer.concat(chunks);
        const headers = {};
        for (const name of ['content-type', 'content-length', 'last-modified', 'etag']) {
          const value = response.headers[name];
          if (value != null) headers[name] = Array.isArray(value) ? value.join(', ') : String(value);
        }
        const status = response.statusCode || 0;
        if (status >= 200 && status < 300 && body.length) {
          cptecCacheStore(cacheKey, status, headers, body, policy);
        }
        resolve(cptecResponseFromCache({ status, headers, body }));
      });
    });

    request.setTimeout(timeoutMs, () => {
      const error = new Error('Tempo limite ao consultar o CPTEC.');
      error.name = 'AbortError';
      request.destroy(error);
    });
    request.on('error', useStaleOrReject);
    request.end();
  });
}


// ECMWF IFS HRES 0.25° global 2 m temperature (2t), decoded from original GRIB2.
const ECMWF_ROOT = 'https://data.ecmwf.int/forecasts';
let ecmwfTemperatureCache = null;
let ecmwfTemperatureCacheAt = 0;
let ecmwfTemperatureRequestPromise = null;
const ECMWF_TEMP_CACHE_MS = 20 * 60 * 1000;
const ECMWF_TEMP_TIMEOUT_MS = 12000;


function ecmwfTempColor(tempC) {
  const stops = [[-40,[84,39,143]],[-25,[44,127,184]],[-10,[65,182,196]],[0,[161,218,180]],[10,[255,255,178]],[20,[254,153,41]],[30,[204,76,2]],[40,[127,0,0]]];
  if (tempC <= stops[0][0]) return stops[0][1];
  if (tempC >= stops[stops.length-1][0]) return stops[stops.length-1][1];
  for (let i=0;i<stops.length-1;i++) {
    const [a,ca]=stops[i], [b,cb]=stops[i+1];
    if (tempC>=a && tempC<=b) { const t=(tempC-a)/(b-a); return ca.map((v,k)=>Math.round(v+(cb[k]-v)*t)); }
  }
  return [255,255,255];
}
function crc32(buf) {
  let crc=0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for(let k=0;k<8;k++) crc=(crc&1)?(crc>>>1)^0xedb88320:(crc>>>1);
  }
  return (crc^0xffffffff)>>>0;
}
function pngChunk(type,data) {
  const typeBytes=Buffer.from(type,'ascii');
  const length=Buffer.alloc(4); length.writeUInt32BE(data.length,0);
  const crcInput=Buffer.concat([typeBytes,data]);
  const crc=Buffer.alloc(4); crc.writeUInt32BE(crc32(crcInput),0);
  return Buffer.concat([length,typeBytes,data,crc]);
}
function encodeTemperaturePng(values,lats,lons) {
  if(!values || !lats || !lons || values.length!==lats.length || values.length!==lons.length) throw new Error('Decoder ECMWF retornou grade/coords incompatíveis.');
  const latSet=new Set(), lonSet=new Set();
  for(let i=0;i<values.length;i++){
    if(!Number.isFinite(lats[i])||!Number.isFinite(lons[i]))continue;
    latSet.add(Number(lats[i].toFixed(4)));
    let lon=((lons[i]+180)%360+360)%360-180;
    lonSet.add(Number(lon.toFixed(4)));
  }
  const latArray=[...latSet].sort((a,b)=>b-a), lonArray=[...lonSet].sort((a,b)=>a-b);
  if(latArray.length<2||lonArray.length<2)throw new Error('ECMWF grade não é global lat/lon esperada.');
  const width=lonArray.length,height=latArray.length;
  const latIndex=new Map(latArray.map((v,i)=>[v,i])), lonIndex=new Map(lonArray.map((v,i)=>[v,i]));
  const grid=new Float32Array(width*height); grid.fill(NaN);
  for(let i=0;i<values.length;i++){
    if(!Number.isFinite(values[i])||!Number.isFinite(lats[i])||!Number.isFinite(lons[i]))continue;
    const lat=Number(lats[i].toFixed(4)); let lon=((lons[i]+180)%360+360)%360-180; lon=Number(lon.toFixed(4));
    const row=latIndex.get(lat),col=lonIndex.get(lon);
    if(row!==undefined&&col!==undefined)grid[row*width+col]=values[i]-273.15;
  }
  const raw=Buffer.alloc((width*4+1)*height);
  for(let y=0;y<height;y++){
    const rowOffset=y*(width*4+1); raw[rowOffset]=0;
    for(let x=0;x<width;x++){
      const value=grid[y*width+x], pixel=rowOffset+1+x*4;
      if(!Number.isFinite(value)){raw[pixel+3]=0;continue;}
      const rgb=ecmwfTempColor(value);raw[pixel]=rgb[0];raw[pixel+1]=rgb[1];raw[pixel+2]=rgb[2];raw[pixel+3]=205;
    }
  }
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6;ihdr[10]=0;ihdr[11]=0;ihdr[12]=0;
  return {png:Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),pngChunk('IHDR',ihdr),pngChunk('IDAT',require('zlib').deflateSync(raw,{level:6})),pngChunk('IEND',Buffer.alloc(0))]),width,height};
}
let ecmwfDecoderPromise = null;
async function getEcmwfDecoder() {
  if (!ecmwfDecoderPromise) {
    ecmwfDecoderPromise = (async () => {
      // Decoder GRIB2 mantido em TypeScript puro; JPEG2000 é carregado pelo subpath Node.
      const grib = await import('@azohra/meteo.grib');
      const j2k = await import('@azohra/meteo.grib/j2k-node');
      const required = ['splitMessages', 'parseFields', 'parseGrid', 'decodeFieldValues'];
      const missing = required.filter((name) => typeof grib[name] !== 'function');
      if (missing.length) throw new Error('Decoder GRIB2 sem exports necessários: ' + missing.join(', '));
      if (typeof j2k.createNodeJ2kDecoder !== 'function') {
        throw new Error('O decoder JPEG2000 do pacote GRIB2 não está disponível.');
      }
      const decodeJ2k = await j2k.createNodeJ2kDecoder();
      console.log('[CLOUDGOD ECMWF] Decoder GRIB2/JPEG2000 inicializado.');
      return { ...grib, decodeJ2k };
    })().catch((error) => {
      ecmwfDecoderPromise = null;
      throw new Error('Não foi possível inicializar o decoder GRIB2: ' + (error?.message || error));
    });
  }
  return ecmwfDecoderPromise;
}

// Constrói as coordenadas na mesma ordem de varredura dos valores GRIB2.
// O ECMWF IFS HRES 0.25° usa grade latitude/longitude regular (template 3.0).
function ecmwfGridCoordinates(grid, valueCount) {
  if (!grid || grid.kind !== 'latlon') {
    throw new Error('ECMWF HRES retornou uma grade diferente de latitude/longitude regular.');
  }
  const ni = Number(grid.ni), nj = Number(grid.nj);
  if (!Number.isInteger(ni) || !Number.isInteger(nj) || ni < 2 || nj < 2 || ni * nj !== valueCount) {
    throw new Error(`Dimensões GRIB2 incompatíveis: ${ni}x${nj}, valores=${valueCount}.`);
  }
  const lats = new Float64Array(valueCount);
  const lons = new Float64Array(valueCount);
  const iSign = grid.iScansNegatively ? -1 : 1;
  const jSign = grid.jScansPositively ? 1 : -1;
  const firstLat = Number(grid.latitudeOfFirstGridPoint);
  const firstLon = Number(grid.longitudeOfFirstGridPoint);
  const di = Number(grid.iDirectionIncrement);
  const dj = Number(grid.jDirectionIncrement);
  if (![firstLat, firstLon, di, dj].every(Number.isFinite) || di <= 0 || dj <= 0) {
    throw new Error('Metadados de coordenadas inválidos no GRIB2 ECMWF.');
  }

  for (let j = 0; j < nj; j++) {
    for (let i = 0; i < ni; i++) {
      let ii = i;
      let jj = j;
      if (grid.alternativeRowScanning && (grid.jPointsAreConsecutive ? i : j) % 2 === 1) {
        if (grid.jPointsAreConsecutive) jj = nj - 1 - j;
        else ii = ni - 1 - i;
      }
      const index = grid.jPointsAreConsecutive ? (ii * nj + jj) : (jj * ni + ii);
      lats[index] = firstLat + jSign * jj * dj;
      lons[index] = firstLon + iSign * ii * di;
    }
  }
  return { lats, lons };
}

function isEcmwfTwoMetreTemperature(section4) {
  // GRIB2 Section 4, Product Definition Template 4.0.
  // Octet 23 (zero-based index 22) is typeOfFirstFixedSurface.
  // 103 = specified height above ground; 2 m is encoded in octets 25-28.
  // The former check at index 17 tested the time-unit indicator instead,
  // so valid 2t fields were rejected after downloading and decoding.
  if (!section4 || section4.length < 34 || section4[4] !== 4) return false;
  const productTemplate = (section4[7] << 8) | section4[8];
  return productTemplate === 0 &&
    section4[9] === 0 &&
    section4[10] === 0 &&
    section4[22] === 103;
}

function ecmwfRunCandidates() {
  const now=new Date(Date.now()-4*60*60*1000); // allow for 0.25° dissemination delay
  now.setUTCMinutes(0,0,0);
  const runs=[];
  for(let d=0;d<3;d++){
    const date=new Date(now);date.setUTCDate(date.getUTCDate()-d);
    const ymd=date.toISOString().slice(0,10).replace(/-/g,''), datePath=ymd; // ECMWF URL uses YYYYMMDD, not YYYY/MM/DD
    for(const hour of [18,12,6,0]){
      if(d===0&&hour>now.getUTCHours())continue;
      const cycleDate=new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate(),hour));
      if(cycleDate>now)continue;
      const hh=String(hour).padStart(2,'0');
      runs.push({ymd,hh,datePath,stamp:`${ymd}${hh}0000`});
    }
  }
  runs.sort((a,b)=>b.stamp.localeCompare(a.stamp));
  return runs.slice(0,8);
}
async function fetchEcmwfTemperatureGrib() {
  const decoder = await getEcmwfDecoder();
  const runs=ecmwfRunCandidates();
  const steps=[0,6];
  let chosen=null;
  for(const run of runs){
    for(const step of steps){
      const stepText=`${step}h`;
      const base=`${ECMWF_ROOT}/${run.datePath}/${run.hh}z/ifs/0p25/oper/${run.stamp}-${stepText}-oper-fc`;
      let indexRes;
      try{ indexRes=await fetchWithTimeout(base+'.index',{headers:{'User-Agent':'CLOUDGOD ECMWF OpenData temperature proxy/1.0','Accept':'text/plain'},cache:'no-store'},ECMWF_TEMP_TIMEOUT_MS); }
      catch(_){continue;}
      if(!indexRes.ok)continue;
      const indexText=await indexRes.text();
      const indexRecords=indexText.split(/\r?\n/).map(line=>{try{return JSON.parse(line);}catch(_){return null;}}).filter(Boolean);
      // The URL itself fixes the forecast step; index metadata can vary by run.
      // Accept the documented param=2t and equivalent param IDs, while retaining
      // strict byte-range checks so we never download an invalid range.
      const record=indexRecords.find(r=>{
        const param=String(r.param??r.shortName??r.parameter??'').trim().toLowerCase();
        const paramId=Number(r.paramId??r.param_id);
        const levtype=String(r.levtype??r.levelType??'').trim().toLowerCase();
        const offset=Number(r._offset??r.offset), length=Number(r._length??r.length);
        return (param==='2t'||param==='t2m'||paramId===167) &&
          (!levtype||levtype==='sfc'||levtype==='surface') &&
          Number.isFinite(offset)&&Number.isFinite(length)&&offset>=0&&length>0;
      });
      if(!record)continue;
      const start=Number(record._offset??record.offset),length=Number(record._length??record.length),end=start+length-1;
      let gribRes;
      try{gribRes=await fetchWithTimeout(base+'.grib2',{headers:{'User-Agent':'CLOUDGOD ECMWF OpenData temperature proxy/1.0','Range':`bytes=${start}-${end}`,'Accept':'application/octet-stream'},cache:'no-store'},ECMWF_TEMP_TIMEOUT_MS);}
      catch(_){continue;}
      if(gribRes.status!==206)continue; // never accept a full-file response when range is ignored
      const bytes=new Uint8Array(await gribRes.arrayBuffer());
      if(!bytes.length)continue;
      try {
        const messages = decoder.splitMessages(bytes);
        for (const message of messages) {
          const fields = decoder.parseFields(message);
          for (const field of fields) {
            if (!isEcmwfTwoMetreTemperature(field.section4)) continue;
            const grid = decoder.parseGrid(field.section3);
            const decoded = decoder.decodeFieldValues(field, { decodeJ2k: decoder.decodeJ2k });
            const vals = decoded?.values;
            if (!vals?.length) continue;
            const { lats, lons } = ecmwfGridCoordinates(grid, vals.length);
            const png = encodeTemperaturePng(vals, lats, lons);
            const valid = new Date(Date.UTC(Number(run.ymd.slice(0,4)), Number(run.ymd.slice(4,6))-1, Number(run.ymd.slice(6,8)), Number(run.hh)+step)).toISOString();
            chosen = { ...png, run: `${run.ymd} ${run.hh}Z`, step: `${step}h`, valid, bytes: bytes.length };
            return chosen;
          }
        }
      } catch (err) {
        console.warn('[CLOUDGOD ECMWF] GRIB2 decode failed:', err?.stack || err?.message || err);
      }
    }
  }
  throw new Error('ECMWF Open Data: não encontrei um campo 2t (2 m) disponível nos ciclos recentes.');
}
app.get('/api/ecmwf-temperature', async (_req,res)=>{
  res.set('Cache-Control','public, max-age=300, stale-while-revalidate=600');
  res.set('X-Content-Type-Options','nosniff');
  try{
    let data;
    if(ecmwfTemperatureCache&&Date.now()-ecmwfTemperatureCacheAt<ECMWF_TEMP_CACHE_MS)data=ecmwfTemperatureCache;
    else{
      if(!ecmwfTemperatureRequestPromise)ecmwfTemperatureRequestPromise=fetchEcmwfTemperatureGrib().finally(()=>{ecmwfTemperatureRequestPromise=null;});
      data=await ecmwfTemperatureRequestPromise;
      ecmwfTemperatureCache=data;ecmwfTemperatureCacheAt=Date.now();
    }
    res.set({'Content-Type':'image/png','Content-Length':String(data.png.length),'X-ECMWF-Model':'IFS HRES','X-ECMWF-Grid':'0.25 degree','X-ECMWF-Run':data.run,'X-ECMWF-Step':data.step,'X-ECMWF-Valid':data.valid,'X-ECMWF-Image-Size':`${data.width}x${data.height}`});
    return res.status(200).send(data.png);
  }catch(err){
    console.error('[CLOUDGOD ECMWF temperature]',err?.message||err);
    return res.status(502).type('text/plain').send(err?.message||'Falha ao buscar/decodificar ECMWF IFS HRES.');
  }
});



// Busca de imagens de radar com DNS de contingência, redirecionamentos e nova tentativa.
// Reaproveita cptecLookup (resolvedor do sistema + 1.1.1.1/8.8.8.8), que é genérico por hostname.
const RADAR_ALLOWED_HOSTS = new Set(['api-redemet.decea.mil.br']);
const radarHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });

function radarGetOnce(urlObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = https.request(urlObj, {
      method: 'GET',
      headers: {
        Accept: 'image/png,image/*;q=0.9,application/octet-stream;q=0.8,*/*;q=0.5',
        'User-Agent': 'Mozilla/5.0 (compatible; CLOUDGOD-Radar-Proxy/1.1)',
        Referer: 'https://api-redemet.decea.mil.br/',
        'Accept-Encoding': 'identity'
      },
      lookup: cptecLookup,
      agent: radarHttpsAgent,
      servername: urlObj.hostname,
      timeout: timeoutMs
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 12 * 1024 * 1024) { request.destroy(new Error('Imagem excede o limite de 12 MB.')); return; }
        chunks.push(Buffer.from(chunk));
      });
      response.on('error', reject);
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks)
      }));
    });
    request.on('timeout', () => {
      const error = new Error('Tempo limite ao buscar imagem REDEMET.');
      error.name = 'AbortError';
      request.destroy(error);
    });
    request.on('error', reject);
    request.end();
  });
}

async function fetchRadarImage(startUrl, timeoutMs = 25000) {
  let current = new URL(startUrl.href);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      for (let hop = 0; hop < 4; hop++) {
        if (current.protocol !== 'https:' || !RADAR_ALLOWED_HOSTS.has(current.hostname) || (current.port && current.port !== '443')) {
          throw new Error('Redirecionamento para host não permitido.');
        }
        const result = await radarGetOnce(current, timeoutMs);
        if ([301, 302, 303, 307, 308].includes(result.status) && result.headers.location) {
          current = new URL(result.headers.location, current);
          continue;
        }
        return result;
      }
      throw new Error('Redirecionamentos demais na REDEMET.');
    } catch (error) {
      lastError = error;
      current = new URL(startUrl.href);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastError || new Error('Falha ao buscar imagem REDEMET.');
}

// Proxy de imagens de radar REDEMET: usado pelo index.html para raster/CORS
// Endpoint: /api/radar-image?url=<URL da imagem oficial>
app.route('/api/radar-image').get(async (req, res) => {
  applyRadarImageCors(res);

  const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
  let target;
  try {
    target = new URL(rawUrl, 'https://api-redemet.decea.mil.br');
  } catch (_) {
    return res.status(400).type('text/plain').send('URL de imagem inválida.');
  }

  // Restrição para impedir que o proxy seja usado para acessar outros serviços.
  if (
    target.protocol !== 'https:' ||
    target.hostname !== 'api-redemet.decea.mil.br' ||
    (target.port && target.port !== '443') ||
    target.username ||
    target.password
  ) {
    return res.status(400).type('text/plain').send('Host de imagem não permitido.');
  }

  try {
    const upstream = await fetchRadarImage(target, 25000);

    if (upstream.status < 200 || upstream.status >= 300) {
      return res.status(502).type('text/plain').send(`REDEMET respondeu HTTP ${upstream.status}.`);
    }

    const upstreamType = String(upstream.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const bytes = upstream.body;
    if (!bytes.length) return res.status(502).type('text/plain').send('Imagem REDEMET vazia.');
    if (bytes.length > 12 * 1024 * 1024) {
      return res.status(413).type('text/plain').send('Imagem excede o limite de 12 MB.');
    }

    // Algumas respostas de imagem chegam como application/octet-stream.
    // Confirma o formato pelos bytes, em vez de rejeitar um raster válido.
    const detectedType = detectImageType(bytes);
    // Alguns gateways devolvem HTML de erro com Content-Type image/*.
    // A assinatura binária é a validação definitiva para o MapLibre.
    const supportedTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    const contentType = detectedType;
    if (!contentType || !supportedTypes.has(contentType)) {
      console.error('[CLOUDGOD] REDEMET não entregou imagem:', {
        contentType: upstreamType,
        bytes: bytes.length,
        url: target.pathname
      });
      return res.status(502).type('text/plain').send('A REDEMET não retornou um raster de imagem reconhecido.');
    }

    res.set({
      'Cache-Control': 'public, max-age=30, stale-while-revalidate=15',
      'Content-Type': contentType,
      'Content-Length': String(bytes.length),
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'X-Radar-Proxy': 'REDEMET',
      'X-Radar-Image-Format': contentType,
      'Access-Control-Expose-Headers': 'X-Radar-Proxy, X-Radar-Image-Format'
    });
    return res.status(200).send(bytes);
  } catch (error) {
    const timeout = error?.name === 'AbortError';
    console.error('[CLOUDGOD] Falha no proxy REDEMET:', error?.message || error);
    return res.status(502).type('text/plain').send(timeout
      ? 'Tempo limite ao buscar imagem REDEMET.'
      : 'Não foi possível conectar à REDEMET (' + (error?.code || error?.message || 'erro desconhecido') + ').');
  }
});

// ---------------------------------------------------------------------------
// Proxy de PIXELS para REALGOD / ULTRA CLOUD / SUPER RES (CPTEC, CEMADEN, IPMet, REDEMET).
// O navegador só consegue ler os pixels de um raster (getImageData) se a imagem vier com
// Access-Control-Allow-Origin. Estas fontes não mandam esse cabeçalho; por isso o servidor
// busca a imagem e a devolve com CORS aberto. O destino fica restrito a uma lista de hosts.
// Endpoint: /api/radar-pixels?url=<URL https da imagem>
// ---------------------------------------------------------------------------
const PIXEL_ALLOWED_SUFFIXES = ['.inpe.br', '.cemaden.gov.br', '.ipmetradar.com.br', '.decea.mil.br']
  .concat(String(process.env.CLOUDGOD_PIXEL_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
const PIXEL_ALLOWED_EXACT = new Set(['ipmetradar.com.br', 'www.ipmetradar.com.br', 'inpe.br']);

function isPixelHostAllowed(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || /^[0-9.]+$/.test(host) || host.includes(':')) return false; // sem IP literal
  if (PIXEL_ALLOWED_EXACT.has(host)) return true;
  return PIXEL_ALLOWED_SUFFIXES.some((suffix) => host === suffix.replace(/^\./, '') || host.endsWith(suffix));
}

app.options('/api/radar-pixels', (_req, res) => {
  applyRadarImageCors(res);
  res.status(204).end();
});

app.get('/api/radar-pixels', async (req, res) => {
  applyRadarImageCors(res);
  const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
  let target;
  try {
    target = new URL(rawUrl);
  } catch (_) {
    return res.status(400).type('text/plain').send('URL de imagem inválida.');
  }
  if (target.protocol !== 'https:' || target.username || target.password || (target.port && target.port !== '443') || !isPixelHostAllowed(target.hostname)) {
    return res.status(400).type('text/plain').send('Host de imagem não permitido.');
  }

  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      let current = new URL(target.href);
      let upstream = null;
      for (let hop = 0; hop < 4; hop++) {
        if (current.protocol !== 'https:' || (current.port && current.port !== '443') || !isPixelHostAllowed(current.hostname)) {
          throw new Error('Redirecionamento para host não permitido.');
        }
        upstream = await fetch(current.href, {
          redirect: 'manual',
          signal: controller.signal,
          headers: { Accept: 'image/png,image/*;q=0.9,*/*;q=0.5', 'User-Agent': 'CLOUDGOD-Pixel-Proxy/1.0' }
        });
        if ([301, 302, 303, 307, 308].includes(upstream.status) && upstream.headers.get('location')) {
          current = new URL(upstream.headers.get('location'), current);
          continue;
        }
        break;
      }
      if (!upstream || !upstream.ok) {
        clearTimeout(timer);
        return res.status(502).type('text/plain').send('A fonte respondeu HTTP ' + (upstream ? upstream.status : '?') + '.');
      }
      const bytes = Buffer.from(await upstream.arrayBuffer());
      clearTimeout(timer);
      if (!bytes.length) return res.status(502).type('text/plain').send('Imagem vazia.');
      if (bytes.length > 15 * 1024 * 1024) return res.status(413).type('text/plain').send('Imagem excede o limite de 15 MB.');
      const contentType = detectImageType(bytes);
      if (!contentType || contentType === 'image/tiff') {
        return res.status(502).type('text/plain').send('A fonte não retornou um raster de imagem reconhecido.');
      }
      res.set({
        'Cache-Control': 'public, max-age=30, stale-while-revalidate=15',
        'Content-Type': contentType,
        'Content-Length': String(bytes.length),
        'Content-Disposition': 'inline',
        'X-Content-Type-Options': 'nosniff',
        'X-Radar-Proxy': 'PIXELS',
        'Access-Control-Expose-Headers': 'X-Radar-Proxy'
      });
      return res.status(200).send(bytes);
    } catch (error) {
      clearTimeout(timer);
      lastError = error;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 300));
    }
  }
  console.error('[CLOUDGOD] Falha no proxy de pixels:', lastError && (lastError.message || lastError));
  const timeout = lastError && lastError.name === 'AbortError';
  return res.status(502).type('text/plain').send(timeout ? 'Tempo limite ao buscar a imagem.' : 'Não foi possível buscar a imagem (' + ((lastError && (lastError.code || lastError.message)) || 'erro desconhecido') + ').');
});

app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'CLOUDGOD CPTEC + NOAA GLM + ECMWF HRES Temperature',
    apis: ['/api/cptec', '/api/lightning', '/api/radar-image', '/api/radar-pixels', '/api/avisos', '/api/ecmwf-temperature', '/api/cloudgod-velocity', '/api/cptecftp', '/api/cptec-ppivr', '/api/ipmet-frames', '/api/ipmet-wms', '/api/simepar-image'],
    cptec: {
      upstream: 'https://nowcasting.cptec.inpe.br/api/v1',
      dnsFallback: ['1.1.1.1', '8.8.8.8'],
      dnsCacheEntries: cptecDnsCache.size,
      responseCacheEntries: cptecResponseCache.size,
      responseCacheLimit: CPTEC_CACHE_MAX_ENTRIES
    }
  });
});

app.options(['/api/cptec', '/api/lightning', '/api/radar-image', '/api/ecmwf-temperature'], (req, res) => {
  if (req.path === '/api/radar-image') {
    applyRadarImageCors(res);
    return res.status(204).end();
  }
  if (!applyCors(req, res)) return res.status(403).end();
  return res.status(204).end();
});

// Proxy CPTEC
app.get('/api/cptec', async (req, res) => {
  if (!applyCors(req, res)) return res.status(403).json({ error: 'Origem não autorizada.' });

  const requestedPath = typeof req.query.path === 'string'
    ? req.query.path.trim()
    : '';

  // Identificadores de camada e timestamps aceitos pelo Nowcasting.
  // O host de destino permanece fixo em CPTEC_BASE.
  const safeLayer = '[A-Za-z0-9._~-]+';
  const safeTimestamp = '(?:20\\d{10,14}|20\\d{2}-\\d{2}-\\d{2}[Tt]\\d{2}:?\\d{2}(?::?\\d{2})?(?:\\.\\d{1,3})?(?:[Zz]|[+-]\\d{2}:?\\d{2})?)';
  const isJsonEndpoint = new RegExp('^/paths/radar/layers/' + safeLayer + '/(times|legend)$', 'i').test(requestedPath);
  const isFrameEndpoint = new RegExp('^/paths/frames/radar/' + safeLayer + '/' + safeTimestamp + '/full$', 'i').test(requestedPath);

  if (
    (!isJsonEndpoint && !isFrameEndpoint) ||
    requestedPath.includes('..') ||
    requestedPath.includes('\\\\') ||
    requestedPath.includes('?') ||
    requestedPath.includes('#') ||
    requestedPath.includes('//')
  ) {
    return res.status(400).json({ error: 'Caminho CPTEC inválido ou não permitido.', receivedPath: requestedPath });
  }

  try {
    const upstream = await fetchCptecWithDns(CPTEC_BASE + requestedPath, {
      headers: {
        Accept: isFrameEndpoint ? 'image/*, application/octet-stream;q=0.9, */*;q=0.8' : 'application/json, text/plain, */*',
        'User-Agent': 'CLOUDGOD-CPTEC-Proxy/1.2'
      }
    }, isFrameEndpoint ? 30000 : REQUEST_TIMEOUT_MS);

    if (!upstream.ok) {
      const message = `O CPTEC respondeu HTTP ${upstream.status}.`;
      if (isFrameEndpoint) return res.status(502).type('text/plain').send(message);
      return res.status(502).json({ error: message, upstreamStatus: upstream.status });
    }

    if (isFrameEndpoint) {
      const upstreamType = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (!bytes.length) return res.status(502).type('text/plain').send('O CPTEC retornou uma imagem vazia.');
      if (bytes.length > 15 * 1024 * 1024) {
        return res.status(413).type('text/plain').send('Quadro do radar excede o limite de 15 MB.');
      }

      // O gateway pode entregar octet-stream/MIME genérico; identifica o raster
      // pela assinatura binária para que o navegador consiga renderizá-lo.
      const detectedType = detectImageType(bytes);
      const contentType = detectedType || (
        ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(upstreamType)
          ? upstreamType
          : ''
      );
      if (!contentType) {
        console.error('[CLOUDGOD CPTEC] Quadro não reconhecido como imagem:', {
          upstreamType,
          bytes: bytes.length,
          path: requestedPath
        });
        return res.status(502).type('text/plain').send('O CPTEC não retornou um quadro de radar em formato de imagem reconhecido.');
      }

      res.set({
        'Cache-Control': 'public, max-age=15, stale-while-revalidate=10',
        'X-Content-Type-Options': 'nosniff',
        'Content-Type': contentType,
        'Content-Length': String(bytes.length),
        'X-CPTEC-Proxy': 'Nowcasting',
        'Access-Control-Expose-Headers': 'X-CPTEC-Proxy'
      });
      return res.status(200).send(bytes);
    }

    const body = await upstream.text();
    try {
      res.set({ 'Cache-Control': 'no-store, no-cache, must-revalidate', 'Content-Type': 'application/json; charset=utf-8' });
      return res.status(200).json(JSON.parse(body));
    } catch (_error) {
      return res.status(502).json({ error: 'O CPTEC retornou uma resposta que não é JSON válido.' });
    }
  } catch (error) {
    const timedOut = error?.name === 'AbortError';
    const message = timedOut ? 'Tempo limite ao consultar o CPTEC.' : 'Não foi possível conectar ao serviço do CPTEC.';
    if (isFrameEndpoint) return res.status(502).type('text/plain').send(message);
    return res.status(502).json({ error: message, detail: timedOut ? 'upstream_timeout' : 'upstream_connection_failed' });
  }
});

function xmlDecode(value) {
  return value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function glmPrefix(hour) {
  const year = hour.getUTCFullYear();
  const start = Date.UTC(year, 0, 1);
  const day = Math.floor((Date.UTC(year, hour.getUTCMonth(), hour.getUTCDate()) - start) / 86400000) + 1;
  return `${GLM_PRODUCT}/${year}/${String(day).padStart(3, '0')}/${String(hour.getUTCHours()).padStart(2, '0')}/`;
}
async function listGlmFiles(startTime, endTime) {
  const prefixes = [];
  const cursor = new Date(startTime);
  cursor.setUTCMinutes(0, 0, 0);

  const lastHour = new Date(endTime);
  lastHour.setUTCMinutes(0, 0, 0);

  while (cursor <= lastHour) {
    prefixes.push(glmPrefix(cursor));
    cursor.setUTCHours(cursor.getUTCHours() + 1);
  }

  const found = [];

  for (const prefix of prefixes) {
    let continuationToken;

    do {
      const url = new URL(`${NOAA_BUCKET}/`);
      url.searchParams.set('list-type', '2');
      url.searchParams.set('prefix', prefix);

      if (continuationToken) {
        url.searchParams.set('continuation-token', continuationToken);
      }

      const response = await fetchWithTimeout(url, {
        headers: { Accept: 'application/xml' }
      });

      if (!response.ok) {
        throw new Error(`NOAA S3 list HTTP ${response.status}`);
      }

      const xml = await response.text();
      const contents = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) || [];

      for (const item of contents) {
        const keyMatch = item.match(/<Key>([\s\S]*?)<\/Key>/);
        if (!keyMatch) continue;

        const key = xmlDecode(keyMatch[1]);
        if (!key.endsWith('.nc')) continue;

        const stamp = key.match(/_s(\d{14})/);
        if (!stamp) continue;

        // Formato NOAA: YYYYDDDHHMMSSs (o último dígito representa décimos).
        const startStamp = stamp[1];
        const year = Number(startStamp.slice(0, 4));
        const day = Number(startStamp.slice(4, 7));
        const hh = Number(startStamp.slice(7, 9));
        const mm = Number(startStamp.slice(9, 11));
        const ss = Number(startStamp.slice(11, 13));
        const tenth = Number(startStamp.slice(13, 14));

        // O campo DDD do nome NOAA é o dia do ano (001–366), não o dia do mês.
        // Converter a partir de 1º de janeiro evita descartar todos os arquivos recentes.
        const fileTime = new Date(
          Date.UTC(year, 0, 1, hh, mm, ss, tenth * 100) + (day - 1) * 86400000
        );

        if (fileTime >= startTime && fileTime <= endTime) {
          found.push({
            key,
            time: fileTime,
            url: `${NOAA_BUCKET}/${key}`
          });
        }
      }

      continuationToken = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];

      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      if (!truncated) continuationToken = undefined;

    } while (continuationToken);
  }

  found.sort((a, b) => a.time - b.time);
  return found;
}

async function getH5Module() {
  if (!h5wasmModulePromise) {
    h5wasmModulePromise = (async () => {
      const imported = await import('h5wasm/node');
      const h5wasm = imported.default || imported;
      await h5wasm.ready;
      if (typeof h5wasm.File !== 'function') {
        throw new Error('h5wasm não disponibilizou a classe File.');
      }
      return h5wasm;
    })().catch((error) => {
      h5wasmModulePromise = null;
      throw error;
    });
  }
  return h5wasmModulePromise;
}

async function getH5Dataset(filePath) {
  const h5wasm = await getH5Module();
  return new h5wasm.File(filePath, 'r');
}

function getH5Variable(dataset, name) {
  try {
    return dataset.get(name);
  } catch (_error) {
    return null;
  }
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function getVariableAttribute(variable, name) {
  if (!variable) return null;
  const attribute = variable.attrs?.[name];
  if (attribute === undefined || attribute === null) return null;

  if (
    typeof attribute === 'object' &&
    !ArrayBuffer.isView(attribute) &&
    Object.prototype.hasOwnProperty.call(attribute, 'value')
  ) {
    return attribute.value;
  }
  return attribute;
}

function firstNumeric(value, fallback) {
  if (value === undefined || value === null) return fallback;

  if (ArrayBuffer.isView(value) || Array.isArray(value)) {
    return value.length ? finiteNumber(value[0]) ?? fallback : fallback;
  }

  return finiteNumber(value) ?? fallback;
}

async function unpackVariable(variable) {
  if (!variable) throw new Error('Variável NetCDF ausente.');

  const raw = variable.value;
  if (!raw || typeof raw.length !== 'number') {
    throw new Error(`A variável ${variable.path || ''} não contém dados legíveis.`);
  }

  const scale = firstNumeric(await getVariableAttribute(variable, 'scale_factor'), 1);
  const offset = firstNumeric(await getVariableAttribute(variable, 'add_offset'), 0);
  const fill = await getVariableAttribute(variable, '_FillValue');
  const missing = await getVariableAttribute(variable, 'missing_value');
  const unsignedAttribute = await getVariableAttribute(variable, '_Unsigned');

  const dtype = String(variable.dtype || '').toLowerCase();
  const metadataSize = Number(variable.metadata?.size || 0);
  const bitsMatch = dtype.match(/(?:u|i)(1|2|4|8)$/);
  const bits = bitsMatch ? Number(bitsMatch[1]) * 8 : metadataSize * 8;
  const unsigned = dtype.includes('u') ||
    String(unsignedAttribute ?? '').toLowerCase() === 'true' ||
    unsignedAttribute === 1;
  const unsignedModulus = bits > 0 && bits <= 32 ? 2 ** bits : 0;

  const fillValues = [fill, missing]
    .flatMap((value) =>
      ArrayBuffer.isView(value) || Array.isArray(value) ? Array.from(value) : [value]
    )
    .map((value) => finiteNumber(value))
    .filter((value) => value !== null);

  const values = new Array(raw.length);

  for (let i = 0; i < raw.length; i++) {
    const packed = finiteNumber(raw[i]);

    // Verificar _FillValue antes de interpretar inteiros como unsigned.
    if (packed === null || fillValues.includes(packed)) {
      values[i] = null;
      continue;
    }

    const unpacked = unsigned && unsignedModulus && packed < 0
      ? packed + unsignedModulus
      : packed;

    const value = unpacked * scale + offset;
    values[i] = Number.isFinite(value) ? value : null;
  }

  return values;
}

async function decodeGlmFile(fileInfo) {
  let tempPath;
  let dataset;

  try {
    const response = await fetchWithTimeout(fileInfo.url, {
      headers: { Accept: 'application/octet-stream' }
    }, 30000);

    if (!response.ok) {
      throw new Error(`Arquivo NOAA HTTP ${response.status}`);
    }

    const bytes = Buffer.from(await response.arrayBuffer());

    if (!bytes.length) {
      throw new Error('A NOAA retornou um arquivo vazio.');
    }

    tempPath = path.join(
      os.tmpdir(),
      `cloudgod-glm-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.nc`
    );

    await fs.writeFile(tempPath, bytes);
    dataset = await getH5Dataset(tempPath);

    const latVar = getH5Variable(dataset, 'flash_lat');
    const lonVar = getH5Variable(dataset, 'flash_lon');

    if (!latVar || !lonVar) {
      throw new Error('O NetCDF não contém flash_lat e/ou flash_lon.');
    }

    const energyVar = getH5Variable(dataset, 'flash_energy');
    const flashTimeVar = getH5Variable(dataset, 'flash_time_offset_of_first_event');

    const [latitudes, longitudes, energies, flashTimeOffsets] = await Promise.all([
      unpackVariable(latVar),
      unpackVariable(lonVar),
      energyVar
        ? unpackVariable(energyVar).catch(() => null)
        : Promise.resolve(null),
      flashTimeVar
        ? unpackVariable(flashTimeVar).catch(() => null)
        : Promise.resolve(null)
    ]);

    const count = Math.min(latitudes.length, longitudes.length);
    const features = [];
    let invalidCoordinates = 0;

    for (let i = 0; i < count; i++) {
      const lat = finiteNumber(latitudes[i]);
      const lon = finiteNumber(longitudes[i]);

      if (
        lat === null ||
        lon === null ||
        lat < -90 ||
        lat > 90 ||
        lon < -180 ||
        lon > 180
      ) {
        invalidCoordinates++;
        continue;
      }

      const energy = energies && i < energies.length
        ? finiteNumber(energies[i])
        : null;

      const timeOffset = flashTimeOffsets && i < flashTimeOffsets.length
        ? finiteNumber(flashTimeOffsets[i])
        : null;
      const flashDate = timeOffset === null
        ? fileInfo.time
        : new Date(fileInfo.time.getTime() + timeOffset * 1000);
      const time = flashDate.toISOString();

      features.push({
        type: 'Feature',
        id: `${fileInfo.key}:${i}`,
        geometry: {
          type: 'Point',
          coordinates: [lon, lat]
        },
        properties: {
          id: `${fileInfo.key}:${i}`,
          flash_id: `${fileInfo.key}:${i}`,
          type: 'flash',
          source: 'NOAA GOES-19 GLM',
          product: GLM_PRODUCT,
          time,
          timestamp: time,
          flash_time: time,
          time_utc: time,
          ...(energy === null ? {} : {
            energy_j: energy,
            energy
          })
        }
      });
    }

    return {
      features,
      records_read: count,
      invalid_coordinates: invalidCoordinates,
      error: null
    };

  } catch (error) {
    console.warn(
      `[CLOUDGOD] Falha ao decodificar ${fileInfo.key}:`,
      error?.stack || error
    );

    return {
      features: [],
      records_read: 0,
      invalid_coordinates: 0,
      error: error?.message || 'Erro desconhecido ao decodificar NetCDF4/HDF5.'
    };

  } finally {
    if (dataset?.close) {
      try {
        await dataset.close();
      } catch (_error) {}
    }

    if (tempPath) {
      try {
        await fs.unlink(tempPath);
      } catch (_error) {}
    }
  }
}
async function mapWithConcurrency(items, concurrency, mapper) {
  const output = new Array(items.length);
  let next = 0;

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (true) {
        const index = next++;

        if (index >= items.length) return;

        output[index] = await mapper(items[index]);
      }
    }
  );

  await Promise.all(workers);
  return output;
}

// Endpoint: /api/lightning?satellite=19&minutes=10
app.get('/api/lightning', async (req, res) => {
  if (!applyCors(req, res)) {
    return res.status(403).json({
      error: 'Origem não autorizada.'
    });
  }

  setApiHeaders(res);

  const satellite = Number.parseInt(req.query.satellite ?? '19', 10);
  const minutes = Number.parseInt(req.query.minutes ?? '10', 10);

  if (satellite !== 19) {
    return res.status(400).json({
      error: 'Somente GOES-19 está configurado.'
    });
  }

  if (
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > MAX_LIGHTNING_MINUTES
  ) {
    return res.status(400).json({
      error: `O intervalo deve ser de 1 a ${MAX_LIGHTNING_MINUTES} minutos.`
    });
  }

  const endTime = new Date(Date.now() - 30000);
  const startTime = new Date(
    endTime.getTime() - minutes * 60000
  );

  try {
    const files = await listGlmFiles(startTime, endTime);

    const decoded = await mapWithConcurrency(
      files,
      3,
      decodeGlmFile
    );

    const features = decoded.flatMap(
      (result) => result.features || []
    );

    const decodeErrors = decoded.filter(
      (result) => result.error
    );

    const recordsRead = decoded.reduce(
      (sum, result) => sum + (result.records_read || 0),
      0
    );

    const invalidCoordinates = decoded.reduce(
      (sum, result) => sum + (result.invalid_coordinates || 0),
      0
    );

    return res.status(200).json({
      type: 'FeatureCollection',
      features,

      metadata: {
        satellite: 19,
        instrument: 'GLM',
        product: GLM_PRODUCT,

        window_minutes: minutes,

        start_utc: startTime.toISOString(),
        end_utc: endTime.toISOString(),

        files_found: files.length,
        successful_files: decoded.length - decodeErrors.length,

        decode_errors: decodeErrors.length,
        decode_error_details: decodeErrors
          .slice(0, 5)
          .map((result) => result.error),

        records_read: recordsRead,
        invalid_coordinates: invalidCoordinates,

        flashes_found: features.length,

        source: 'NOAA Open Data on AWS',
        status: files.length === 0
          ? 'no_files_in_time_window'
          : features.length === 0
            ? (decodeErrors.length ? 'decode_failed' : 'no_flashes_detected')
            : 'ok'
      }
    });

  } catch (error) {
    console.error(
      '[CLOUDGOD] Erro na API de raios:',
      error
    );

    return res.status(502).json({
      error: 'Não foi possível consultar os dados GOES-19 GLM da NOAA.',
      detail: error?.name === 'AbortError'
        ? 'noaa_timeout'
        : 'noaa_glm_upstream_failed'
    });
  }
});

// ============================================================================
// VELOCIDADE RADIAL CLOUDGOD (produto próprio, ESTIMADO)
// ----------------------------------------------------------------------------
// Não é a velocidade Doppler medida pelo radar. O CLOUDGOD calcula o
// deslocamento dos ecos entre dois quadros consecutivos do CAPPI 3 km do
// CPTEC/INPE (rastreamento por correlação, método TREC), obtém um campo de
// vento de movimento (u, v) e projeta esse vetor na linha de visada do radar:
//   vr = (u·ΔE + v·ΔN) / r     (negativo = aproximando, positivo = afastando)
// Rota: GET /api/cloudgod-velocity?station=macae&time=202612101230[&moment=width][&format=json]
// moment=width -> LARGURA ESPECTRAL CLOUDGOD (estimada), mesma base de rastreamento.
// ============================================================================
const zlibCg = require('zlib');

const CG_VEL_STATIONS = {
  macae:       { label: 'INEA · Macaé (RJ)',            path: 'inea~macae~cappi~cappi3km',         center: [-22.4058, -41.8605],    rangeKm: 250 },
  ararangua:   { label: 'SDCSC · Araranguá (SC)',       path: 'sdcsc~ararangua~cappi~cappi3km',    center: [-28.9346, -49.3627],    rangeKm: 150 },
  gama:        { label: 'DECEA · Gama (DF)',            path: 'decea~gama~cappi~cappi3km',         center: [-15.97643, -48.016142], rangeKm: 250 },
  morroigreja: { label: 'DECEA · Morro da Igreja (SC)', path: 'decea~morroigreja~cappi~cappi3km',  center: [-28.12, -49.48],        rangeKm: 250 },
  picocouto:   { label: 'DECEA · Pico do Couto (RJ)',   path: 'decea~picocouto~cappi~cappi3km',    center: [-22.46, -43.29],        rangeKm: 250 }
};

const CG_VEL_WORK_SIZE = 200;      // grade de trabalho (lado maior, px)
const CG_VEL_OUT_MAX = 1600;       // lado maior do PNG final (resolução cheia)
const CG_VEL_FINE_SIZE = 400;      // grade fina do rastreamento guiado
const CG_VEL_BLOCK_HALF = 7;       // bloco TREC 15×15
const CG_VEL_BLOCK_STEP = 10;      // espaçamento entre blocos
const CG_VEL_MAX_SPEED = 55;       // m/s, limite físico da busca
const CG_VEL_MIN_CORR = 0.5;
const CG_VEL_MAX_RANGE = 40;       // escala de cores ±40 m/s
const CG_VEL_CACHE_MAX = 200;
const CG_VEL_CACHE_MS = 60 * 60 * 1000;
const CG_VEL_MAX_PARALLEL = 2;

const cgVelCache = new Map();      // station|time|format -> { body, headers, expiresAt }
const cgVelInflight = new Map();
const cgFieldCache = new Map();    // path|time -> campo decodificado
let cgVelActive = 0;
const cgVelWaiters = [];

async function cgVelSlot(task) {
  if (cgVelActive >= CG_VEL_MAX_PARALLEL) await new Promise((resolve) => cgVelWaiters.push(resolve));
  cgVelActive++;
  try { return await task(); }
  finally {
    cgVelActive--;
    const next = cgVelWaiters.shift();
    if (next) next();
  }
}

function cgCachePut(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

// ---------- Decodificador PNG (sem dependências) ----------
function cgDecodePng(buf) {
  if (!Buffer.isBuffer(buf) || !buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error('O quadro do CPTEC não está em PNG.');
  }
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0, palette = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('PNG sem cabeçalho válido.');
  if (interlace) throw new Error('PNG entrelaçado não suportado.');
  if (width * height > 16e6) throw new Error('PNG grande demais.');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error('Tipo de cor PNG não suportado.');
  const bitsPerPixel = channels * bitDepth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const stride = Math.ceil(width * bitsPerPixel / 8);
  const raw = zlibCg.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error('PNG truncado.');
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const inOff = y * (stride + 1) + 1;
    const outOff = y * stride;
    const prevOff = outOff - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[inOff + i];
      const a = i >= bpp ? px[outOff + i - bpp] : 0;
      const b = y > 0 ? px[prevOff + i] : 0;
      const c = (y > 0 && i >= bpp) ? px[prevOff + i - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = x + ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c));
          break;
        }
        default: throw new Error('Filtro PNG inválido.');
      }
      px[outOff + i] = v & 255;
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  const sample = (rowOff, index) => { // amostra para profundidades < 8 bits
    const bit = index * bitDepth;
    const byte = px[rowOff + (bit >> 3)];
    return (byte >> (8 - bitDepth - (bit & 7))) & ((1 << bitDepth) - 1);
  };
  const hi = bitDepth === 16 ? 2 : 1;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r, g, b, a = 255;
      if (colorType === 3) {
        const idx = bitDepth < 8 ? sample(row, x) : px[row + x];
        r = palette ? palette[idx * 3] : 0; g = palette ? palette[idx * 3 + 1] : 0; b = palette ? palette[idx * 3 + 2] : 0;
        a = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 0) {
        let gray;
        if (bitDepth < 8) gray = Math.round(sample(row, x) * 255 / ((1 << bitDepth) - 1));
        else gray = px[row + x * hi];
        r = g = b = gray;
        if (trns && bitDepth === 8 && gray === trns.readUInt16BE(0)) a = 0;
      } else if (colorType === 2) {
        const p = row + x * 3 * hi;
        r = px[p]; g = px[p + hi]; b = px[p + 2 * hi];
        if (trns && bitDepth === 8 && r === trns.readUInt16BE(0) && g === trns.readUInt16BE(2) && b === trns.readUInt16BE(4)) a = 0;
      } else if (colorType === 4) {
        const p = row + x * 2 * hi;
        r = g = b = px[p]; a = px[p + hi];
      } else {
        const p = row + x * 4 * hi;
        r = px[p]; g = px[p + hi]; b = px[p + 2 * hi]; a = px[p + 3 * hi];
      }
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
    }
  }
  return { width, height, data: rgba };
}

function cgEncodePng(rgba, width, height) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlibCg.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

// ---------- Cor do quadro -> intensidade do eco ----------
function cgParseColor(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  let m = v.match(/^#([0-9a-f]{3})$/i);
  if (m) return [...m[1]].map((h) => parseInt(h + h, 16));
  m = v.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
  m = v.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (m) return [+m[1], +m[2], +m[3]].map((n) => Math.max(0, Math.min(255, Math.round(n))));
  return null;
}

// Usa a legenda oficial do CPTEC (cor -> dBZ) quando ela vier com números.
function cgLegendFromPayload(payload) {
  const entries = [];
  const walk = (value) => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== 'object') return;
    const rgb = cgParseColor(value.color || value.colour || value.hex || value.fill || value.background);
    const label = value.value ?? value.dbz ?? value.label ?? value.name ?? value.min ?? value.from;
    const num = typeof label === 'number' ? label : parseFloat(String(label ?? '').replace(',', '.').match(/-?\d+(?:\.\d+)?/)?.[0]);
    if (rgb && Number.isFinite(num)) entries.push({ rgb, dbz: num });
    Object.values(value).forEach((child) => { if (child && typeof child === 'object') walk(child); });
  };
  walk(payload);
  if (entries.length < 3) return null;
  const min = Math.min(...entries.map((e) => e.dbz));
  const max = Math.max(...entries.map((e) => e.dbz));
  if (!(max > min)) return null;
  return entries.map((e) => ({ rgb: e.rgb, level: 0.1 + 0.9 * (e.dbz - min) / (max - min) }));
}

// Paleta típica de radar: azul -> verde -> amarelo -> vermelho -> magenta.
function cgHueIntensity(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h;
  if (d === 0) h = 0;
  else if (max === r) h = 60 * (((g - b) / d) % 6);
  else if (max === g) h = 60 * ((b - r) / d + 2);
  else h = 60 * ((r - g) / d + 4);
  if (h < 0) h += 360;
  if (h <= 240) return 0.1 + 0.7 * (240 - h) / 240;
  return 0.8 + 0.2 * (h - 240) / 120;
}

// Campo escalar de eco (0 = sem eco) na resolução original do quadro.
function cgEchoField(img, legend) {
  const { width, height, data } = img;
  const field = new Float32Array(width * height);
  const memo = new Map();
  let echoes = 0;
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const a = data[p + 3];
    if (a < 48) continue;
    const r = data[p], g = data[p + 1], b = data[p + 2];
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    // Fundo escuro, grades, anéis e textos em tons de cinza não são eco.
    if (max < 40 || (max - min) / max < 0.18) continue;
    const key = (r << 16) | (g << 8) | b;
    let level = memo.get(key);
    if (level === undefined) {
      level = -1;
      if (legend) {
        let best = Infinity;
        for (const e of legend) {
          const dr = r - e.rgb[0], dg = g - e.rgb[1], db = b - e.rgb[2];
          const dist = dr * dr + dg * dg + db * db;
          if (dist < best) { best = dist; level = e.level; }
        }
        if (best > 3 * 45 * 45) level = -1;
      }
      if (level < 0) level = cgHueIntensity(r, g, b);
      memo.set(key, level);
    }
    field[i] = level;
    echoes++;
  }
  return { width, height, field, echoes };
}

// Reduz para a grade de trabalho (média dos pixels com eco).
function cgDownsample(echo, scale) {
  const gw = Math.max(16, Math.round(echo.width / scale));
  const gh = Math.max(16, Math.round(echo.height / scale));
  const out = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor(gy * echo.height / gh), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * echo.height / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor(gx * echo.width / gw), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * echo.width / gw));
      let sum = 0, n = 0, total = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const v = echo.field[y * echo.width + x];
          total++;
          if (v > 0) { sum += v; n++; }
        }
      }
      out[gy * gw + gx] = n / total >= 0.3 ? sum / n : 0;
    }
  }
  return { gw, gh, field: out };
}

// Correlação cruzada normalizada de um bloco de A contra B deslocado.
function cgNcc(A, B, gw, cx, cy, half, dx, dy, blockA, meanA, sdA) {
  let sumB = 0, sumB2 = 0, sumAB = 0, k = 0;
  for (let y = -half; y <= half; y++) {
    const rowB = (cy + y + dy) * gw + cx + dx;
    for (let x = -half; x <= half; x++, k++) {
      const vb = B[rowB + x];
      sumB += vb; sumB2 += vb * vb; sumAB += blockA[k] * vb;
    }
  }
  const n = k;
  const meanB = sumB / n;
  const varB = sumB2 / n - meanB * meanB;
  if (varB <= 1e-6) return -2;
  return (sumAB / n - meanA * meanB) / (sdA * Math.sqrt(varB));
}

function cgParabola(cm, c0, cp) {
  const den = cm - 2 * c0 + cp;
  if (!Number.isFinite(den) || den >= 0) return 0;
  const off = 0.5 * (cm - cp) / den;
  return Math.max(-0.5, Math.min(0.5, off));
}

// TREC: retorna grade de vetores (deslocamento em px da grade de trabalho).
function cgTrec(A, B, gw, gh, R) {
  const half = CG_VEL_BLOCK_HALF, step = CG_VEL_BLOCK_STEP;
  const margin = half + R;
  const xs = [], ys = [];
  for (let x = margin; x < gw - margin; x += step) xs.push(x);
  for (let y = margin; y < gh - margin; y += step) ys.push(y);
  const nx = xs.length, ny = ys.length;
  const du = new Float32Array(nx * ny).fill(NaN);
  const dv = new Float32Array(nx * ny).fill(NaN);
  const cc = new Float32Array(nx * ny).fill(NaN);
  const side = 2 * half + 1;
  const blockA = new Float32Array(side * side);
  const corr = new Float32Array((2 * R + 1) * (2 * R + 1));
  let valid = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const cx = xs[i], cy = ys[j];
      let sum = 0, sum2 = 0, echoes = 0, k = 0;
      for (let y = -half; y <= half; y++) {
        for (let x = -half; x <= half; x++, k++) {
          const v = A[(cy + y) * gw + cx + x];
          blockA[k] = v; sum += v; sum2 += v * v; if (v > 0) echoes++;
        }
      }
      if (echoes < 0.25 * side * side) continue;
      const meanA = sum / k;
      const varA = sum2 / k - meanA * meanA;
      if (varA < 4e-4) continue;
      const sdA = Math.sqrt(varA);
      let best = -2, bx = 0, by = 0;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          const c = cgNcc(A, B, gw, cx, cy, half, dx, dy, blockA, meanA, sdA);
          corr[(dy + R) * (2 * R + 1) + dx + R] = c;
          if (c > best) { best = c; bx = dx; by = dy; }
        }
      }
      if (best < CG_VEL_MIN_CORR || Math.abs(bx) === R || Math.abs(by) === R) continue;
      const at = (dx, dy) => corr[(dy + R) * (2 * R + 1) + dx + R];
      const sx = bx + cgParabola(at(bx - 1, by), best, at(bx + 1, by));
      const sy = by + cgParabola(at(bx, by - 1), best, at(bx, by + 1));
      du[j * nx + i] = sx; dv[j * nx + i] = sy; cc[j * nx + i] = best;
      valid++;
    }
  }
  return { xs, ys, nx, ny, du, dv, cc, valid };
}

// Deslocamento único do campo inteiro (quando há poucos blocos válidos).
function cgGlobalShift(A, B, gw, gh, R) {
  let best = -2, bx = 0, by = 0;
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
      for (let y = R; y < gh - R; y += 2) {
        for (let x = R; x < gw - R; x += 2) {
          const a = A[y * gw + x], b = B[(y + dy) * gw + x + dx];
          if (a <= 0 && b <= 0) continue;
          sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
        }
      }
      if (n < 30) continue;
      const ma = sa / n, mb = sb / n;
      const va = saa / n - ma * ma, vb = sbb / n - mb * mb;
      if (va <= 1e-6 || vb <= 1e-6) continue;
      const c = (sab / n - ma * mb) / Math.sqrt(va * vb);
      if (c > best) { best = c; bx = dx; by = dy; }
    }
  }
  return { dx: bx, dy: by, corr: best };
}

function cgMedian(list) {
  const s = list.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Controle de qualidade: remove vetores destoantes, preenche lacunas e suaviza.
function cgCleanVectors(grid, maxDevPx) {
  const { nx, ny } = grid;
  let u = Float32Array.from(grid.du), v = Float32Array.from(grid.dv);
  const neighbors = (arr, i, j) => {
    const out = [];
    for (let y = j - 1; y <= j + 1; y++) for (let x = i - 1; x <= i + 1; x++) {
      if ((x === i && y === j) || x < 0 || y < 0 || x >= nx || y >= ny) continue;
      const val = arr[y * nx + x];
      if (Number.isFinite(val)) out.push(val);
    }
    return out;
  };
  // 1) remove outliers (diferença grande da mediana dos vizinhos)
  const ru = Float32Array.from(u), rv = Float32Array.from(v);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    if (!Number.isFinite(u[k])) continue;
    const nu = neighbors(u, i, j), nv = neighbors(v, i, j);
    if (nu.length >= 3) {
      const mu = cgMedian(nu), mv = cgMedian(nv);
      if (Math.hypot(u[k] - mu, v[k] - mv) > maxDevPx) { ru[k] = NaN; rv[k] = NaN; }
    }
  }
  u = ru; v = rv;
  // 2) preenche lacunas a partir dos vizinhos (várias passadas)
  for (let pass = 0; pass < Math.max(nx, ny); pass++) {
    let missing = 0;
    const fu = Float32Array.from(u), fv = Float32Array.from(v);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (Number.isFinite(u[k])) continue;
      const nu = neighbors(u, i, j), nv = neighbors(v, i, j);
      if (nu.length) { fu[k] = cgMedian(nu); fv[k] = cgMedian(nv); }
      else missing++;
    }
    u = fu; v = fv;
    if (!missing) break;
  }
  // 3) suavização 3×3
  const su = new Float32Array(nx * ny), sv = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    let a = 0, b = 0, n = 0;
    for (let y = j - 1; y <= j + 1; y++) for (let x = i - 1; x <= i + 1; x++) {
      if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
      const k = y * nx + x;
      if (!Number.isFinite(u[k])) continue;
      a += u[k]; b += v[k]; n++;
    }
    su[j * nx + i] = n ? a / n : 0; sv[j * nx + i] = n ? b / n : 0;
  }
  return { u: su, v: sv };
}

function cgBilinear(arr, nx, ny, fx, fy) {
  fx = Math.max(0, Math.min(nx - 1, fx)); fy = Math.max(0, Math.min(ny - 1, fy));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(nx - 1, x0 + 1), y1 = Math.min(ny - 1, y0 + 1);
  const tx = fx - x0, ty = fy - y0;
  const a = arr[y0 * nx + x0], b = arr[y0 * nx + x1], c = arr[y1 * nx + x0], d = arr[y1 * nx + x1];
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

// Paleta de velocidade radial: verde = aproximando, vermelho = afastando.
const CG_VEL_STOPS = [
  // aproximando (negativo): verde-escuro -> verde -> verde vivo -> ciano -> azul
  [-40, [30, 60, 255]], [-32, [0, 170, 255]], [-25, [0, 255, 120]], [-16, [0, 215, 0]], [-8, [0, 150, 0]], [-2, [20, 95, 30]],
  [0, [118, 118, 118]],
  // afastando (positivo): vermelho-escuro -> vermelho -> vermelho vivo -> rosa -> amarelo
  [2, [100, 25, 25]], [8, [160, 0, 0]], [16, [220, 0, 0]], [25, [255, 40, 40]], [32, [255, 150, 150]], [40, [255, 255, 60]]
];
function cgVelColor(vr) {
  const s = CG_VEL_STOPS;
  if (vr <= s[0][0]) return s[0][1];
  if (vr >= s[s.length - 1][0]) return s[s.length - 1][1];
  for (let i = 0; i < s.length - 1; i++) {
    const [a, ca] = s[i], [b, cb] = s[i + 1];
    if (vr >= a && vr <= b) {
      const t = (vr - a) / (b - a);
      return [0, 1, 2].map((k) => Math.round(ca[k] + (cb[k] - ca[k]) * t));
    }
  }
  return [255, 255, 255];
}

// Paleta da largura espectral (m/s): cinza/azul = fluxo uniforme, vermelho/rosa = muito desorganizado.
const CG_SW_MAX = 15;
const CG_SW_STOPS = [
  [0, [95, 95, 110]], [2, [40, 90, 200]], [4, [0, 170, 205]], [6, [0, 190, 80]],
  [8, [240, 220, 0]], [10, [255, 135, 0]], [12, [230, 25, 25]], [15, [255, 120, 220]]
];
function cgSwColor(w) {
  const s = CG_SW_STOPS;
  if (w <= s[0][0]) return s[0][1];
  if (w >= s[s.length - 1][0]) return s[s.length - 1][1];
  for (let i = 0; i < s.length - 1; i++) {
    const [a, ca] = s[i], [b, cb] = s[i + 1];
    if (w >= a && w <= b) {
      const t = (w - a) / (b - a);
      return [0, 1, 2].map((k) => Math.round(ca[k] + (cb[k] - ca[k]) * t));
    }
  }
  return [255, 255, 255];
}

// LARGURA ESPECTRAL CLOUDGOD (estimada): espalhamento do movimento radial dos ecos.
// Em cada bloco: desvio-padrão da componente radial dos vetores brutos vizinhos (3×3)
// combinado com a perda de correlação do rastreamento (eco que se deforma/turbulento).
function cgSpectralWidthGrid(grid, toMs, radialAt) {
  const { nx, ny, du, dv, cc } = grid;
  const out = new Float32Array(nx * ny).fill(NaN);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    const [re, rn] = radialAt(i, j);
    const vals = [];
    let corrSum = 0, corrN = 0;
    for (let y = j - 1; y <= j + 1; y++) for (let x = i - 1; x <= i + 1; x++) {
      if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
      const q = y * nx + x;
      if (!Number.isFinite(du[q])) continue;
      const [e, n] = toMs(du[q], dv[q]);
      vals.push(e * re + n * rn);
      corrSum += cc[q]; corrN++;
    }
    if (vals.length < 3) continue;
    const med = cgMedian(vals);
    const spread = Math.sqrt(vals.reduce((a, v) => a + Math.min(25, Math.abs(v - med)) ** 2, 0) / vals.length);
    const decor = 15 * Math.max(0, 1 - corrSum / corrN);
    out[k] = Math.min(CG_SW_MAX, Math.hypot(spread, decor));
  }
  // preenche lacunas e suaviza
  let w = out;
  for (let pass = 0; pass < Math.max(nx, ny); pass++) {
    let missing = 0;
    const f = Float32Array.from(w);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (Number.isFinite(w[k])) continue;
      const nb = [];
      for (let y = j - 1; y <= j + 1; y++) for (let x = i - 1; x <= i + 1; x++) {
        if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
        if (Number.isFinite(w[y * nx + x])) nb.push(w[y * nx + x]);
      }
      if (nb.length) f[k] = cgMedian(nb); else missing++;
    }
    w = f;
    if (!missing) break;
  }
  const sm = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    let a = 0, n = 0;
    for (let y = j - 1; y <= j + 1; y++) for (let x = i - 1; x <= i + 1; x++) {
      if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
      const v = w[y * nx + x];
      if (Number.isFinite(v)) { a += v; n++; }
    }
    sm[j * nx + i] = n ? a / n : 0;
  }
  return sm;
}

function cgTimeToMs(t) {
  return Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10), +t.slice(10, 12));
}

function cgExtractTimes(payload) {
  const found = new Set();
  const fmt = (d) => d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0') +
    String(d.getUTCHours()).padStart(2, '0') + String(d.getUTCMinutes()).padStart(2, '0');
  const add = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : NaN;
      if (Number.isFinite(ms)) found.add(fmt(new Date(ms)));
      return;
    }
    if (typeof value !== 'string') return;
    (value.match(/20\d{10}/g) || []).forEach((t) => found.add(t));
    (value.match(/20\d{2}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g) || []).forEach((t) => {
      const d = new Date(t); if (!isNaN(d)) found.add(fmt(d));
    });
  };
  const visit = (value) => {
    if (typeof value === 'string' || typeof value === 'number') add(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') Object.values(value).forEach(visit);
  };
  visit(payload);
  return [...found].sort();
}

async function cgCptecJson(apiPath) {
  const upstream = await fetchCptecWithDns(CPTEC_BASE + apiPath, {
    headers: { Accept: 'application/json, text/plain, */*', 'User-Agent': 'CLOUDGOD-Velocity/1.0' }
  });
  if (!upstream.ok) throw new Error(`O CPTEC respondeu HTTP ${upstream.status}.`);
  return JSON.parse(await upstream.text());
}

const cgLegendCache = new Map();
async function cgLegend(station) {
  const hit = cgLegendCache.get(station.path);
  if (hit && hit.expiresAt > Date.now()) return hit.legend;
  let legend = null;
  try { legend = cgLegendFromPayload(await cgCptecJson(`/paths/radar/layers/${station.path}/legend`)); } catch (_e) { legend = null; }
  cgLegendCache.set(station.path, { legend, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
  return legend;
}

async function cgEchoFrame(station, time, legend) {
  const key = station.path + '|' + time;
  const hit = cgFieldCache.get(key);
  if (hit) return hit;
  const upstream = await fetchCptecWithDns(CPTEC_BASE + `/paths/frames/radar/${station.path}/${time}/full`, {
    headers: { Accept: 'image/*, application/octet-stream;q=0.9, */*;q=0.8', 'User-Agent': 'CLOUDGOD-Velocity/1.0' }
  }, 30000);
  if (!upstream.ok) throw new Error(`O CPTEC respondeu HTTP ${upstream.status} para o quadro ${time}.`);
  const bytes = Buffer.from(await upstream.arrayBuffer());
  if (detectImageType(bytes) !== 'image/png') throw new Error('O quadro do CPTEC não veio em PNG; não é possível rastrear os ecos.');
  const echo = cgEchoField(cgDecodePng(bytes), legend);
  cgCachePut(cgFieldCache, key, echo, 40);
  return echo;
}

// ---------- Fontes de quadros: CPTEC Nowcasting e catálogo STAC do INPE/BDC (CEMADEN) ----------
const CG_STAC_ROOT = 'https://data.inpe.br/bdc/stac/v1';
const CG_STAC_COLLECTION = 'br-weather-radar-cappi-1';
// Radares CEMADEN já conhecidos (bbox = [oeste, sul, leste, norte] dos itens do INPE).
const CG_STAC_KNOWN = {
  saofrancisco: { label: 'CEMADEN · São Francisco (MG)', uf: 'MG', bbox: [-47.0193, -18.2258, -42.3478, -13.7396] },
  natal:        { label: 'CEMADEN · Natal (RN)',         uf: 'RN', bbox: [-37.5154, -8.1296, -33.0014, -3.6432] },
  petrolina:    { label: 'CEMADEN · Petrolina (PE)',     uf: 'PE', bbox: [-42.8473, -11.5894, -38.2966, -7.1030] },
  salvador:     { label: 'CEMADEN · Salvador (BA)',      uf: 'BA', bbox: [-40.6230, -15.1220, -36.0165, -10.6358] },
  santatereza:  { label: 'CEMADEN · Santa Tereza (ES)',  uf: 'ES', bbox: [-42.9488, -22.2023, -38.1704, -17.7163] }
};
const cgStacStations = new Map();   // 'stac_<radar>' -> estação
const cgStacTimes = new Map();      // key -> { list:[{time,url}], expiresAt }
let cgStacDiscovery = { at: 0, promise: null };

function cgNorm(s) {
  return String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}
function cgStacStationFrom(radar, bbox, label, uf) {
  const [w, s, e, n] = bbox;
  const lat = (s + n) / 2, lon = (w + e) / 2;
  return {
    source: 'stac', radar, label: label || ('CEMADEN · ' + radar), uf: uf || '', bbox,
    center: [lat, lon],
    widthKm: (e - w) * 111.32 * Math.cos(lat * Math.PI / 180),
    heightKm: (n - s) * 111.32
  };
}
Object.entries(CG_STAC_KNOWN).forEach(([radar, s]) => cgStacStations.set('stac_' + radar, cgStacStationFrom(radar, s.bbox, s.label, s.uf)));

function cgHttpsGet(url, accept, timeoutMs = 25000, redirects = 2) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (!['data.inpe.br'].includes(target.hostname) || !/^https?:$/.test(target.protocol)) {
      return reject(new Error('Destino não permitido.'));
    }
    const lib = target.protocol === 'https:' ? https : httpPpivr;
    const req = lib.request(target, { method: 'GET', timeout: timeoutMs, headers: { Accept: accept || '*/*', 'User-Agent': 'CLOUDGOD/1.0' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(cgHttpsGet(new URL(res.headers.location, target).href, accept, timeoutMs, redirects - 1));
      }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > 30 * 1024 * 1024) { req.destroy(new Error('Resposta grande demais.')); return; } chunks.push(Buffer.from(c)); });
      res.on('end', () => resolve({ status: res.statusCode || 502, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Tempo esgotado no INPE/BDC.')));
    req.on('error', reject);
    req.end();
  });
}
async function cgStacJson(url) {
  const r = await cgHttpsGet(url, 'application/geo+json, application/json');
  if (r.status !== 200) throw new Error('O catálogo INPE/BDC respondeu HTTP ' + r.status + '.');
  return JSON.parse(r.body.toString('utf8'));
}
function cgIsoToCompact(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + p(d.getUTCHours()) + p(d.getUTCMinutes());
}
function cgStacThumb(f) {
  const assets = f.assets || {};
  let t = assets.thumbnail;
  if (!t) t = Object.values(assets).find((x) => x && ((x.roles || []).includes('thumbnail') || /\.png(\?|$)/i.test(x.href || '')));
  return t && t.href ? String(t.href).replace(/^http:\/\//i, 'https://') : null;
}
function cgStacRadarOf(f) {
  const p = f.properties || {};
  if (p.radar) return cgNorm(p.radar);
  const m = /^cemaden([a-z]+?)(\d{8,})/.exec(cgNorm(f.id));
  return m ? m[1] : null;
}

// Descobre todos os radares presentes no catálogo nas últimas horas.
async function cgDiscoverStac() {
  if (cgStacDiscovery.promise) return cgStacDiscovery.promise;
  if (Date.now() - cgStacDiscovery.at < 30 * 60 * 1000) return;
  cgStacDiscovery.promise = (async () => {
    try {
      const end = new Date(Date.now() + 15 * 60000), start = new Date(end.getTime() - 3 * 3600 * 1000);
      const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
      let url = `${CG_STAC_ROOT}/collections/${CG_STAC_COLLECTION}/items?limit=100&datetime=${iso(start)}/${iso(end)}`;
      for (let page = 0; page < 10 && url; page++) {
        const payload = await cgStacJson(url);
        for (const f of payload.features || []) {
          const radar = cgStacRadarOf(f);
          if (!radar || !Array.isArray(f.bbox) || f.bbox.length < 4) continue;
          const key = 'stac_' + radar;
          if (!cgStacStations.has(key)) {
            const name = String((f.properties || {}).radar || radar);
            cgStacStations.set(key, cgStacStationFrom(radar, f.bbox.slice(0, 4), 'CEMADEN · ' + name.charAt(0).toUpperCase() + name.slice(1)));
          }
        }
        const next = (payload.links || []).find((l) => l.rel === 'next');
        url = next && next.href ? new URL(next.href, url).href : null;
      }
    } catch (error) {
      console.warn('[CLOUDGOD STAC] descoberta falhou:', error?.message || error);
    } finally {
      cgStacDiscovery = { at: Date.now(), promise: null };
    }
  })();
  return cgStacDiscovery.promise;
}

async function cgStacFrameList(key, station) {
  const hit = cgStacTimes.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.list;
  const [w, s, e, n] = station.bbox;
  const lon = (w + e) / 2, lat = (s + n) / 2, d = 0.05;
  const bb = [lon - d, lat - d, lon + d, lat + d].map((x) => x.toFixed(4)).join(',');
  const found = new Map();
  for (const hours of [3, 12, 48]) {
    const end = new Date(Date.now() + 15 * 60000), start = new Date(end.getTime() - hours * 3600 * 1000);
    const iso = (x) => x.toISOString().replace(/\.\d{3}Z$/, 'Z');
    let url = `${CG_STAC_ROOT}/collections/${CG_STAC_COLLECTION}/items?limit=100&bbox=${bb}&datetime=${iso(start)}/${iso(end)}`;
    for (let page = 0; page < 6 && url; page++) {
      const payload = await cgStacJson(url);
      for (const f of payload.features || []) {
        if (cgStacRadarOf(f) !== station.radar) continue;
        const href = cgStacThumb(f);
        const time = cgIsoToCompact((f.properties || {}).datetime || (f.properties || {}).start_datetime);
        if (href && time) found.set(time, { time, url: href });
      }
      const next = (payload.links || []).find((l) => l.rel === 'next');
      url = next && next.href ? new URL(next.href, url).href : null;
    }
    if (found.size >= 4) break;
  }
  const list = [...found.values()].sort((a, b) => a.time.localeCompare(b.time)).slice(-60);
  cgStacTimes.set(key, { list, expiresAt: Date.now() + 90 * 1000 });
  return list;
}

async function cgGetStation(key) {
  if (CG_VEL_STATIONS[key]) {
    const s = CG_VEL_STATIONS[key];
    return Object.assign({ source: 'cptec', widthKm: 2 * s.rangeKm, heightKm: 2 * s.rangeKm }, s);
  }
  if (CG_SR_PR[key]) return CG_SR_PR[key];
  if (key.startsWith('stac_')) {
    if (!cgStacStations.has(key)) await cgDiscoverStac();
    return cgStacStations.get(key) || null;
  }
  return null;
}

async function cgStationTimes(key, station) {
  if (station.source === 'simepar') return (await cgSimeparFrames()).map((f) => f.time);
  if (station.source === 'stac') return (await cgStacFrameList(key, station)).map((f) => f.time);
  return cgExtractTimes(await cgCptecJson(`/paths/radar/layers/${station.path}/times`));
}

async function cgEchoFrameAny(key, station, time, legend) {
  if (station.source === 'simepar') return cgSimeparEcho(station, time);
  if (station.source !== 'stac') return cgEchoFrame(station, time, legend);
  const cacheKey = key + '|' + time;
  const hit = cgFieldCache.get(cacheKey);
  if (hit) return hit;
  const frame = (await cgStacFrameList(key, station)).find((f) => f.time === time);
  if (!frame) throw Object.assign(new Error('Quadro não encontrado no catálogo INPE/BDC.'), { status: 404 });
  const r = await cgHttpsGet(frame.url, 'image/png,image/*');
  if (r.status !== 200) throw new Error('O INPE/BDC respondeu HTTP ' + r.status + ' para o quadro ' + time + '.');
  if (detectImageType(r.body) !== 'image/png') throw new Error('O quadro do INPE/BDC não veio em PNG; não é possível rastrear os ecos.');
  const echo = cgEchoField(cgDecodePng(r.body), null);
  cgCachePut(cgFieldCache, cacheKey, echo, 60);
  return echo;
}

// ---------- TREC fino guiado (alta resolução) ----------
// Repete o rastreamento numa grade 2× mais fina, com blocos menores, procurando
// só perto do vetor já achado na grade grossa. Resultado: vetores a cada ~4 células.
function cgTrecGuided(A, B, gw, gh, guess, r, half, step, minCorr) {
  const xs = [], ys = [];
  for (let x = half; x < gw - half; x += step) xs.push(x);
  for (let y = half; y < gh - half; y += step) ys.push(y);
  const nx = xs.length, ny = ys.length;
  const du = new Float32Array(nx * ny).fill(NaN), dv = new Float32Array(nx * ny).fill(NaN), cc = new Float32Array(nx * ny).fill(NaN);
  const side = 2 * half + 1;
  const blockA = new Float32Array(side * side);
  const W = 2 * r + 1;
  const corr = new Float32Array(W * W);
  let valid = 0;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const cx = xs[i], cy = ys[j];
    let sum = 0, sum2 = 0, echoes = 0, k = 0;
    for (let y = -half; y <= half; y++) for (let x = -half; x <= half; x++, k++) {
      const v = A[(cy + y) * gw + cx + x];
      blockA[k] = v; sum += v; sum2 += v * v; if (v > 0) echoes++;
    }
    if (echoes < 0.3 * side * side) continue;
    const meanA = sum / k, varA = sum2 / k - meanA * meanA;
    if (varA < 4e-4) continue;
    const sdA = Math.sqrt(varA);
    const [gx, gy] = guess(cx, cy);
    const ox = Math.round(gx), oy = Math.round(gy);
    let best = -2, bx = 0, by = 0;
    corr.fill(-2);
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const sx = ox + dx, sy = oy + dy;
      if (cx + sx - half < 0 || cx + sx + half >= gw || cy + sy - half < 0 || cy + sy + half >= gh) continue;
      const c = cgNcc(A, B, gw, cx, cy, half, sx, sy, blockA, meanA, sdA);
      corr[(dy + r) * W + dx + r] = c;
      if (c > best) { best = c; bx = dx; by = dy; }
    }
    if (best < minCorr || Math.abs(bx) === r || Math.abs(by) === r) continue;
    const at = (dx, dy) => corr[(dy + r) * W + dx + r];
    du[j * nx + i] = ox + bx + cgParabola(at(bx - 1, by), best, at(bx + 1, by));
    dv[j * nx + i] = oy + by + cgParabola(at(bx, by - 1), best, at(bx, by + 1));
    cc[j * nx + i] = best;
    valid++;
  }
  return { xs, ys, nx, ny, du, dv, cc, valid };
}

async function cgComputeVelocity(stationKey, requestedTime, moment = 'velocity', keepGrid = false) {
  const isWidth = moment === 'width';
  const station = await cgGetStation(stationKey);
  if (!station) throw Object.assign(new Error('Radar desconhecido.'), { status: 404 });
  const times = await cgStationTimes(stationKey, station);
  if (times.length < 2) throw Object.assign(new Error('A fonte não publicou quadros suficientes para calcular o movimento.'), { status: 404 });
  const time = requestedTime || times[times.length - 1];
  const idx = times.indexOf(time);
  if (idx < 0) throw Object.assign(new Error('Horário não encontrado na lista de quadros.'), { status: 404 });

  // Par de quadros: o anterior; se for o primeiro da lista, o seguinte.
  const okGap = (other) => {
    const gap = Math.abs(cgTimeToMs(time) - cgTimeToMs(other)) / 1000;
    return gap >= 60 && gap <= 30 * 60;
  };
  let earlier, later;
  if (idx > 0 && okGap(times[idx - 1])) { earlier = times[idx - 1]; later = time; }
  else if (idx < times.length - 1 && okGap(times[idx + 1])) { earlier = time; later = times[idx + 1]; }
  else throw Object.assign(new Error('Não há quadro vizinho com intervalo entre 1 e 30 minutos.'), { status: 422 });
  const dtSec = (cgTimeToMs(later) - cgTimeToMs(earlier)) / 1000;

  const legend = station.source === 'cptec' ? await cgLegend(station) : null;
  const [echoA, echoB] = await Promise.all([
    cgEchoFrameAny(stationKey, station, earlier, legend),
    cgEchoFrameAny(stationKey, station, later, legend)
  ]);
  const current = time === earlier ? echoA : echoB;
  if (echoA.width !== echoB.width || echoA.height !== echoB.height) throw new Error('Os dois quadros têm tamanhos diferentes.');

  const { width, height } = current;
  const kmX = station.widthKm / width, kmY = station.heightKm / height;
  const outScale = Math.max(1, Math.max(width, height) / CG_VEL_OUT_MAX);
  const outW = Math.max(1, Math.round(width / outScale)), outH = Math.max(1, Math.round(height / outScale));
  const meta = {
    product: isWidth
      ? 'LARGURA ESPECTRAL CLOUDGOD (estimada pelo espalhamento do movimento dos ecos, não é Doppler)'
      : 'VELOCIDADE RADIAL CLOUDGOD (estimada por rastreamento de ecos, não é Doppler)',
    moment: isWidth ? 'width' : 'velocity',
    station: stationKey, label: station.label, source: station.source, time, pair: [earlier, later], dtSeconds: dtSec,
    sign: isWidth ? 'valores altos = movimento desorganizado/turbulento ou cisalhamento' : 'negativo = aproximando do radar; positivo = afastando',
    scaleMs: isWidth ? [0, CG_SW_MAX] : [-CG_VEL_MAX_RANGE, CG_VEL_MAX_RANGE],
    quality: 'sem-ecos', vectors: 0, meanU: 0, meanV: 0, resolutionKm: null, field: []
  };

  if (current.echoes < 50 || echoA.echoes < 50 || echoB.echoes < 50) {
    if (keepGrid) return { meta, grid: null };
    return { meta, png: cgEncodePng(new Uint8ClampedArray(outW * outH * 4), outW, outH) };
  }

  // 1) Grade grossa: acha o movimento geral com busca ampla.
  const scale = Math.max(1, Math.max(width, height) / CG_VEL_WORK_SIZE);
  const A = cgDownsample(echoA, scale), B = cgDownsample(echoB, scale);
  const gw = A.gw, gh = A.gh;
  const kmPerCell = Math.max(kmX * width / gw, kmY * height / gh);
  const R = Math.max(2, Math.min(20, Math.ceil(CG_VEL_MAX_SPEED * dtSec / 1000 / kmPerCell)));
  const grid = cgTrec(A.field, B.field, gw, gh, R);

  let G, u, v, widthGrid = null;
  let coarseU, coarseV;   // em células grossas
  if (grid.valid >= 4 && grid.nx >= 2 && grid.ny >= 2) {
    const clean = cgCleanVectors(grid, Math.max(1, 10 * dtSec / 1000 / kmPerCell));
    coarseU = clean.u; coarseV = clean.v;
    G = { gw, gh, xs: grid.xs, ys: grid.ys, nx: grid.nx, ny: grid.ny, raw: grid };
    meta.quality = 'trec';
    meta.vectors = grid.valid;
  } else {
    const g = cgGlobalShift(A.field, B.field, gw, gh, R);
    if (g.corr < 0.35) throw Object.assign(new Error('Ecos fracos ou mudando rápido demais para rastrear com segurança neste horário.'), { status: 422 });
    G = { gw, gh, xs: [0, gw - 1], ys: [0, gh - 1], nx: 2, ny: 2, raw: null, globalCorr: g.corr };
    coarseU = new Float32Array(4).fill(g.dx); coarseV = new Float32Array(4).fill(g.dy);
    meta.quality = 'global';
    meta.vectors = 1;
  }

  // 2) Grade fina guiada: mais detalhe nas bordas das células.
  const fineScale = Math.max(1, Math.max(width, height) / CG_VEL_FINE_SIZE);
  if (fineScale < scale * 0.8) {
    const A2 = cgDownsample(echoA, fineScale), B2 = cgDownsample(echoB, fineScale);
    const ratioX = A2.gw / gw, ratioY = A2.gh / gh;
    const cStepX = G.xs.length > 1 ? G.xs[1] - G.xs[0] : 1, cStepY = G.ys.length > 1 ? G.ys[1] - G.ys[0] : 1;
    const guess = (fx, fy) => {
      const ci = (fx / ratioX - G.xs[0]) / cStepX, cj = (fy / ratioY - G.ys[0]) / cStepY;
      return [cgBilinear(coarseU, G.nx, G.ny, ci, cj) * ratioX, cgBilinear(coarseV, G.nx, G.ny, ci, cj) * ratioY];
    };
    const fine = cgTrecGuided(A2.field, B2.field, A2.gw, A2.gh, guess, 3, 5, 4, 0.45);
    if (fine.valid >= 20 && fine.nx >= 3 && fine.ny >= 3) {
      // Lacunas da grade fina recebem o vetor da grade grossa antes da limpeza.
      for (let j = 0; j < fine.ny; j++) for (let i = 0; i < fine.nx; i++) {
        const k = j * fine.nx + i;
        if (Number.isFinite(fine.du[k])) continue;
        const [gx, gy] = guess(fine.xs[i], fine.ys[j]);
        fine.du[k] = gx; fine.dv[k] = gy; fine.cc[k] = NaN;
      }
      const kmFine = Math.max(kmX * width / A2.gw, kmY * height / A2.gh);
      const clean = cgCleanVectors(fine, Math.max(1, 8 * dtSec / 1000 / kmFine));
      const rawFine = { ...fine, du: Float32Array.from(fine.du), dv: Float32Array.from(fine.dv) };
      for (let k = 0; k < fine.nx * fine.ny; k++) if (!Number.isFinite(fine.cc[k])) { rawFine.du[k] = NaN; rawFine.dv[k] = NaN; }
      G = { gw: A2.gw, gh: A2.gh, xs: fine.xs, ys: fine.ys, nx: fine.nx, ny: fine.ny, raw: rawFine };
      coarseU = clean.u; coarseV = clean.v;
      meta.quality = 'trec-fino';
      meta.vectors = fine.valid;
    }
  }

  const toMs = (dxCells, dyCells) => [
    dxCells * (width / G.gw) * kmX * 1000 / dtSec,     // leste
    -dyCells * (height / G.gh) * kmY * 1000 / dtSec    // norte (y da imagem cresce para baixo)
  ];
  const { nx, ny, xs, ys } = G;
  u = new Float32Array(nx * ny); v = new Float32Array(nx * ny);
  for (let k = 0; k < nx * ny; k++) { const [e, n] = toMs(coarseU[k], coarseV[k]); u[k] = e; v[k] = n; }
  meta.resolutionKm = +(Math.max(kmX * width / G.gw, kmY * height / G.gh) * (xs.length > 1 ? xs[1] - xs[0] : 1)).toFixed(1);
  if (isWidth) {
    if (G.raw) {
      const radialAt = (i, j) => {
        const sx = (xs[i] + 0.5) * (width / G.gw), sy = (ys[j] + 0.5) * (height / G.gh);
        const e = (sx - width / 2) * kmX, n = -(sy - height / 2) * kmY, r = Math.hypot(e, n) || 1;
        return [e / r, n / r];
      };
      widthGrid = cgSpectralWidthGrid(G.raw, toMs, radialAt);
    } else {
      widthGrid = new Float32Array(nx * ny).fill(Math.min(CG_SW_MAX, 15 * Math.max(0, 1 - (G.globalCorr || 0))));
    }
  }
  meta.meanU = +(u.reduce((a, b) => a + b, 0) / u.length).toFixed(1);
  meta.meanV = +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1);

  // SUPER RES VELOCITY: devolve o campo completo (sem desenhar o PNG desta rota).
  if (keepGrid) {
    const total = width * height, mask = new Uint8Array((total + 7) >> 3);   // 1 bit por pixel
    for (let k = 0; k < total; k++) if (current.field[k] > 0) mask[k >> 3] |= 1 << (k & 7);
    // Os dois quadros ficam no cache (o loop pede do mais novo ao mais antigo, e o "earlier" de um é o "later" do próximo):
    // evita baixar e decodificar o mesmo quadro duas vezes.
    return { meta, grid: { u, v, nx, ny, xs, ys, cellX: width / G.gw, cellY: height / G.gh, width, height, kmX, kmY, mask } };
  }

  // Vetores georreferenciados (para format=json), no máximo ~400 pontos.
  const latKm = 111.32, lonKm = 111.32 * Math.cos(station.center[0] * Math.PI / 180);
  const stride = Math.max(1, Math.ceil(Math.sqrt(nx * ny / 400)));
  for (let j = 0; j < ny; j += stride) for (let i = 0; i < nx; i += stride) {
    const k = j * nx + i;
    const sx = (xs[i] + 0.5) * (width / G.gw), sy = (ys[j] + 0.5) * (height / G.gh);
    const eKm = (sx - width / 2) * kmX, nKm = -(sy - height / 2) * kmY;
    meta.field.push({
      lat: +(station.center[0] + nKm / latKm).toFixed(4), lon: +(station.center[1] + eKm / lonKm).toFixed(4),
      u: +u[k].toFixed(1), v: +v[k].toFixed(1),
      ...(widthGrid ? { w: +widthGrid[k].toFixed(1) } : {})
    });
  }

  // Renderização em resolução cheia: cada pixel com eco recebe sua própria
  // componente radial (o vetor é interpolado e projetado no feixe daquele pixel).
  const rgba = new Uint8ClampedArray(outW * outH * 4);
  const cx = width / 2, cy = height / 2;
  const stepX = xs.length > 1 ? xs[1] - xs[0] : 1, stepY = ys.length > 1 ? ys[1] - ys[0] : 1;
  const cellX = width / G.gw, cellY = height / G.gh;
  for (let oy = 0; oy < outH; oy++) {
    const sy = Math.min(height - 1, Math.floor((oy + 0.5) * height / outH));
    for (let ox = 0; ox < outW; ox++) {
      const sx = Math.min(width - 1, Math.floor((ox + 0.5) * width / outW));
      if (current.field[sy * width + sx] <= 0) continue;
      const eKm = (sx - cx) * kmX, nKm = -(sy - cy) * kmY;
      const r = Math.hypot(eKm, nKm);
      if (r < 1) continue;
      const fx = (sx / cellX - xs[0]) / stepX, fy = (sy / cellY - ys[0]) / stepY;
      let col;
      if (widthGrid) col = cgSwColor(cgBilinear(widthGrid, nx, ny, fx, fy));
      else col = cgVelColor((cgBilinear(u, nx, ny, fx, fy) * eKm + cgBilinear(v, nx, ny, fx, fy) * nKm) / r);
      const o = (oy * outW + ox) * 4;
      rgba[o] = col[0]; rgba[o + 1] = col[1]; rgba[o + 2] = col[2]; rgba[o + 3] = 255;
    }
  }
  return { meta, png: cgEncodePng(rgba, outW, outH) };
}

app.options(['/api/cloudgod-radars', '/api/cloudgod-times'], (_req, res) => {
  applyRadarImageCors(res);
  res.status(204).end();
});

// Lista todos os radares que a CLOUDGOD consegue usar (CPTEC + catálogo INPE/BDC).
app.get('/api/cloudgod-radars', async (_req, res) => {
  applyRadarImageCors(res);
  res.set('Cache-Control', 'public, max-age=300');
  await cgDiscoverStac();
  const list = [];
  for (const [key, s] of Object.entries(CG_VEL_STATIONS)) list.push({ key, label: s.label, source: 'cptec', center: s.center, rangeKm: s.rangeKm });
  for (const [key, s] of cgStacStations) list.push({ key, label: s.label, uf: s.uf, source: 'stac', center: s.center, bbox: s.bbox });
  res.json({ radars: list });
});

app.get('/api/cloudgod-times', async (req, res) => {
  applyRadarImageCors(res);
  res.set('Cache-Control', 'no-store');
  const key = String(req.query.station || '').toLowerCase();
  try {
    const station = await cgGetStation(key);
    if (!station) return res.status(404).json({ error: 'Radar desconhecido.' });
    const times = await cgStationTimes(key, station);
    res.json({ station: key, times });
  } catch (error) {
    res.status(502).json({ error: error?.message || 'Falha ao listar os quadros.' });
  }
});

app.options('/api/cloudgod-velocity', (_req, res) => {
  applyRadarImageCors(res);
  res.status(204).end();
});

app.get('/api/cloudgod-velocity', async (req, res) => {
  applyRadarImageCors(res);
  const stationKey = String(req.query.station || '').toLowerCase();
  const time = typeof req.query.time === 'string' ? req.query.time.trim() : '';
  const asJson = req.query.format === 'json';
  const moment = req.query.moment === 'width' ? 'width' : 'velocity';
  if (!CG_VEL_STATIONS[stationKey] && !/^stac_[a-z0-9]{2,40}$/.test(stationKey)) {
    return res.status(400).json({ error: 'Radar inválido.' });
  }
  if (time && !/^20\d{10}$/.test(time)) {
    return res.status(400).json({ error: 'Horário inválido. Use AAAAMMDDhhmm (UTC).' });
  }

  const send = (result) => {
    const headers = {
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'X-CloudGod-Product': moment === 'width' ? 'spectral-width-estimated' : 'radial-velocity-estimated',
      'X-CloudGod-Quality': result.meta.quality,
      'X-CloudGod-Pair': result.meta.pair.join(','),
      'X-CloudGod-Dt': String(result.meta.dtSeconds),
      'X-CloudGod-Mean-UV': `${result.meta.meanU},${result.meta.meanV}`,
      'Access-Control-Expose-Headers': 'X-CloudGod-Product, X-CloudGod-Quality, X-CloudGod-Pair, X-CloudGod-Dt, X-CloudGod-Mean-UV'
    };
    res.set(headers);
    if (asJson) return res.status(200).json(result.meta);
    res.set('Content-Type', 'image/png');
    return res.status(200).send(result.png);
  };

  const key = stationKey + '|' + moment + '|' + (time || 'latest');
  const cached = time ? cgVelCache.get(key) : null;
  if (cached && cached.expiresAt > Date.now()) return send(cached.result);

  try {
    let job = cgVelInflight.get(key);
    if (!job) {
      job = cgVelSlot(() => cgComputeVelocity(stationKey, time || null, moment));
      cgVelInflight.set(key, job);
      job.finally(() => cgVelInflight.delete(key)).catch(() => {});
    }
    const result = await job;
    cgCachePut(cgVelCache, stationKey + '|' + moment + '|' + result.meta.time, { result, expiresAt: Date.now() + CG_VEL_CACHE_MS }, CG_VEL_CACHE_MAX);
    return send(result);
  } catch (error) {
    const status = error?.status || 502;
    console.warn('[CLOUDGOD ' + (moment === 'width' ? 'LARGURA ESPECTRAL' : 'VELOCIDADE') + ']', stationKey, time || 'latest', error?.message || error);
    if (asJson) return res.status(status).json({ error: error?.message || 'Falha ao calcular a velocidade radial.' });
    return res.status(status).type('text/plain').send(error?.message || 'Falha ao calcular a velocidade radial.');
  }
});

// ============================================================================
// SUPER RES VELOCITY · CLOUDGOD (mosaico de TODOS os radares, ESTIMADA)
// ----------------------------------------------------------------------------
// Mesmo campo de movimento da Velocidade Radial CLOUDGOD (TREC), redesenhado em
// gates polares (0,5° × 250 m) com a paleta SamBV.pal. NÃO é Doppler medido:
// não mostra rotação/couplet de tornado.
//   GET /api/cloudgod-superres                          -> lista de radares ativos + paleta
//   GET /api/cloudgod-superres/frame?station=&time=&size= -> PNG (Web Mercator)
// ============================================================================
const CG_SR_AZ_DEG = 0.5;
const CG_SR_GATE_KM = 0.25;
const CG_SR_LOOP_FRAMES = 70;                    // quadros do loop por radar (barra de animação temporal)
const CG_SR_HISTORY_MS = 14 * 60 * 60 * 1000;    // até 70 quadros de ~10 min
const CG_SR_MAX_AGE_MS = 90 * 60 * 1000;   // radar cujo ÚLTIMO quadro é mais velho que isso fica fora do mosaico

const CG_SR_PAL_DEFAULT = `units: MPH
step: 10
product: BV
Scale: 2.23694
color: 0 130 106 120 122 48 57
color: 10 105 0 0 242 1 6
color: 40 249 58 84 255 142 212
color: 55 255 157 206 255 221 176
color: 60 255 230 169 255 151 86
color: 80 254 137 80
color: 120 97 6 2
color: 140 60 0 0
color: 200 45 0 0
color: -10 72 112 71 106 125 105
color: -40 10 248 35 15 99 20
color: -50 180 240 243 33 253 50
color: -70 55 226 229 172 239 242
color: -90 25 1 142 47 215 225
color: -100 105 2 142 32 1 141
color: -120 250 4 130 114 3 141
color: -140 255 20 180
color: -200 255 220 220
RF: 123 0 200`;

// Lê uma paleta .pal (formato GR2): "color: valor r g b [r2 g2 b2]".
function cgSrParsePal(text) {
  const stops = [];
  let scale = 2.23694;
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*([a-z0-9]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const nums = m[2].trim().split(/\s+/).map(Number);
    if (key === 'scale' && nums[0] > 0) scale = nums[0];
    if (key === 'color' && nums.length >= 4 && nums.every(Number.isFinite)) {
      stops.push({ v: nums[0], a: nums.slice(1, 4), b: nums.length >= 7 ? nums.slice(4, 7) : null });
    }
  }
  stops.sort((x, y) => x.v - y.v);
  return { scale, stops };
}

const cgSrPal = (() => {
  try {
    const pal = cgSrParsePal(require('fs').readFileSync(path.join(__dirname, 'SamBV.pal'), 'utf8'));
    if (pal.stops.length >= 2) return pal;
  } catch (_e) { /* usa a cópia embutida */ }
  return cgSrParsePal(CG_SR_PAL_DEFAULT);
})();

// Cor para um valor na unidade da paleta (MPH).
function cgSrColor(value) {
  const s = cgSrPal.stops;
  if (value <= s[0].v) return s[0].a;
  let i = s.length - 1;
  while (i > 0 && s[i].v > value) i--;
  if (i === s.length - 1) return s[i].a;
  const t = (value - s[i].v) / (s[i + 1].v - s[i].v);
  const from = s[i].a, to = s[i].b || s[i + 1].a;
  return [0, 1, 2].map((k) => Math.round(from[k] + (to[k] - from[k]) * t));
}

function cgSrRange(station) {
  return station.rangeKm || Math.max(station.widthKm, station.heightKm) / 2;
}

const cgSrGrids = new Map();    // station|time -> { promise }
const cgSrFrames = new Map();   // station|time|size|assinatura -> PNG
let cgSrList = { at: 0, data: null, promise: null };

function cgSrGrid(key, time) {
  const id = key + '|' + time;
  let entry = cgSrGrids.get(id);
  if (!entry) {
    entry = { promise: cgVelSlot(() => cgComputeVelocity(key, time, 'velocity', true)) };
    cgCachePut(cgSrGrids, id, entry, 1000);   // 31 radares × 42 quadros = ~1300; antes 600 e o cache se desfazia no loop
    entry.promise.catch(() => cgSrGrids.delete(id));
  }
  return entry.promise;
}

// PRÉ-AQUECIMENTO: calcula os campos de movimento em segundo plano (um por vez, do mais novo ao mais antigo, radar por radar
// para aproveitar o cache de quadros). Quando alguém abre o loop, quase tudo já está pronto e só falta desenhar o PNG.
let cgSrWarmRunning = false;
const cgSrWarmFailed = new Map();   // station|time -> até quando não tentar de novo
async function cgSrPrewarm() {
  if (cgSrWarmRunning) return;
  cgSrWarmRunning = true;
  try {
    for (let round = 0; round < 20; round++) {
      const list = cgSrList.data;
      if (!list || !list.radars.length) break;
      const radars = list.radars;
      const perRadar = Math.max(10, Math.min(CG_SR_LOOP_FRAMES, Math.floor(800 / radars.length)));   // cabe no cache de campos
      let did = 0;
      for (const [from, to] of [[0, 14], [14, perRadar]]) {          // primeiro os 14 quadros mais novos de todos os radares
        for (const r of radars) {
          const times = r.recent.slice(-perRadar).reverse();         // mais novo primeiro
          for (const time of times.slice(from, to)) {
            const id = r.key + '|' + time;
            if (cgSrGrids.has(id) || (cgSrWarmFailed.get(id) || 0) > Date.now()) continue;
            try { await cgSrGrid(r.key, time); did++; }
            catch (_e) { cgSrWarmFailed.set(id, Date.now() + 10 * 60000); }
            await new Promise((resolve) => setTimeout(resolve, 20));   // deixa o servidor atender quem está olhando o mapa
          }
        }
      }
      if (!did) break;   // nada novo para calcular
    }
  } finally { cgSrWarmRunning = false; }
}

// Radares que se sobrepõem a este, cada um com o quadro mais próximo do horário pedido.
function cgSrNeighbors(radars, radar, time) {
  const out = [];
  for (const o of radars) {
    if (o.key === radar.key || Math.hypot(
      (o.center[1] - radar.center[1]) * 111.32 * Math.cos(radar.center[0] * Math.PI / 180),
      (o.center[0] - radar.center[0]) * 111.32) >= radar.rangeKm + o.rangeKm) continue;
    let best = null, gap = 15 * 60000 + 1;
    for (const t of o.recent) {
      const d = Math.abs(cgTimeToMs(t) - cgTimeToMs(time));
      if (d < gap) { gap = d; best = t; }
    }
    if (best) out.push({ key: o.key, center: o.center, rangeKm: o.rangeKm, time: best });
  }
  return out;
}

// ---------- Catálogo INPE/BDC: uma única varredura traz todos os radares e quadros recentes ----------
let cgSrCrawlCache = { at: 0, keys: null };
async function cgSrCrawlStac() {
  if (cgSrCrawlCache.keys && Date.now() - cgSrCrawlCache.at < 4 * 60000) return cgSrCrawlCache.keys;
  const end = new Date(Date.now() + 15 * 60000), start = new Date(Date.now() - CG_SR_HISTORY_MS - 10 * 60000);
  const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  let url = `${CG_STAC_ROOT}/collections/${CG_STAC_COLLECTION}/items?limit=100&datetime=${iso(start)}/${iso(end)}`;
  const found = new Map();
  for (let page = 0; page < 60 && url; page++) {
    const payload = await cgStacJson(url);
    for (const f of payload.features || []) {
      const radar = cgStacRadarOf(f), p = f.properties || {};
      const href = cgStacThumb(f), time = cgIsoToCompact(p.datetime || p.start_datetime);
      if (!radar || !href || !time || !Array.isArray(f.bbox) || f.bbox.length < 4) continue;
      const key = 'stac_' + radar;
      const name = String(p.radar || radar);
      const label = String(p.owner || 'INPE').toUpperCase() + ' · ' + name.charAt(0).toUpperCase() + name.slice(1);
      cgStacStations.set(key, cgStacStationFrom(radar, f.bbox.slice(0, 4), label));
      if (!found.has(key)) found.set(key, new Map());
      found.get(key).set(time, { time, url: href });
    }
    const next = (payload.links || []).find((l) => l.rel === 'next');
    url = next && next.href ? new URL(next.href, url).href : null;
  }
  for (const [key, frames] of found) {
    cgStacTimes.set(key, { list: [...frames.values()].sort((a, b) => a.time.localeCompare(b.time)), expiresAt: Date.now() + 5 * 60000 });
  }
  cgSrCrawlCache = { at: Date.now(), keys: new Set(found.keys()) };
  return cgSrCrawlCache.keys;   // só os radares que têm algum quadro no histórico
}

// Falha rápida: um radar lento não pode travar a lista inteira.
function cgSrWithTimeout(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' não respondeu em ' + Math.round(ms / 1000) + ' s')), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// ---------- PARANÁ: mosaico do SIMEPAR (imagem JPEG pública, posição aproximada) ----------
// Usa o decodificador JPEG embutido neste próprio server.js.
const CG_SR_PR = {
  pr_teixeira: { source: 'simepar', label: 'SIMEPAR · Teixeira Soares (PR)', center: [-25.5058, -50.3617], rangeKm: 240, widthKm: 480, heightKm: 480 },
  pr_cascavel: { source: 'simepar', label: 'SIMEPAR · Cascavel (PR)', center: [-24.88, -53.53], rangeKm: 240, widthKm: 480, heightKm: 480 }
};
const CG_SIMEPAR_SITE = CG_SR_PR.pr_teixeira.center;   // mesma referência do mapa SIMEPAR do site
const CG_SIMEPAR_WIDTH_KM = 960;
let cgSimeparList = { at: 0, promise: null };

// O SIMEPAR publica só 8 quadros: o servidor vai guardando os novos até juntar 48.
const CG_SIMEPAR_KEEP = 48;
const CG_SIMEPAR_DIR = require('path').join(require('os').tmpdir(), 'cg_simepar');
const cgSimeparHist = new Map();   // time -> { time, body (JPEG) }
const cgSimeparImgs = new Map();   // no máximo 4 imagens decodificadas na memória
const cgSimeparFile = (time) => require('path').join(CG_SIMEPAR_DIR, time + '.jpg');
try {
  const fs = require('fs');
  fs.mkdirSync(CG_SIMEPAR_DIR, { recursive: true });
  for (const name of fs.readdirSync(CG_SIMEPAR_DIR).sort().slice(-CG_SIMEPAR_KEEP)) {
    const time = name.replace('.jpg', '');
    if (/^20\d{10}$/.test(time)) cgSimeparHist.set(time, { time, body: fs.readFileSync(cgSimeparFile(time)) });
  }
} catch (_e) {}
const cgSimeparSorted = () => [...cgSimeparHist.values()].sort((a, b) => a.time.localeCompare(b.time));
function cgSimeparStore(time, body) {
  if (cgSimeparHist.has(time) || [...cgSimeparHist.values()].some((f) => f.body.equals(body))) return;
  cgSimeparHist.set(time, { time, body });
  try { require('fs').writeFileSync(cgSimeparFile(time), body); } catch (_e) {}
  for (const old of cgSimeparSorted().slice(0, -CG_SIMEPAR_KEEP)) {
    cgSimeparHist.delete(old.time);
    try { require('fs').unlinkSync(cgSimeparFile(old.time)); } catch (_e) {}
  }
}
// Busca sozinho a cada 5 min, mesmo sem ninguém olhando o mapa.
setTimeout(() => cgSimeparFrames().catch(() => {}), 3000).unref();
setInterval(() => cgSimeparFrames().catch(() => {}), 5 * 60000).unref();

function cgSimeparFrames() {
  // Com histórico guardado, responde na hora (não estoura o limite de 10 s do mosaico).
  const ready = () => cgSimeparHist.size >= 2 ? Promise.resolve(cgSimeparSorted()) : cgSimeparList.promise;
  if (cgSimeparList.promise && Date.now() - cgSimeparList.at < 2 * 60000) return ready();
  const promise = (async () => {
    const got = await mapWithConcurrency([8, 7, 6, 5, 4, 3, 2, 1], 3, async (n) => {
      try {
        const r = await fetchWithTimeout(SIMEPAR_RADAR_BASE + n + '.jpeg?t=' + Math.floor(Date.now() / 120000), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CLOUDGOD/1.0)' } }, 15000);
        if (!r.ok) return null;
        return { n, body: Buffer.from(await r.arrayBuffer()), modified: Date.parse(r.headers.get('last-modified') || '') };
      } catch (_e) { return null; }
    });
    const ok = got.filter(Boolean);              // do mais antigo (8) ao mais novo (1)
    if (ok.length < 2) throw new Error('SIMEPAR indisponível.');
    // Usa o horário do servidor do SIMEPAR; sem ele, presume 10 minutos entre quadros.
    const real = ok.every((f, i) => Number.isFinite(f.modified) && (!i || f.modified - ok[i - 1].modified >= 60000));
    const newest = Number.isFinite(ok[ok.length - 1].modified) ? ok[ok.length - 1].modified : Math.floor(Date.now() / 600000) * 600000;
    ok.forEach((f) => {
      const ms = real ? f.modified : newest - (f.n - 1) * 600000;
      cgSimeparStore(cgIsoToCompact(new Date(ms).toISOString()), f.body);
    });
    return cgSimeparSorted();
  })();
  cgSimeparList = { at: Date.now(), promise };
  promise.catch(() => { cgSimeparList.at = Date.now() - 90000; });
  return ready();
}

async function cgSimeparEcho(station, time) {
  const frames = await cgSimeparFrames();
  const index = frames.findIndex((f) => f.time === time);
  if (index < 0) throw Object.assign(new Error('Quadro do SIMEPAR não encontrado.'), { status: 404 });
  const decode = (f) => {
    let img = cgSimeparImgs.get(f.time);
    if (!img) {
      img = cgJpeg.decode(f.body, { useTArray: true, maxResolutionInMP: 16 });
      cgSimeparImgs.set(f.time, img);
      if (cgSimeparImgs.size > 4) cgSimeparImgs.delete(cgSimeparImgs.keys().next().value);
    }
    return img;
  };
  const img = decode(frames[index]);
  // Logotipo e legenda ficam iguais em todos os quadros: cor saturada parada não é eco.
  const still = [frames[0], frames[frames.length - 1]].filter((f) => f !== frames[index]).map(decode);
  const rad = Math.PI / 180, R = 6378137;
  const mx = (lon) => R * lon * rad, my = (lat) => R * Math.log(Math.tan(Math.PI / 4 + lat * rad / 2));
  const w = CG_SIMEPAR_WIDTH_KM * 1000 / Math.cos(CG_SIMEPAR_SITE[0] * rad), h = w * img.height / img.width;
  const left = mx(CG_SIMEPAR_SITE[1]) - w / 2, top = my(CG_SIMEPAR_SITE[0]) + h / 2;
  const size = 480, field = new Float32Array(size * size);
  const [lat0, lon0] = station.center;
  let echoes = 0;
  for (let y = 0; y < size; y++) {
    const lat = lat0 - (y + 0.5 - size / 2) / 111.32;
    const py = Math.floor((top - my(lat)) / h * img.height);
    if (py < 0 || py >= img.height) continue;
    for (let x = 0; x < size; x++) {
      const lon = lon0 + (x + 0.5 - size / 2) / (111.32 * Math.cos(lat0 * rad));
      const px = Math.floor((mx(lon) - left) / w * img.width);
      if (px < 0 || px >= img.width) continue;
      const o = (py * img.width + px) * 4, d = img.data;
      const r = d[o], g = d[o + 1], b = d[o + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) < 90) continue;   // mapa de fundo
      if (still.length && still.every((s) => s.width === img.width && Math.abs(s.data[o] - r) + Math.abs(s.data[o + 1] - g) + Math.abs(s.data[o + 2] - b) < 24)) continue;
      field[y * size + x] = cgHueIntensity(r, g, b);
      echoes++;
    }
  }
  return { width: size, height: size, field, echoes };
}

async function cgSrBuildList() {
  let fresh = null;
  try { fresh = await cgSrCrawlStac(); } catch (error) { console.warn('[CLOUDGOD SUPER RES] catálogo INPE:', error?.message || error); }
  // Radares do catálogo sem quadro recente nem são consultados (antes cada um disparava até 3 buscas lentas de 3/12/48 h,
  // o que estourava o tempo e fazia o SUPER RES VELOCITY inteiro sumir).
  const stacKeys = fresh ? [...fresh] : [...cgStacStations.keys()];
  const radars = [], offline = [];
  if (fresh) {
    for (const key of cgStacStations.keys()) {
      if (!fresh.has(key)) offline.push({ key, label: cgStacStations.get(key)?.label || key, reason: 'sem quadros nas últimas 9 h' });
    }
  }
  // CPTEC primeiro, depois Paraná, depois o catálogo INPE/BDC (sem repetir radar no mesmo lugar).
  const keys = [...Object.keys(CG_VEL_STATIONS), ...Object.keys(CG_SR_PR), ...stacKeys];
  await mapWithConcurrency(keys, 4, async (key) => {
    let station;
    try {
      station = await cgSrWithTimeout(cgGetStation(key), 10000, 'Estação');
      if (!station) throw new Error('estação desconhecida');
      const times = await cgSrWithTimeout(cgStationTimes(key, station), 10000, 'Lista de quadros');
      const time = times[times.length - 1];
      if (times.length < 2) throw new Error('sem quadros suficientes');
      if (Date.now() - cgTimeToMs(time) > CG_SR_MAX_AGE_MS) throw new Error('último quadro antigo (' + time + ' UTC)');
      const recent = times.filter((t) => Date.now() - cgTimeToMs(t) <= CG_SR_HISTORY_MS).slice(-CG_SR_LOOP_FRAMES);
      const range = cgSrRange(station);
      const [lat, lon] = station.center;
      const dLat = range / 111.32, dLon = range / (111.32 * Math.cos(lat * Math.PI / 180));
      radars.push({ key, label: station.label, time, recent, center: station.center, rangeKm: range, bounds: [[lat - dLat, lon - dLon], [lat + dLat, lon + dLon]] });
    } catch (error) {
      offline.push({ key, label: station?.label || key, reason: error?.message || 'indisponível' });
    }
  });
  radars.sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key));
  for (let i = radars.length - 1; i > 0; i--) {
    const a = radars[i];
    if (radars.slice(0, i).some((b) => Math.hypot((a.center[0] - b.center[0]) * 111.32, (a.center[1] - b.center[1]) * 111.32 * Math.cos(a.center[0] * Math.PI / 180)) < 15)) radars.splice(i, 1);
  }
  // A versão de cada quadro só muda se os vizinhos usados no recorte mudarem (o loop reaproveita o cache).
  for (const r of radars) {
    r.frames = r.recent.map((time) => ({
      time,
      v: require('crypto').createHash('sha1').update(cgSrNeighbors(radars, r, time).map((n) => n.key + n.time).join('|')).digest('hex').slice(0, 8)
    }));
  }
  return { radars, offline };
}

async function cgSrManifest() {
  if (cgSrList.data && Date.now() - cgSrList.at < 60 * 1000) return cgSrList.data;
  if (!cgSrList.promise) {
    cgSrList.promise = cgSrBuildList()
      .then((data) => { cgSrList = { at: Date.now(), data, promise: null }; cgSrPrewarm().catch(() => {}); return data; })
      .catch((error) => { cgSrList.promise = null; throw error; });
  }
  return cgSrList.promise;
}

// Mantém a lista (e o pré-aquecimento) em dia mesmo sem ninguém olhando o mapa.
setTimeout(() => cgSrManifest().catch(() => {}), 8000).unref();
setInterval(() => cgSrManifest().catch(() => {}), 4 * 60000).unref();

// Desenha um radar em gates polares. Onde outro radar com dados está mais perto, o pixel fica para ele.
function cgSrRender(radar, grid, others, size) {
  const [lat0, lon0] = radar.center;
  const range = radar.rangeKm;
  const [[south, west], [north, east]] = radar.bounds;
  const rad = Math.PI / 180;
  const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + lat * rad / 2));
  const yTop = mercY(north), yBottom = mercY(south);
  const kmLat = 111.32, kmLon = 111.32 * Math.cos(lat0 * rad);
  const azN = Math.round(360 / CG_SR_AZ_DEG), gateN = Math.ceil(range / CG_SR_GATE_KM);
  const cache = new Int32Array(azN * gateN).fill(-1);   // -1 = não calculado, 0 = vazio, senão RGBA
  const { u, v, nx, ny, xs, ys, cellX, cellY, width, height, kmX, kmY, mask } = grid;
  const stepX = xs.length > 1 ? xs[1] - xs[0] : 1, stepY = ys.length > 1 ? ys[1] - ys[0] : 1;
  const at = (x, y) => { if (x < 0 || y < 0 || x >= width || y >= height) return 0; const k = y * width + x; return (mask[k >> 3] >> (k & 7)) & 1; };

  const gateColor = (ai, gi) => {
    const az = (ai + 0.5) * CG_SR_AZ_DEG * rad, r = (gi + 0.5) * CG_SR_GATE_KM;
    if (r < 1) return 0;
    const e = r * Math.sin(az), n = r * Math.cos(az);
    const sx = width / 2 + e / kmX, sy = height / 2 - n / kmY;
    const x0 = Math.floor(sx - 0.5), y0 = Math.floor(sy - 0.5);
    const tx = sx - 0.5 - x0, ty = sy - 0.5 - y0;
    const cover = (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty;
    if (cover < 0.5) return 0;
    const lat = lat0 + n / kmLat, lon = lon0 + e / kmLon;
    for (const o of others) {
      const d = Math.hypot((lon - o.center[1]) * 111.32 * Math.cos(o.center[0] * rad), (lat - o.center[0]) * 111.32);
      if (d < r && d <= o.rangeKm * 0.98) return 0;
    }
    const fx = (sx / cellX - 0.5 - xs[0]) / stepX, fy = (sy / cellY - 0.5 - ys[0]) / stepY;
    const vr = (cgBilinear(u, nx, ny, fx, fy) * e + cgBilinear(v, nx, ny, fx, fy) * n) / r;
    const c = cgSrColor(vr * cgSrPal.scale);
    return (c[0] | (c[1] << 8) | (c[2] << 16) | (1 << 24));
  };

  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    const my = yTop + (y + 0.5) / size * (yBottom - yTop);
    const lat = (2 * Math.atan(Math.exp(my)) - Math.PI / 2) / rad;
    const n = (lat - lat0) * kmLat;
    for (let x = 0; x < size; x++) {
      const e = (west + (x + 0.5) / size * (east - west) - lon0) * kmLon;
      const r = Math.hypot(e, n);
      if (r >= range) continue;
      let az = Math.atan2(e, n) / rad;
      if (az < 0) az += 360;
      const ai = Math.min(azN - 1, Math.floor(az / CG_SR_AZ_DEG)), gi = Math.floor(r / CG_SR_GATE_KM);
      const k = ai * gateN + gi;
      let c = cache[k];
      if (c === -1) c = cache[k] = gateColor(ai, gi);
      if (!c) continue;
      const o = (y * size + x) * 4;
      rgba[o] = c & 255; rgba[o + 1] = (c >> 8) & 255; rgba[o + 2] = (c >> 16) & 255; rgba[o + 3] = 255;
    }
  }
  return cgEncodePng(rgba, size, size);
}

app.get('/api/cloudgod-superres', async (_req, res) => {
  applyRadarImageCors(res);
  res.set('Cache-Control', 'no-store');
  try {
    const list = await cgSrManifest();
    res.json({
      product: 'SUPER RES VELOCITY',
      note: 'Velocidade radial ESTIMADA pelo CLOUDGOD (movimento dos ecos). Não é Doppler e não detecta rotação.',
      palette: { units: 'MPH', stops: cgSrPal.stops },
      radars: list.radars, offline: list.offline
    });
  } catch (error) {
    res.status(502).json({ error: error?.message || 'Falha ao listar os radares.' });
  }
});

app.get('/api/cloudgod-superres/frame', async (req, res) => {
  applyRadarImageCors(res);
  const key = String(req.query.station || '').toLowerCase();
  const time = String(req.query.time || '');
  const size = [256, 384, 512, 768, 1024, 1600].includes(+req.query.size) ? +req.query.size : 1024;
  if (!/^[a-z0-9_]{2,45}$/.test(key) || !/^20\d{10}$/.test(time)) return res.status(400).type('text/plain').send('Parâmetros inválidos.');
  try {
    const list = await cgSrManifest();
    const radar = list.radars.find((r) => r.key === key);
    const frame = radar && radar.frames.find((f) => f.time === time);
    if (!frame) return res.status(404).type('text/plain').send('Quadro fora do mosaico.');
    const id = [key, time, size, frame.v].join('|');
    let png = cgSrFrames.get(id);
    if (!png) {
      const own = await cgSrGrid(key, time);
      // Só recorta contra vizinhos que realmente conseguiram calcular, para não abrir buracos.
      const ok = await Promise.all(cgSrNeighbors(list.radars, radar, time).map((o) => cgSrGrid(o.key, o.time).then((g) => (g.grid ? o : null), () => null)));
      png = own.grid
        ? cgSrRender(radar, own.grid, ok.filter(Boolean), size)
        : cgEncodePng(new Uint8ClampedArray(4), 1, 1);
      cgCachePut(cgSrFrames, id, png, 1500);
    }
    res.set({ 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'image/png' });
    return res.status(200).send(png);
  } catch (error) {
    console.warn('[CLOUDGOD SUPER RES VELOCITY]', key, time, error?.message || error);
    return res.status(error?.status || 502).type('text/plain').send(error?.message || 'Falha ao gerar o quadro.');
  }
});

// ============================================================================
// SUPER RES REFLECTIVITY · CLOUDGOD (mosaico de TODOS os radares, refletividade)
// ----------------------------------------------------------------------------
// Mesmo mosaico do SUPER RES VELOCITY (mesmos radares, quadros, recorte entre
// vizinhos e loop de 45 quadros), mas desenha o ECO de refletividade do CAPPI
// 3 km em gates polares (0,5° × 250 m) com uma paleta de dBZ (padrão NWS).
// O dBZ é APROXIMADO pela cor do eco (a fonte publica imagem, não o dado bruto
// nível II). Paleta opcional: coloque um arquivo SamBZ.pal (formato GR2) na raiz.
//   GET /api/cloudgod-superres-refl                          -> lista de radares + paleta
//   GET /api/cloudgod-superres-refl/frame?station=&time=&size= -> PNG (Web Mercator)
// ============================================================================
const CG_SR_DBZ_MIN = 5;      // dBZ do eco mais fraco que a fonte distingue
const CG_SR_DBZ_MAX = 70;     // dBZ do eco mais forte (magenta)
const CG_SR_DBZ_MIN_ECHOES = 50;

const CG_SR_DBZ_PAL_DEFAULT = `units: dBZ
step: 5
product: BR
Scale: 1
color: 5 4 233 231
color: 10 1 159 244
color: 15 3 0 244
color: 20 2 253 2
color: 25 1 197 1
color: 30 0 142 0
color: 35 253 248 2
color: 40 229 188 0
color: 45 253 149 0
color: 50 253 0 0
color: 55 212 0 0
color: 60 188 0 0
color: 65 248 0 253
color: 70 152 84 198
color: 75 255 255 255`;

const cgSrDbzPal = (() => {
  try {
    const pal = cgSrParsePal(require('fs').readFileSync(path.join(__dirname, 'SamBZ.pal'), 'utf8'));
    if (pal.stops.length >= 2) return pal;
  } catch (_e) { /* usa a cópia embutida */ }
  return cgSrParsePal(CG_SR_DBZ_PAL_DEFAULT);
})();

// Tabela de cores a cada 0,5 dBZ (0..80), já empacotada em RGBA para o desenho ser rápido.
const cgSrDbzLut = (() => {
  const s = cgSrDbzPal.stops, lut = new Int32Array(161);
  for (let k = 0; k < lut.length; k++) {
    const value = k / 2;
    let c;
    if (value <= s[0].v) c = s[0].a;
    else {
      let i = s.length - 1;
      while (i > 0 && s[i].v > value) i--;
      if (i === s.length - 1) c = s[i].a;
      else {
        const t = (value - s[i].v) / (s[i + 1].v - s[i].v);
        const from = s[i].a, to = s[i].b || s[i + 1].a;
        c = [0, 1, 2].map((q) => Math.round(from[q] + (to[q] - from[q]) * t));
      }
    }
    lut[k] = c[0] | (c[1] << 8) | (c[2] << 16) | (1 << 24);
  }
  return lut;
})();

// Nível do eco (0,1 = fraco ... 1,0 = extremo) -> dBZ aproximado.
function cgSrLevelToDbz(level) {
  const t = Math.max(0, Math.min(1, (level - 0.1) / 0.9));
  return CG_SR_DBZ_MIN + t * (CG_SR_DBZ_MAX - CG_SR_DBZ_MIN);
}

const cgSrEchoJobs = new Map();    // station|time -> promise em andamento (não guarda o campo depois de pronto)
const cgSrDbzFrames = new Map();   // dbz|station|time|size|assinatura -> PNG

function cgSrEcho(key, time) {
  const id = key + '|' + time;
  let job = cgSrEchoJobs.get(id);
  if (!job) {
    job = cgVelSlot(async () => {
      const station = await cgGetStation(key);
      if (!station) throw Object.assign(new Error('Radar desconhecido.'), { status: 404 });
      const legend = station.source === 'cptec' ? await cgLegend(station) : null;
      const echo = await cgEchoFrameAny(key, station, time, legend);   // campos recentes ficam no cgFieldCache
      return { station, echo };
    });
    cgSrEchoJobs.set(id, job);
    const forget = () => cgSrEchoJobs.delete(id);
    job.then(forget, forget);
  }
  return job;
}

// Desenha a refletividade de um radar em gates polares. Onde outro radar com dados está mais perto, o pixel fica para ele.
function cgSrDbzRender(radar, station, echo, others, size) {
  const [lat0, lon0] = radar.center;
  const range = radar.rangeKm;
  const [[south, west], [north, east]] = radar.bounds;
  const rad = Math.PI / 180;
  const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + lat * rad / 2));
  const yTop = mercY(north), yBottom = mercY(south);
  const kmLat = 111.32, kmLon = 111.32 * Math.cos(lat0 * rad);
  const azN = Math.round(360 / CG_SR_AZ_DEG), gateN = Math.ceil(range / CG_SR_GATE_KM);
  const cache = new Int32Array(azN * gateN).fill(-1);   // -1 = não calculado, 0 = vazio, senão RGBA
  const { width, height, field } = echo;
  const kmX = station.widthKm / width, kmY = station.heightKm / height;

  // Média ponderada só dos pixels com eco: a borda do eco não escurece nem encolhe.
  const sample = (sx, sy) => {
    const x0 = Math.floor(sx - 0.5), y0 = Math.floor(sy - 0.5);
    const tx = sx - 0.5 - x0, ty = sy - 0.5 - y0;
    let sum = 0, cover = 0;
    for (let j = 0; j < 2; j++) {
      const y = y0 + j;
      if (y < 0 || y >= height) continue;
      for (let i = 0; i < 2; i++) {
        const x = x0 + i;
        if (x < 0 || x >= width) continue;
        const v = field[y * width + x];
        if (v > 0) {
          const w = (i ? tx : 1 - tx) * (j ? ty : 1 - ty);
          sum += w * v; cover += w;
        }
      }
    }
    return cover >= 0.5 ? sum / cover : 0;
  };

  const gateColor = (ai, gi) => {
    const az = (ai + 0.5) * CG_SR_AZ_DEG * rad, r = (gi + 0.5) * CG_SR_GATE_KM;
    if (r < 1) return 0;
    const e = r * Math.sin(az), n = r * Math.cos(az);
    const lat = lat0 + n / kmLat, lon = lon0 + e / kmLon;
    for (const o of others) {
      const d = Math.hypot((lon - o.center[1]) * 111.32 * Math.cos(o.center[0] * rad), (lat - o.center[0]) * 111.32);
      if (d < r && d <= o.rangeKm * 0.98) return 0;
    }
    const level = sample(width / 2 + e / kmX, height / 2 - n / kmY);
    if (!level) return 0;
    const dbz = Math.max(0, Math.min(80, cgSrLevelToDbz(level)));
    return cgSrDbzLut[Math.round(dbz * 2)];
  };

  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    const my = yTop + (y + 0.5) / size * (yBottom - yTop);
    const lat = (2 * Math.atan(Math.exp(my)) - Math.PI / 2) / rad;
    const n = (lat - lat0) * kmLat;
    for (let x = 0; x < size; x++) {
      const e = (west + (x + 0.5) / size * (east - west) - lon0) * kmLon;
      const r = Math.hypot(e, n);
      if (r >= range) continue;
      let az = Math.atan2(e, n) / rad;
      if (az < 0) az += 360;
      const ai = Math.min(azN - 1, Math.floor(az / CG_SR_AZ_DEG)), gi = Math.floor(r / CG_SR_GATE_KM);
      const k = ai * gateN + gi;
      let c = cache[k];
      if (c === -1) c = cache[k] = gateColor(ai, gi);
      if (!c) continue;
      const o = (y * size + x) * 4;
      rgba[o] = c & 255; rgba[o + 1] = (c >> 8) & 255; rgba[o + 2] = (c >> 16) & 255; rgba[o + 3] = 255;
    }
  }
  return cgEncodePng(rgba, size, size);
}

app.get('/api/cloudgod-superres-refl', async (_req, res) => {
  applyRadarImageCors(res);
  res.set('Cache-Control', 'no-store');
  try {
    const list = await cgSrManifest();
    res.json({
      product: 'SUPER RES REFLECTIVITY',
      note: 'Refletividade (dBZ) aproximada pela cor dos ecos do CAPPI 3 km, redesenhada em gates de 0,5° × 250 m. Não é o dado bruto nível II.',
      palette: { units: 'dBZ', stops: cgSrDbzPal.stops },
      radars: list.radars, offline: list.offline
    });
  } catch (error) {
    res.status(502).json({ error: error?.message || 'Falha ao listar os radares.' });
  }
});

app.get('/api/cloudgod-superres-refl/frame', async (req, res) => {
  applyRadarImageCors(res);
  const key = String(req.query.station || '').toLowerCase();
  const time = String(req.query.time || '');
  const size = [256, 384, 512, 768, 1024, 1600].includes(+req.query.size) ? +req.query.size : 1024;
  if (!/^[a-z0-9_]{2,45}$/.test(key) || !/^20\d{10}$/.test(time)) return res.status(400).type('text/plain').send('Parâmetros inválidos.');
  try {
    const list = await cgSrManifest();
    const radar = list.radars.find((r) => r.key === key);
    const frame = radar && radar.frames.find((f) => f.time === time);
    if (!frame) return res.status(404).type('text/plain').send('Quadro fora do mosaico.');
    const id = ['dbz', key, time, size, frame.v].join('|');
    let png = cgSrDbzFrames.get(id);
    if (!png) {
      const own = await cgSrEcho(key, time);
      // Só recorta contra vizinhos que realmente têm ecos neste quadro, para não abrir buracos.
      const ok = await Promise.all(cgSrNeighbors(list.radars, radar, time).map((o) =>
        cgSrEcho(o.key, o.time).then((g) => (g.echo.echoes >= CG_SR_DBZ_MIN_ECHOES ? o : null), () => null)));
      png = own.echo.echoes >= CG_SR_DBZ_MIN_ECHOES
        ? cgSrDbzRender(radar, own.station, own.echo, ok.filter(Boolean), size)
        : cgEncodePng(new Uint8ClampedArray(4), 1, 1);
      cgCachePut(cgSrDbzFrames, id, png, 800);
    }
    res.set({ 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'image/png' });
    return res.status(200).send(png);
  } catch (error) {
    console.warn('[CLOUDGOD SUPER RES REFLECTIVITY]', key, time, error?.message || error);
    return res.status(error?.status || 502).type('text/plain').send(error?.message || 'Falha ao gerar o quadro.');
  }
});

// ============================================================================
// DOPPLER MEDIDO · PPI DE VELOCIDADE RADIAL DO FTP CPTEC/INPE (nowcasting/radar/ppivr)
// ----------------------------------------------------------------------------
// /api/cptecftp?f=<arquivo>      proxy restrito à pasta ppivr (listagem, .png e .pgw)
// /api/cptec-ppivr?station=macae  acha qual radar Rnnn da pasta é a estação pedida
//                                 (pelo centro do PGW) e devolve horários e limites.
// ============================================================================
const PPIVR_HOST = 'ftp.cptec.inpe.br';
const PPIVR_DIR = '/nowcasting/radar/ppivr/';
const PPIVR_FILE_RE = /^R\d{1,6}_\d{12}\.(png|pgw)$/;
const ppivrCache = new Map();          // arquivo -> { status, type, body, expiresAt }
const ppivrRadarInfo = new Map();      // Rnnn -> { center, bounds, expiresAt } | { bad: true }

function ppivrGetOnce(proto, file, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = proto === 'https:' ? https : httpPpivr;
    const req = lib.request({
      protocol: proto, host: PPIVR_HOST, path: PPIVR_DIR + file, method: 'GET', timeout: timeoutMs,
      headers: { 'User-Agent': 'CLOUDGOD-Doppler/1.0', Accept: '*/*' }
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 25 * 1024 * 1024) { req.destroy(new Error('Arquivo grande demais.')); return; }
        chunks.push(Buffer.from(c));
      });
      res.on('end', () => resolve({ status: res.statusCode || 502, type: res.headers['content-type'] || '', body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Tempo esgotado no FTP do CPTEC.')));
    req.on('error', reject);
    req.end();
  });
}

async function ppivrGet(file) {
  const hit = ppivrCache.get(file);
  if (hit && hit.expiresAt > Date.now()) return hit;
  let result = null, lastError = null;
  for (const proto of ['https:', 'http:']) {
    try {
      result = await ppivrGetOnce(proto, file, 20000);
      if (result.status === 200) break;
    } catch (error) { lastError = error; }
  }
  if (!result) throw lastError || new Error('FTP do CPTEC indisponível.');
  if (result.status === 200) {
    const ttl = file === '' ? 60 * 1000 : 30 * 60 * 1000;
    cgCachePut(ppivrCache, file, { ...result, expiresAt: Date.now() + ttl }, 300);
  }
  return result;
}

function ppivrListFrames(html) {
  const byRadar = new Map();
  for (const name of new Set(String(html).match(/R\d{1,6}_\d{12}(?=\.png)/g) || [])) {
    const [id, time] = name.split('_');
    if (!byRadar.has(id)) byRadar.set(id, []);
    byRadar.get(id).push({ name, time });
  }
  for (const list of byRadar.values()) list.sort((a, b) => a.time.localeCompare(b.time));
  return byRadar;
}

function ppivrPngSize(buf) {
  if (!buf || buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function ppivrLocate(id, latestName) {
  const known = ppivrRadarInfo.get(id);
  if (known && (known.bad || known.expiresAt > Date.now())) return known;
  try {
    const [pgw, png] = await Promise.all([ppivrGet(latestName + '.pgw'), ppivrGet(latestName + '.png')]);
    if (pgw.status !== 200 || png.status !== 200) throw new Error('arquivo ausente');
    const v = pgw.body.toString('utf8').trim().split(/\s+/).map(Number);
    const size = ppivrPngSize(png.body);
    const [a, d, b, e, c, f] = v;
    if (v.length !== 6 || v.some(Number.isNaN) || d || b || Math.abs(c) > 180 || Math.abs(f) > 90 || !size) {
      const bad = { bad: true };
      ppivrRadarInfo.set(id, bad);
      return bad;
    }
    const west = c - a / 2, north = f - e / 2;
    const south = north + e * size.height, east = west + a * size.width;
    const info = {
      bounds: [[Math.min(south, north), Math.min(west, east)], [Math.max(south, north), Math.max(west, east)]],
      center: [(south + north) / 2, (west + east) / 2],
      expiresAt: Date.now() + 6 * 60 * 60 * 1000
    };
    ppivrRadarInfo.set(id, info);
    return info;
  } catch (_error) {
    return null;
  }
}

function ppivrDistanceKm(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

app.options(['/api/cptecftp', '/api/cptec-ppivr'], (_req, res) => {
  applyRadarImageCors(res);
  res.status(204).end();
});

app.get('/api/cptecftp', async (req, res) => {
  applyRadarImageCors(res);
  const file = typeof req.query.f === 'string' ? req.query.f.trim() : '';
  if (file !== '' && !PPIVR_FILE_RE.test(file)) return res.status(400).type('text/plain').send('Arquivo não permitido.');
  try {
    const result = await ppivrGet(file);
    if (result.status !== 200) return res.status(result.status === 404 ? 404 : 502).type('text/plain').send('O FTP do CPTEC respondeu HTTP ' + result.status + '.');
    const type = file.endsWith('.png') ? 'image/png' : file.endsWith('.pgw') ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8';
    res.set({ 'Content-Type': type, 'Cache-Control': file ? 'public, max-age=1800' : 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.status(200).send(result.body);
  } catch (error) {
    return res.status(502).type('text/plain').send('Não consegui acessar o FTP do CPTEC: ' + (error?.message || error));
  }
});

app.get('/api/cptec-ppivr', async (req, res) => {
  applyRadarImageCors(res);
  res.set('Cache-Control', 'no-store');
  const stationKey = String(req.query.station || '').toLowerCase();
  const station = CG_VEL_STATIONS[stationKey];
  if (!station) return res.status(400).json({ error: 'Radar inválido.', stations: Object.keys(CG_VEL_STATIONS) });
  try {
    const listing = await ppivrGet('');
    if (listing.status !== 200) throw new Error('O FTP do CPTEC respondeu HTTP ' + listing.status + '.');
    const byRadar = ppivrListFrames(listing.body.toString('utf8'));
    if (!byRadar.size) return res.status(404).json({ notFound: true, error: 'A pasta ppivr do CPTEC não tem quadros agora.', available: [] });
    let best = null;
    const available = [];
    let unread = 0;                    // radares cujos arquivos falharam ao baixar
    const ids = [...byRadar.keys()];
    for (let i = 0; i < ids.length; i += 4) {
      const chunk = ids.slice(i, i + 4);
      const infos = await Promise.all(chunk.map((id) => ppivrLocate(id, byRadar.get(id).at(-1).name)));
      chunk.forEach((id, k) => {
        const info = infos[k];
        const list = byRadar.get(id);
        const entry = { radarId: id, first: list[0].time, last: list.at(-1).time, frames: list.length, distanceKm: null };
        available.push(entry);
        if (!info) { unread++; return; }
        if (info.bad) return;
        const dist = ppivrDistanceKm(station.center, info.center);
        entry.distanceKm = Math.round(dist);
        if (dist <= 150 && (!best || dist < best.dist)) best = { id, dist, info };
      });
    }
    if (!best && unread) {
      // Falha temporária não prova que o radar não está na pasta.
      return res.status(502).json({ error: `Falha ao ler os arquivos de ${unread} radar(es) da pasta ppivr do CPTEC.` });
    }
    if (!best) {
      return res.status(404).json({
        notFound: true,
        error: `Nenhum PPI de velocidade do ${station.label} na pasta ppivr do CPTEC.`,
        available
      });
    }
    const frames = byRadar.get(best.id).slice(-150);
    const latest = frames.at(-1).time;
    const ageMin = Math.round((Date.now() - cgTimeToMs(latest)) / 60000);
    return res.json({
      station: stationKey, radarId: best.id, distanceKm: Math.round(best.dist),
      bounds: best.info.bounds, ageMinutes: ageMin,
      frames: frames.map((fr) => ({ time: fr.time, url: '/api/cptecftp?f=' + fr.name + '.png' }))
    });
  } catch (error) {
    return res.status(502).json({ error: 'Não consegui ler a pasta ppivr do CPTEC: ' + (error?.message || error) });
  }
});

// ---------------------------------------------------------------- IPMet · Radar GIS (IPMet/UNESP)
// /api/ipmet-frames?p=cappi|ppi&n=8 devolve a lista de quadros do radar (frames.php do IPMet).
// O navegador nao consegue ler essa lista direto (CORS); as imagens WMS em si continuam sendo
// carregadas direto do MapServer do IPMet, como <img>, que nao precisa de CORS.
const IPMET_FRAMES_URL = 'https://www.ipmetradar.com.br/radargis/frames.php';
const IPMET_PRODUCTS = new Set(['cappi', 'ppi']);
const ipmetFramesCache = new Map();

app.options('/api/ipmet-frames', (_req, res) => {
  applyRadarImageCors(res);
  res.status(204).end();
});

app.get('/api/ipmet-frames', async (req, res) => {
  applyRadarImageCors(res);
  res.set('Cache-Control', 'no-store');
  const p = String(req.query.p || 'cappi').toLowerCase();
  if (!IPMET_PRODUCTS.has(p)) return res.status(400).json({ error: 'Produto IPMet inválido.' });
  const n = Math.min(24, Math.max(1, parseInt(req.query.n, 10) || 8));
  const key = p + ':' + n;
  const hit = ipmetFramesCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return res.json(hit.data);
  try {
    const upstream = await fetchWithTimeout(IPMET_FRAMES_URL + '?p=' + p + '&n=' + n, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; CLOUDGOD/1.0)',
        'Accept': 'application/json, text/plain, */*',
        'Referer': 'https://www.ipmetradar.com.br/radargis/'
      },
      cache: 'no-store'
    }, 12000);
    if (!upstream.ok) throw new Error('O IPMet respondeu HTTP ' + upstream.status + '.');
    const text = await upstream.text();
    let data;
    try { data = JSON.parse(text); }
    catch (_) { throw new Error('Resposta do IPMet não é JSON: ' + text.slice(0, 120).replace(/\s+/g, ' ')); }
    if (!data || typeof data.layer !== 'string' || !Array.isArray(data.quadros)) {
      throw new Error('Formato inesperado do IPMet: ' + text.slice(0, 200).replace(/\s+/g, ' '));
    }
    const quadros = data.quadros
      .filter((q) => q && /^\d{12,14}$/.test(String(q.ts)) && typeof q.map === 'string')
      .map((q) => ({ ts: String(q.ts), map: q.map }));
    const out = { layer: data.layer, quadros };
    ipmetFramesCache.set(key, { data: out, expiresAt: Date.now() + 30000 });
    return res.json(out);
  } catch (error) {
    if (hit) return res.json(hit.data);          // IPMet fora do ar: serve o ultimo bom
    return res.status(502).json({ error: 'Não consegui ler os quadros do IPMet: ' + (error?.message || error) });
  }
});

// /api/ipmet-wms: repassa os pedidos de imagem (WMS GetMap) ao MapServer do IPMet pelo servidor.
// Assim o IPMet recebe o pedido como se viesse da propria pagina dele (Referer) e o navegador
// nao esbarra em bloqueio de hotlink/CORP. Destino fixo; so aceita parametros validados.
const IPMET_WMS_URL = 'https://www.ipmetradar.com.br/cgi-bin/mapserv.fcgi';
const IPMET_MAP_RE = /^\/[A-Za-z0-9_\-./]{3,220}\.map$/;
const IPMET_LAYER_RE = /^[A-Za-z0-9_\-., ]{1,80}$/;
const IPMET_BBOX_RE = /^-?\d+(\.\d+)?(e[+-]?\d+)?(,-?\d+(\.\d+)?(e[+-]?\d+)?){3}$/i;
const ipmetTileCache = new Map();
const IPMET_TILE_TTL_MS = 3 * 60 * 1000;
const IPMET_TILE_MAX = 250;

app.options('/api/ipmet-wms', (_req, res) => {
  applyRadarImageCors(res);
  res.status(204).end();
});

app.get('/api/ipmet-wms', async (req, res) => {
  applyRadarImageCors(res);
  const q = {};
  for (const [k, v] of Object.entries(req.query)) q[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
  const mapfile = String(q.map || '');
  const layers = String(q.layers || '');
  const bbox = String(q.bbox || '');
  const width = parseInt(q.width, 10);
  const height = parseInt(q.height, 10);
  const srs = String(q.srs || q.crs || 'EPSG:900913').toUpperCase();
  const version = String(q.version || '1.1.1') === '1.3.0' ? '1.3.0' : '1.1.1';
  const bad = (msg) => res.status(400).json({ error: msg });
  if (!IPMET_MAP_RE.test(mapfile) || mapfile.includes('..')) return bad('Mapfile inválido.');
  if (!IPMET_LAYER_RE.test(layers)) return bad('Camada inválida.');
  if (!IPMET_BBOX_RE.test(bbox)) return bad('BBOX inválido.');
  if (!(width >= 16 && width <= 2048 && height >= 16 && height <= 2048)) return bad('Tamanho inválido.');
  if (!['EPSG:900913', 'EPSG:3857'].includes(srs)) return bad('Projeção não permitida.');

  const params = new URLSearchParams({
    map: mapfile, service: 'WMS', version, request: 'GetMap', layers, styles: '',
    format: 'image/png', transparent: 'true'
  });
  params.set(version === '1.3.0' ? 'crs' : 'srs', 'EPSG:900913');
  params.set('bbox', bbox);
  params.set('width', String(width));
  params.set('height', String(height));
  const upstreamUrl = IPMET_WMS_URL + '?' + params.toString();

  const sendPng = (body) => {
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=180', 'X-Content-Type-Options': 'nosniff' });
    return res.status(200).send(body);
  };
  const hit = ipmetTileCache.get(upstreamUrl);
  if (hit && hit.expiresAt > Date.now()) return sendPng(hit.body);

  try {
    const upstream = await fetchWithTimeout(upstreamUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; CLOUDGOD/1.0)',
        'Accept': 'image/png,image/*;q=0.8,*/*;q=0.5',
        'Referer': 'https://www.ipmetradar.com.br/radargis/'
      },
      cache: 'no-store'
    }, 15000);
    const body = Buffer.from(await upstream.arrayBuffer());
    if (!upstream.ok) {
      return res.status(502).json({ error: 'O IPMet respondeu HTTP ' + upstream.status + '.', detalhe: body.toString('utf8', 0, 300) });
    }
    if (detectImageType(body) !== 'image/png') {
      return res.status(502).json({ error: 'O IPMet não devolveu uma imagem PNG.', detalhe: body.toString('utf8', 0, 400) });
    }
    if (body.length <= 400 * 1024) {
      ipmetTileCache.set(upstreamUrl, { body, expiresAt: Date.now() + IPMET_TILE_TTL_MS });
      while (ipmetTileCache.size > IPMET_TILE_MAX) ipmetTileCache.delete(ipmetTileCache.keys().next().value);
    }
    return sendPng(body);
  } catch (error) {
    return res.status(502).json({ error: 'Não consegui ler a imagem do IPMet: ' + (error?.message || error) });
  }
});

// /api/simepar-image?n=1..8: imagem do mosaico de radar do Simepar (1 = mais recente). O site a exibe direto,
// mas para MEDIR o deslocamento das chuvas o navegador precisa ler os pixels, o que exige passar pelo servidor.
const SIMEPAR_RADAR_BASE = 'https://lb01.simepar.br/riak/pgw-radar/product';
const simeparImageCache = new Map();

app.options('/api/simepar-image', (_req, res) => {
  applyRadarImageCors(res);
  res.status(204).end();
});

app.get('/api/simepar-image', async (req, res) => {
  applyRadarImageCors(res);
  const n = parseInt(req.query.n, 10);
  if (!(n >= 1 && n <= 8)) return res.status(400).json({ error: 'n deve ser de 1 a 8.' });
  const stamp = Math.floor(Date.now() / 120000);
  const key = n + ':' + stamp;
  const hit = simeparImageCache.get(key);
  if (hit) {
    res.set({ 'Content-Type': hit.type, 'Cache-Control': 'public, max-age=60' });
    return res.status(200).send(hit.body);
  }
  try {
    const upstream = await fetchWithTimeout(SIMEPAR_RADAR_BASE + n + '.jpeg?t=' + stamp, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CLOUDGOD/1.0)', 'Accept': 'image/jpeg,image/*;q=0.8' },
      cache: 'no-store'
    }, 15000);
    if (!upstream.ok) return res.status(502).json({ error: 'O Simepar respondeu HTTP ' + upstream.status + '.' });
    const body = Buffer.from(await upstream.arrayBuffer());
    const type = detectImageType(body);
    if (!type) return res.status(502).json({ error: 'O Simepar não devolveu uma imagem.' });
    simeparImageCache.set(key, { body, type });
    while (simeparImageCache.size > 24) simeparImageCache.delete(simeparImageCache.keys().next().value);
    res.set({ 'Content-Type': type, 'Cache-Control': 'public, max-age=60' });
    return res.status(200).send(body);
  } catch (error) {
    return res.status(502).json({ error: 'Não consegui ler a imagem do Simepar: ' + (error?.message || error) });
  }
});

// /api/simepar-history: os últimos 45 quadros que o servidor já guardou (do mais antigo ao mais recente).
app.get('/api/simepar-history', async (_req, res) => {
  applyRadarImageCors(res);
  try { await cgSimeparFrames(); } catch (_e) {}
  res.set('Cache-Control', 'no-store').json(cgSimeparSorted().slice(-45).map(({ time }) => ({
    time,
    t: Date.UTC(+time.slice(0, 4), time.slice(4, 6) - 1, +time.slice(6, 8), +time.slice(8, 10), +time.slice(10, 12))
  })));
});

app.get('/api/simepar-history/:time', (req, res) => {
  applyRadarImageCors(res);
  const f = cgSimeparHist.get(req.params.time);
  if (!f) return res.status(404).json({ error: 'Quadro não encontrado.' });
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' }).send(f.body);
});

app.get('/api/simepar-status', (_req, res) => {
  applyRadarImageCors(res);
  res.set('Cache-Control', 'no-store').json({ quadros: cgSimeparHist.size, ligadoMin: Math.floor(process.uptime() / 60) });
});
// Plano gratuito do Render: sem visitas por 15 min o servidor dorme e perde o histórico.
// Uma visita a si mesmo pelo endereço público, a cada 10 min, o mantém ligado.
if (process.env.RENDER_EXTERNAL_URL) {
  setInterval(() => fetchWithTimeout(process.env.RENDER_EXTERNAL_URL + '/api/simepar-status', {}, 15000).catch(() => {}), 10 * 60000).unref();
}

// Rota não encontrada
// ===== AVISOS DA DEFESA CIVIL (/api/avisos) =====
(()=>{
// Avisos da Defesa Civil (feed oficial IDAP, CAP 1.2). Requer Node 18+.
const FEED="https://idapfile.mdr.gov.br/idap/api/rss/cap";
const store=new Map(),cancelled=new Set();
let last=0,busy=null,error=null;
const dec=s=>s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&#(\d+);/g,(m,n)=>String.fromCodePoint(+n)).replace(/&amp;/g,"&").trim();
const all=(x,t)=>[...x.matchAll(new RegExp("<(?:\\w+:)?"+t+"(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?"+t+">","g"))].map(m=>m[1]);
const one=(x,t)=>dec(all(x,t)[0]||"");
function poly(txt){
  const p=txt.trim().split(/\s+/).map(c=>c.split(",").map(Number)).filter(c=>c.length===2&&c.every(Number.isFinite));
  const step=Math.max(1,Math.ceil(p.length/200));
  return p.filter((c,i)=>i%step===0).map(c=>[+c[0].toFixed(4),+c[1].toFixed(4)]);
}
function read(x){
  const id=one(x,"identifier"),type=one(x,"msgType");
  if(!id||one(x,"status")!=="Actual")return;
  if(type==="Cancel"||type==="Update")one(x,"references").split(/\s+/).forEach(r=>{const ref=r.split(",")[1];if(ref)cancelled.add(ref);});
  if(type==="Cancel")return;
  const info=all(x,"info")[0]||"";
  const polygons=all(info,"polygon").map(poly).filter(p=>p.length>2);
  if(!polygons.length)return;
  store.set(id,{id,polygons,event:one(info,"event"),headline:one(info,"headline"),description:one(info,"description"),
    instruction:one(info,"instruction"),severity:one(info,"severity"),sender:one(info,"senderName"),
    area:one(info,"areaDesc").slice(0,300),sent:one(x,"sent"),expires:one(info,"expires")});
}
async function refresh(){
  const r=await fetch(FEED,{headers:{"User-Agent":"Mozilla/5.0 (CLOUDGOD radar)"},signal:AbortSignal.timeout(90000)});
  if(!r.ok)throw new Error("IDAP HTTP "+r.status);
  const td=new TextDecoder();let buf="";
  // lê em pedaços: o feed é grande e não cabe bem inteiro na memória
  for await(const chunk of r.body){
    buf+=td.decode(chunk,{stream:true});
    let m;const end=/<\/(?:\w+:)?alert>/;
    while((m=end.exec(buf))){
      const block=buf.slice(0,m.index),start=block.search(/<(?:\w+:)?alert[\s>]/);
      if(start>=0)read(block.slice(start));
      buf=buf.slice(m.index+m[0].length);
    }
  }
  last=Date.now();error=null;
}
app.get('/api/avisos',async (req,res)=>{
  if(Date.now()-last>300000&&!busy)busy=refresh().catch(e=>{error=e.cause?.code||e.message;console.warn("[avisos]",error);}).finally(()=>{busy=null;});
  if(!last&&busy)await busy;
  const now=Date.now();
  for(const [id,a] of store)if(cancelled.has(id)||Date.parse(a.expires)<now)store.delete(id);
  res.writeHead(last?200:502,{"Content-Type":"application/json; charset=utf-8","Access-Control-Allow-Origin":"*","Cache-Control":"no-store"});
  res.end(JSON.stringify({updated:last,error,alerts:[...store.values()]}));
});
})();

app.use((req, res) => {
  res.status(404).json({
    error: 'Rota não encontrada.'
  });
});

// Inicialização
app.listen(PORT, '0.0.0.0', () => {
  console.log(
    `CLOUDGOD CPTEC + NOAA GLM + ECMWF HRES Temperature ativo na porta ${PORT}`
  );
});