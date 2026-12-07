#!/usr/bin/env node
/*
 * Tree of Life — family tree website server.
 * Node.js + built-in node:sqlite (no external dependencies).
 *
 * Features:
 *  - Create/manage family trees
 *  - Members: photo, description, date of birth, date of death
 *  - Parent/child relationships
 *  - Root admin login (password: "1")
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { parseGedcom } = require('./gedcom.js');

const PORT = Number(process.env.PORT || 8642);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const UPLOAD_DIR = path.join(ROOT_DIR, 'uploads');
const DB_PATH = path.join(ROOT_DIR, 'tree-of-life.db');

const ROOT_PASSWORD_HASH = crypto.createHash('sha256').update('1').digest('hex');
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_PHOTO = 8 * 1024 * 1024; // 8 MB

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS trees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tree_id INTEGER NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  birth_date TEXT DEFAULT '',
  death_date TEXT DEFAULT '',
  photo TEXT DEFAULT '',
  father_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
  mother_id INTEGER REFERENCES members(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_members_tree ON members(tree_id);
`);

const sessions = new Map(); // token -> expiry

function makeToken() { return crypto.randomBytes(24).toString('hex'); }
function isAdmin(req) {
  const t = req.headers['x-admin-token'];
  if (!t) return false;
  const exp = sessions.get(t);
  if (!exp) return false;
  if (Date.now() > exp) { sessions.delete(t); return false; }
  return true;
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJSON(req, limit = 1024 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('BAD_JSON'); }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(res, filePath) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Не найдено'); return; }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size });
    fs.createReadStream(filePath).pipe(res);
  });
}

function memberJSON(r) {
  return {
    id: r.id, tree_id: r.tree_id, name: r.name, description: r.description,
    birth_date: r.birth_date, death_date: r.death_date, photo: r.photo,
    father_id: r.father_id, mother_id: r.mother_id,
  };
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = u.pathname;
  try {
    // ---------- API ----------
    if (p.startsWith('/api/')) {
      // POST /api/login  {password}
      if (p === '/api/login' && req.method === 'POST') {
        const b = await readJSON(req);
        const h = crypto.createHash('sha256').update(String(b.password ?? '')).digest('hex');
        if (h !== ROOT_PASSWORD_HASH) return sendJSON(res, 401, { error: 'Неверный пароль' });
        const token = makeToken();
        sessions.set(token, Date.now() + SESSION_TTL_MS);
        return sendJSON(res, 200, { token });
      }
      // POST /api/logout
      if (p === '/api/logout' && req.method === 'POST') {
        sessions.delete(req.headers['x-admin-token']);
        return sendJSON(res, 200, { ok: true });
      }
      // GET /api/check
      if (p === '/api/check' && req.method === 'GET') {
        return sendJSON(res, 200, { admin: isAdmin(req) });
      }
      // GET /api/trees
      if (p === '/api/trees' && req.method === 'GET') {
        const rows = db.prepare(`
          SELECT t.*, (SELECT COUNT(*) FROM members m WHERE m.tree_id = t.id) AS member_count
          FROM trees t ORDER BY t.created_at DESC`).all();
        return sendJSON(res, 200, rows);
      }
      // POST /api/trees  {name, description}
      if (p === '/api/trees' && req.method === 'POST') {
        const b = await readJSON(req);
        const name = String(b.name || '').trim().slice(0, 200);
        if (!name) return sendJSON(res, 400, { error: 'Укажите имя' });
        const info = db.prepare('INSERT INTO trees (name, description) VALUES (?, ?)')
          .run(name, String(b.description || '').slice(0, 2000));
        const row = db.prepare('SELECT * FROM trees WHERE id = ?').get(info.lastInsertRowid);
        return sendJSON(res, 201, row);
      }
      // GET /api/trees/:id  -> {tree, members}
      let mres = p.match(/^\/api\/trees\/(\d+)$/);
      if (mres && req.method === 'GET') {
        const tree = db.prepare('SELECT * FROM trees WHERE id = ?').get(Number(mres[1]));
        if (!tree) return sendJSON(res, 404, { error: 'Не найдено' });
        const members = db.prepare('SELECT * FROM members WHERE tree_id = ? ORDER BY id').all(tree.id).map(memberJSON);
        return sendJSON(res, 200, { tree, members });
      }
      // PUT /api/trees/:id
      mres = p.match(/^\/api\/trees\/(\d+)$/);
      if (mres && req.method === 'PUT') {
        const b = await readJSON(req);
        const info = db.prepare('UPDATE trees SET name = ?, description = ? WHERE id = ?')
          .run(String(b.name || '').trim().slice(0, 200), String(b.description || '').slice(0, 2000), Number(mres[1]));
        if (!info.changes) return sendJSON(res, 404, { error: 'Не найдено' });
        return sendJSON(res, 200, db.prepare('SELECT * FROM trees WHERE id = ?').get(Number(mres[1])));
      }
      // DELETE /api/trees/:id  (admin)
      mres = p.match(/^\/api\/trees\/(\d+)$/);
      if (mres && req.method === 'DELETE') {
        if (!isAdmin(req)) return sendJSON(res, 403, { error: 'Требуется вход root' });
        db.prepare('DELETE FROM trees WHERE id = ?').run(Number(mres[1]));
        return sendJSON(res, 200, { ok: true });
      }
      // POST /api/trees/:id/members
      mres = p.match(/^\/api\/trees\/(\d+)\/members$/);
      if (mres && req.method === 'POST') {
        const tree = db.prepare('SELECT * FROM trees WHERE id = ?').get(Number(mres[1]));
        if (!tree) return sendJSON(res, 404, { error: 'Древо не найдено' });
        const b = await readJSON(req);
        const name = String(b.name || '').trim().slice(0, 200);
        if (!name) return sendJSON(res, 400, { error: 'Укажите имя' });
        const info = db.prepare(`INSERT INTO members (tree_id, name, description, birth_date, death_date, father_id, mother_id)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(tree.id, name, String(b.description || '').slice(0, 5000),
            String(b.birth_date || '').slice(0, 40), String(b.death_date || '').slice(0, 40),
            b.father_id || null, b.mother_id || null);
        return sendJSON(res, 201, memberJSON(db.prepare('SELECT * FROM members WHERE id = ?').get(info.lastInsertRowid)));
      }
      // GET /api/members/:id
      mres = p.match(/^\/api\/members\/(\d+)$/);
      if (mres && req.method === 'GET') {
        const r = db.prepare('SELECT * FROM members WHERE id = ?').get(Number(mres[1]));
        if (!r) return sendJSON(res, 404, { error: 'Не найдено' });
        return sendJSON(res, 200, memberJSON(r));
      }
      // PUT /api/members/:id
      mres = p.match(/^\/api\/members\/(\d+)$/);
      if (mres && req.method === 'PUT') {
        const cur = db.prepare('SELECT * FROM members WHERE id = ?').get(Number(mres[1]));
        if (!cur) return sendJSON(res, 404, { error: 'Не найдено' });
        const b = await readJSON(req);
        db.prepare(`UPDATE members SET name=?, description=?, birth_date=?, death_date=?, father_id=?, mother_id=? WHERE id=?`)
          .run(
            b.name !== undefined ? String(b.name).trim().slice(0, 200) : cur.name,
            b.description !== undefined ? String(b.description).slice(0, 5000) : cur.description,
            b.birth_date !== undefined ? String(b.birth_date).slice(0, 40) : cur.birth_date,
            b.death_date !== undefined ? String(b.death_date).slice(0, 40) : cur.death_date,
            b.father_id !== undefined ? (b.father_id || null) : cur.father_id,
            b.mother_id !== undefined ? (b.mother_id || null) : cur.mother_id,
            cur.id);
        return sendJSON(res, 200, memberJSON(db.prepare('SELECT * FROM members WHERE id = ?').get(cur.id)));
      }
      // DELETE /api/members/:id  (admin)
      mres = p.match(/^\/api\/members\/(\d+)$/);
      if (mres && req.method === 'DELETE') {
        if (!isAdmin(req)) return sendJSON(res, 403, { error: 'Требуется вход root' });
        const r = db.prepare('SELECT * FROM members WHERE id = ?').get(Number(mres[1]));
        if (r) {
          if (r.photo) fs.promises.unlink(path.join(UPLOAD_DIR, path.basename(r.photo))).catch(() => {});
          db.prepare('DELETE FROM members WHERE id = ?').run(r.id);
        }
        return sendJSON(res, 200, { ok: true });
      }
      // POST /api/members/:id/photo  (raw body, content-type = image mime)
      mres = p.match(/^\/api\/members\/(\d+)\/photo$/);
      if (mres && req.method === 'POST') {
        const r = db.prepare('SELECT * FROM members WHERE id = ?').get(Number(mres[1]));
        if (!r) return sendJSON(res, 404, { error: 'Не найдено' });
        const ct = (req.headers['content-type'] || '').split(';')[0].trim();
        const extMap = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };
        const ext = extMap[ct];
        if (!ext) return sendJSON(res, 415, { error: 'Неподдерживаемый формат изображения' });
        const buf = await readBody(req, MAX_PHOTO);
        if (!buf.length) return sendJSON(res, 400, { error: 'Пустое фото' });
        const fname = `m${r.id}_${Date.now()}${ext}`;
        fs.writeFileSync(path.join(UPLOAD_DIR, fname), buf);
        if (r.photo) fs.promises.unlink(path.join(UPLOAD_DIR, path.basename(r.photo))).catch(() => {});
        db.prepare('UPDATE members SET photo = ? WHERE id = ?').run(fname, r.id);
        return sendJSON(res, 200, { photo: fname });
      }
      // POST /api/import-gedcom  {name, gedcom}  — import a GEDCOM (.ged) file
      if (p === '/api/import-gedcom' && req.method === 'POST') {
        const b = await readJSON(req, 32 * 1024 * 1024);
        const text = String(b.gedcom || '');
        if (!text.trim()) return sendJSON(res, 400, { error: 'Файл пуст' });
        const parsed = parseGedcom(text);
        if (!parsed.individuals.size) return sendJSON(res, 400, { error: 'В файле не найдено ни одной персоны (INDI)' });
        const name = String(b.name || '').trim().slice(0, 200) || 'Импортированное древо';
        const info = db.prepare('INSERT INTO trees (name, description) VALUES (?, ?)')
          .run(name, `Импорт GEDCOM · персон: ${parsed.individuals.size} · семей: ${parsed.families.size}`);
        const treeId = info.lastInsertRowid;
        const idMap = new Map(); // gedcom xref -> member rowid
        db.exec('BEGIN');
        try {
          const ins = db.prepare(`INSERT INTO members (tree_id, name, description, birth_date, death_date)
            VALUES (?, ?, ?, ?, ?)`);
          for (const ind of parsed.individuals.values()) {
            const r = ins.run(treeId,
              (ind.name || '(без имени)').slice(0, 200),
              String(ind.note || '').slice(0, 5000),
              String(ind.birth || '').slice(0, 40),
              String(ind.death || '').slice(0, 40));
            idMap.set(ind.xref, Number(r.lastInsertRowid));
          }
          const upd = db.prepare('UPDATE members SET father_id = ?, mother_id = ? WHERE id = ?');
          for (const fam of parsed.families.values()) {
            const f = fam.husb ? idMap.get(fam.husb) : null;
            const m = fam.wife ? idMap.get(fam.wife) : null;
            if (!f && !m) continue;
            for (const childXref of fam.chil) {
              const cid = idMap.get(childXref);
              if (cid) upd.run(f || null, m || null, cid);
            }
          }
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
        return sendJSON(res, 201, { id: treeId, name, members: idMap.size, families: parsed.families.size });
      }
      return sendJSON(res, 404, { error: 'Не найдено' });
    }

    // ---------- static ----------
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    if (p === '/' || p === '/index.html') return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'));
    if (p.startsWith('/uploads/')) {
      const f = path.normalize(path.join(UPLOAD_DIR, p.slice('/uploads/'.length)));
      if (!f.startsWith(UPLOAD_DIR)) { res.writeHead(403); return res.end(); }
      return serveStatic(res, f);
    }
    const f = path.normalize(path.join(PUBLIC_DIR, p));
    if (f.startsWith(PUBLIC_DIR) && fs.existsSync(f) && fs.statSync(f).isFile()) return serveStatic(res, f);
    res.writeHead(404); res.end('Не найдено');
  } catch (err) {
    if (err.message === 'BODY_TOO_LARGE') return sendJSON(res, 413, { error: 'Файл слишком большой' });
    if (err.message === 'BAD_JSON') return sendJSON(res, 400, { error: 'Некорректный JSON' });
    console.error(err);
    sendJSON(res, 500, { error: 'Внутренняя ошибка сервера' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Tree of Life running at http://${HOST}:${PORT}`);
});