'use strict';

/*
 * Pantalla TV — servidor local.
 *
 * Captura la pantalla de Windows con ffmpeg (gdigrab), la convierte en un
 * stream HLS y lo publica en la red local. La tele solo tiene que abrir
 * http://<ip-de-la-pc>:8099/ en su navegador.
 *
 * El mismo puerto acepta HTTP y HTTPS (certificado autofirmado en certs/),
 * porque algunos navegadores de TV fuerzan https al escribir la dirección.
 *
 * Sin dependencias de npm: solo Node.js + ffmpeg.
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const STREAM_DIR = path.join(ROOT, 'stream');
const CERT_DIR = path.join(ROOT, 'certs');
const BASE_PORT = Number(process.env.PORT) || 8099;
const HOST = process.env.HOST || '0.0.0.0';
const OPEN_PANEL = process.env.NO_OPEN !== '1';
const MAX_LOG_LINES = 400;
const PORT_RETRIES = 20;

let activePort = BASE_PORT;

const DEFAULT_CONFIG = {
  fps: 30,
  height: 720,
  bitrateKbps: 5000,
  audioDevice: '',
  drawMouse: true,
  lowLatency: true,
  transport: 'hls',
  autoStopMinutes: 10,
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
};

const state = {
  proc: null,
  stopping: false,
  config: { ...DEFAULT_CONFIG },
  startedAt: 0,
  error: null,
  lastClientHit: 0,
  ffmpeg: null,
  ffmpegVersion: null,
  seq: null,
  seqAt: 0,
  segmentsPerSec: null,
  pendingStart: null,
  mseHeader: null,
  mseClients: new Set(),
  sidecar: { proc: null, pending: null, lastHit: 0 },
};

const logLines = [];
const hlsSeen = new Map();

function log(message) {
  const line = `[${new Date().toLocaleTimeString('es-UY', { hour12: false })}] ${message}`;
  logLines.push(line);
  if (logLines.length > MAX_LOG_LINES) logLines.splice(0, logLines.length - MAX_LOG_LINES);
  console.log(line);
}

/* ------------------------------------------------------------------ */
/* ffmpeg                                                              */
/* ------------------------------------------------------------------ */

function locateFfmpeg() {
  const candidates = [];
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
  candidates.push(path.join(ROOT, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'));
  candidates.push('ffmpeg');

  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-hide_banner', '-version'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (probe.status === 0 && probe.stdout) {
      const first = probe.stdout.split(/\r?\n/)[0] || '';
      return { bin: candidate, version: first.trim() };
    }
  }
  return null;
}

function buildArgs(config) {
  const audio = (config.audioDevice || '').trim();
  // GOP mitad de segundo y segmentos de 0,5 s = menos latencia de HLS.
  const gop = config.lowLatency ? Math.max(1, Math.round(config.fps / 2)) : config.fps;
  const segmentTime = config.lowLatency ? '0.5' : '1';
  const listSize = config.lowLatency ? '4' : '3';
  const args = [
    '-hide_banner', '-loglevel', 'warning', '-nostdin',
    '-f', 'gdigrab', '-framerate', String(config.fps), '-draw_mouse', config.drawMouse ? '1' : '0',
    '-i', 'desktop',
  ];

  if (audio) {
    args.push('-f', 'dshow', '-i', `audio=${audio}`);
  }

  args.push(
    '-vf', `scale=-2:'min(ih,${config.height})',fps=${config.fps},format=yuv420p`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-profile:v', 'main',
    '-g', String(gop),
    '-keyint_min', String(gop),
    '-sc_threshold', '0',
    '-b:v', `${config.bitrateKbps}k`,
    '-maxrate', `${Math.round(config.bitrateKbps * 1.2)}k`,
    '-bufsize', `${config.bitrateKbps * 2}k`,
  );

  if (audio) {
    args.push('-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000');
  }

  args.push(
    '-f', 'hls',
    '-hls_time', segmentTime,
    '-hls_list_size', listSize,
    '-hls_flags', 'delete_segments+independent_segments+omit_endlist+temp_file',
    '-hls_segment_filename', path.join(STREAM_DIR, 'seg_%05d.ts'),
    path.join(STREAM_DIR, 'index.m3u8'),
  );

  return args;
}

