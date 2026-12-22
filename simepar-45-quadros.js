// ===== SIMEPAR: histórico de até 45 quadros (cole no server.js, depois de criar o app) =====
const simeparHist = [];
let simeparOcupado = false;
async function coletarSimepar() {
  if (simeparOcupado) return;
  simeparOcupado = true;
  try {
    const { createHash } = await import('node:crypto');
    for (const n of [8, 7, 6, 5, 4, 3, 2, 1]) {
      try {
        const r = await fetch(`https://lb01.simepar.br/riak/pgw-radar/product${n}.jpeg?t=${Date.now()}`, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        const k = [...createHash('sha1').update(buf).digest()].join('.');
        if (!simeparHist.some(f => f.k === k)) simeparHist.push({ k, t: Date.now(), buf });
      } catch (e) { console.warn('Simepar', n, e.message); }
    }
    simeparHist.splice(0, Math.max(0, simeparHist.length - 45));
  } finally { simeparOcupado = false; }
}
coletarSimepar();
setInterval(coletarSimepar, 3 * 60 * 1000);
app.get('/api/simepar-history', (req, res) => res.set('Cache-Control', 'no-store').json(simeparHist.map(({ k, t }) => ({ k, t }))));
app.get('/api/simepar-history/:k', (req, res) => {
  const f = simeparHist.find(x => x.k === req.params.k);
  if (!f) return res.sendStatus(404);
  res.type('image/jpeg').send(f.buf);
});
