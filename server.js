// CATC 로컬 서버 v0.2 — 정적 파일 + Firebase 대체(실시간 DB·인증), 외부 패키지 없음
// 실행: node server.js   (start.bat)
'use strict';

// [S10] 실제 운영 중인 과정 수 — roomStatus=active 이고 교육기간이 안 끝난 방만
function activeRooms(){
  try{
    const c=(db&&db.courses)||{}; const t=new Date(Date.now()+9*3600e3).toISOString().slice(0,10); let n=0;
    for(const k in c){ const r=c[k]||{}; if(((r.status||{}).roomStatus)!=='active') continue;
      const p=String(((r.settings||{}).period)||''); const m=p.match(/(\d{4})[.\-\/](\d{1,2})[.\-\/](\d{1,2})\s*$/);
      if(m){ const e=m[1]+'-'+m[2].padStart(2,'0')+'-'+m[3].padStart(2,'0'); if(e<t) continue; }
      n++; }
    return n;
  }catch(e){ return 0; }
}
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const VERSION = '0.9';
const PORT = Number(process.env.PORT || 80);
const ROOT = path.join(__dirname, 'public');
const LOCAL = path.join(__dirname, 'local');          // 서버가 덧붙이는 스크립트(fb-local.js, http-shim.js)
const DATA = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA, 'db.json');
const AUTH_FILE = path.join(DATA, 'auth.json');
const BACKUP_DIR = path.join(DATA, 'backup');
const BACKUP_KEEP = 72;                                  // 1시간마다, 최근 72개(3일) 보관

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.zip': 'application/zip', '.txt': 'text/plain; charset=utf-8'
};

function log() { const t = new Date().toLocaleString('ko-KR'); console.log('[' + t + ']', ...arguments); }
function myIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}

/* ===================== 데이터 ===================== */
// 저장 형식: Firebase와 같게 — null·빈 객체 없음, 배열은 숫자 키 객체로
function norm(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) { const o = {}; v.forEach((x, i) => { const n = norm(x); if (n !== null) o[i] = n; }); return Object.keys(o).length ? o : null; }
  if (typeof v === 'object') {
    const o = {}; let any = false;
    for (const k of Object.keys(v)) { const n = norm(v[k]); if (n !== null) { o[k] = n; any = true; } }
    return any ? o : null;
  }
  return null;
}
function split(p) { return String(p || '').split('/').filter(Boolean); }
function join(a) { return a.join('/'); }
function getAt(root, p) {
  let cur = root;
  for (const k of split(p)) { if (cur === null || typeof cur !== 'object' || !(k in cur)) return null; cur = cur[k]; }
  return cur === undefined ? null : cur;
}
let db = null;
function setAt(p, v) {
  const ks = split(p);
  if (!ks.length) { db = v === null ? {} : v; return; }
  if (v === null) {                                      // 지우기: 빈 부모도 정리
    const chain = []; let cur = db;
    for (let i = 0; i < ks.length - 1; i++) { if (!cur || typeof cur !== 'object' || !(ks[i] in cur)) return; chain.push([cur, ks[i]]); cur = cur[ks[i]]; }
    if (!cur || typeof cur !== 'object') return;
    delete cur[ks[ks.length - 1]];
    for (let i = chain.length - 1; i >= 0; i--) { const [o, k] = chain[i]; if (o[k] && typeof o[k] === 'object' && !Object.keys(o[k]).length) delete o[k]; else break; }
    return;
  }
  if (db === null || typeof db !== 'object') db = {};
  let cur = db;
  for (let i = 0; i < ks.length - 1; i++) {
    if (cur[ks[i]] === null || typeof cur[ks[i]] !== 'object') cur[ks[i]] = {};
    cur = cur[ks[i]];
  }
  cur[ks[ks.length - 1]] = v;
}
// ServerValue: {".sv":"timestamp"} / {".sv":{"increment":n}}
function resolveSV(v, p) {
  if (v === null || typeof v !== 'object') return v;
  if ('.sv' in v) {
    const sv = v['.sv'];
    if (sv === 'timestamp') return Date.now();
    if (sv && typeof sv === 'object' && 'increment' in sv) { const c = getAt(db, p); return (typeof c === 'number' ? c : 0) + Number(sv.increment || 0); }
    return null;
  }
  const o = Array.isArray(v) ? [] : {};
  for (const k of Object.keys(v)) o[k] = resolveSV(v[k], p + '/' + k);
  return o;
}
function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
}

function loadDB() {
  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
  if (fs.existsSync(DB_FILE)) { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) || {}; log('DB 불러옴:', DB_FILE); return; }
  const ex = fs.readdirSync(DATA).filter(f => /^firebase_export.*\.json$/i.test(f)).sort((a, b) => fs.statSync(path.join(DATA, a)).mtimeMs - fs.statSync(path.join(DATA, b)).mtimeMs).pop();
  if (ex) { db = norm(JSON.parse(fs.readFileSync(path.join(DATA, ex), 'utf8'))) || {}; log('Firebase 내보내기에서 처음 가져옴:', ex); saveNow(); return; }
  db = {}; log('빈 DB로 시작');
}
let saveTimer = null, dirty = false;
function saveNow() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
  dirty = false;
  try { sys.lastSave = Date.now(); sys.dbBytes = fs.statSync(DB_FILE).size; } catch (e) {}
}
function scheduleSave() { dirty = true; if (saveTimer) return; saveTimer = setTimeout(() => { saveTimer = null; try { saveNow(); } catch (e) { log('저장 실패', e.message); } }, 1000); }
/* [0.9] 내부 백업은 원본(C, SSD)과 다른 디스크에 — D~Z 드라이브의 'CATC_내부백업' 폴더가 있으면 거기(2주치), 없으면 data\backup(72개) */
function intBackupDir() {
  for (const L of 'DEFGHIJKLMNOPQRSTUVWXYZ') { const d = L + ':\\CATC_내부백업'; try { if (fs.statSync(d).isDirectory()) return d; } catch (e) {} }
  return '';
}
function backup() {
  try {
    const other = intBackupDir();
    const BACKUP_DIR = other || path.join(DATA, 'backup'), BACKUP_KEEP = other ? 24 * 14 : 72;
    sys.backupDir = BACKUP_DIR;
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const d = new Date(), z = n => String(n).padStart(2, '0');
    const name = 'db-' + d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + '.json';
    fs.writeFileSync(path.join(BACKUP_DIR, name), JSON.stringify(db));
    const all = fs.readdirSync(BACKUP_DIR).filter(f => /^db-.*\.json$/.test(f)).sort();
    while (all.length > BACKUP_KEEP) fs.unlinkSync(path.join(BACKUP_DIR, all.shift()));
    sys.lastBackup = Date.now();
  } catch (e) { log('백업 실패', e.message); }
}
/* [0.6→0.8] 외장하드 백업 — D~Z 드라이브에서 '항공기술훈련원 교육 플랫폼' 폴더(없으면 예전 'CATC_서버백업')를 찾아
     ├ 데이터 백업\db_날짜.json   하루 1개(그날 마지막 상태로 매시간 덮어씀), 365일 보관
     └ 교재\<연도>년\<과정명>\<파일명>  내부 서버에만 있는 교재(강사들이 올린 것). 과정에 연결되면 그 과정(기간 시작 연도) 폴더로,
                                    연결 전이면 올린 과정·연도로. 교재가 있을 때만 폴더를 만든다. 지워도 백업은 남김
   하드가 빠져 있으면 조용히 건너뜀 */
const EXT_DIRNAMES = ['항공기술훈련원 교육 플랫폼', 'CATC_서버백업'];
let extMissLogged = false;
function safeName(s, def) { s = String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, ''); return (s || def).slice(0, 120); }
async function extBackup() {
  /* 외장하드가 절전(잠든 상태)이면 깨어나는 데 몇 초 걸린다 → 비동기로 처리해서 그동안 서버(질문·퀴즈)가 멈추지 않게 */
  const fsp = fs.promises;
  try {
    let dir = process.env.CATC_EXT_DIR || null, isNew = !!dir;
    if (!dir) outer: for (const nmDir of EXT_DIRNAMES) for (const L of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
      const d = L + ':\\' + nmDir; try { if ((await fsp.stat(d)).isDirectory()) { dir = d; isNew = nmDir === EXT_DIRNAMES[0]; break outer; } } catch (e) {}
    }
    sys.extDir = dir || '';
    if (!dir) { sys.extErr = '외장하드 없음'; if (!extMissLogged) { log('외장하드 백업 폴더(' + EXT_DIRNAMES[0] + ') 없음 — 건너뜀'); extMissLogged = true; } return; }
    extMissLogged = false;
    const dbDir = isNew ? path.join(dir, '데이터 백업') : dir;
    await fsp.mkdir(dbDir, { recursive: true });
    const d = new Date(), z = n => String(n).padStart(2, '0');
    const name = 'db_' + d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '.json';
    const tmp = path.join(dbDir, name + '.tmp');
    await fsp.writeFile(tmp, JSON.stringify(db));
    await fsp.rename(tmp, path.join(dbDir, name));
    const all = (await fsp.readdir(dbDir)).filter(f => /^db_\d{8}\.json$/.test(f)).sort();
    while (all.length > 365) await fsp.unlink(path.join(dbDir, all.shift()));
    sys.lastExt = Date.now(); sys.extErr = '';
    try {
      const md = matDir();
      if (md) {
        const src = path.join(md, 'local'), dstRoot = path.join(dir, '교재');
        // 키(local/…) → 자료실 기록(올린 교수·원래 파일명·올린 과정)
        const recs = {}, idOf = {}; const mats = (db.system && db.system.materials) || {};
        for (const id of Object.keys(mats)) { const m = mats[id]; if (m && typeof m.key === 'string' && m.key.indexOf('local/') === 0) { recs[m.key.slice(6)] = m; idOf[m.key.slice(6)] = id; } }
        // 교재 id → 연결된 과정들(연도·과정명). 연도 = 과정 기간의 시작 연도
        const links = {}; const cs = db.courses || {};
        for (const room of Object.keys(cs)) {
          const c = cs[room]; if (!c || typeof c !== 'object' || !c.materials) continue;
          const st = c.settings || {}, cn = String(st.courseName || '').trim(); if (!cn) continue;
          const ym = /(\d{4})/.exec(String(st.period || '')); const yr = ym ? ym[1] : '';
          for (const id of Object.keys(c.materials)) (links[id] = links[id] || []).push({ yr, cn });
        }
        const names = (await fsp.readdir(src).catch(() => [])).filter(n => !/\.part$/.test(n));
        let n = 0;
        for (const nm of names) {
          const a = await fsp.stat(path.join(src, nm)).catch(() => null); if (!a || !a.isFile()) continue;
          const m = recs[nm] || {};
          const upYr = String(new Date(m.uploadedAt || a.mtimeMs).getFullYear());
          let places = (links[idOf[nm]] || []).map(x => ({ yr: x.yr || upYr, cn: x.cn }));
          if (!places.length) places = [{ yr: upYr, cn: String(m.course || '').trim() || '과정 미지정' }];
          const seen = new Set();
          const fname = safeName(m.fileName || nm.replace(/^\d{8}_\d{6}_[0-9a-f]{4}_/, ''), nm);
          for (const pl of places) {
            const dst = path.join(dstRoot, pl.yr + '년', safeName(pl.cn, '과정 미지정'));
            if (seen.has(dst)) continue; seen.add(dst);
            let target = path.join(dst, fname);
            const b = await fsp.stat(target).catch(() => null);
            if (b && b.size === a.size) continue;
            if (b) { target = path.join(dst, nm.slice(0, 15) + '_' + fname); const c = await fsp.stat(target).catch(() => null); if (c && c.size === a.size) continue; }
            await fsp.mkdir(dst, { recursive: true });                 // 교재가 있을 때만 과정 폴더를 만든다
            await fsp.copyFile(path.join(src, nm), target + '.tmp');
            await fsp.rename(target + '.tmp', target); n++;
          }
        }
        if (n) log('외장하드 교재 백업: ' + n + '개');
        // [0.9] 추가로 외장하드에 같이 둘 폴더 — data\ext_mirror.json ["F:\\장두석 교수 자료", …] → 외장하드\폴더이름\… (새로 생기거나 바뀐 것만)
        let extra = []; try { extra = JSON.parse(fs.readFileSync(path.join(DATA, 'ext_mirror.json'), 'utf8')); } catch (e) {}
        let m2 = 0;
        const walk = async (src, dst) => {
          const ents = await fsp.readdir(src, { withFileTypes: true }).catch(() => []);
          for (const e of ents) {
            if (/\.part$|\.tmp$/.test(e.name)) continue;
            const a = path.join(src, e.name), b = path.join(dst, e.name);
            if (e.isDirectory()) { await walk(a, b); continue; }
            const sa = await fsp.stat(a).catch(() => null), sb = await fsp.stat(b).catch(() => null);
            if (!sa || (sb && sb.size === sa.size && sb.mtimeMs >= sa.mtimeMs - 2000)) continue;
            await fsp.mkdir(dst, { recursive: true }); await fsp.copyFile(a, b + '.tmp'); await fsp.rename(b + '.tmp', b); m2++;
          }
        };
        for (const src of extra) { try { if ((await fsp.stat(src)).isDirectory()) await walk(src, path.join(dir, path.basename(src))); } catch (e) {} }
        if (m2) log('외장하드 추가 폴더 백업: ' + m2 + '개');
        sys.lastExtMat = Date.now();
      }
    } catch (e) { log('외장하드 교재 백업 실패:', e.message); }
  } catch (e) { sys.extErr = e.message; log('외장하드 백업 실패(다음 시간에 다시):', e.message); }
}