/*
 * Modo MSE: fragmentos fMP4 por HTTP en vez de HLS. Cada fragmento se genera
 * en un keyframe (0,25 s), así que el reproductor puede mostrar antes y con
 * menos buffering. Acepta audio si hay un dispositivo de loopback elegido.
 */
function buildMseArgs(config) {
  const fps = config.fps;
  const gop = Math.max(1, Math.round(fps / 4));
  const audio = (config.audioDevice || '').trim();
  const args = [
    '-hide_banner', '-loglevel', 'warning', '-nostdin',
    '-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', config.drawMouse ? '1' : '0',
    '-i', 'desktop',
  ];

  if (audio) args.push('-f', 'dshow', '-i', `audio=${audio}`);

  args.push(
    '-vf', `scale=-2:'min(ih,${config.height})',fps=${fps},format=yuv420p`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-profile:v', 'main',
    '-g', String(gop),
    '-keyint_min', String(gop),
    '-sc_threshold', '0',
    '-b:v', `${config.bitrateKbps}k`,
    '-maxrate', `${Math.round(config.bitrateKbps * 1.2)}k`,
    '-bufsize', `${config.bitrateKbps * 2}k`,
  );

  if (audio) {
    args.push('-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000');
  }

  args.push(
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof+omit_tfhd_offset',
    '-flush_packets', '1',
    '-f', 'mp4', 'pipe:1',
  );

  return args;
}

function cleanStreamDir() {
  return new Promise((resolve) => {
    fs.readdir(STREAM_DIR, (err, files) => {
      if (err) return resolve();
      let pending = files.length;
      if (!pending) return resolve();
      for (const file of files) {
        fs.unlink(path.join(STREAM_DIR, file), () => {
          if (--pending === 0) resolve();
        });
      }
    });
  });
}

function streamFiles() {
  return fs.existsSync(STREAM_DIR) ? fs.readdirSync(STREAM_DIR) : [];
}

function playlistReady() {
  const playlist = path.join(STREAM_DIR, 'index.m3u8');
  if (!fs.existsSync(playlist)) return false;
  try {
    const text = fs.readFileSync(playlist, 'utf8');
    return /\.ts\b/.test(text) && text.includes('#EXTINF');
  } catch {
    return false;
  }
}

function waitForPlaylist(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (playlistReady()) return resolve(true);
      if (!state.proc) return resolve(false);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 150);
    };
    tick();
  });
}

function attachProcessHandlers(proc) {
  let buffer = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    buffer += chunk;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop();
    for (const line of parts) {
      const clean = line.trim();
      if (!clean) continue;
      state.ffmpegError = clean;
      log('ffmpeg: ' + clean);
    }
  });

  proc.on('exit', (code) => {
    const wasCurrent = state.proc === proc;
    if (wasCurrent) {
      state.proc = null;
      state.startedAt = 0;
    }
    if (!state.stopping && code !== 0 && wasCurrent) {
      state.error = state.ffmpegError || `ffmpeg terminó con código ${code}`;
      log('ffmpeg terminó inesperadamente: ' + state.error);
    } else {
      log(`ffmpeg terminó (código ${code})`);
    }
  });
}

function findFirstMoofOffset(buffer) {
  let offset = 0;
  while (buffer.length - offset >= 8) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (type === 'moof') return offset;
    if (size < 8 || offset + size > buffer.length) return -1;
    offset += size;
  }
  return -1;
}

function broadcastMse(chunk) {
  for (const client of state.mseClients) {
    if (client.writableEnded || client.destroyed) {
      state.mseClients.delete(client);
      continue;
    }
    try {
      client.write(chunk);
    } catch {
      state.mseClients.delete(client);
    }
  }
}

/*
 * En modo MSE, los equipos sin MediaSource (iPhone, algunos TV) piden HLS.
 * Se enciende un segundo ffmpeg que escribe los segmentos, sin tocar el stream
 * MSE que ya usa el TV.
 */
