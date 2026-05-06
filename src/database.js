import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/** @type {Database.Database | null} */
let db = null;

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  duration_min INTEGER NOT NULL,
  price_rub INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS masters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS master_services (
  master_id TEXT NOT NULL REFERENCES masters(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  PRIMARY KEY (master_id, service_id)
);

CREATE TABLE IF NOT EXISTS schedule_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  work_start_h INTEGER NOT NULL DEFAULT 10,
  work_end_h INTEGER NOT NULL DEFAULT 18,
  days_ahead INTEGER NOT NULL DEFAULT 5,
  exclude_weekdays TEXT NOT NULL DEFAULT '[0]'
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  username TEXT,
  client_name TEXT NOT NULL,
  service_id TEXT NOT NULL REFERENCES services(id),
  master_id TEXT NOT NULL REFERENCES masters(id),
  start_iso TEXT NOT NULL,
  duration_min INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bookings_user_active ON bookings(user_id, status);
CREATE INDEX IF NOT EXISTS idx_bookings_master_time ON bookings(master_id, start_iso, status);
`;

function padDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function ruWeekdayShort(d) {
  const names = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  return names[d.getDay()];
}

function mapBooking(row) {
  if (!row) return undefined;
  return {
    id: String(row.id),
    userId: row.user_id,
    username: row.username ?? undefined,
    clientName: row.client_name,
    serviceId: row.service_id,
    masterId: row.master_id,
    startIso: row.start_iso,
    durationMin: row.duration_min,
    status: row.status,
    createdAt: row.created_at,
  };
}

function seedIfEmpty(database) {
  const count = database.prepare('SELECT COUNT(*) AS c FROM services').get().c;
  if (count > 0) return;

  const seed = database.transaction(() => {
    database.prepare(`
      INSERT OR IGNORE INTO schedule_config (id, work_start_h, work_end_h, days_ahead, exclude_weekdays)
      VALUES (1, 10, 18, 5, '[0]')
    `).run();

    const services = [
      ['cut', 'Стрижка', 60, 1500],
      ['beard', 'Борода', 45, 900],
      ['combo', 'Стрижка + борода', 90, 2200],
    ];
    const insSvc = database.prepare(
      'INSERT INTO services (id, name, duration_min, price_rub, active) VALUES (?, ?, ?, ?, 1)',
    );
    for (const row of services) insSvc.run(...row);

    const masters = [
      ['alex', 'Алексей'],
      ['dima', 'Дмитрий'],
    ];
    const insM = database.prepare(
      'INSERT INTO masters (id, name, active) VALUES (?, ?, 1)',
    );
    for (const row of masters) insM.run(...row);

    const links = [
      ['alex', 'cut'],
      ['alex', 'beard'],
      ['alex', 'combo'],
      ['dima', 'cut'],
      ['dima', 'combo'],
    ];
    const insL = database.prepare(
      'INSERT INTO master_services (master_id, service_id) VALUES (?, ?)',
    );
    for (const row of links) insL.run(...row);
  });

  seed();
}

/**
 * Инициализация БД. Путь: переменная DATABASE_PATH в .env (относительно cwd).
 */
export function initDatabase() {
  const rawPath =
    process.env.DATABASE_PATH?.trim() || path.join('data', 'barbershop.db');
  const resolved = path.isAbsolute(rawPath)
    ? rawPath
    : path.resolve(process.cwd(), rawPath);

  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  db = new Database(resolved);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  seedIfEmpty(db);
  console.log('БД:', resolved);
}

export function getDb() {
  if (!db) throw new Error('БД не инициализирована: вызовите initDatabase()');
  return db;
}

/** Список активных услуг (для меню и FAQ). */
export function listServices() {
  return getDb()
    .prepare(
      `SELECT id, name,
              duration_min AS durationMin,
              price_rub AS priceRub
       FROM services WHERE active = 1 ORDER BY id`,
    )
    .all();
}

export function serviceById(id) {
  return getDb()
    .prepare(
      `SELECT id, name,
              duration_min AS durationMin,
              price_rub AS priceRub
       FROM services WHERE id = ? AND active = 1`,
    )
    .get(id);
}

export function masterById(id) {
  return getDb()
    .prepare(
      'SELECT id, name FROM masters WHERE id = ? AND active = 1',
    )
    .get(id);
}

/** Мастера, выполняющие услугу. */
export function mastersForService(serviceId) {
  return getDb()
    .prepare(
      `SELECT m.id, m.name FROM masters m
       INNER JOIN master_services ms ON ms.master_id = m.id
       WHERE ms.service_id = ? AND m.active = 1
       ORDER BY m.id`,
    )
    .all(serviceId);
}

function getScheduleConfig() {
  const row = getDb()
    .prepare('SELECT work_start_h, work_end_h, days_ahead, exclude_weekdays FROM schedule_config WHERE id = 1')
    .get();
  if (!row) {
    return {
      work_start_h: 10,
      work_end_h: 18,
      days_ahead: 5,
      exclude_weekdays: [0],
    };
  }
  let exclude = [0];
  try {
    exclude = JSON.parse(row.exclude_weekdays);
    if (!Array.isArray(exclude)) exclude = [0];
  } catch {
    exclude = [0];
  }
  return {
    work_start_h: row.work_start_h,
    work_end_h: row.work_end_h,
    days_ahead: row.days_ahead,
    exclude_weekdays: exclude,
  };
}

/**
 * Шаблоны слотов по активным мастерам и настройке расписания из БД.
 */
export function generateSlotTemplates(fromDate = new Date()) {
  const masters = getDb()
    .prepare('SELECT id, name FROM masters WHERE active = 1 ORDER BY id')
    .all();
  const cfg = getScheduleConfig();
  const exclude = new Set(cfg.exclude_weekdays);

  const slots = [];
  const base = new Date(fromDate);
  base.setHours(0, 0, 0, 0);

  for (let delta = 0; delta < cfg.days_ahead; delta++) {
    const day = new Date(base);
    day.setDate(base.getDate() + delta);
    if (exclude.has(day.getDay())) continue;

    const labelDay = `${ruWeekdayShort(day)}, ${padDate(day)}`;

    for (let h = cfg.work_start_h; h < cfg.work_end_h; h++) {
      const start = new Date(day);
      start.setHours(h, 0, 0, 0);
      const iso = start.toISOString();

      for (const m of masters) {
        slots.push({
          masterId: m.id,
          startIso: iso,
          label: `${labelDay}, ${String(h).padStart(2, '0')}:00 — ${m.name}`,
        });
      }
    }
  }

  return slots;
}

export function createBooking(payload) {
  const database = getDb();
  const stmt = database.prepare(`
    INSERT INTO bookings (user_id, username, client_name, service_id, master_id, start_iso, duration_min, status)
    VALUES (@userId, @username, @clientName, @serviceId, @masterId, @startIso, @durationMin, 'active')
  `);
  const info = stmt.run({
    userId: payload.userId,
    username: payload.username ?? null,
    clientName: payload.clientName,
    serviceId: payload.serviceId,
    masterId: payload.masterId,
    startIso: payload.startIso,
    durationMin: payload.durationMin,
  });
  return getBooking(String(info.lastInsertRowid));
}

export function getBooking(id) {
  const row = getDb()
    .prepare(
      `SELECT id, user_id, username, client_name, service_id, master_id,
              start_iso, duration_min, status, created_at
       FROM bookings WHERE id = ?`,
    )
    .get(id);
  return mapBooking(row);
}

export function activeBookingsForUser(userId) {
  const rows = getDb()
    .prepare(
      `SELECT id, user_id, username, client_name, service_id, master_id,
              start_iso, duration_min, status, created_at
       FROM bookings
       WHERE user_id = ? AND status = 'active'
       ORDER BY start_iso ASC`,
    )
    .all(userId);
  return rows.map(mapBooking);
}

export function cancelBooking(id) {
  const database = getDb();
  const existing = getBooking(id);
  if (!existing || existing.status !== 'active') return null;
  database
    .prepare(`UPDATE bookings SET status = 'cancelled' WHERE id = ? AND status = 'active'`)
    .run(id);
  return getBooking(id);
}

export function rescheduleBooking(id, newStartIso, newMasterId, newDurationMin) {
  const database = getDb();
  const existing = getBooking(id);
  if (!existing || existing.status !== 'active') return null;
  database
    .prepare(
      `UPDATE bookings SET start_iso = ?, master_id = ?, duration_min = ?
       WHERE id = ? AND status = 'active'`,
    )
    .run(newStartIso, newMasterId, newDurationMin, id);
  return getBooking(id);
}

export function slotOccupied(masterId, startIso, durationMin, excludeBookingId) {
  const rows = getDb()
    .prepare(
      `SELECT id, start_iso, duration_min FROM bookings
       WHERE master_id = ? AND status = 'active'`,
    )
    .all(masterId);

  const start = new Date(startIso).getTime();
  const end = start + durationMin * 60 * 1000;

  return rows.some((b) => {
    if (excludeBookingId != null && String(b.id) === String(excludeBookingId))
      return false;
    const bs = new Date(b.start_iso).getTime();
    const be = bs + b.duration_min * 60 * 1000;
    return start < be && end > bs;
  });
}

const WEEKDAY_RU = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

/** Блоки «Список услуг» и «FAQ» для пользовательского сообщения к LLM. */
export function buildAiContextBlock() {
  const cfg = getScheduleConfig();
  const closed = cfg.exclude_weekdays
    .map((d) => WEEKDAY_RU[d] ?? String(d))
    .join(', ');
  const services = listServices();
  const masters = getDb()
    .prepare('SELECT id, name FROM masters WHERE active = 1 ORDER BY id')
    .all();

  const svcLines = services.map(
    (s) =>
      `- id="${s.id}" ${s.name}, ${s.durationMin} мин, ${s.priceRub} ₽`,
  );

  const address =
    process.env.BARBERSHOP_ADDRESS?.trim() || 'ул. Примерная, 1 (демо).';

  const shopName = process.env.BARBERSHOP_NAME?.trim() || 'Барбершоп';

  const masterLines = masters.map((m) => {
    const svcIds = getDb()
      .prepare(
        'SELECT service_id FROM master_services WHERE master_id = ? ORDER BY service_id',
      )
      .all(m.id)
      .map((r) => r.service_id);
    return `- id="${m.id}" ${m.name}; услуги по id: ${svcIds.join(', ') || '—'}`;
  });

  const faqLines = [
    `Название салона: «${shopName}».`,
    `Адрес: ${address}`,
    `Режим работы: каждый день, кроме ${closed || '—'}, с ${cfg.work_start_h}:00 до ${cfg.work_end_h}:00.`,
    'Запись только через интерфейс бота: услуга → мастер → дата и время из доступных слотов.',
    'Мастера:',
    ...masterLines,
  ];

  return ['Список услуг:', ...svcLines, '', 'FAQ:', ...faqLines].join('\n');
}
