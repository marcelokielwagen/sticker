// Converte MP4 "fragmentado" (como o Chrome grava) em MP4 normal, com duração
// e tabela de amostras no cabeçalho — o formato que celulares e o WhatsApp esperam.
(function (global) {
  'use strict';

  function readBoxes(dv, start, end) {
    const out = [];
    let off = start;
    while (off + 8 <= end) {
      let size = dv.getUint32(off);
      const type = String.fromCharCode(dv.getUint8(off + 4), dv.getUint8(off + 5), dv.getUint8(off + 6), dv.getUint8(off + 7));
      let hdr = 8;
      if (size === 1) { size = Number(dv.getBigUint64(off + 8)); hdr = 16; }
      else if (size === 0) size = end - off;
      if (size < hdr || off + size > end) break;
      out.push({ type, start: off, size, body: off + hdr, end: off + size });
      off += size;
    }
    return out;
  }
  const kids = (dv, b) => readBoxes(dv, b.body, b.end);
  const find = (list, t) => list.find(b => b.type === t);
  const findAll = (list, t) => list.filter(b => b.type === t);

  // ---- escrita ----
  function u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0); return a; }
  function concat(parts) {
    let n = 0; for (const p of parts) n += p.length;
    const o = new Uint8Array(n); let i = 0;
    for (const p of parts) { o.set(p, i); i += p.length; }
    return o;
  }
  function box(type, ...parts) {
    const body = concat(parts);
    const o = new Uint8Array(8 + body.length);
    const dv = new DataView(o.buffer);
    dv.setUint32(0, o.length);
    for (let i = 0; i < 4; i++) o[4 + i] = type.charCodeAt(i);
    o.set(body, 8);
    return o;
  }
  function fullbox(type, version, flags, ...parts) {
    return box(type, new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
  }
  function u32s(arr) {
    const o = new Uint8Array(arr.length * 4), dv = new DataView(o.buffer);
    arr.forEach((v, i) => dv.setUint32(i * 4, v >>> 0));
    return o;
  }
  function i32s(arr) {
    const o = new Uint8Array(arr.length * 4), dv = new DataView(o.buffer);
    arr.forEach((v, i) => dv.setInt32(i * 4, v | 0));
    return o;
  }

  function remux(buffer) {
    const u8 = new Uint8Array(buffer);
    const dv = new DataView(buffer);
    const top = readBoxes(dv, 0, u8.length);
    const moov = find(top, 'moov');
    const moofs = findAll(top, 'moof');
    if (!moov || !moofs.length) return u8; // já é MP4 normal

    const moovKids = kids(dv, moov);
    const mvhd = find(moovKids, 'mvhd');
    const mvTimescale = dv.getUint8(mvhd.body) === 1 ? dv.getUint32(mvhd.body + 20) : dv.getUint32(mvhd.body + 12);

    // valores padrão do mvex/trex
    const trex = {};
    const mvex = find(moovKids, 'mvex');
    if (mvex) for (const t of findAll(kids(dv, mvex), 'trex')) {
      const b = t.body + 4;
      trex[dv.getUint32(b)] = { dur: dv.getUint32(b + 8), size: dv.getUint32(b + 12), flags: dv.getUint32(b + 16) };
    }

    const tracks = {};
    for (const trak of findAll(moovKids, 'trak')) {
      const tk = kids(dv, trak);
      const tkhd = find(tk, 'tkhd');
      const v = dv.getUint8(tkhd.body);
      const id = dv.getUint32(tkhd.body + (v === 1 ? 20 : 12));
      const mdia = find(tk, 'mdia'), mk = kids(dv, mdia);
      const mdhd = find(mk, 'mdhd'), hdlr = find(mk, 'hdlr');
      const mv = dv.getUint8(mdhd.body);
      const timescale = dv.getUint32(mdhd.body + (mv === 1 ? 20 : 12));
      const handler = String.fromCharCode(...u8.slice(hdlr.body + 8, hdlr.body + 12));
      const minf = find(mk, 'minf'), nk = kids(dv, minf);
      const stbl = find(nk, 'stbl');
      const stsd = find(kids(dv, stbl), 'stsd');
      tracks[id] = { id, tkhd, mdhd, hdlr, minf, nk, stsd, timescale, handler, samples: [] };
    }

    // amostras de cada fragmento
    for (const moof of moofs) {
      for (const traf of findAll(kids(dv, moof), 'traf')) {
        const tk = kids(dv, traf);
        const tfhd = find(tk, 'tfhd');
        const tff = dv.getUint32(tfhd.body) & 0xffffff;
        let p = tfhd.body + 4;
        const id = dv.getUint32(p); p += 4;
        const tr = tracks[id]; if (!tr) continue;
        const d = trex[id] || { dur: 0, size: 0, flags: 0 };
        let base = moof.start, defDur = d.dur, defSize = d.size, defFlags = d.flags;
        if (tff & 0x01) { base = Number(dv.getBigUint64(p)); p += 8; }
        if (tff & 0x02) p += 4;
        if (tff & 0x08) { defDur = dv.getUint32(p); p += 4; }
        if (tff & 0x10) { defSize = dv.getUint32(p); p += 4; }
        if (tff & 0x20) { defFlags = dv.getUint32(p); p += 4; }
        let next = base;
        for (const trun of findAll(tk, 'trun')) {
          const ver = dv.getUint8(trun.body);
          const f = dv.getUint32(trun.body) & 0xffffff;
          let q = trun.body + 4;
          const n = dv.getUint32(q); q += 4;
          let off = next;
          if (f & 0x01) { off = base + dv.getInt32(q); q += 4; }
          let firstFlags = null;
          if (f & 0x04) { firstFlags = dv.getUint32(q); q += 4; }
          for (let i = 0; i < n; i++) {
            let dur = defDur, size = defSize, flags = (i === 0 && firstFlags !== null) ? firstFlags : defFlags, cto = 0;
            if (f & 0x100) { dur = dv.getUint32(q); q += 4; }
            if (f & 0x200) { size = dv.getUint32(q); q += 4; }
            if (f & 0x400) { flags = dv.getUint32(q); q += 4; }
            if (f & 0x800) { cto = ver === 1 ? dv.getInt32(q) : dv.getUint32(q); q += 4; }
            tr.samples.push({ off, size, dur, cto, sync: !((flags >> 16) & 1) });
            off += size;
          }
          next = off;
        }
      }
    }

    const list = Object.values(tracks).filter(t => t.samples.length);
    if (!list.length) return u8;
    // última amostra sem duração: usa a anterior
    for (const t of list) {
      const s = t.samples;
      for (let i = 0; i < s.length; i++) if (!s[i].dur) s[i].dur = i ? s[i - 1].dur : Math.round(t.timescale / 30);
      t.mediaDur = s.reduce((a, x) => a + x.dur, 0);
      t.movieDur = Math.round(t.mediaDur / t.timescale * mvTimescale);
    }

    function stbl(t, chunkOff) {
      const s = t.samples;
      // stts
      const stts = [];
      for (const x of s) {
        const last = stts[stts.length - 1];
        if (last && last[1] === x.dur) last[0]++; else stts.push([1, x.dur]);
      }
      const parts = [u8.slice(t.stsd.start, t.stsd.end),
        fullbox('stts', 0, 0, u32(stts.length), u32s(stts.flat()))];
      if (s.some(x => x.cto)) {
        const ctts = [];
        for (const x of s) {
          const last = ctts[ctts.length - 1];
          if (last && last[1] === x.cto) last[0]++; else ctts.push([1, x.cto]);
        }
        const neg = s.some(x => x.cto < 0);
        parts.push(fullbox('ctts', neg ? 1 : 0, 0, u32(ctts.length), i32s(ctts.flat())));
      }
      if (t.handler === 'vide' && s.some(x => !x.sync)) {
        const ss = []; s.forEach((x, i) => x.sync && ss.push(i + 1));
        parts.push(fullbox('stss', 0, 0, u32(ss.length), u32s(ss)));
      }
      parts.push(fullbox('stsc', 0, 0, u32(1), u32s([1, s.length, 1])));
      parts.push(fullbox('stsz', 0, 0, u32(0), u32(s.length), u32s(s.map(x => x.size))));
      parts.push(fullbox('stco', 0, 0, u32(1), u32(chunkOff)));
      return box('stbl', ...parts);
    }

    function trak(t, chunkOff) {
      // tkhd com duração e "track enabled"
      const tk = u8.slice(t.tkhd.body, t.tkhd.end);
      const tv = new DataView(tk.buffer);
      if (tk[0] === 1) tv.setBigUint64(28, BigInt(t.movieDur)); else tv.setUint32(20, t.movieDur);
      tk[3] |= 0x03;
      const md = u8.slice(t.mdhd.body, t.mdhd.end);
      const mdv = new DataView(md.buffer);
      if (md[0] === 1) mdv.setBigUint64(24, BigInt(t.mediaDur)); else mdv.setUint32(16, t.mediaDur);
      const minfParts = [];
      for (const b of t.nk) if (b.type !== 'stbl') minfParts.push(u8.slice(b.start, b.end));
      minfParts.push(stbl(t, chunkOff));
      return box('trak',
        box('tkhd', tk),
        box('mdia', box('mdhd', md), u8.slice(t.hdlr.start, t.hdlr.end), box('minf', ...minfParts)));
    }

    function moovBox(offsets) {
      const dur = Math.max(...list.map(t => t.movieDur));
      const nextId = Math.max(...list.map(t => t.id)) + 1;
      const mv = new Uint8Array(100), m = new DataView(mv.buffer);
      m.setUint32(12, mvTimescale); m.setUint32(16, dur);
      m.setUint32(20, 0x00010000); m.setUint16(24, 0x0100);
      [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].forEach((v, i) => m.setUint32(36 + i * 4, v));
      m.setUint32(96, nextId);
      return box('moov', box('mvhd', mv), ...list.map((t, i) => trak(t, offsets[i])));
    }

    const ftyp = box('ftyp', new TextEncoder().encode('isom'), u32(0x200), new TextEncoder().encode('isomiso2avc1mp41'));
    const sizes = list.map(t => t.samples.reduce((a, x) => a + x.size, 0));
    const moovLen = moovBox(list.map(() => 0)).length;
    const dataStart = ftyp.length + moovLen + 8;
    const offsets = []; let acc = dataStart;
    sizes.forEach(s => { offsets.push(acc); acc += s; });
    const moovFinal = moovBox(offsets);
    const mdatBody = new Uint8Array(acc - dataStart);
    let w = 0;
    for (const t of list) for (const x of t.samples) { mdatBody.set(u8.subarray(x.off, x.off + x.size), w); w += x.size; }
    return concat([ftyp, moovFinal, box('mdat', mdatBody)]);
  }

  global.MP4Remux = { remux };
})(typeof window !== 'undefined' ? window : globalThis);
