// TSA: analisa a foto com IA. No server.js (Express), depois de criar o app:  require('./tsa-server')(app);
// No Render, em Environment, crie ANTHROPIC_API_KEY. NUNCA coloque a chave no index.html. Precisa de Node 18+.
const express = require('express');
module.exports = app => {
  const usos = new Map();
  app.post('/api/tsa', express.json({ limit: '6mb' }), async (req, res) => {
    const ip = String(req.headers['x-forwarded-for'] || req.ip).split(',').pop().trim();
    const agora = Date.now(), lista = (usos.get(ip) || []).filter(t => agora - t < 3600000);
    if (lista.length >= 10) return res.sendStatus(429); // 10 análises por hora por pessoa
    usos.set(ip, [...lista, agora]);
    const { imagem, escala, pais } = req.body || {};
    if (!imagem || !['F', 'EF', 'IF', 'JEF'].includes(escala)) return res.sendStatus(400);
    try {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-5-6', max_tokens: 2000,
          messages: [{ role: 'user', content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imagem } },
            { type: 'text', text: `Classifique o dano de vento da foto na escala ${escala} (país: ${String(pais).slice(0, 40)}). Considere o tipo e a resistência da construção e seja conservador. Se a foto não mostrar dano suficiente, use nivel null. Responda só com JSON: {"nivel": 0 a 5 ou null, "motivo": "uma frase curta em português"}` }
          ] }]
        })
      });
      if (!r.ok) { console.error('TSA', r.status, await r.text()); return res.sendStatus(502); }
      const texto = (await r.json()).content.filter(c => c.type === 'text').map(c => c.text).join('');
      res.json(JSON.parse(texto.match(/\{[\s\S]*\}/)[0]));
    } catch (e) { console.error('TSA', e); res.sendStatus(500); }
  });
};