/* ===================== 인증 ===================== */
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function loadAuth() { try { return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')); } catch (e) { return {}; } }

/* ===================== 접근 규칙(Firebase 규칙과 같은 방식) =====================
   data\rules.json = Firebase 보안 규칙 JSON 그대로. 없으면 제한 없음(경고).
   지원: .read/.write 값 true·false·"auth != null", $변수 경로. (.validate·.indexOn 은 무시)
   강사 로그인(/_auth) 하면 세션 토큰을 받고, 실시간 연결에 'auth'로 알려 auth != null 이 됨 */
const RULES_FILE = path.join(DATA, 'rules.json');
const SESS_FILE = path.join(DATA, 'sessions.json');
let rules = null;
function loadRules() {
  try { const j = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')); rules = j.rules || j; log('접근 규칙 적용:', RULES_FILE); }
  catch (e) { rules = null; log('!! 접근 규칙 파일 없음(data\\rules.json) — 제한 없이 동작'); }
}
function evalRule(v, auth) {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false' || v === undefined || v === null) return false;
  const t = String(v).replace(/\s+/g, '');
  if (t === 'auth!=null' || t === 'auth!==null') return !!auth;
  return false;
}
function allowed(kind, p, auth) {
  if (!rules) return true;
  let nodes = [rules];
  const segs = split(p);
  for (let i = 0; ; i++) {
    for (const n of nodes) if (n && typeof n === 'object' && evalRule(n['.' + kind], auth)) return true;
    if (i >= segs.length) return false;
    const next = [];
    for (const n of nodes) {
      if (!n || typeof n !== 'object') continue;
      if (Object.prototype.hasOwnProperty.call(n, segs[i])) next.push(n[segs[i]]);
      else for (const k of Object.keys(n)) if (k[0] === '$') next.push(n[k]);
    }
    if (!next.length) return false;
    nodes = next;
  }
}
let sessions = {};
function loadSessions() { try { sessions = JSON.parse(fs.readFileSync(SESS_FILE, 'utf8')) || {}; } catch (e) { sessions = {}; } }
function saveSessions() { try { fs.writeFileSync(SESS_FILE, JSON.stringify(sessions)); } catch (e) {} }
function newSession(email) {
  const now = Date.now();
  for (const k of Object.keys(sessions)) if (sessions[k].exp < now) delete sessions[k];
  const tok = crypto.randomBytes(24).toString('hex');
  sessions[tok] = { email, exp: now + 30 * 864e5 };
  saveSessions();
  return tok;
}
function validSession(tok) { const s = tok && sessions[tok]; return !!(s && s.exp > Date.now()); }

/* ===================== WebSocket ===================== */
const clients = new Set();
let nextCid = 1;

/* ===================== [0.7] 모니터링 통계 =====================
   개인정보(이름·사번 등)는 담지 않는다 — 접속 수·화면·과정 코드·IP·데이터 칸 이름별 사용 횟수만.
   하루치는 data\stats\usage-날짜.json 에 10분마다 저장(나중에 어떤 기능을 많이 쓰는지 참고) */
const STATS_DIR = path.join(DATA, 'stats');
const START_AT = Date.now();
let monState = { unlocked: false, at: Date.now() }, monTries = [];
const PAGE_LABEL = { 'index.html': '교육생', 'admin.html': '강사플랫폼', 'login.html': '강사 로그인', 'admin_coord.html': '운영 담당' };
function dayKey(d) { d = d || new Date(); const z = n => String(n).padStart(2, '0'); return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()); }
function freshDay() { return { date: dayKey(), peak: 0, peakAt: 0, conns: 0, ips: {}, pages: {}, buckets: {}, http: {}, denied: 0, logins: 0 }; }
let stDay = freshDay();
try { const f = path.join(STATS_DIR, 'usage-' + stDay.date + '.json'); if (fs.existsSync(f)) { const o = JSON.parse(fs.readFileSync(f, 'utf8')); stDay = Object.assign(freshDay(), o, { ips: {} }); } } catch (e) {}
const events = [];
const sys = { matDir: '', lastSave: 0, dbBytes: 0, lastBackup: 0, extDir: '', lastExt: 0, extErr: '', ipOk: 0, ipErr: '' };
function rollDay() { if (stDay.date !== dayKey()) { saveStats(); stDay = freshDay(); } }
function saveStats() {
  try { if (!fs.existsSync(STATS_DIR)) fs.mkdirSync(STATS_DIR, { recursive: true });
    const o = Object.assign({}, stDay, { uniqueIPs: Object.keys(stDay.ips).length, ips: undefined });
    fs.writeFileSync(path.join(STATS_DIR, 'usage-' + stDay.date + '.json'), JSON.stringify(o, null, 1)); } catch (e) {}
}
function evt(type, c, extra) { events.unshift({ t: Date.now(), type, ip: c ? c.ip : '', page: c ? c.page : '', room: c ? roomOf(c) : '', x: extra || '' }); if (events.length > 80) events.length = 80; }
function bucket(p) {
  const a = split(p);
  if (!a.length) return '(전체)';
  if (a[0] === 'media') return 'media';
  if (a[0] === 'courses') return a.length >= 3 ? 'courses/*/' + a[2] : 'courses';
  return a.slice(0, 2).join('/');
}
function count(p, k, n) { rollDay(); const b = bucket(p); const o = stDay.buckets[b] || (stDay.buckets[b] = { r: 0, w: 0, push: 0 }); o[k] += (n || 1); }
function roomOf(c) {
  if (c.room) return c.room;
  for (const p of c.subs.keys()) { const a = split(p); if (a[0] === 'courses' && a[1]) { c.room = a[1]; return c.room; } }
  return '';
}
function kindOf(c) { if (c.page === 'admin.html' || c.page === 'login.html') return 'admin'; if (c.page === 'index.html') return 'student'; return c.page ? 'other' : 'unknown'; }
/* [0.9] PC 상태 — 디스크(드라이브별 용량), CPU 사용률, 메모리, 윈도우 가동시간, 온도·디스크 건강(가능한 경우)
   온도·디스크 건강은 PowerShell(WMI)로 10분마다. 지원 안 하는 PC면 '지원 안 됨' */
const pc = { disks: [], cpu: 0, temps: [], physical: [], hwAt: 0, hwErr: '', errToday: 0, restarts: 0 };
let cpuPrev = null;
function cpuSample() {
  const t = os.cpus().reduce((a, c) => { const x = c.times; a.idle += x.idle; a.total += x.user + x.nice + x.sys + x.idle + x.irq; return a; }, { idle: 0, total: 0 });
  if (cpuPrev) { const dt = t.total - cpuPrev.total, di = t.idle - cpuPrev.idle; pc.cpu = dt > 0 ? Math.round(100 * (1 - di / dt)) : 0; }
  cpuPrev = t;
}
function diskSample() {
  const out = [];
  const letters = process.platform === 'win32' ? 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(L => L + ':\\') : ['/'];
  for (const d of letters) {
    try { const st = fs.statfsSync(d); const total = st.blocks * st.bsize; if (!total) continue; out.push({ d: d.replace(/\\$/, ''), total, free: st.bavail * st.bsize }); } catch (e) {}
  }
  pc.disks = out;
}
function hwSample() {
  if (process.platform !== 'win32') { pc.hwErr = '윈도우 아님'; return; }
  const ps = "$o=@{};try{$o.t=@(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop | ForEach-Object { [math]::Round($_.CurrentTemperature/10-273.15,1) })}catch{$o.t=@()};" +
    "try{$o.p=@(Get-PhysicalDisk -ErrorAction Stop | ForEach-Object { @{n=$_.FriendlyName;h=[string]$_.HealthStatus;m=[string]$_.MediaType;s=$_.Size} })}catch{$o.p=@()};$o|ConvertTo-Json -Depth 4 -Compress";
  require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 30000, windowsHide: true }, (err, so) => {
    pc.hwAt = Date.now();
    if (err) { pc.hwErr = String(err.message).slice(0, 80); return; }
    try { const o = JSON.parse(String(so).trim() || '{}'); pc.temps = (o.t || []).filter(x => x > 0 && x < 120); pc.physical = o.p || []; pc.hwErr = ''; } catch (e) { pc.hwErr = '읽기 실패'; }
  });
}
/* [0.9] PC 상태를 파일로도 남김(원격 점검용 — 개인정보 없음) */
function pcInfoSave() {
  try {
    const c = os.cpus();
    const o = { at: new Date().toISOString(), host: os.hostname(), os: os.release(), cpu: c.length ? c[0].model : '', cores: c.length,
      memGB: +(os.totalmem() / 1073741824).toFixed(1), memFreeGB: +(os.freemem() / 1073741824).toFixed(1), cpuPct: pc.cpu,
      disks: pc.disks.map(d => ({ d: d.d, totalGB: Math.round(d.total / 1073741824), freeGB: Math.round(d.free / 1073741824) })),
      physical: pc.physical, temps: pc.temps, hwErr: pc.hwErr, matDir: sys.matDir, extDir: sys.extDir, clients: clients.size, v: VERSION };
    fs.writeFile(path.join(DATA, 'pcinfo.json'), JSON.stringify(o, null, 1), () => {});
  } catch (e) {}
}
/* [0.9] 교재 내보내기(1회성): data\EXPORT.json {"match":"이름","dir":"F:\\폴더"} 를 넣으면
   자료실 기록 중 올린 사람에 그 이름이 들어간 교재를 Cloudflare에서 받아 dir\과정명\파일명 으로 저장, 결과는 data\EXPORT_결과.json */
