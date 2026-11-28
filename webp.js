// WebP animado (formato de figurinha animada do WhatsApp): codifica cada quadro
// como WebP e junta tudo num arquivo só (RIFF WEBP com VP8X + ANIM + ANMF).
(function (global) {
  'use strict';

  let jsq = null; // codificador WebP em WebAssembly (só para navegadores sem WebP nativo, ex.: iPhone)
  async function jsquashEncode(canvas, q) {
    if (!jsq) jsq = await import('https://cdn.jsdelivr.net/npm/@jsquash/webp@1.4.0/encode.js/+esm');
    const ctx = canvas.getContext('2d');
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const enc = jsq.default || jsq.encode;
    const buf = await enc(data, { quality: Math.round(q * 100), alpha_quality: 90, method: 4 });
    return new Uint8Array(buf);
  }

  let nativeOk = null;
  async function encodeFrame(canvas, q) {
    if (nativeOk !== false) {
      const b = await new Promise(r => canvas.toBlob(r, 'image/webp', q));
      if (b && b.type === 'image/webp') { nativeOk = true; return new Uint8Array(await b.arrayBuffer()); }
      nativeOk = false;
    }
    return jsquashEncode(canvas, q);
  }

  // lê os pedaços (chunks) de um WebP de um quadro
  function chunks(u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const out = [];
    let p = 12;
    while (p + 8 <= u8.length) {
      const id = String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
      const size = dv.getUint32(p + 4, true);
      out.push({ id, data: u8.subarray(p + 8, p + 8 + size) });
      p += 8 + size + (size & 1);
    }
    return out;
  }

  function chunk(id, data) {
    const pad = data.length & 1;
    const o = new Uint8Array(8 + data.length + pad);
    for (let i = 0; i < 4; i++) o[i] = id.charCodeAt(i);
    new DataView(o.buffer).setUint32(4, data.length, true);
    o.set(data, 8);
    return o;
  }
  const u24 = v => [v & 255, (v >> 8) & 255, (v >> 16) & 255];
  function concat(parts) {
    let n = 0; for (const p of parts) n += p.length;
    const o = new Uint8Array(n); let i = 0;
    for (const p of parts) { o.set(p, i); i += p.length; }
    return o;
  }

  // frames: [{ data: Uint8Array (WebP de 1 quadro), ms }]
  function mux(frames, w, h) {
    let alpha = false;
    const anmf = frames.map(f => {
      const cs = chunks(f.data).filter(c => c.id === 'ALPH' || c.id === 'VP8 ' || c.id === 'VP8L');
      if (cs.some(c => c.id === 'ALPH' || c.id === 'VP8L')) alpha = true;
      const head = new Uint8Array([...u24(0), ...u24(0), ...u24(w - 1), ...u24(h - 1), ...u24(Math.max(10, Math.round(f.ms))), 0b10]); // sem mistura
      return chunk('ANMF', concat([head, ...cs.map(c => chunk(c.id, c.data))]));
    });
    const vp8x = chunk('VP8X', new Uint8Array([(alpha ? 0x10 : 0) | 0x02, 0, 0, 0, ...u24(w - 1), ...u24(h - 1)]));
    const anim = chunk('ANIM', new Uint8Array([0, 0, 0, 0, 0, 0])); // fundo transparente, repetir para sempre
    const body = concat([new TextEncoder().encode('WEBP'), vp8x, anim, ...anmf]);
    const head = new Uint8Array(8);
    head.set(new TextEncoder().encode('RIFF'));
    new DataView(head.buffer).setUint32(4, body.length, true);
    return concat([head, body]);
  }

  // render(i, canvas) desenha o quadro i; n quadros; ms por quadro.
  // Tenta caber em maxBytes baixando qualidade e depois quadros por segundo.
  async function encode({ n, ms, size, render, maxBytes = 500 * 1024, onProg = () => {} }) {
    const c = document.createElement('canvas'); c.width = c.height = size;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    let step = 1;
    for (let attempt = 0; attempt < 12; attempt++) {
      const q = [0.8, 0.62, 0.46, 0.34, 0.24, 0.16][attempt % 6];
      if (attempt && attempt % 6 === 0) step *= 2; // menos quadros
      const frames = [];
      let total = 0;
      for (let i = 0; i < n; i += step) {
        ctx.clearRect(0, 0, size, size);
        render(i, c, ctx);
        const data = await encodeFrame(c, q);
        total += data.length;
        frames.push({ data, ms: ms * Math.min(step, n - i) });
        onProg(Math.min(0.99, (i + 1) / n));
        if (total > maxBytes * 1.15) break; // já passou, tenta mais leve
        if (i % 6 === 0) await new Promise(r => setTimeout(r));
      }
      const done = frames.length === Math.ceil(n / step);
      if (done) {
        const out = mux(frames, size, size);
        if (out.length <= maxBytes || attempt === 11) return { bytes: out, quality: q, step, frames: frames.length };
      }
    }
  }

  global.WebPAnim = { encode, encodeFrame, mux, _forceWasm(){ nativeOk = false; } };
})(window);