function startHlsSidecar() {
  if (state.config.transport !== 'mse' || !state.ffmpeg) return Promise.resolve(false);
  if (state.sidecar.proc) return Promise.resolve(true);
  if (state.sidecar.pending) return state.sidecar.pending;

  state.sidecar.pending = (async () => {
    const proc = spawn(state.ffmpeg, buildArgs(state.config), {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    state.sidecar.proc = proc;
    state.sidecar.lastHit = Date.now();
    attachProcessHandlers(proc);
    proc.on('exit', () => {
      if (state.sidecar.proc === proc) state.sidecar.proc = null;
    });

    const ready = await waitForPlaylist(15000);
    if (!ready) {
      try { proc.kill(); } catch { /* ya terminó */ }
      state.sidecar.proc = null;
      return false;
    }
    log('HLS auxiliar activo para equipos sin MSE');
    return true;
  })();

  return state.sidecar.pending.finally(() => { state.sidecar.pending = null; });
}

function stopHlsSidecar() {
  const proc = state.sidecar.proc;
  state.sidecar.proc = null;
  state.sidecar.pending = null;
  if (!proc) return;
  try { proc.kill(); } catch { /* ya terminó */ }
  log('HLS auxiliar detenido');
}

function waitForMseHeader(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (state.mseHeader && state.mseHeader.length > 0) return resolve(true);
      if (!state.proc) return resolve(false);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function startStream(config) {
  if (state.pendingStart) return state.pendingStart;

  state.pendingStart = (async () => {
    await stopStream({ silent: true });
    await cleanStreamDir();

    if (!state.ffmpeg) {
      throw new Error('No se encontró ffmpeg. Instalalo o definí la variable FFMPEG_PATH.');
    }

    state.config = config;
    state.error = null;

    if (config.transport === 'mse') return startMsePipeline(config);
    return startHlsPipeline(config);
  })();

  try {
    return await state.pendingStart;
  } finally {
    state.pendingStart = null;
  }
}

async function startHlsPipeline(config) {
  const args = buildArgs(config);
  log('Iniciando captura HLS: ffmpeg ' + args.join(' '));

  const proc = spawn(state.ffmpeg, args, {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  state.proc = proc;
  state.startedAt = Date.now();
  state.ffmpegError = null;
  attachProcessHandlers(proc);

  const ready = await waitForPlaylist(15000);
  if (!ready) {
    const detail = state.ffmpegError ? ` (${state.ffmpegError})` : '';
    await stopStream({ silent: true });
    throw new Error('ffmpeg no generó el stream a tiempo' + detail);
  }

  state.lastClientHit = Date.now();
  log(`Transmisión HLS activa: ${config.height}p${config.fps} @ ${config.bitrateKbps} kbps`);
  return true;
}

async function startMsePipeline(config) {
  const args = buildMseArgs(config);
  log('Iniciando captura MSE: ffmpeg ' + args.join(' '));

  const proc = spawn(state.ffmpeg, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  state.proc = proc;
  state.startedAt = Date.now();
  state.ffmpegError = null;
  state.mseHeader = null;
  state.mseClients.clear();
  attachProcessHandlers(proc);

  let acc = Buffer.alloc(0);
  proc.stdout.on('data', (chunk) => {
    if (state.mseHeader) return broadcastMse(chunk);
    acc = Buffer.concat([acc, chunk]);
    const cut = findFirstMoofOffset(acc);
    if (cut < 0) return;
    state.mseHeader = Buffer.from(acc.subarray(0, cut));
    const rest = Buffer.from(acc.subarray(cut));
    acc = Buffer.alloc(0);
    broadcastMse(rest);
  });

  const ready = await waitForMseHeader(15000);
  if (!ready) {
    const detail = state.ffmpegError ? ` (${state.ffmpegError})` : '';
    await stopStream({ silent: true });
    throw new Error('ffmpeg no generó el stream MSE a tiempo' + detail);
  }

  state.lastClientHit = Date.now();
  log(`Transmisión MSE activa: ${config.height}p${config.fps} @ ${config.bitrateKbps} kbps`);
  return true;
}

function stopStream({ silent = false } = {}) {
  return new Promise((resolve) => {
    const proc = state.proc;
    state.stopping = true;
    state.lastClientHit = 0;
    state.startedAt = 0;
    state.seq = null;
    state.seqAt = 0;
    state.segmentsPerSec = null;
    state.mseHeader = null;

    stopHlsSidecar();

    for (const client of state.mseClients) {
      try { client.end(); } catch { /* ya cerrado */ }
    }
    state.mseClients.clear();

    const finish = () => {
      state.proc = null;
      state.stopping = false;
      if (!silent) log('Transmisión detenida');
      cleanStreamDir().then(resolve, resolve);
    };

    if (!proc) return finish();

    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ya terminó */ }
    }, 3000);

    proc.once('exit', () => {
      clearTimeout(timer);
      finish();
    });

    try {
      proc.kill();
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

/* ------------------------------------------------------------------ */
/* Estado y utilidades                                                 */
/* ------------------------------------------------------------------ */

function localUrls() {
  const urls = [];
  const interfaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      const item = {
        iface: name,
        ip: addr.address,
        url: `http://${addr.address}:${activePort}/`,
      };
      if (secureServer) item.secureUrl = `https://${addr.address}:${activePort}/`;
      urls.push(item);
    }
  }
  urls.sort((a, b) => {
    const score = (item) => {
      const wifi = /wi-?fi|wlan|wireless|inal[aá]mbric/i.test(item.iface) ? 0 : 2;
      const privateNet = /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(item.ip) ? 0 : 1;
      return wifi + privateNet;
    };
    return score(a) - score(b);
  });
  return urls;
}

function refreshRate() {
  if (state.config.transport === 'mse') return;
  const playlist = path.join(STREAM_DIR, 'index.m3u8');
  if (!state.proc || !fs.existsSync(playlist)) return;
  try {
    const text = fs.readFileSync(playlist, 'utf8');
    const match = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text);
    if (!match) return;
    const seq = Number(match[1]);
    const now = Date.now();
    if (state.seq !== null && state.seqAt) {
      const seconds = (now - state.seqAt) / 1000;
      const delta = seq - state.seq;
      if (seconds > 0 && delta >= 0) {
        state.segmentsPerSec = delta / seconds;
      }
    }
    state.seq = seq;
    state.seqAt = now;
  } catch {
    /* playlist en reescritura, reintentar */
  }
}

function currentStatus() {
  const config = state.config;
  return {
    ok: true,
    running: Boolean(state.proc),
    starting: Boolean(state.pendingStart),
    startedAt: state.startedAt || null,
    uptimeSec: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
    config,
    transport: config.transport,
    mseClients: state.mseClients.size,
    hlsSidecar: Boolean(state.sidecar.proc),
    error: state.error,
    ffmpeg: { path: state.ffmpeg, version: state.ffmpegVersion },
    urls: localUrls(),
    port: activePort,
    secure: Boolean(secureServer),
    rate: state.segmentsPerSec === null
      ? null
      : Math.round(state.segmentsPerSec * (state.config.lowLatency ? 0.5 : 1) * 100) / 100,
    viewerConnectedSecAgo: state.lastClientHit ? Math.round((Date.now() - state.lastClientHit) / 1000) : null,
  };
}

function sanitizeConfig(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const clamp = (value, min, max, fallback) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
  };
  const audioDevice = typeof raw.audioDevice === 'string' ? raw.audioDevice.slice(0, 200) : '';
  const transport = raw.transport === 'mse' ? 'mse' : 'hls';
  return {
    fps: clamp(raw.fps, 10, 60, DEFAULT_CONFIG.fps),
    height: clamp(raw.height, 360, 2160, DEFAULT_CONFIG.height),
    bitrateKbps: clamp(raw.bitrateKbps, 800, 25000, DEFAULT_CONFIG.bitrateKbps),
    audioDevice,
    drawMouse: raw.drawMouse !== false,
    lowLatency: raw.lowLatency !== false,
    transport,
    autoStopMinutes: clamp(raw.autoStopMinutes, 0, 720, DEFAULT_CONFIG.autoStopMinutes),
  };
}

/*
 * ffmpeg escribe los nombres de dispositivos con la página de códigos de la
 * consola (cp1252 en Windows en español), no siempre UTF-8. Si el UTF-8 estricto
 * falla se decodifica como windows-1252 para no romper los acentos.
 */
function decodeConsoleText(buffer) {
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('windows-1252').decode(buffer);
  } catch {
    return utf8;
  }
}

function listAudioDevices() {
  return new Promise((resolve) => {
    if (!state.ffmpeg) return resolve([]);
    const proc = spawn(state.ffmpeg, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const chunks = [];
    proc.stderr.on('data', (chunk) => chunks.push(chunk));
    proc.on('close', () => {
      const output = decodeConsoleText(Buffer.concat(chunks));
      const devices = [];
      const regex = /"([^"]+)"\s+\(audio\)/g;
      let match;
      while ((match = regex.exec(output)) !== null) devices.push(match[1]);
      resolve([...new Set(devices)]);
    });
    proc.on('error', () => resolve([]));
  });
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function servePlaylist(res) {
  const playlist = path.join(STREAM_DIR, 'index.m3u8');
  fs.readFile(playlist, 'utf8', (err, text) => {
    if (err) return sendText(res, 404, 'No encontrado');
    // ffmpeg redondea 0,5 s a "#EXT-X-TARGETDURATION:0", inválido para varios
    // reproductores de TV. Se publica 1, que es el mínimo válido del protocolo.
    const body = text.replace(/#EXT-X-TARGETDURATION:0\r?\n/, '#EXT-X-TARGETDURATION:1\n');
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(body);
  });
}

function serveFile(res, filePath) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) return sendText(res, 404, 'No encontrado');
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Access-Control-Allow-Origin': '*',
    };
    res.writeHead(200, headers);
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        reject(new Error('Cuerpo demasiado grande'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function safeJoin(baseDir, relative) {
  const resolved = path.resolve(baseDir, '.' + path.sep + relative);
  if (!resolved.startsWith(path.resolve(baseDir) + path.sep)) return null;
  return resolved;
}

const server = http.createServer(handleRequest);
let secureServer = null;
let secureContext = null;

function createSecureServer() {
  const pfxPath = process.env.TLS_PFX || path.join(CERT_DIR, 'pantalla-tv.pfx');
  if (!fs.existsSync(pfxPath)) return null;
  try {
    const options = { pfx: fs.readFileSync(pfxPath) };
    const passphrasePath = path.join(CERT_DIR, 'passphrase.txt');
    if (fs.existsSync(passphrasePath)) {
      options.passphrase = fs.readFileSync(passphrasePath, 'utf8').trim();
    }
    secureContext = tls.createSecureContext(options);
    const instance = https.createServer(options, handleRequest);
    instance.on('tlsClientError', (error) => log('TLS rechazado: ' + error.message));
    return instance;
  } catch (error) {
    log('No se pudo cargar el certificado HTTPS: ' + error.message);
    return null;
  }
}

/*
 * Un solo puerto, dos protocolos: miramos el primer byte de la conexión.
 * 0x16 0x03 es el inicio de un ClientHello TLS; el resto va a HTTP plano.
 * Así funciona tanto http://IP:8099/ como https://IP:8099/.
 */
const front = net.createServer({ pauseOnConnect: true }, (socket) => {
  socket.on('error', () => {});
  socket.once('data', (buffer) => {
    socket.pause();
    socket.unshift(buffer);
    if (buffer[0] === 0x16) {
      if (!secureContext) {
        socket.destroy();
        return;
      }
      const tlsSocket = new tls.TLSSocket(socket, { isServer: true, secureContext });
      tlsSocket.on('error', (error) => log('TLS: ' + error.message));
      tlsSocket.on('secure', () => secureServer.emit('secureConnection', tlsSocket));
    } else {
      server.emit('connection', socket);
      socket.resume();
    }
  });
  socket.resume();
});

server.on('clientError', (error, socket) => {
  log('HTTP inválido: ' + error.code);
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* noop */ }
});

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (pathname === '/') return serveFile(res, path.join(PUBLIC_DIR, 'viewer.html'));
      if (pathname === '/panel' || pathname === '/panel/') return serveFile(res, path.join(PUBLIC_DIR, 'panel.html'));
      if (pathname === '/diagnostico' || pathname === '/diagnostico/') return serveFile(res, path.join(PUBLIC_DIR, 'diag.html'));

      if (pathname.startsWith('/hls/')) {
        const name = pathname.slice('/hls/'.length);
        const target = safeJoin(STREAM_DIR, name);
        if (!target || !/\.(m3u8|ts)$/i.test(target)) return sendText(res, 404, 'No encontrado');
        state.lastClientHit = Date.now();
        if (state.config.transport === 'mse') {
          state.sidecar.lastHit = Date.now();
          if (!state.sidecar.proc) startHlsSidecar().catch(() => {});
        }
        if (name === 'index.m3u8') {
          const ip = req.socket.remoteAddress || '';
          const now = Date.now();
          if (!hlsSeen.has(ip) || now - hlsSeen.get(ip) > 60000) {
            hlsSeen.set(ip, now);
            log('HLS desde ' + ip + ': ' + String(req.headers['user-agent'] || 'sin UA').slice(0, 160));
          }
          return servePlaylist(res);
        }
        return serveFile(res, target);
      }

      if (pathname === '/live/stream.mp4') {
        if (!state.proc || state.config.transport !== 'mse' || !state.mseHeader) {
          return sendText(res, 503, 'Sin transmisión');
        }
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Connection': 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        if (res.socket) res.socket.setNoDelay(true);
        res.write(state.mseHeader);
        state.mseClients.add(res);
        state.lastClientHit = Date.now();
        log('Cliente MSE conectado (' + state.mseClients.size + '): ' + String(req.headers['user-agent'] || 'sin UA').slice(0, 160));
        res.on('error', () => state.mseClients.delete(res));
        req.on('close', () => {
          state.mseClients.delete(res);
          log('Cliente MSE desconectado (' + state.mseClients.size + ')');
        });
        return;
      }

      if (pathname.startsWith('/vendor/')) {
        const target = safeJoin(PUBLIC_DIR, pathname.slice('/vendor/'.length));
        if (!target) return sendText(res, 404, 'No encontrado');
        return serveFile(res, target);
      }

      if (pathname === '/api/status') return sendJson(res, 200, currentStatus());

      if (pathname === '/api/devices') {
        const devices = await listAudioDevices();
        return sendJson(res, 200, { devices });
      }

      if (pathname === '/api/log') {
        return sendJson(res, 200, { lines: logLines.slice(-120) });
      }

      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }

      return sendText(res, 404, 'No encontrado');
    }

    if (req.method === 'POST') {
      if (pathname === '/api/hls') {
        const ok = await startHlsSidecar();
        return sendJson(res, ok ? 200 : 503, { ok, ready: playlistReady() });
      }

      if (pathname === '/api/start') {
        const body = await readJsonBody(req);
        const config = sanitizeConfig(body);
        try {
          await startStream(config);
          return sendJson(res, 200, currentStatus());
        } catch (error) {
          state.error = error.message;
          return sendJson(res, 500, { ok: false, error: error.message, log: logLines.slice(-40) });
        }
      }

      if (pathname === '/api/stop') {
        await stopStream();
        return sendJson(res, 200, currentStatus());
      }

      if (pathname === '/api/config') {
        const body = await readJsonBody(req);
        state.config = sanitizeConfig({ ...state.config, ...body });
        return sendJson(res, 200, currentStatus());
      }

      return sendText(res, 404, 'No encontrado');
    }

    return sendText(res, 405, 'Método no permitido');
  } catch (error) {
    log('Error HTTP: ' + error.message);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: error.message });
    else res.destroy();
  }
}