let exportBusy = false;
/* [0.9] data\LABEL.json {"drive":"F","name":"교재 백업"} → 드라이브 이름 바꾸기(서버는 SYSTEM 권한) — 한 번 하고 파일 지움 */
function labelCheck() {
  const f = path.join(DATA, 'LABEL.json'); let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return; }
  try { fs.unlinkSync(f); } catch (e) {}
  const dl = String(j.drive || '').replace(/[^A-Za-z]/g, '').slice(0, 1).toUpperCase(), nm = String(j.name || '').replace(/'/g, '').slice(0, 32);
  if (!dl || !nm) return;
  const ps = "Set-Volume -DriveLetter " + dl + " -NewFileSystemLabel '" + nm + "'; (Get-Volume -DriveLetter " + dl + ").FileSystemLabel";
  require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { timeout: 30000, windowsHide: true }, (err, so, se) => {
    log('[드라이브 이름] ' + dl + ': → ' + (err ? '실패 ' + String(se || err.message).slice(0, 200) : String(so).trim()));
  });
}
/* [0.9] data\\WUCHECK 파일 → 윈도우 업데이트 설정을 읽어 data\\wu_status.txt 에 적음(읽기만) */
function wuCheck() {
  const fs2 = path.join(DATA, 'WUSET');   // [0.9] 교수님 지시(2026-12-18): 지시 없으면 업데이트 안 함 — 자동 업데이트 끔·알림만·로그인 중 자동 재시작 안 함
  let pre = '';
  if (fs.existsSync(fs2)) { try { fs.unlinkSync(fs2); } catch (e) {}
    pre = "$k='HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU'; New-Item -Path $k -Force | Out-Null; Set-ItemProperty $k NoAutoUpdate 1 -Type DWord; Set-ItemProperty $k AUOptions 2 -Type DWord; Set-ItemProperty $k NoAutoRebootWithLoggedOnUsers 1 -Type DWord; $u='HKLM:\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings'; New-Item -Path $u -Force | Out-Null; Set-ItemProperty $u ActiveHoursStart 6 -Type DWord; Set-ItemProperty $u ActiveHoursEnd 0 -Type DWord; Restart-Service wuauserv -Force -ErrorAction SilentlyContinue; ";
    try { fs.writeFileSync(path.join(DATA, 'WUCHECK'), 'x'); } catch (e) {} }
  const f = path.join(DATA, 'WUCHECK'); if (!fs.existsSync(f)) return; try { fs.unlinkSync(f); } catch (e) {}
  const ps = pre + "$o=@(); $k='HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU'; if(Test-Path $k){ $p=Get-ItemProperty $k; $o+='AU policy: NoAutoUpdate='+$p.NoAutoUpdate+' AUOptions='+$p.AUOptions+' NoAutoRebootWithLoggedOnUsers='+$p.NoAutoRebootWithLoggedOnUsers } else { $o+='AU policy: (none)' }; $u='HKLM:\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings'; if(Test-Path $u){ $q=Get-ItemProperty $u; $o+='ActiveHours: '+$q.ActiveHoursStart+'-'+$q.ActiveHoursEnd }; $s=Get-Service wuauserv; $o+='wuauserv: '+$s.Status+' / '+$s.StartType; $o -join \"`r`n\"";
  require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { timeout: 30000, windowsHide: true }, (err, so, se) => {
    try { if (pre) log('[윈도우 업데이트] 수동으로 바꿈'); fs.writeFileSync(path.join(DATA, 'wu_status.txt'), String(so || '') + (err ? '\nERR ' + String(se || err.message) : '')); } catch (e) {}
  });
}
async function exportCheck() {
  labelCheck(); wuCheck();
  const req = path.join(DATA, 'EXPORT.json');
  const keyOnly = !fs.existsSync(req) && fs.existsSync(path.join(DATA, 'upload_key.txt'));   // 암호 파일만 놓아도 지난번 작업으로 실행
  if (exportBusy || (!fs.existsSync(req) && !keyOnly)) return;
  exportBusy = true;
  let job = {}; try { job = JSON.parse(fs.readFileSync(keyOnly ? path.join(DATA, 'EXPORT_last.json') : req, 'utf8')); } catch (e) {}
  if (keyOnly && !job.dir) job = { match: '장두석', dir: 'F:\\장두석 교수 자료' };
  if (!keyOnly) { try { fs.unlinkSync(req); } catch (e) {} try { fs.writeFileSync(path.join(DATA, 'EXPORT_last.json'), JSON.stringify(job)); } catch (e) {} }
  const res = { start: new Date().toISOString(), match: job.match, dir: job.dir, ok: [], skip: [], fail: [] };
  try {
    const mats = (db.system && db.system.materials) || {};
    for (const id of Object.keys(mats)) {
      const m = mats[id]; if (!m || typeof m !== 'object') continue;
      if (job.match && String(m.uploader || '').indexOf(job.match) < 0) continue;
      const sub = safeName(m.course, '과정 미지정');
      const fname = safeName(m.fileName || (m.title || id) + path.extname(String(m.key || '')), id);
      const dstDir = path.join(job.dir, sub), dst = path.join(dstDir, fname);
      try {
        const st = await fs.promises.stat(dst).catch(() => null);
        if (st && m.size && st.size === m.size) { res.skip.push(fname); continue; }
        let r;
        if (String(m.key || '').indexOf('local/') === 0) {
          const md = matDir(); const f = md && matLocalFile(md, m.key);
          if (!f) throw new Error('내부 파일 없음');
          await fs.promises.mkdir(dstDir, { recursive: true }); await fs.promises.copyFile(f, dst); res.ok.push(sub + '\\' + fname); continue;
        }
        const url = m.key ? MAT_UP + '/f/' + String(m.key).split('/').map(encodeURIComponent).join('/') : m.url;
        r = await fetch(url, { signal: AbortSignal.timeout(120000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        await fs.promises.mkdir(dstDir, { recursive: true });
        const buf = Buffer.from(await r.arrayBuffer());
        await fs.promises.writeFile(dst + '.part', buf); await fs.promises.rename(dst + '.part', dst);
        res.ok.push(sub + '\\' + fname);
      } catch (e) { res.fail.push(fname + ' — ' + e.message); }
    }
    /* [0.9] R2 목록으로 빠진 것까지 받기 — data\\upload_key.txt(교수님이 서버 PC에서 직접 입력)가 있을 때만, 쓰고 바로 지움 */
    const kf = path.join(DATA, 'upload_key.txt'); let upKey = '';
    try { upKey = fs.readFileSync(kf, 'utf8').replace(/^\uFEFF/, '').trim(); } catch (e) {}
    try { fs.unlinkSync(kf); } catch (e) {}
    if (upKey && job.dir) {
      res.list = { ok: 0, skip: 0, fail: [] };
      const byName = {}; for (const id of Object.keys(mats)) { const m = mats[id]; if (m && m.fileName) byName[safeName(m.fileName, id)] = m; }
      const lr = await fetch(MAT_UP + '/list?prefix=libf/', { headers: { 'X-Upload-Key': upKey }, signal: AbortSignal.timeout(60000) });
      const lj = lr.ok ? await lr.json() : null;
      if (!lj || !lj.ok) res.list.error = 'list HTTP ' + lr.status;
      for (const it of (lj && lj.items) || []) {
        const cm = it.customMetadata || {};
        let nm = cm.fileName || cm.filename || cm.name || it.name || it.key; try { nm = decodeURIComponent(nm); } catch (e) {}
        const fname = safeName(nm, path.basename(it.key));
        const rec = byName[fname];
        const sub = safeName((rec && rec.course) || cm.course || '직무평가 도구 교재 (공용)', '과정 미지정');
        const dstDir = path.join(job.dir, sub), dst = path.join(dstDir, fname);
        try {
          const st = await fs.promises.stat(dst).catch(() => null);
          if (st && st.size === it.size) { res.list.skip++; continue; }
          const r = await fetch(it.url || (MAT_UP + '/f/' + String(it.key).split('/').map(encodeURIComponent).join('/')), { signal: AbortSignal.timeout(180000) });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const buf = Buffer.from(await r.arrayBuffer());
          await fs.promises.mkdir(dstDir, { recursive: true });
          await fs.promises.writeFile(dst + '.part', buf); await fs.promises.rename(dst + '.part', dst);
          res.list.ok++; res.ok.push(sub + '\\' + fname + ' (목록)');
        } catch (e) { res.list.fail.push(fname + ' — ' + e.message); }
      }
      log('[교재 내보내기·R2 목록] 받음 ' + res.list.ok + ' · 이미 있음 ' + res.list.skip + ' · 실패 ' + res.list.fail.length + (res.list.error ? ' · ' + res.list.error : ''));
    }
  } catch (e) { res.error = e.message; }
  res.end = new Date().toISOString();
  try { fs.writeFileSync(path.join(DATA, 'EXPORT_결과.json'), JSON.stringify(res, null, 1)); } catch (e) {}
  log('[교재 내보내기] 받음 ' + res.ok.length + ' · 이미 있음 ' + res.skip.length + ' · 실패 ' + res.fail.length);
  exportBusy = false;
}
function uiVer() { try { return Math.round(fs.statSync(path.join(LOCAL, 'monitor.html')).mtimeMs); } catch (e) { return 0; } }

// [S11] 강의실 위치 표시 — data\places.json {"IP":"강의실명"} (설치할 때 Claude가 적어 둠)
let _places = {}, _placesAt = 0;
function placeOf(ip) {
  try { if (Date.now() - _placesAt > 30000) { _placesAt = Date.now(); const f = path.join(DATA, 'places.json'); _places = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}; } } catch (e) { _places = {}; }
  return String((_places && _places[String(ip || '').replace(/^::ffff:/, '')]) || '');
}
// [S11] 지금 접속한 기기 목록(PC만, 개인정보 없음) — 새 강의실 PC의 IP를 찾을 때 씀
setInterval(() => { try { const a = []; for (const c of clients) { if (c.mobile) continue; a.push({ ip: String(c.ip || '').replace(/^::ffff:/, ''), page: c.page || '', kind: kindOf(c), since: c.since, last: c.last }); }
  fs.writeFileSync(path.join(DATA, 'clients_now.json'), JSON.stringify({ at: new Date().toISOString(), list: a, widgets: widgetList() }, null, 1));
  try { fs.writeFileSync(WIDGETS_FILE, JSON.stringify(widgets)); } catch (e) {} } catch (e) {} }, 30000);

/* [S13] 강의실 위젯 판 — 위젯이 1분마다 kac_widget_ver.txt 를 물어볼 때 ?w=판 을 붙임(M31~). 예전 판은 w 없이 옴 */
const widgets = {};   // ip -> { v, at }
const WIDGETS_FILE = path.join(DATA, 'widgets.json');   // [S18] 위젯 기록을 파일로 — 서버를 다시 켜도 강의실별 설치 현황 유지
try { Object.assign(widgets, JSON.parse(fs.readFileSync(WIDGETS_FILE, 'utf8')) || {}); } catch (e) {}
function widgetSeen(req) {
  try {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const m = /[?&]w=(\d+)/.exec(req.url || ''); const v = m ? Number(m[1]) : 0;
    const w = widgets[ip] || (widgets[ip] = { v: 0, at: 0, n: 0, dl: 0, vlog: [] }); if (v || !w.v) w.v = v; w.at = Date.now();
    w.n = (w.n || 0) + 1;   // [S17] 진단 — 버전 확인 횟수
    const e = /[?&]e=([^&]*)/.exec(req.url || ''); if (e) w.e = decodeURIComponent(e[1]).slice(0, 80);
    if (!w.vlog) w.vlog = []; if (!w.vlog.length || w.vlog[w.vlog.length - 1].v !== v) { w.vlog.push({ v, at: w.at }); if (w.vlog.length > 10) w.vlog.shift(); }
  } catch (e) {}
}
function widgetDl(req) {   // [S17] 진단 — 새 판 파일(kac_widget.hta)을 실제로 받아 갔는지
  try {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const w = widgets[ip] || (widgets[ip] = { v: 0, at: 0, n: 0, dl: 0, vlog: [] }); w.dl = (w.dl || 0) + 1; w.dlAt = Date.now();
    log('[위젯 새 판 받음]', ip, placeOf(ip) || '', '현재 M' + (w.v || '?'));
  } catch (e) {}
}
function widgetList() {
  let cur = 0; try { cur = Number(String(fs.readFileSync(path.join(ROOT, 'kac_widget_ver.txt'), 'utf8')).replace(/\D/g, '')) || 0; } catch (e) {}
  const now = Date.now(), list = [];
  for (const ip of Object.keys(widgets)) { const w = widgets[ip]; if (now - w.at > 30 * 24 * 3600e3) continue; list.push({ ip, place: placeOf(ip), v: w.v, at: w.at, on: now - w.at < 3 * 60e3, latest: w.v >= cur, auto: w.v >= 27, n: w.n || 0, dl: w.dl || 0, dlAt: w.dlAt || 0, e: w.e || '', vlog: w.vlog || [] }); }
  return { cur, list: list.sort((a, b) => (a.place || a.ip).localeCompare(b.place || b.ip)) };
}

function statsJSON() {
  rollDay();
  const list = [], byRoom = {}, kinds = { admin: 0, student: 0, other: 0, unknown: 0 };
  for (const c of clients) {
    const room = roomOf(c), k = kindOf(c); kinds[k]++;
    if (room) { const r = byRoom[room] || (byRoom[room] = { admin: 0, student: 0, other: 0, unknown: 0, name: '' }); r[k]++; }
    list.push({ id: c.id, ip: c.ip, place: placeOf(c.ip), page: c.page || '', label: PAGE_LABEL[c.page] || c.page || '확인 중', kind: k, room, auth: c.auth, mobile: c.mobile, since: c.since, last: c.last, msgs: c.msgs });
  }
  for (const r of Object.keys(byRoom)) { try { byRoom[r].name = String(getAt(db, 'courses/' + r + '/settings/courseName') || ''); } catch (e) {} }
  let mem = 0; try { mem = process.memoryUsage().rss; } catch (e) {}
  return { v: VERSION, now: Date.now(), start: START_AT, ip: myIPs(), port: PORT, total: clients.size, kinds, byRoom, list, events: events.slice(0, 40),
    today: { date: stDay.date, peak: stDay.peak, peakAt: stDay.peakAt, conns: stDay.conns, uniqueIPs: Object.keys(stDay.ips).length, logins: stDay.logins, denied: stDay.denied, pages: stDay.pages, buckets: stDay.buckets, http: stDay.http },
    sys: Object.assign({}, sys, { mem, sync: !!syncer, fbKey: !!saFile(), rooms: Object.keys((db && db.courses) || {}).length, roomsActive: activeRooms() }),
    pc: { disks: pc.disks, cpu: pc.cpu, memTotal: os.totalmem(), memFree: os.freemem(), osUp: os.uptime() * 1000, host: os.hostname(),
      temps: pc.temps, physical: pc.physical, hwAt: pc.hwAt, hwErr: pc.hwErr, errToday: stDay.clientErr || 0, restarts: stDay.restarts || 0 },
    widgets: widgetList(),
    ui: uiVer() };
}

function wsSend(c, obj) {
  if (c.closed) return;
  const data = Buffer.from(JSON.stringify(obj));
  let head;
  if (data.length < 126) head = Buffer.from([0x81, data.length]);
  else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(data.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
  try { c.sock.write(Buffer.concat([head, data])); } catch (e) {}
}
function wsCtrl(c, op, payload) { try { c.sock.write(Buffer.concat([Buffer.from([0x80 | op, payload.length]), payload])); } catch (e) {} }

function onUpgrade(req, sock) {
  if (req.url.split('?')[0] !== '/_ws' || !req.headers['sec-websocket-key']) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { id: nextCid++, auth: false, sock, buf: Buffer.alloc(0), frag: [], subs: new Map(), od: [], closed: false, ip: (req.socket.remoteAddress || '').replace('::ffff:', '') };
  c.since = c.last = Date.now(); c.msgs = 0; c.page = ''; c.room = ''; c.mobile = /Mobi|Android|iPhone|iPad/i.test(req.headers['user-agent'] || '');
  clients.add(c);
  rollDay(); stDay.conns++; stDay.ips[c.ip] = 1; if (clients.size > stDay.peak) { stDay.peak = clients.size; stDay.peakAt = Date.now(); }
  evt('in', c);
  log('실시간 연결: ' + c.ip + ' (현재 ' + clients.size + '대)');
  wsSend(c, { t: 'h', now: Date.now(), v: VERSION });
  sock.on('data', d => { c.buf = Buffer.concat([c.buf, d]); parseFrames(c); });
  const end = () => onClose(c);
  sock.on('close', end); sock.on('error', end); sock.on('end', end);
}
function parseFrames(c) {
  for (;;) {
    const b = c.buf; if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (len > 64 * 1024 * 1024) { c.sock.destroy(); return; }
    const mOff = off; if (masked) off += 4;
    if (b.length < off + len) return;
    let payload = b.subarray(off, off + len);
    if (masked) { const m = b.subarray(mOff, mOff + 4); payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3]; }
    c.buf = b.subarray(off + len);
    if (op === 0x8) { wsCtrl(c, 0x8, Buffer.alloc(0)); c.sock.end(); return; }
    if (op === 0x9) { wsCtrl(c, 0xA, payload.subarray(0, 125)); continue; }
    if (op === 0xA) continue;
    if (op === 0x1 || op === 0x2 || op === 0x0) {
      c.frag.push(payload);
      if (fin) { const txt = Buffer.concat(c.frag).toString('utf8'); c.frag = []; let m; try { m = JSON.parse(txt); } catch (e) { continue; } try { handle(c, m); } catch (e) { log('처리 오류', e.message); } }
    }
  }
}
function onClose(c) {
  if (c.closed) return; c.closed = true; clients.delete(c);
  evt('out', c, Math.round((Date.now() - c.since) / 60000) + '분');
  if (c.od.length) {                                     // onDisconnect 실행
    const changed = [];
    for (const o of c.od) applyOp(o.op, o.p, o.v, changed);
    c.od = [];
    if (changed.length) { broadcast(changed); scheduleSave(); localChanged(changed); }
  }
}

/* ---- 쓰기 ---- */
function applyOp(op, p, v, changed) {
  p = join(split(p));
  if (op === 'set') { setAt(p, norm(resolveSV(v, p))); changed.push(p); }
  else if (op === 'remove') { setAt(p, null); changed.push(p); }
  else if (op === 'update') {
    for (const k of Object.keys(v || {})) { const cp = join(split(p + '/' + k)); setAt(cp, norm(resolveSV(v[k], cp))); changed.push(cp); }
  }
}
function overlaps(a, b) { return a === b || a === '' || b === '' || a.startsWith(b + '/') || b.startsWith(a + '/'); }
function under(child, parent) { return parent === '' || child === parent || child.startsWith(parent + '/'); }
function broadcast(changed) {
  for (const c of clients) {
    if (!c.subs.size) continue;
    const ops = new Map();
    for (const p of changed) {
      let covered = false;
      for (const s of c.subs.keys()) if (under(p, s)) { covered = true; break; }
      if (covered) { ops.set(p, 1); continue; }
      for (const s of c.subs.keys()) if (under(s, p)) ops.set(s, 1);
    }
    if (!ops.size) continue;
    const list = [];
    for (const p of ops.keys()) { list.push({ p, v: getAt(db, p) }); count(p, 'push'); }
    wsSend(c, { t: 'b', ops: list });
  }
}

let syncer = null;
function localChanged(paths) { if (syncer) try { syncer.onLocalChange(paths); } catch (e) { log('[동기화] 오류', e.message); } }

function handle(c, m) {
  const p = join(split(m.p));
  const deny = () => { stDay.denied++; wsSend(c, { t: m.t === 'sub' ? 'x' : (m.t === 'get' ? 'r' : 'a'), id: m.id, p, ok: false, err: 'permission_denied' }); };
  c.msgs++; c.last = Date.now();
  if (m.t === 'sub' || m.t === 'get') count(p, 'r');
  else if (m.t === 'set' || m.t === 'update' || m.t === 'remove' || m.t === 'cas') count(p, 'w');
  switch (m.t) {
    case 'hello': {
      c.page = String(m.page || '').slice(0, 60); rollDay(); stDay.pages[c.page] = (stDay.pages[c.page] || 0) + 1;
      if (events[0] && events[0].type === 'in' && events[0].ip === c.ip && !events[0].page) events[0].page = c.page;
      break;
    }
    case 'auth': {
      const was = c.auth; c.auth = validSession(m.token); if (c.auth && !was) { stDay.logins++; evt('login', c); }
      wsSend(c, { t: 'a', id: m.id, ok: c.auth, err: c.auth ? undefined : 'auth_invalid' }); break;
    }
    case 'sub':
      if (!allowed('read', p, c.auth)) { deny(); break; }
      c.subs.set(p, (c.subs.get(p) || 0) + 1); wsSend(c, { t: 'v', id: m.id, p, v: getAt(db, p) }); break;
    case 'unsub': { const n = (c.subs.get(p) || 0) - 1; if (n > 0) c.subs.set(p, n); else c.subs.delete(p); break; }
    case 'get':
      if (!allowed('read', p, c.auth)) { deny(); break; }
      wsSend(c, { t: 'r', id: m.id, v: getAt(db, p) }); break;
    case 'set': case 'update': case 'remove': {
      const paths = m.t === 'update' ? Object.keys(m.v || {}).map(k => join(split(p + '/' + k))) : [p];
      if (!paths.every(q => allowed('write', q, c.auth))) { deny(); break; }
      const changed = []; applyOp(m.t, p, m.v, changed);
      broadcast(changed); scheduleSave(); localChanged(changed);
      wsSend(c, { t: 'a', id: m.id, ok: true }); break;
    }
    case 'cas': {                                        // 트랜잭션: 기대값이 같을 때만 쓰기
      if (!allowed('write', p, c.auth)) { deny(); break; }
      const cur = getAt(db, p);
      if (stable(cur) === stable(norm(m.e))) {
        const changed = []; applyOp('set', p, m.v, changed);
        broadcast(changed); scheduleSave(); localChanged(changed);
        wsSend(c, { t: 'a', id: m.id, ok: true, v: getAt(db, p) });
      } else wsSend(c, { t: 'a', id: m.id, ok: false, v: cur });
      break;
    }
    case 'od': {                                         // onDisconnect 등록/취소
      if (m.op !== 'cancel') {
        const paths = m.op === 'update' ? Object.keys(m.v || {}).map(k => join(split(p + '/' + k))) : [p];
        if (!paths.every(q => allowed('write', q, c.auth))) { deny(); break; }
      }
      if (m.op === 'cancel') c.od = c.od.filter(o => !under(join(split(o.p)), p));
      else c.od.push({ op: m.op, p, v: m.v });
      wsSend(c, { t: 'a', id: m.id, ok: true }); break;
    }
    case 'ping': wsSend(c, { t: 'a', id: m.id, ok: true, now: Date.now() }); break;
  }
}

/* ===================== HTTP ===================== */
const INJECT_HEAD = '<script src="/_local/http-shim.js"></script>';
const FB_TAG = /<script[^>]*src=["']https:\/\/www\.gstatic\.com\/firebasejs\/[^"']*["'][^>]*>\s*<\/script>/gi;
const GITHUB_BASE = 'https://kac-edu.github.io/CATC/';
const UPLOAD_LINK_SRC = "location.origin + location.pathname.replace(/[^\\/]*$/, '') + 'upload.html";
function rewriteHtml(html, name) {
  let first = true;
  // 외부 강사 업로드 링크는 밖에서 열어야 하므로 깃허브 주소로 만든다
  if (name === 'admin_coord.html') html = html.split(UPLOAD_LINK_SRC).join("'" + GITHUB_BASE + "upload.html");
  html = html.replace(FB_TAG, () => { if (first) { first = false; return '<script src="/_local/fb-local.js"></script>'; } return ''; });
  if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, m => m + INJECT_HEAD);
  else html = INJECT_HEAD + html;
  return html;
}
function readBody(req, max) {
  return new Promise((ok, no) => { let n = 0; const ch = []; req.on('data', d => { n += d.length; if (n > max) { no(new Error('too big')); req.destroy(); } else ch.push(d); }); req.on('end', () => ok(Buffer.concat(ch).toString('utf8'))); req.on('error', no); });
}
function sendJSON(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }

async function onRequest(req, res) {
  let p;
  try { p = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end(); }
  if (p === '/kac_widget_ver.txt') widgetSeen(req);           // [S13] 강의실 위젯 판 기록
  if (p === '/kac_widget.hta') widgetDl(req);                 // [S17] 새 판을 받아 갔는지 기록
  if (p.startsWith('/_monitor/')) {                       // [0.7] 모니터 화면 잠금 — 서버 PC 자신만
    const ra = (req.socket.remoteAddress || '').replace('::ffff:', '');
    if (!(ra === '127.0.0.1' || ra === '::1' || myIPs().includes(ra))) { res.writeHead(403); return res.end(); }
    if (monState.unlocked && Date.now() - monState.at > 30 * 60 * 1000) monState = { unlocked: false, at: Date.now() };   // 30분 지나면 다시 덮음
    if (p === '/_monitor/state') return sendJSON(res, 200, monState);
    if (p === '/_monitor/lock' && req.method === 'POST') { monState = { unlocked: false, at: Date.now() }; return sendJSON(res, 200, monState); }
    if (p === '/_monitor/unlock' && req.method === 'POST') {
      const now = Date.now(); monTries = monTries.filter(t => now - t < 60000);
      if (monTries.length >= 5) return sendJSON(res, 200, { ok: false, err: '잠시 후 다시 시도하세요(1분에 5회까지)' });
      monTries.push(now);
      let pw = ''; try { pw = String(JSON.parse(await readBody(req, 2048)).pw || ''); } catch (e) {}
      const ok = !!pw && Object.values(loadAuth()).includes(sha256(pw));
      if (ok) { monState = { unlocked: true, at: now }; monTries = []; log('모니터 화면 잠금 해제'); }
      return sendJSON(res, 200, { ok, err: ok ? undefined : '비밀번호가 맞지 않습니다' });
    }
    res.writeHead(404); return res.end();
  }
  if (p === '/_stats') {                                  // [0.7] 서버 모니터 화면용 — 서버 PC 자신만
    const ra = (req.socket.remoteAddress || '').replace('::ffff:', '');
    if (!(ra === '127.0.0.1' || ra === '::1' || myIPs().includes(ra))) { res.writeHead(403); return res.end(); }
    return sendJSON(res, 200, statsJSON());
  }
  if (/\.(html|pdf|mp3|mp4)$/i.test(p) && !p.startsWith('/_local/')) { rollDay(); const k = path.basename(p); stDay.http[k] = (stDay.http[k] || 0) + 1; }
  if (p === '/ping') return sendJSON(res, 200, { ok: true, v: VERSION, ip: myIPs(), time: new Date().toISOString(), clients: clients.size });
  if (p === '/_log' && req.method === 'POST') {          // 화면 오류 기록(폰 문제 확인용)
    try {
      const b = JSON.parse(await readBody(req, 8192)), ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
      const line = '[화면오류] ' + ip + ' ' + b.url + ' — ' + b.msg + ' | ' + String(b.ua || '').slice(0, 120);
      log(line); rollDay(); stDay.clientErr = (stDay.clientErr || 0) + 1; fs.appendFile(path.join(DATA, 'client-errors.log'), new Date().toISOString() + ' ' + line + '\n', () => {});
    } catch (e) {}
    res.writeHead(204); return res.end();
  }
  if (p === '/_auth' && req.method === 'POST') {
    try {
      const b = JSON.parse(await readBody(req, 4096)); const users = loadAuth(); const email = String(b.email || '').toLowerCase();
      if (users[email] && users[email] === sha256(b.password || '')) return sendJSON(res, 200, { ok: true, uid: 'local-' + sha256(email).slice(0, 20), email, token: newSession(email) });
      return sendJSON(res, 200, { ok: false, code: 'auth/wrong-password' });
    } catch (e) { return sendJSON(res, 400, { ok: false, code: 'auth/internal-error' }); }
  }
  if (p === '/_drop/info' || p === '/_drop/up' || p === '/_drop/list' || p === '/_drop/get') return dropHandle(req, res, p);   // [S12] 위젯 자료 올리기·가져오기
  if (p.startsWith('/_mat/')) return matHandle(req, res);
  let base = ROOT;
  if (p.startsWith('/_local/')) { base = LOCAL; p = p.slice(7); }
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(base, path.normalize(p));
  if (!file.startsWith(base)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    const ext = path.extname(file).toLowerCase(), type = TYPES[ext] || 'application/octet-stream';
    if (path.basename(file) === 'config.js') {             // [0.8] 교재 주소를 이 서버(/_mat)로 → 서버가 받아 두고 나눠 줌
      fs.readFile(file, 'utf8', (e, js) => {
        if (e) { res.writeHead(500); return res.end(); }
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
        res.end(js.replace(/window\.KAC_MATERIALS_API\s*=\s*['"][^'"]+['"]/, "window.KAC_MATERIALS_API = location.origin + '/_mat'"));
      });
      return;
    }
    if (ext === '.html') {
      fs.readFile(file, 'utf8', (e, html) => {
        if (e) { res.writeHead(500); return res.end(); }
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
        res.end(rewriteHtml(html, path.basename(file)));
      });
      return;
    }
    const cache = (ext === '.js' || ext === '.css' || ext === '.json') ? 'no-cache' : 'public, max-age=3600';
    const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (range && (ext === '.mp3' || ext === '.mp4')) {      // 음성·영상 구간 요청(크롬 재생·탐색용)
      let s = range[1] ? parseInt(range[1], 10) : 0, e = range[2] ? parseInt(range[2], 10) : st.size - 1;
      if (!range[1] && range[2]) { s = st.size - parseInt(range[2], 10); e = st.size - 1; }
      if (s >= st.size || e >= st.size || s > e) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': 'bytes ' + s + '-' + e + '/' + st.size, 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1, 'Cache-Control': cache });
      return fs.createReadStream(file, { start: s, end: e }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': cache });
    fs.createReadStream(file).pipe(res);
  });
}

/* ===================== [0.8] 교재 캐시 =====================
   교재 파일은 Cloudflare 자료실(Worker)에 있다. 교육생이 /_mat/f/... 로 열면
   ① 캐시 폴더(D~Z 드라이브의 'CATC_교재캐시')에 있으면 거기서 바로 줌(인터넷 없어도 됨)
   ② 없으면 Cloudflare에서 받아 교육생에게 주면서 동시에 저장 → 다음부터는 ①
   캐시 폴더가 없으면 저장 없이 중계만 함. 업로드·목록 등 나머지 요청은 그대로 중계 */
const MAT_UP = process.env.CATC_MAT_UP || 'https://catcmaterials.jds0616.workers.dev';
const MAT_DIRNAME = 'CATC_교재캐시';
let matDirC = { at: 0, dir: '' };
function matDir() {
  if (Date.now() - matDirC.at < 60000) return matDirC.dir;
  let dir = process.env.CATC_MAT_DIR || '';
  if (!dir) for (const L of 'DEFGHIJKLMNOPQRSTUVWXYZ') { const d = L + ':\\' + MAT_DIRNAME; try { if (fs.statSync(d).isDirectory()) { dir = d; break; } } catch (e) {} }
  matDirC = { at: Date.now(), dir }; sys.matDir = dir; return dir;
}
function matSend(req, res, f, meta) {
  fs.stat(f, (err, st) => {
    if (err) { res.writeHead(404); return res.end(); }
    const h = { 'Content-Type': meta.type || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400' };
    if (meta.disp) h['Content-Disposition'] = meta.disp;
    const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (range) {
      let a = range[1] ? parseInt(range[1], 10) : 0, b = range[2] ? parseInt(range[2], 10) : st.size - 1;
      if (!range[1] && range[2]) { a = st.size - parseInt(range[2], 10); b = st.size - 1; }
      if (a >= st.size || b >= st.size || a > b) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
      h['Content-Range'] = 'bytes ' + a + '-' + b + '/' + st.size; h['Content-Length'] = b - a + 1;
      res.writeHead(206, h); return fs.createReadStream(f, { start: a, end: b }).pipe(res);
    }
    h['Content-Length'] = st.size; res.writeHead(200, h); fs.createReadStream(f).pipe(res);
  });
}
const matBusy = new Map();   // 같은 파일을 여러 명이 동시에 처음 열 때 한 번만 받기
/* 교재를 받아 캐시에 저장. 같은 이름으로 고쳐 올린 새 판(직무평가 도구 연동 등)도 있으니
   캐시가 있어도 1분이 지났으면 Cloudflare에 '바뀌었나'만 물어본다(ETag/수정일/크기). 인터넷이 안 되면 캐시를 그대로 준다 */
function matSig(h) { return { etag: h.get('etag') || '', lm: h.get('last-modified') || '', len: h.get('content-length') || '' }; }
async function matSave(r, f) {
  const tmp = f + '.part' + process.pid;
  await fs.promises.mkdir(path.dirname(f), { recursive: true });
  const out = fs.createWriteStream(tmp);
  const { Readable } = require('stream');
  await new Promise((ok, ng) => { Readable.fromWeb(r.body).on('error', ng).pipe(out).on('finish', ok).on('error', ng); });
  const meta = Object.assign({ type: r.headers.get('content-type') || '', disp: r.headers.get('content-disposition') || '', at: Date.now(), checked: Date.now() }, matSig(r.headers));
  await fs.promises.rename(tmp, f);
  await fs.promises.writeFile(f + '.meta.json', JSON.stringify(meta));
  return meta;
}
async function matFetchToCache(key, f) {
  const r = await fetch(MAT_UP + '/f/' + key);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return matSave(r, f);
}
async function matRevalidate(key, f, meta) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 2500);
  try {
    const h = {}; if (meta.etag) h['If-None-Match'] = meta.etag; if (meta.lm) h['If-Modified-Since'] = meta.lm;
    const r = await fetch(MAT_UP + '/f/' + key, { headers: h, signal: ac.signal });
    clearTimeout(t);
    if (r.status === 304) { meta.checked = Date.now(); fs.promises.writeFile(f + '.meta.json', JSON.stringify(meta)).catch(() => {}); return meta; }
    if (!r.ok) { try { ac.abort(); } catch (e) {} return meta; }          // 자료실 오류 → 가진 것 그대로
    const sg = matSig(r.headers);
    const same = (sg.etag && sg.etag === meta.etag) || (!sg.etag && sg.lm && sg.lm === meta.lm && sg.len === meta.len);
    if (same) { try { ac.abort(); } catch (e) {} meta.checked = Date.now(); fs.promises.writeFile(f + '.meta.json', JSON.stringify(meta)).catch(() => {}); return meta; }
    log('[교재] 새 판으로 바꿈:', decodeURIComponent(key).slice(0, 80));
    return await matSave(r, f);                                          // 바뀜 → 새로 저장
  } catch (e) { clearTimeout(t); return meta; }                         // 인터넷 안 됨 → 캐시 그대로
}
/* [0.8] 강사플랫폼(내부 서버)에서 올린 교재는 Cloudflare로 보내지 않고 이 서버 디스크(캐시 폴더\local)에만 둔다.
   키 = 'local/…' → 동기화(sync.js)도 이 기록은 Firebase로 올리지 않는다. 직무평가 도구 연동 교재(lib/…)는 그대로 Cloudflare.
   업로드 암호 확인: Cloudflare 자료실에 한 번 물어보고(맞으면 해시만 기억) — 인터넷이 끊겨도 전에 맞았던 암호는 통과 */
let matExtTimer = null;
const MATKEY_FILE = path.join(DATA, 'matkey.json');
async function matKeyOk(k) {
  if (!k) return false;
  const h = sha256('catc-mat:' + k);
  let known = []; try { known = JSON.parse(fs.readFileSync(MATKEY_FILE, 'utf8')); } catch (e) {}
  try {
    const r = await fetch(MAT_UP + '/f/materials/__keycheck__', { method: 'DELETE', headers: { 'X-Upload-Key': k }, signal: AbortSignal.timeout(5000) });
    if (r.ok) { if (!known.includes(h)) { known.push(h); try { fs.writeFileSync(MATKEY_FILE, JSON.stringify(known.slice(-5))); } catch (e) {} } return true; }
    if (r.status === 401 || r.status === 403) return false;
  } catch (e) {}
  return known.includes(h);
}
function matLocalFile(dir, key) {             // key: local/<이름> → 캐시폴더\local\<이름>
  const name = key.slice('local/'.length);
  if (!name || /[\\/:*?"<>|]|\.\./.test(name)) return null;
  return path.join(dir, 'local', name);
}
const MAT_TYPES = { '.pdf': 'application/pdf', '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.hwp': 'application/x-hwp', '.zip': 'application/zip',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8' };
async function matLocal(req, res, rest, pth, dir) {
  const q = new URL('http://x' + rest).searchParams;
  if (req.method === 'POST' && pth === '/upload') {
    if (!(await matKeyOk(req.headers['x-upload-key']))) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: '관리자 암호가 올바르지 않습니다' })); }
    const orig = String(q.get('name') || 'file').slice(0, 150);
    const safe = orig.replace(/[\\/:*?"<>|#%]/g, '_').replace(/\.\.+/g, '.');
    const d = new Date(), z = n => String(n).padStart(2, '0');
    const nm = d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '_' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds()) + '_' + crypto.randomBytes(2).toString('hex') + '_' + safe;
    const f = path.join(dir, 'local', nm), tmp = f + '.part';
    await fs.promises.mkdir(path.dirname(f), { recursive: true });
    let size = 0;
    await new Promise((ok, ng) => { const out = fs.createWriteStream(tmp); req.on('data', c => { size += c.length; }); req.pipe(out).on('finish', ok).on('error', ng); req.on('error', ng); });
    await fs.promises.rename(tmp, f);
    const key = 'local/' + nm;
    log('[교재] 내부 저장:', orig, Math.round(size / 1024) + 'KB');
    clearTimeout(matExtTimer); matExtTimer = setTimeout(extBackup, 60000);   // 올리고 1분 뒤 외장하드에도
    return sendJSON(res, 200, { ok: true, key, name: orig, size, url: '/_mat/f/' + key.split('/').map(encodeURIComponent).join('/') });
  }
  const key = decodeURIComponent(pth.slice(3)), f = matLocalFile(dir, key);
  if (!f) { res.writeHead(400); return res.end(); }
  if (req.method === 'DELETE') {
    if (!(await matKeyOk(req.headers['x-upload-key']))) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false })); }
    try { await fs.promises.unlink(f); log('[교재] 내부 삭제:', key); } catch (e) {}
    return sendJSON(res, 200, { ok: true });
  }
  const shown = key.replace(/^local\/\d{8}_\d{6}_[0-9a-f]{4}_/, '');
  stDay.http['교재(서버)'] = (stDay.http['교재(서버)'] || 0) + 1;
  return matSend(req, res, f, { type: MAT_TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream', disp: "inline; filename*=UTF-8''" + encodeURIComponent(shown) });
}
/* ══ [S12] 위젯 '자료 올리기' — 강의실 PC 자료를 끌어다 놓으면
     ① 과정 자료실: 서버 교재 폴더에 저장 + 자료실 목록(system/materials)에 기록(과정에는 아직 연결 안 함 = 교육생에게 안 보임, 강사가 [자료실에서 가져오기]로 공개)
     ② 교재 저장고: 서버 교재 폴더\저장고\과정명\ 에만 보관
     파일 이름: 날짜_과정명_원래이름  · 강사 로그인(세션) 필요 ══ */
function dropCourses() {
  const out = [], cs = (db && db.courses) || {}, t = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  for (const room of Object.keys(cs)) {
    const c = cs[room] || {}, st = c.status || {}, se = c.settings || {};
    if (st.roomStatus !== 'active') continue;
    const per = String(se.period || ''), m = per.match(/(\d{4})[.\-\/](\d{1,2})[.\-\/](\d{1,2})\s*$/);
    if (m && (m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0')) < t) continue;
    out.push({ room, name: String(se.courseName || ''), period: per, venue: String(se.roomDetailName || st.roomDetailName || ''), prof: String(st.professorName || '') });
  }
  return out.sort((a, b) => a.room.localeCompare(b.room));
}
function dropProfs() {
  const out = [], seen = {};
  // [S15] 강사 플랫폼 교수님 순서(system/professors, 등록 순)를 그대로 따른다
  try { const pr = (db && db.system && db.system.professors) || {};
    for (const k of Object.keys(pr).sort()) { const n = String(pr[k] || '').trim(); if (n && !seen[n] && !/미지정|미정|미상/.test(n)) { seen[n] = 1; out.push(n); } } } catch (e) {}
  try { const pp = (db && db.system && db.system.professorProfiles) || {}; for (const k of Object.keys(pp)) if (k && !seen[k] && !/undefined|미지정|미정|미상/.test(k)) { seen[k] = 1; out.push(k); } } catch (e) {}
  try { for (const c of dropCourses()) if (c.prof && !seen[c.prof] && !/미지정|미정|미상/.test(c.prof)) { seen[c.prof] = 1; out.push(c.prof); } } catch (e) {}
  return out;
}
function dropSafe(t) { return String(t || '').replace(/[\\/:*?"<>|#%]/g, '_').replace(/\s+/g, ' ').replace(/\.\.+/g, '.').trim().slice(0, 120); }
async function dropUnique(dir, name) {
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length); let n = name, i = 2;
  while (true) { try { await fs.promises.access(path.join(dir, n)); n = stem + ' (' + (i++) + ')' + ext; } catch (e) { return n; } }
}
async function dropHandle(req, res, p) {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (p === '/_drop/info') {
    const place = placeOf(ip), courses = dropCourses(), nz = s => String(s || '').replace(/\s+/g, '').toLowerCase();
    let suggest = '';
    if (place) { const hit = courses.find(c => c.venue && (nz(c.venue).includes(nz(place)) || nz(place).includes(nz(c.venue)))); if (hit) suggest = hit.room; }
    const profs = dropProfs();
    return sendJSON(res, 200, { ok: true, place, courses, suggest, store: !!matDir(), profs });
  }
  if (p === '/_drop/list') {   // [S16] 서버에 보관된 교재 목록(교재 저장고 폴더 + 과정 자료실) — 이 PC로 가져오기용
    const dir = matDir(); const out = [];
    try {
      const st = path.join(dir, '저장고');
      if (fs.existsSync(st)) for (const prof of fs.readdirSync(st)) {
        const pd = path.join(st, prof); let s2; try { s2 = fs.statSync(pd); } catch (e) { continue; }
        if (!s2.isDirectory()) continue;
        for (const f of fs.readdirSync(pd)) { if (f.endsWith('.part')) continue; let fs2; try { fs2 = fs.statSync(path.join(pd, f)); } catch (e) { continue; } if (!fs2.isFile()) continue;
          out.push({ kind: 'store', prof, name: f, size: fs2.size, at: fs2.mtimeMs, url: '/_drop/get?kind=store&prof=' + encodeURIComponent(prof) + '&name=' + encodeURIComponent(f) }); }
      }
    } catch (e) {}
    try {
      const mats = (db && db.system && db.system.materials) || {};
      for (const id of Object.keys(mats)) { const m = mats[id] || {}; if (m.trashedAt || !m.key) continue;
        var _local = String(m.key).indexOf('local/') === 0;
        out.push({ kind: 'lib', id, prof: String(m.uploader || ''), course: String(m.course || ''), name: String(m.fileName || m.title || ''), size: Number(m.size || 0), at: Number(m.uploadedAt || 0),
          url: _local ? ('/_drop/get?kind=lib&name=' + encodeURIComponent(String(m.key).slice(6))) : ('/_mat/f/' + String(m.key).split('/').map(encodeURIComponent).join('/')) }); }
    } catch (e) {}
    out.sort((a, b) => (b.at || 0) - (a.at || 0));
    return sendJSON(res, 200, { ok: true, list: out.slice(0, 500) });
  }
  if (p === '/_drop/get') {   // 교재 저장고 파일 내려받기
    const dir = matDir(); const q = new URL('http://x' + req.url).searchParams;
    const name = String(q.get('name') || '');
    if (/[\\/]|\.\./.test(name)) { res.writeHead(400); return res.end(); }
    let f, shown = name;
    if (q.get('kind') === 'lib') { f = path.join(dir, 'local', name); if (!f.startsWith(path.join(dir, 'local'))) { res.writeHead(400); return res.end(); } shown = name.replace(/^\d{4}-\d{2}-\d{2}_/, ''); }
    else { const prof = dropSafe(q.get('prof') || '').replace(/\s+/g, ''); f = path.join(dir, '저장고', prof, name); if (!f.startsWith(path.join(dir, '저장고'))) { res.writeHead(400); return res.end(); } }
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    return matSend(req, res, f, { type: MAT_TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream', disp: "attachment; filename*=UTF-8''" + encodeURIComponent(shown) });
  }
  if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
  if (!validSession(String(req.headers['x-session'] || ''))) return sendJSON(res, 401, { ok: false, error: '강사 플랫폼에 먼저 로그인해 주세요' });
  const dir = matDir(); if (!dir) return sendJSON(res, 500, { ok: false, error: '서버 교재 폴더(F:)를 찾을 수 없습니다' });
  const q = new URL('http://x' + req.url).searchParams, mode = q.get('mode') === 'store' ? 'store' : 'lib';
  const c = dropCourses().find(x => x.room === q.get('room')) || null;
  const cname = dropSafe(c ? c.name : (q.get('course') || '과정미지정')).replace(/\s+/g, '') || '과정미지정';
  const prof = dropSafe(q.get('prof') || '').replace(/\s+/g, '');
  const orig = dropSafe(q.get('name') || 'file');
  const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const want = (mode === 'store' ? (day + '_' + orig) : (day + '_' + cname + '_' + orig));
  const sub = mode === 'store' ? path.join(dir, '저장고', prof || cname) : path.join(dir, 'local');
  await fs.promises.mkdir(sub, { recursive: true });
  const nm = await dropUnique(sub, want), f = path.join(sub, nm), tmp = f + '.part';
  let size = 0;
  try {
    await new Promise((ok, ng) => { const out = fs.createWriteStream(tmp); req.on('data', b => { size += b.length; if (size > 2 * 1024 * 1024 * 1024) { req.destroy(); ng(new Error('2GB 초과')); } }); req.pipe(out).on('finish', ok).on('error', ng); req.on('error', ng); });
    await fs.promises.rename(tmp, f);
  } catch (e) { try { await fs.promises.unlink(tmp); } catch (x) {} return sendJSON(res, 500, { ok: false, error: '저장 실패: ' + e.message }); }
  clearTimeout(matExtTimer); matExtTimer = setTimeout(extBackup, 60000);
  log('[자료 올리기]', mode === 'store' ? '저장고' : '자료실', nm, Math.round(size / 1024) + 'KB', ip, placeOf(ip));
  if (mode === 'store') return sendJSON(res, 200, { ok: true, mode, name: nm, size, where: '교재 저장고 › ' + (prof || cname) });
  const key = 'local/' + nm, id = '-W' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const rec = { title: nm.replace(/\.[^.]+$/, ''), fileName: nm, size, url: '/_mat/f/' + key.split('/').map(encodeURIComponent).join('/'), key,
    uploader: (c && c.prof) || '미상', course: c ? c.name : '', uploadedAt: Date.now(), via: '위젯' + (placeOf(ip) ? ' · ' + placeOf(ip) : '') };
  const ch = ['system/materials/' + id]; setAt('system/materials/' + id, rec);
  // [S14] 그 과정에 바로 연결 → 교육생 다운로드·강사 교재 자료실에 바로 보임
  if (c && c.room) { setAt('courses/' + c.room + '/materials/' + id, { linkedAt: Date.now(), linkedBy: (c.prof || '위젯'), name: nm }); ch.push('courses/' + c.room + '/materials/' + id); }
  broadcast(ch); scheduleSave(); localChanged(ch);
  return sendJSON(res, 200, { ok: true, mode, id, name: nm, size, where: '과정 자료실 › ' + (c ? c.name + ' (바로 공개)' : '과정 미지정 (연결 안 됨)') });
}

async function matHandle(req, res) {
  const rest = req.url.slice('/_mat'.length);           // 예: /f/abc/def.pdf?x=1
  const pth = rest.split('?')[0];
  rollDay();
  try {
    const ldir = matDir();
    if (ldir && ((req.method === 'POST' && pth === '/upload' && !/[?&]folder=/.test(rest)) || pth.startsWith('/f/local/'))) return await matLocal(req, res, rest, pth, ldir);
    if (pth.startsWith('/f/local/')) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('교재 저장 디스크가 연결되어 있지 않습니다'); }
    if (req.method === 'GET' && pth.startsWith('/f/')) {
      const key = pth.slice(3);
      const dir = matDir();
      if (dir) {
        const f = path.join(dir, crypto.createHash('sha1').update(key).digest('hex').slice(0, 24) + (path.extname(decodeURIComponent(key)).toLowerCase().replace(/[^.a-z0-9]/g, '') || ''));
        let meta = null; try { meta = JSON.parse(fs.readFileSync(f + '.meta.json', 'utf8')); } catch (e) {}
        const have = meta && fs.existsSync(f);
        if (have && Date.now() - (meta.checked || 0) < 60000) { stDay.http['교재(서버)'] = (stDay.http['교재(서버)'] || 0) + 1; return matSend(req, res, f, meta); }
        let job = matBusy.get(f);
        if (!job) { job = (have ? matRevalidate(key, f, meta) : matFetchToCache(key, f)).finally(() => matBusy.delete(f)); matBusy.set(f, job); }
        meta = await job;
        stDay.http['교재(새로 받음)'] = (stDay.http['교재(새로 받음)'] || 0) + 1;
        return matSend(req, res, f, meta);
      }
    }
    // 그 밖의 요청(업로드·목록·퀴즈 등) 또는 캐시 폴더 없음 → 그대로 중계
    const hdr = {};
    for (const k of ['content-type', 'x-upload-key', 'range', 'authorization']) if (req.headers[k]) hdr[k] = req.headers[k];
    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = []; for await (const c of req) chunks.push(c); body = Buffer.concat(chunks);
    }
    const r = await fetch(MAT_UP + rest, { method: req.method, headers: hdr, body });
    const out = {};
    for (const k of ['content-type', 'content-disposition', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) { const v = r.headers.get(k); if (v) out[k] = v; }
    res.writeHead(r.status, out);
    if (!r.body) return res.end();
    const { Readable } = require('stream');
    Readable.fromWeb(r.body).on('error', () => { try { res.end(); } catch (e) {} }).pipe(res);
  } catch (e) {
    log('[교재] 실패:', rest.slice(0, 120), e.message);
    if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('교재를 불러오지 못했습니다(인터넷 연결 확인)'); } else { try { res.end(); } catch (_) {} }
  }
}

/* ===================== 시작 ===================== */
let server = null;
function startServer() {
loadDB(); loadRules(); loadSessions();
server = http.createServer((req, res) => { onRequest(req, res).catch(e => { try { res.writeHead(500); res.end(); } catch (_) {} }); });
server.on('upgrade', onUpgrade);
server.listen(PORT, '0.0.0.0', () => {
  log('CATC 로컬 서버 v' + VERSION + ' 시작 — 접속 주소:');
  myIPs().forEach(ip => console.log('    http://' + ip + (PORT === 80 ? '' : ':' + PORT)));
  console.log('    (이 창을 닫으면 서버가 꺼집니다)');
  // 주소가 지난번과 달라졌으면 크게 알림 — 카카오 채널 버튼 주소를 바꿔야 함
  try {
    const f = path.join(DATA, 'last-ip.txt'), now = myIPs().join(',');
    const before = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : '';
    if (before && before !== now) {
      console.log('\n  ==========================================================');
      console.log('  !! 서버 주소가 바뀌었습니다: ' + before + '  ->  ' + now);
      console.log('  !! (카카오 버튼 go.html이 새 주소로 자동 연결합니다 — 할 일 없음)');
      console.log('  ==========================================================\n');
    }
    fs.writeFileSync(f, now);
  } catch (e) {}
});
}
/* ===================== IP 자동 등록(go.html용) =====================
   서버가 자기 내부 IP를 Firebase system/localServer 에 적어 둔다 → 깃허브 go.html 이 읽어 그 주소로 넘김.
   Firebase 서비스 계정 키(data\service-account.json)로 쓴다(App Check 시행 중이어도 통과). 개인정보는 올리지 않음 */
function saFile() {                                       // 이름 안 바꿔도 됨: 받은 키 파일(*adminsdk*.json)을 data에 넣기만
  const f = path.join(DATA, 'service-account.json');
  if (fs.existsSync(f)) return f;
  try { const k = fs.readdirSync(DATA).find(n => /adminsdk.*\.json$/i.test(n)); if (k) return path.join(DATA, k); } catch (e) {}
  return null;
}
const FB_DB_URL = process.env.CATC_FB_URL || 'https://catcqna-default-rtdb.firebaseio.com';   // 시험용으로만 바꿈
let saToken = null, saExp = 0, lastPublished = '';
function b64url(b) { return Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
async function getSaToken() {
  if (process.env.CATC_FB_TEST_TOKEN) return process.env.CATC_FB_TEST_TOKEN;
  if (saToken && Date.now() < saExp - 60000) return saToken;
  const sa = JSON.parse(fs.readFileSync(saFile(), 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email', aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = b64url(crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.private_key));
  const r = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + head + '.' + body + '.' + sig });
  const j = await r.json();
  if (!j.access_token) throw new Error('토큰 발급 실패: ' + JSON.stringify(j).slice(0, 200));
  saToken = j.access_token; saExp = Date.now() + (j.expires_in || 3600) * 1000;
  return saToken;
}
async function publishIP() {
  if (!saFile()) { if (lastPublished !== 'none') { log('IP 자동 등록 꺼짐 — data 폴더에 Firebase 키 파일 없음'); lastPublished = 'none'; } return; }
  try {
    const ip = (myIPs().find(a => a.startsWith('10.')) || myIPs()[0] || '');
    const tok = await getSaToken();
    const r = await fetch(FB_DB_URL + '/system/localServer.json?access_token=' + encodeURIComponent(tok), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ip, port: PORT, v: VERSION, updatedAt: Date.now() }) });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
    if (lastPublished !== ip) log('IP 자동 등록 완료: ' + ip + ' (카카오 버튼 go.html이 이 주소로 연결)');
    lastPublished = ip; sys.ipOk = Date.now(); sys.ipErr = '';
  } catch (e) { sys.ipErr = e.message; log('IP 자동 등록 실패(인터넷·키 확인):', e.message); lastPublished = ''; }
}
/* ===================== 전환 도구 =====================
   node server.js --import   : Firebase 전체를 받아 data\firebase_export_날짜.json 으로 저장, 지금 db.json은 backup\ 으로 옮김 → 다음 시작 때 그걸로 불러옴
   node server.js --cleanup  : Firebase에서 외부 강사 업로드 칸 + system/localServer 만 남기고 전부 지움(확인 입력 필요) */
function stamp() { const d = new Date(), z = n => String(n).padStart(2, '0'); return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '_' + z(d.getHours()) + z(d.getMinutes()); }
async function fbGetAll() {
  const tok = await getSaToken();
  const r = await fetch(FB_DB_URL + '/.json?access_token=' + encodeURIComponent(tok));
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r.json();
}
async function cliImport() {
  if (!saFile()) throw new Error('data 폴더에 Firebase 키 파일이 없습니다');
  console.log('Firebase 전체 데이터를 받는 중...');
  const all = await fbGetAll();
  if (JSON.stringify(keepTree(all)).length >= JSON.stringify(all || {}).length) {
    console.log('중단: Firebase가 이미 정리된 상태입니다(외부 강사 칸만 남음).');
    console.log('지금 가져오면 내부 서버의 교육생 데이터가 비게 되므로 아무것도 바꾸지 않았습니다.');
    return;
  }
  const name = 'firebase_export_' + stamp() + '.json';
  fs.writeFileSync(path.join(DATA, name), JSON.stringify(all));
  if (fs.existsSync(DB_FILE)) {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.renameSync(DB_FILE, path.join(BACKUP_DIR, 'db-before-import-' + stamp() + '.json'));
  }
  console.log('완료: data\\' + name + ' (' + Math.round(JSON.stringify(all).length / 1024) + 'KB)');
  console.log('이전 db.json 은 data\\backup 으로 옮겼습니다. 이제 start.bat 으로 서버를 켜면 새 데이터로 시작합니다.');
}
function keepTree(all) {                                 // 남길 칸만 골라낸 새 트리
  const { TWO_WAY, PUSH_ONLY } = require('./sync.js');
  const out = {};
  const put = (p, v) => { const ks = split(p); let c = out; for (let i = 0; i < ks.length - 1; i++) { c[ks[i]] = c[ks[i]] || {}; c = c[ks[i]]; } c[ks[ks.length - 1]] = v; };
  const walk = (node, qs, i, prefix) => {
    if (node === null || node === undefined) return;
    if (i === qs.length) { put(prefix.join('/'), node); return; }
    if (typeof node !== 'object') return;
    if (qs[i] === '*') Object.keys(node).forEach(k => walk(node[k], qs, i + 1, prefix.concat(k)));
    else walk(node[qs[i]], qs, i + 1, prefix.concat(qs[i]));
  };
  TWO_WAY.concat(PUSH_ONLY, ['system/localServer']).forEach(pat => walk(all, split(pat), 0, []));
  return out;
}
async function cliCleanup() {
  if (!saFile()) throw new Error('data 폴더에 Firebase 키 파일이 없습니다');
  console.log('Firebase 전체 데이터를 받는 중...');
  const all = await fbGetAll();
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const bk = path.join(BACKUP_DIR, 'firebase-before-cleanup-' + stamp() + '.json');
  fs.writeFileSync(bk, JSON.stringify(all));
  const keep = keepTree(all);
  const kb = n => Math.round(JSON.stringify(n || {}).length / 1024);
  console.log('');
  console.log('  지우기 전 Firebase 사본: ' + bk);
  console.log('  지금 Firebase: ' + kb(all) + 'KB  ->  정리 후: ' + kb(keep) + 'KB');
  console.log('  남기는 것: 외부 강사 업로드 칸(업로드 링크, 사전조사, 교재 목록), 과정명·기간·담임 이름, 휴일, 교수 연락처, 서버 주소');
  console.log('  지우는 것: 그 밖의 전부(교육생 명단·출결·질문·외출외박·생활관 등)');
  console.log('  ** 되돌릴 수 없습니다(위 사본으로만 복구 가능). 깃허브판 플랫폼은 이후 동작하지 않습니다. **');
  console.log('');
  const ans = await new Promise(ok => { const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout }); rl.question('  진행하려면 대문자로 DELETE 를 입력하세요: ', a => { rl.close(); ok(a.trim()); }); });
  if (ans !== 'DELETE') { console.log('취소했습니다. 아무것도 지우지 않았습니다.'); return; }
  const tok = await getSaToken();
  const r = await fetch(FB_DB_URL + '/.json?access_token=' + encodeURIComponent(tok), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(keep) });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  console.log('정리 완료. Firebase에는 외부 강사 업로드에 필요한 칸만 남았습니다.');
}

