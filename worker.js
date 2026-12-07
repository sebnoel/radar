const AIRLINES = {
  UAL:'United', AAL:'American', DAL:'Delta', SWA:'Southwest', JBU:'JetBlue', ACA:'Air Canada',
  AFR:'Air France', BAW:'British Airways', DLH:'Lufthansa', KLM:'KLM', RYR:'Ryanair', EZY:'easyJet',
  UAE:'Emirates', IBE:'Iberia', VLG:'Vueling', TVF:'Transavia', SWR:'Swiss', SAS:'SAS',
  TAP:'TAP Portugal', FDX:'FedEx', UPS:'UPS', QTR:'Qatar', THY:'Turkish', ETD:'Etihad',
  AZA:'ITA Airways', AUA:'Austrian', BEL:'Brussels', FIN:'Finnair', EIN:'Aer Lingus',
  NAX:'Norwegian', WZZ:'Wizz Air', ELY:'El Al', SIA:'Singapore', CPA:'Cathay', ANA:'ANA',
  JAL:'JAL', KAL:'Korean Air', QFA:'Qantas', OCN:'Discover', EWG:'Eurowings', CFG:'Condor',
  TOM:'TUI', TUI:'TUI', EXS:'Jet2', BCS:'DHL', GEC:'Lufthansa Cargo', CLX:'Cargolux',
  MSR:'EgyptAir', RAM:'Royal Air Maroc', DAH:'Air Algérie', TAR:'Tunisair', AEE:'Aegean',
  LOT:'LOT Polish', CSA:'Czech Airlines', BTI:'airBaltic', HOP:'Air France Hop',
  AEA:'Air Europa', VOE:'Volotea', EZS:'easyJet CH', TRA:'Transavia', SXS:'SunExpress',
  PGT:'Pegasus', EJU:'easyJet'
};

const UA_HEADER = { 'User-Agent': 'FlightDisplayRadar/1.0', 'Accept': 'application/json' };
const REGISTRY_KEY = 'subs_registry';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;

let lastCronInMemory = null;

/* ============ Registre unique (1 lecture KV, 0 appel list) ============ */
async function loadRegistry(env) {
  const existing = await env.RADAR_KV.get(REGISTRY_KEY, 'json');
  if (existing && typeof existing === 'object') {
    return { registry: existing, migrated: false };
  }

  const registry = {};
  const list = await env.RADAR_KV.list({ prefix: 'sub:' });
  if (list.keys.length) {
    const legacySubs = await Promise.all(list.keys.map(k => env.RADAR_KV.get(k.name, 'json')));
    for (const s of legacySubs) {
      if (s && s.topic && s.enabled) {
        registry[s.topic] = {
          ...s,
          expiresAt: Date.now() + SESSION_TTL_MS,
          sent: {}
        };
      }
    }
    await Promise.all(list.keys.map(k => env.RADAR_KV.delete(k.name)));
  }
  await env.RADAR_KV.put(REGISTRY_KEY, JSON.stringify(registry));
  return { registry, migrated: true };
}

/* ============ Générateur PNG pur JS (miniature radar 240x240) ============ */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function encodePNG(w, h, rgba) {
  const raw = new Uint8Array(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0;
    raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (1 + w * 4) + 1);
  }
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  writer.write(raw);
  writer.close();

  const parts = [];
  let total = 0;
  const reader = cs.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.length;
  }
  const zdat = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { zdat.set(p, off); off += p.length; }

  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, w);
  idv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk('IHDR', ihdr);
  const c2 = pngChunk('IDAT', zdat);
  const c3 = pngChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  png.set(sig, 0);
  png.set(c1, sig.length);
  png.set(c2, sig.length + c1.length);
  png.set(c3, sig.length + c1.length + c2.length);
  return png;
}