/* ------------------------------------------------------------------ */
/* Tareas periódicas                                                   */
/* ------------------------------------------------------------------ */

function janitor() {
  if (!state.proc) return;
  const playlist = path.join(STREAM_DIR, 'index.m3u8');
  let referenced = '';
  try {
    referenced = fs.readFileSync(playlist, 'utf8');
  } catch {
    return;
  }
  const now = Date.now();
  fs.readdir(STREAM_DIR, (err, files) => {
    if (err) return;
    for (const file of files) {
      if (!file.endsWith('.ts') || referenced.includes(file)) continue;
      const full = path.join(STREAM_DIR, file);
      fs.stat(full, (statErr, stat) => {
        if (statErr) return;
        if (now - stat.mtimeMs > 30000) fs.unlink(full, () => {});
      });
    }
  });
}

function idleWatchdog() {
  if (state.sidecar.proc && state.sidecar.lastHit && Date.now() - state.sidecar.lastHit > 60000) {
    stopHlsSidecar();
  }
  if (!state.proc) return;
  if (state.mseClients.size > 0) return;
  const minutes = state.config.autoStopMinutes;
  if (!minutes) return;
  const last = state.lastClientHit || state.startedAt;
  if (last && Date.now() - last > minutes * 60 * 1000) {
    log(`Sin espectadores hace ${minutes} min: deteniendo captura`);
    stopStream().catch(() => {});
  }
}