async function cliSetPassword() {                          // 강사 로그인 비밀번호 바꾸기(auth.json 에 해시만 저장)
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  const ask = q => new Promise(ok => rl.question(q, a => ok(a)));
  const a = (await ask('  새 비밀번호: ')).trim(), b = (await ask('  한 번 더: ')).trim();
  rl.close();
  if (!a || a !== b) { console.log('  두 번 입력한 비밀번호가 다르거나 비어 있습니다. 바꾸지 않았습니다.'); return; }
  const users = loadAuth(); users['admin@kac.com'] = sha256(a);
  fs.writeFileSync(AUTH_FILE, JSON.stringify(users, null, 2));
  console.log('  완료. 강사 플랫폼 로그인 비밀번호가 바뀌었습니다(서버 재시작 필요 없음).');
}

/* ===================== 실행 ===================== */
const MODE = process.argv[2] || '';
if (MODE === '--set-password') {
  cliSetPassword().then(() => process.exit(0), e => { console.log('실패: ' + e.message); process.exit(1); });
} else if (MODE === '--import' || MODE === '--cleanup') {
  (MODE === '--import' ? cliImport() : cliCleanup()).then(() => process.exit(0), e => { console.log('실패: ' + e.message); process.exit(1); });
} else {
  startServer();
  setTimeout(publishIP, 2000);
  setInterval(publishIP, 10 * 60 * 1000);
  setInterval(backup, 60 * 60 * 1000);
  setTimeout(backup, 5000);
  setInterval(extBackup, 60 * 60 * 1000);
  setInterval(saveStats, 10 * 60 * 1000);
  setTimeout(matDir, 3000); setInterval(matDir, 5 * 60 * 1000);
  cpuSample(); setInterval(cpuSample, 5000);
  diskSample(); setInterval(diskSample, 60 * 1000);
  setTimeout(hwSample, 5000); setInterval(hwSample, 10 * 60 * 1000);
  setInterval(exportCheck, 5000);
  setTimeout(pcInfoSave, 40000); setInterval(pcInfoSave, 60 * 1000);
  rollDay(); stDay.restarts = (stDay.restarts || 0) + 1;   // 오늘 서버가 (다시) 켜진 횟수
  setTimeout(extBackup, 8000);
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown); process.on('SIGHUP', shutdown);
  process.on('message', m => { if (m === 'stop') shutdown(); });
  /* [0.6] 원격 재시작: data\RESTART 파일이 생기면 저장 후 종료 → 지킴이(runner.js)가 3초 뒤 새 코드로 다시 켬 */
  setInterval(() => { const rf = path.join(DATA, 'RESTART'); if (fs.existsSync(rf)) { try { fs.unlinkSync(rf); } catch (e) {} console.log('재시작 요청 받음'); shutdown(); } }, 2000);   // 지킴이(runner.js)가 끄기 요청
  setInterval(() => { for (const c of clients) wsCtrl(c, 0x9, Buffer.alloc(0)); }, 25000);
  // 외부 강사 업로드 동기화(키 파일이 있을 때만)
  setTimeout(() => {
    if (!saFile()) { log('[동기화] 꺼짐 — Firebase 키 파일 없음'); return; }
    syncer = require('./sync.js').createSync({
      getDb: () => db, setAt, norm, stable, broadcast, scheduleSave, getToken: getSaToken, dbUrl: FB_DB_URL, log
    });
    const go = () => syncer.start().catch(e => { log('[동기화] 시작 실패(1분 뒤 다시):', e.message); setTimeout(go, 60000); });
    go();
  }, 3000);
}
function shutdown() { try { if (dirty) saveNow(); } catch (e) {} try { saveStats(); } catch (e) {} process.exit(0); }