async function renderRadarPNG({ dx = 1.2, dy = 1.5, tr = 45, r = 15, zr = 3.5 }) {
  const S = 240, cx = 120, cy = 120, R = 110;
  const rgba = new Uint8Array(S * S * 4);

  const blend = (x, y, cr, cg, cb, ca) => {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= S || y >= S || ca <= 0) return;
    const i = (y * S + x) * 4;
    const a = Math.min(1, ca);
    rgba[i]     = Math.round(rgba[i]     * (1 - a) + cr * a);
    rgba[i + 1] = Math.round(rgba[i + 1] * (1 - a) + cg * a);
    rgba[i + 2] = Math.round(rgba[i + 2] * (1 - a) + cb * a);
    rgba[i + 3] = 255;
  };

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4;
      const d = Math.hypot(x - cx, y - cy);
      if (d <= R) {
        const k = 1 - d / R;
        rgba[i]     = Math.round(4 + 10 * k);
        rgba[i + 1] = Math.round(30 + 48 * k);
        rgba[i + 2] = Math.round(13 + 22 * k);
      } else {
        rgba[i] = 2; rgba[i + 1] = 10; rgba[i + 2] = 6;
      }
      rgba[i + 3] = 255;
    }
  }

  const circle = (x0, y0, rad, cr, cg, cb, ca, thick = 1.3) => {
    const minX = Math.max(0, Math.floor(x0 - rad - 2));
    const maxX = Math.min(S - 1, Math.ceil(x0 + rad + 2));
    const minY = Math.max(0, Math.floor(y0 - rad - 2));
    const maxY = Math.min(S - 1, Math.ceil(y0 + rad + 2));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const diff = Math.abs(Math.hypot(x - x0, y - y0) - rad);
        if (diff < thick) blend(x, y, cr, cg, cb, ca * (1 - diff / thick));
      }
    }
  };

  const fillCircle = (x0, y0, rad, cr, cg, cb, ca) => {
    const minX = Math.max(0, Math.floor(x0 - rad - 1));
    const maxX = Math.min(S - 1, Math.ceil(x0 + rad + 1));
    const minY = Math.max(0, Math.floor(y0 - rad - 1));
    const maxY = Math.min(S - 1, Math.ceil(y0 + rad + 1));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const d = Math.hypot(x - x0, y - y0);
        if (d <= rad) blend(x, y, cr, cg, cb, ca * Math.min(1, rad - d + 0.5));
      }
    }
  };

  const line = (x0, y0, x1, y1, cr, cg, cb, ca, thick = 1.2) => {
    const steps = Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2);
    for (let s = 0; s <= steps; s++) {
      const t = steps ? s / steps : 0;
      fillCircle(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, thick, cr, cg, cb, ca);
    }
  };

  for (let k = 1; k <= 4; k++) circle(cx, cy, R * k / 4, 90, 255, 130, k === 4 ? 0.75 : 0.4, 1.3);
  line(cx - R, cy, cx + R, cy, 90, 255, 130, 0.35, 0.8);
  line(cx, cy - R, cx, cy + R, 90, 255, 130, 0.35, 0.8);

  const scale = R / Math.max(1, r);
  const zPx = Math.min(R - 4, Math.max(18, zr * scale));
  fillCircle(cx, cy, zPx, 255, 190, 60, 0.14);
  circle(cx, cy, zPx, 255, 190, 60, 0.85, 1.6);

  fillCircle(cx, cy, 4, 244, 255, 208, 1);

  const px = Math.max(24, Math.min(S - 24, cx + dx * scale));
  const py = Math.max(24, Math.min(S - 24, cy - dy * scale));
  const radTr = (tr || 0) * Math.PI / 180;
  const sin = Math.sin(radTr), cos = Math.cos(radTr);

  line(px - sin * 28, py + cos * 28, px, py, 255, 190, 60, 0.45, 1.2);
  fillCircle(px, py, 16, 255, 190, 60, 0.22);

  const rot = (lx, ly) => [px + lx * cos + ly * sin, py + lx * sin - ly * cos];
  const seg = (ax, ay, bx, by, th) => {
    const [x0, y0] = rot(ax, ay), [x1, y1] = rot(bx, by);
    line(x0, y0, x1, y1, 255, 205, 80, 1, th);
  };
  seg(0, 11, 0, -10, 2.2);
  seg(-11, -2, 0, 4, 2.0);
  seg(11, -2, 0, 4, 2.0);
  seg(-5, -9, 0, -6, 1.5);
  seg(5, -9, 0, -6, 1.5);

  return encodePNG(S, S, rgba);
}

/* ============ Calculs géographiques & API ADS-B ============ */
function kmDist(lat1, lon1, lat2, lon2) {
  const R = 6371, r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function isWithinSchedule(startStr = '09:00', endStr = '00:00', tz = 'Europe/Paris') {
  const parseMin = s => {
    const [h, m] = String(s || '00:00').split(':').map(Number);
    return (isFinite(h) ? h : 0) * 60 + (isFinite(m) ? m : 0);
  };
  const start = parseMin(startStr);
  const end = parseMin(endStr);
  if (start === end) return true;

  let nowMin;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(new Date());
    const h = Number(parts.find(p => p.type === 'hour')?.value || 0) % 24;
    const m = Number(parts.find(p => p.type === 'minute')?.value || 0);
    nowMin = h * 60 + m;
  } catch (e) {
    const d = new Date();
    nowMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  return end > start ? (nowMin >= start && nowMin < end) : (nowMin >= start || nowMin < end);
}

function getAltitudeFeet(p) {
  if (typeof p.alt_baro === 'number') return p.alt_baro;
  if (typeof p.alt_geom === 'number') return p.alt_geom;
  return null;
}

function closestApproachNextMinute(p, subLat, subLon) {
  const altFt = getAltitudeFeet(p);
  if (altFt !== null && altFt <= 100 && (p.gs || 0) < 60) {
    return { minD: Infinity, dx: 0, dy: 0, altFt: 0 };
  }
  const kmx = 111.32 * Math.cos(subLat * Math.PI / 180);
  const kmy = 110.57;

  const dx0 = (p.lon - subLon) * kmx;
  const dy0 = (p.lat - subLat) * kmy;

  const v = (p.gs || 0) * 1.8