setInterval(refreshRate, 4000).unref();
setInterval(janitor, 30000).unref();
setInterval(idleWatchdog, 30000).unref();

/* ------------------------------------------------------------------ */
/* Arranque                                                            */
/* ------------------------------------------------------------------ */

function banner() {
  const urls = localUrls();
  const lines = [
    '',
    'Pantalla TV — servidor local',
    `Panel:      http://localhost:${activePort}/panel`,
    `Pantalla TV: ${urls[0] ? urls[0].url : `http://localhost:${activePort}/`}`,
    secureServer ? `HTTPS:      https://localhost:${activePort}/ (certificado autofirmado)` : 'HTTPS:      desactivado (falta certs/pantalla-tv.pfx)',
    `ffmpeg:     ${state.ffmpegVersion || 'NO ENCONTRADO'}`,
    '',
  ];
  console.log(lines.join('\n'));
  for (const item of urls) console.log(`  ${item.iface}: ${item.url}`);
  console.log('');

  if (!state.ffmpeg) {
    console.error('ffmpeg no está disponible: la captura no va a funcionar.');
  }
}

function openPanel() {
  if (!OPEN_PANEL || process.platform !== 'win32') return;
  try {
    spawn('cmd', ['/c', 'start', '', `http://localhost:${activePort}/panel`], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    }).unref();
  } catch {
    /* el panel se abre a mano */
  }
}

function listenWithFallback(port, remaining) {
  const onError = (error) => {
    front.removeListener('listening', onListening);
    if (error.code === 'EADDRINUSE' && remaining > 0) {
      console.error(`Puerto ${port} ocupado, probando ${port + 1}…`);
      listenWithFallback(port + 1, remaining - 1);
      return;
    }
    if (error.code === 'EADDRINUSE') {
      console.error(`No hay puerto libre entre ${BASE_PORT} y ${BASE_PORT + PORT_RETRIES}.`);
    } else {
      console.error('Error del servidor: ' + error.message);
    }
    process.exit(1);
  };
  const onListening = () => {
    front.removeListener('error', onError);
    activePort = front.address().port;
    banner();
    openPanel();
  };
  front.once('error', onError);
  front.once('listening', onListening);
  front.listen(port, HOST);
}

function main() {
  fs.mkdirSync(STREAM_DIR, { recursive: true });
  secureServer = createSecureServer();
  const found = locateFfmpeg();
  if (found) {
    state.ffmpeg = found.bin;
    state.ffmpegVersion = found.version;
  }

  cleanStreamDir().finally(() => listenWithFallback(BASE_PORT, PORT_RETRIES));
}

function shutdown() {
  log('Cerrando servidor…');
  stopStream({ silent: true }).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main();
