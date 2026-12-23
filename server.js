const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const { renderPbxReportPng, sendTelegramPhoto, buildTelegramCaption } = require('./telegram-report');

// Server to'xtab qolmasligi uchun barcha kutilmagan xatolarni ushlab qolish (Crash-Proof)
process.on('uncaughtException', (err) => {
  console.warn('[Ogohlantirish: Uncaught Exception ushlandi]:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.warn('[Ogohlantirish: Unhandled Rejection ushlandi]:', reason?.message || reason);
});

// 1. .env faylini o'qish (tashqi kutubxonasiz ham ishlaydi)
loadEnv();

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

function todayISO() {
  const d = new Date();
  const tashkentMs = d.getTime() + (5 * 3600000);
  return new Date(tashkentMs).toISOString().split('T')[0];
}


const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json'
};

// PostgreSQL kutubxonasi (mavjud bo'lsa)
let pg = null;
try {
  pg = require('pg');
} catch (e) {
  // pg o'rnatilmagan bo'lsa ogohlantirishsiz o'tadi
}

let sharedPool = null;
let dbConnectionLogged = false;

function getDbPool() {
  if (!sharedPool && process.env.DATABASE_URL && pg) {
    try {
      sharedPool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 15,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 3000
      });
      sharedPool.on('error', (err) => {
        console.error('[PostgreSQL Pool xatosi]:', err.message);
      });
      sharedPool.query('SELECT 1').then(() => {
        if (!dbConnectionLogged) {
          console.log('[PostgreSQL]: Ma\'lumotlar bazasiga muvaffaqiyatli ulandi.');
          dbConnectionLogged = true;
        }
      }).catch((err) => {
        if (!dbConnectionLogged) {
          console.warn('[PostgreSQL]: Bazasiga ulanish kutilmoqda (' + err.message + '). Barcha amallar lokal data/ omborida xavfsiz bajariladi.');
          dbConnectionLogged = true;
        }
      });
    } catch (e) {
      console.error('[getDbPool]:', e.message);
    }
  }
  return sharedPool;
}

async function ensureDatabaseSchema() {
  // 1. data/ papkasi va admins.json borligini kafolatlash
  try {
    const dataDir = path.join(ROOT, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    const adminsPath = path.join(dataDir, 'admins.json');
    let currentAdmins = [];
    if (fs.existsSync(adminsPath)) {
      try { currentAdmins = JSON.parse(fs.readFileSync(adminsPath, 'utf8')) || []; } catch (_) { }
    }
    const hasAdminRoot = currentAdmins.some(a => String(a.login || '').toLowerCase() === 'admin@aloqapro.uz');
    const hasAdminSimple = currentAdmins.some(a => String(a.login || '').toLowerCase() === 'admin');
    let changed = false;
    if (!hasAdminRoot) {
      currentAdmins.push({
        id: 'admin_root',
        user_id: 'admin_root',
        name: 'Administrator',
        login: 'admin@aloqapro.uz',
        role: 'admin'
      });
      changed = true;
    }
    if (!hasAdminSimple) {
      currentAdmins.push({
        id: 'admin_simple',
        user_id: 'admin_simple',
        name: 'Administrator',
        login: 'admin',
        role: 'admin'
      });
      changed = true;
    }
    if (changed) {
      fs.writeFileSync(adminsPath, JSON.stringify(currentAdmins, null, 2), 'utf8');
      console.log('[System]: data/admins.json avtomatik tayyorlandi (admin va admin@aloqapro.uz).');
    }
  } catch (err) {
    console.warn('[ensureDatabaseSchema] admins.json yaratishda ogohlantirish:', err.message);
  }

  const pool = getDbPool();
  if (!pool) return;
  await ensureSamarkandCallsTable(pool);
  try {
    const schemaFile = path.join(ROOT, 'schema.sql');
    if (fs.existsSync(schemaFile)) {
      const schemaSql = fs.readFileSync(schemaFile, 'utf8');
      await pool.query(schemaSql);
      console.log('[PostgreSQL]: schema.sql bo\'yicha barcha jadvallar va funksiyalar faollashtirildi.');
    }

    await pool.query(`
      -- 1. Chet kalitlar (Foreign Keys) va cheklovlarni bo'shatish
      ALTER TABLE public.attendance DROP CONSTRAINT IF EXISTS attendance_employee_id_fkey;
      ALTER TABLE public.calls DROP CONSTRAINT IF EXISTS calls_employee_id_fkey;
      ALTER TABLE public.kpi_bonuses DROP CONSTRAINT IF EXISTS kpi_bonuses_employee_id_fkey;
      ALTER TABLE public.feedback DROP CONSTRAINT IF EXISTS feedback_employee_id_fkey;
      ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_employee_id_fkey;
      ALTER TABLE public.lunch_plans DROP CONSTRAINT IF EXISTS lunch_plans_employee_id_fkey;
      ALTER TABLE public.employee_leaves DROP CONSTRAINT IF EXISTS employee_leaves_employee_id_fkey;
      ALTER TABLE public.face_profiles DROP CONSTRAINT IF EXISTS face_profiles_employee_id_fkey;
      ALTER TABLE public.employees DROP CONSTRAINT IF EXISTS employees_user_id_key;
      ALTER TABLE public.employees DROP CONSTRAINT IF EXISTS employees_user_id_fkey;
      ALTER TABLE public.admins DROP CONSTRAINT IF EXISTS admins_user_id_key;
      ALTER TABLE public.admins DROP CONSTRAINT IF EXISTS admins_user_id_fkey;

      -- 2. EMPLOYEES: id va user_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.employees ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.employees ALTER COLUMN user_id DROP NOT NULL; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.employees ALTER COLUMN user_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS password TEXT;
      ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS operator_number TEXT;
      ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS pbx_extension TEXT;
      ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS pbx_branch TEXT DEFAULT 'tashkent';
      ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

      -- 3. EMPLOYEE_LEAVES: id va employee_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.employee_leaves ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.employee_leaves ALTER COLUMN employee_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;

      -- 4. ATTENDANCE: id va employee_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.attendance ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.attendance ALTER COLUMN employee_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;

      -- 5. FEEDBACK: id va employee_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.feedback ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.feedback ALTER COLUMN employee_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;

      -- 6. NOTIFICATIONS: id va employee_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.notifications ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.notifications ALTER COLUMN employee_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;

      -- 7. LUNCH_PLANS: id va employee_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.lunch_plans ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.lunch_plans ALTER COLUMN employee_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;

      -- 8. KPI_BONUSES: id va employee_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.kpi_bonuses ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.kpi_bonuses ALTER COLUMN employee_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;

      -- 9. FACE_PROFILES: id va employee_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.face_profiles ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.face_profiles ALTER COLUMN employee_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;

      -- 10. CALLS: id va employee_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.calls ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.calls ALTER COLUMN employee_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      ALTER TABLE public.calls ADD COLUMN IF NOT EXISTS employee_name TEXT;
      ALTER TABLE public.calls ADD COLUMN IF NOT EXISTS rating NUMERIC;
      ALTER TABLE public.calls ADD COLUMN IF NOT EXISTS rating_comment TEXT;

      -- 10-B. SAMARKAND_CALLS jadvali va indekslari
      CREATE TABLE IF NOT EXISTS public.samarkand_calls (
        id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        call_id TEXT UNIQUE,
        caller TEXT,
        callee TEXT,
        operator_number TEXT,
        employee_id TEXT,
        employee_name TEXT,
        direction TEXT DEFAULT 'in',
        status TEXT NOT NULL DEFAULT 'missed',
        duration INTEGER NOT NULL DEFAULT 0,
        talk_time INTEGER NOT NULL DEFAULT 0,
        record_url TEXT,
        rating NUMERIC,
        rating_comment TEXT,
        raw_data JSONB,
        call_date DATE NOT NULL DEFAULT CURRENT_DATE,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_samarkand_calls_call_date ON public.samarkand_calls(call_date);
      CREATE INDEX IF NOT EXISTS idx_samarkand_calls_operator_number ON public.samarkand_calls(operator_number);
      CREATE INDEX IF NOT EXISTS idx_samarkand_calls_employee_id ON public.samarkand_calls(employee_id);
      CREATE INDEX IF NOT EXISTS idx_samarkand_calls_status ON public.samarkand_calls(status);
      CREATE INDEX IF NOT EXISTS idx_samarkand_calls_started_at ON public.samarkand_calls(started_at);

      -- 10-C. Samarqand qo'ng'iroqlarini faqat Toshkent xodimlaridan tozalash (Samarqand xodimlarini saqlab qolish)
      UPDATE public.samarkand_calls sc
      SET employee_id = NULL, employee_name = NULL
      WHERE sc.employee_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.employees e
          WHERE e.id = sc.employee_id AND e.pbx_branch = 'samarkand' AND e.active = true
        );

      -- 11. SETTINGS: primary key ni key ustuniga ko'chirish va id ni ixtiyoriy qilish
      ALTER TABLE public.settings DROP CONSTRAINT IF EXISTS settings_pkey CASCADE;
      DO $$ BEGIN ALTER TABLE public.settings ALTER COLUMN id DROP NOT NULL; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.settings ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      ALTER TABLE public.settings DROP CONSTRAINT IF EXISTS settings_key_pk;
      ALTER TABLE public.settings ADD CONSTRAINT settings_key_pk PRIMARY KEY (key);

      -- 12. ADMINS: id va user_id ni TEXT ga o'tkazish
      DO $$ BEGIN ALTER TABLE public.admins ALTER COLUMN id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.admins ALTER COLUMN user_id DROP NOT NULL; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      DO $$ BEGIN ALTER TABLE public.admins ALTER COLUMN user_id TYPE TEXT; EXCEPTION WHEN OTHERS THEN NULL; END; $$;
      ALTER TABLE public.admins ADD COLUMN IF NOT EXISTS password TEXT;
      CREATE INDEX IF NOT EXISTS idx_calls_caller ON public.calls(caller);
      CREATE INDEX IF NOT EXISTS idx_calls_callee ON public.calls(callee);
      CREATE INDEX IF NOT EXISTS idx_calls_direction ON public.calls(direction);
      CREATE INDEX IF NOT EXISTS idx_calls_stats_perf ON public.calls(call_date, status, duration);
      CREATE INDEX IF NOT EXISTS idx_calls_call_date ON public.calls(call_date);
      CREATE INDEX IF NOT EXISTS idx_calls_operator_number ON public.calls(operator_number);
      CREATE INDEX IF NOT EXISTS idx_calls_status ON public.calls(status);
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM public.admins WHERE LOWER(login) = 'admin@aloqapro.uz') THEN
          INSERT INTO public.admins (id, user_id, name, login, active)
          VALUES (gen_random_uuid(), gen_random_uuid(), 'Administrator', 'admin@aloqapro.uz', true);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM public.admins WHERE LOWER(login) = 'admin') THEN
          INSERT INTO public.admins (id, user_id, name, login, active)
          VALUES (gen_random_uuid(), gen_random_uuid(), 'Administrator', 'admin', true);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM public.admins WHERE LOWER(login) = 'umirbekovdiyorbek@gmail.com') THEN
          INSERT INTO public.admins (id, user_id, name, login, active)
          VALUES (gen_random_uuid(), gen_random_uuid(), 'Administrator (Diyorbek)', 'umirbekovdiyorbek@gmail.com', true);
        END IF;
      END $$;

      -- 1. Inactive (ishdan ketgan) xodimlardan operator raqamlarini tozalash
      UPDATE public.employees
      SET operator_number = NULL, pbx_extension = NULL
      WHERE active = false AND (operator_number IS NOT NULL OR pbx_extension IS NOT NULL);

      -- 2. Agar bitta filialda bitta operator raqamiga bir nechta active xodim birikib qolsa, faqat oxirgisida qoldirish
      UPDATE public.employees e1
      SET operator_number = NULL, pbx_extension = NULL
      WHERE active = true
        AND operator_number IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.employees e2
          WHERE e2.active = true
            AND COALESCE(e2.pbx_branch, 'tashkent') = COALESCE(e1.pbx_branch, 'tashkent')
            AND (e2.operator_number = e1.operator_number OR e2.pbx_extension = e1.operator_number)
            AND e2.id <> e1.id
            AND (COALESCE(e2.updated_at, e2.created_at) > COALESCE(e1.updated_at, e1.created_at))
        );

      -- 3. Mavjud dublikat xabar/fikrlarni tozalash (bir xil xodim, bir xil matn, 30 soniya ichida)
      DELETE FROM public.feedback f1
      USING public.feedback f2
      WHERE f1.employee_id = f2.employee_id
        AND f1.message = f2.message
        AND f1.id <> f2.id
        AND (
          f1.created_at > f2.created_at
          OR (f1.created_at = f2.created_at AND f1.id > f2.id)
        )
        AND ABS(EXTRACT(EPOCH FROM (f1.created_at - f2.created_at))) < 30;

      -- 4. Mavjud dublikat bildirishnomalarni tozalash
      DELETE FROM public.notifications n1
      USING public.notifications n2
      WHERE n1.employee_id = n2.employee_id
        AND n1.title = n2.title
        AND n1.body = n2.body
        AND n1.id <> n2.id
        AND (
          n1.sent_at > n2.sent_at
          OR (n1.sent_at = n2.sent_at AND n1.id > n2.id)
        )
        AND ABS(EXTRACT(EPOCH FROM (n1.sent_at - n2.sent_at))) < 30;
    `);
    console.log('[Database]: PostgreSQL sxemasi va administratorlar to\'liq tayyor.');

    // Lokal JSON dagi dublikatlarni tozalash
    try {
      const fbList = readJsonData('feedback.json', []);
      const uniqueFb = [];
      const seenFb = new Set();
      fbList.forEach(item => {
        const key = `${item.employee_id || ''}_${item.message || ''}_${String(item.created_at || '').substring(0, 16)}`;
        if (!seenFb.has(key)) {
          seenFb.add(key);
          uniqueFb.push(item);
        }
      });
      if (uniqueFb.length !== fbList.length) writeJsonData('feedback.json', uniqueFb);

      const notifList = readJsonData('notifications.json', []);
      const uniqueNotif = [];
      const seenNotif = new Set();
      notifList.forEach(item => {
        const key = `${item.employee_id || ''}_${item.title || ''}_${item.body || ''}_${String(item.sent_at || '').substring(0, 16)}`;
        if (!seenNotif.has(key)) {
          seenNotif.add(key);
          uniqueNotif.push(item);
        }
      });
      if (uniqueNotif.length !== notifList.length) writeJsonData('notifications.json', uniqueNotif);
    } catch (_) {}

    // Agar PostgreSQL da xodimlar soni 0 bo'lsa, employees.json dan avtomatik ko'chirish
    try {
      const dbEmpCheck = await pool.query('SELECT COUNT(*)::int AS cnt FROM public.employees');
      if (Number(dbEmpCheck.rows[0]?.cnt || 0) === 0) {
        const localEmps = readJsonData('employees.json', []);
        for (const le of localEmps) {
          if (!le.name) continue;
          const empId = String(le.id || `emp_${Date.now()}_${Math.random().toString(36).substring(2,6)}`);
          const empUid = String(le.user_id || empId);
          await pool.query(`
            INSERT INTO public.employees (id, user_id, name, login, password, kpi_type, operator_number, pbx_extension, active, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, now()), now())
            ON CONFLICT DO NOTHING;
          `, [
            empId,
            empUid,
            le.name,
            le.login || (empId + '@aloqapro.uz'),
            le.password || '123456',
            le.kpi_type || 'junior',
            le.operator_number || null,
            le.pbx_extension || le.operator_number || null,
            le.active !== false,
            le.created_at || null
          ]).catch(e => console.warn('[emp migration err]:', e.message));
        }
        if (localEmps.length > 0) {
          console.log(`[Auto-Migrate]: ${localEmps.length} ta xodim employees.json dan PostgreSQL ga yuklandi.`);
        }
      }
    } catch (migErr) {
      console.warn('[Emp auto-migration error]:', migErr.message);
    }

    // Agar PostgreSQL da employee_leaves soni 0 bo'lsa, employee_leaves.json dan avtomatik ko'chirish
    try {
      const dbLeaveCheck = await pool.query('SELECT COUNT(*)::int AS cnt FROM public.employee_leaves');
      if (Number(dbLeaveCheck.rows[0]?.cnt || 0) === 0) {
        const localLeaves = readJsonData('employee_leaves.json', []);
        for (const l of localLeaves) {
          if (!l.employee_id || !l.leave_start_date || !l.return_date) continue;
          const lId = String(l.id || `leave_${Date.now()}_${Math.random().toString(36).substring(2,6)}`);
          await pool.query(
            'INSERT INTO public.employee_leaves (id, employee_id, leave_start_date, return_date, created_at) VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now())) ON CONFLICT DO NOTHING',
            [lId, l.employee_id, l.leave_start_date, l.return_date, l.created_at || null]
          ).catch(() => {});
        }
        if (localLeaves.length > 0) {
          console.log(`[Auto-Migrate]: ${localLeaves.length} ta ta'til yozuvi employee_leaves.json dan PostgreSQL ga yuklandi.`);
        }
      }
    } catch (_) {}

    // Agar PostgreSQL da settings bo'sh bo'lsa, settings.json dan avtomatik ko'chirish
    try {
      const dbSetCheck = await pool.query('SELECT COUNT(*)::int AS cnt FROM public.settings');
      if (Number(dbSetCheck.rows[0]?.cnt || 0) === 0) {
        const localSettings = readJsonData('settings.json', []);
        for (const s of localSettings) {
          if (!s.key) continue;
          await pool.query(
            'INSERT INTO public.settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
            [s.key, typeof s.value === 'object' ? JSON.stringify(s.value) : String(s.value || '')]
          ).catch(() => {});
        }
      }
    } catch (_) {}

    // 6. Bugungi noto'g'ri/sinov davomat yozuvlarini tozalash (start_time bo'lmagan yoki bir vaqtda 09:03 da soxta yozilganlar)
    try {
      const cleanRes = await pool.query(`
        DELETE FROM public.attendance
        WHERE work_date = CURRENT_DATE
          AND (
            start_time IS NULL
            OR (start_time = '09:03:00' AND work_seconds = 29056)
          )
      `);
      if (cleanRes && cleanRes.rowCount > 0) {
        console.log(`[Database]: Bugungi ${cleanRes.rowCount} ta xato/sinov davomat yozuvi tozalandi.`);
      }
    } catch (cleanErr) {
      console.warn('[Attendance cleanup error]:', cleanErr.message);
    }

    await relinkAllPbxCalls().catch((e) => {
      console.warn('[ensureDatabaseSchema relinkAllPbxCalls ogohlantirish]:', e.message);
    });

    await relinkAllSamarkandPbxCalls().catch((e) => {
      console.warn('[ensureDatabaseSchema relinkAllSamarkandPbxCalls ogohlantirish]:', e.message);
    });
  } catch (err) {
    console.warn('[Database]: Schema tekshirishda ogohlantirish:', err.message);
  }
}

// 2. HTTP SERVER
const server = http.createServer(async (req, res) => {
  req.on('error', () => { });
  res.on('error', () => { });
  try {
    setCors(res);
    if (req.method === 'OPTIONS') return sendText(res, 204, '');

    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    // Health check
    if (pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        status: 'running',
        retention_months: Number(process.env.RETENTION_MONTHS || 3),
        retention_interval_months: Number(process.env.RETENTION_INTERVAL_MONTHS || 2),
        google_sheets: 'disabled',
        database: 'postgresql',
        has_database: Boolean(process.env.DATABASE_URL && pg),
        uptime: Math.floor(process.uptime())
      });
    }

    // Dinamik konfiguratsiya skripti
    if (pathname === '/env.js') {
      return sendEnv(res);
    }

    // Google Sheets integratsiyasi butunlay to'xtatilgan
    if (pathname.includes('sheet') || pathname.includes('google')) {
      return sendJson(res, 403, {
        ok: false,
        error: "Google Sheets integratsiyasi to'xtatilgan. Barcha ma'lumotlar faqat serverda saqlanadi."
      });
    }

    // IP aniqlash API (mijozning haqiqiy IP manzilini qaytaradi)
    if (pathname === '/api/my-ip') {
      const clientIp = getClientIp(req);
      return sendJson(res, 200, { ok: true, ip: clientIp });
    }

    // OnlinePBX Statistikalar API
    if (pathname === '/api/pbx/stats' && req.method === 'GET') {
      return handlePbxStats(req, res, reqUrl);
    }

    // OnlinePBX Qo'ng'iroqlar jurnali API
    if (pathname === '/api/pbx/calls' && req.method === 'GET') {
      return handlePbxCalls(req, res, reqUrl);
    }

    // OnlinePBX Qo'ng'iroqlarni qo'lda / tezkor sinxronlash API
    if (pathname === '/api/pbx/sync' && req.method === 'POST') {
      const fromParam = reqUrl.searchParams.get('fromStamp') || reqUrl.searchParams.get('from');
      const toParam = reqUrl.searchParams.get('toStamp') || reqUrl.searchParams.get('to');
      const daysParam = reqUrl.searchParams.get('days');
      const syncOpts = { manual: true };
      if (fromParam) syncOpts.from = fromParam;
      if (toParam) syncOpts.to = toParam;
      if (daysParam) syncOpts.days = Number(daysParam);
      const syncRes = await syncOnlinePbxCalls(syncOpts);
      const statusCode = syncRes.busy ? 429 : (syncRes.ok ? 200 : 500);
      return sendJson(res, statusCode, syncRes);
    }

    // OnlinePBX Qo'ng'iroqlarni xodimlarga qayta biriktirish (Relink) API
    if ((pathname === '/api/pbx/relink' || pathname === '/api/onlinepbx/relink') && req.method === 'POST') {
      return handlePbxRelink(req, res);
    }

    // OnlinePBX Qo'ng'iroqqa baho qo'yish API
    if ((pathname === '/api/pbx/rate-call' || pathname === '/api/pbx/rate') && (req.method === 'POST' || req.method === 'PATCH')) {
      return handleRatePbxCall(req, res);
    }
    if (pathname.startsWith('/api/pbx/calls/') && req.method === 'PATCH') {
      const callId = pathname.replace('/api/pbx/calls/', '').trim();
      return handleRatePbxCall(req, res, callId);
    }

    // Samarqand OnlinePBX Statistikalar API
    if (pathname === '/api/samarkand-pbx/stats' && req.method === 'GET') {
      return handleSamarkandPbxStats(req, res, reqUrl);
    }

    // Samarqand OnlinePBX Qo'ng'iroqlar jurnali API
    if (pathname === '/api/samarkand-pbx/calls' && req.method === 'GET') {
      return handleSamarkandPbxCalls(req, res, reqUrl);
    }

    // Samarqand OnlinePBX Qo'ng'iroqlarni qo'lda / tezkor sinxronlash API
    if (pathname === '/api/samarkand-pbx/sync' && req.method === 'POST') {
      const fromParam = reqUrl.searchParams.get('fromStamp') || reqUrl.searchParams.get('from');
      const toParam = reqUrl.searchParams.get('toStamp') || reqUrl.searchParams.get('to');
      const daysParam = reqUrl.searchParams.get('days');
      const syncOpts = { manual: true };
      if (fromParam) syncOpts.from = fromParam;
      if (toParam) syncOpts.to = toParam;
      if (daysParam) syncOpts.days = Number(daysParam);
      const syncRes = await syncSamarkandOnlinePbxCalls(syncOpts);
      const statusCode = syncRes.busy ? 429 : (syncRes.ok ? 200 : 500);
      return sendJson(res, statusCode, syncRes);
    }

    // Samarqand OnlinePBX Qo'ng'iroqlarni xodimlarga qayta biriktirish (Relink) API
    if (pathname === '/api/samarkand-pbx/relink' && req.method === 'POST') {
      return handleSamarkandPbxRelink(req, res);
    }

    // Samarqand OnlinePBX Webhook API (Jonli qo'ng'iroqlarni qabul qilish)
    if ((pathname === '/api/samarkand-pbx/webhook' || pathname === '/api/samarkand-onlinepbx/webhook') && (req.method === 'POST' || req.method === 'GET')) {
      return handleSamarkandPbxWebhook(req, res);
    }

    // Toshkent OnlinePBX Webhook API
    if ((pathname === '/api/onlinepbx/webhook' || pathname === '/api/pbx/webhook') && (req.method === 'POST' || req.method === 'GET')) {
      return handlePbxWebhook(req, res);
    }

    // Samarqand OnlinePBX Qo'ng'iroqqa baho qo'yish API
    if ((pathname === '/api/samarkand-pbx/rate-call' || pathname === '/api/samarkand-pbx/rate') && (req.method === 'POST' || req.method === 'PATCH')) {
      return handleRateSamarkandPbxCall(req, res);
    }
    if (pathname.startsWith('/api/samarkand-pbx/calls/') && req.method === 'PATCH') {
      const callId = pathname.replace('/api/samarkand-pbx/calls/', '').trim();
      return handleRateSamarkandPbxCall(req, res, callId);
    }

    // Namoz vaqtlari API (Rasmiy ishonchli manbalardan)
    if (pathname === '/api/prayer-times' && req.method === 'GET') {
      return handlePrayerTimes(req, res, reqUrl);
    }

    // Edge Functions marshrutlari
    if (pathname.startsWith('/api/functions/v1/') && req.method === 'POST') {
      const functionName = pathname.replace('/api/functions/v1/', '').split('/')[0];
      return handleFunction(req, res, decodeURIComponent(functionName));
    }

    // ============================================================
    //  ALOQAPRO ASOSIY SERVER API MARSHRUTLARI (TO'G'RIDAN-TO'G'RI SERVER BAZASI)
    // ============================================================

    // Database Table API (PostgreSQL direct / lokal zaxira)
    if (pathname.startsWith('/api/db/')) {
      const table = pathname.replace('/api/db/', '').split('/')[0].trim();
      return handleDatabaseTableApi(req, res, table, reqUrl);
    }

    // Database RPC API (PostgreSQL funksiyalari / lokal hisoblash)
    if (pathname.startsWith('/api/rpc/')) {
      const func = pathname.replace('/api/rpc/', '').split('/')[0].trim();
      return handleDatabaseRpcApi(req, res, func);
    }

    // 1. Auth Login API (Server orqali tezkor kirish)
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      return handleApiLogin(req, res);
    }

    // 2. Attendance API (Davomat olish, saqlash va tozalash)
    if (pathname === '/api/attendance/reset-today' && req.method === 'POST') {
      return handleResetTodayAttendance(req, res);
    }
    if (pathname === '/api/attendance') {
      if (req.method === 'GET') return handleGetAttendance(req, res, reqUrl);
      if (req.method === 'POST') return handleSaveAttendance(req, res);
    }

    // 3. Employees API (Xodimlar)
    if (pathname === '/api/employees') {
      if (req.method === 'GET') return handleGetEmployees(req, res, reqUrl);
      if (req.method === 'POST') return handleCreateEmployeeApi(req, res);
      if (req.method === 'PATCH') return handleUpdateEmployeeApi(req, res);
    }
    if (pathname.startsWith('/api/employees/')) {
      const empId = pathname.replace('/api/employees/', '').trim();
      if (req.method === 'PATCH') return handleUpdateEmployeeByIdApi(req, res, empId);
      if (req.method === 'DELETE') return handleDeleteEmployeeByIdApi(req, res, empId);
    }

    // 4. Admins API
    if (pathname === '/api/admins' && req.method === 'GET') {
      return handleGetAdmins(req, res);
    }

    // 5. Settings API (IP, GPS, Yuz nazorati sozlamalari)
    if (pathname === '/api/settings') {
      if (req.method === 'GET') return handleGetSettings(req, res, reqUrl);
      if (req.method === 'POST') return handleSaveSettings(req, res);
    }

    // API Token boshqaruvi (Sozlamalar uchun)
    if (pathname === '/api/settings/api-token') {
      if (req.method === 'GET') return handleGetApiToken(req, res);
      if (req.method === 'POST') return handleGenerateApiToken(req, res);
      if (req.method === 'DELETE') return handleRevokeApiToken(req, res);
    }

    // Telegram kunlik hisobot sozlamalari va yuborish
    if (pathname === '/api/settings/telegram-report') {
      if (req.method === 'GET') return handleGetTelegramReportSettings(req, res);
      if (req.method === 'POST') return handleSaveTelegramReportSettings(req, res);
    }
    if (pathname === '/api/settings/telegram-report/test' && req.method === 'POST') {
      return handleTestTelegramReport(req, res);
    }
    if (pathname === '/api/settings/telegram-report/preview' && req.method === 'GET') {
      return handlePreviewTelegramReport(req, res, reqUrl);
    }

    // Tashqi tizimlar uchun ommaviy API (/api/external/*)
    if (pathname.startsWith('/api/external/')) {
      const isAuthorized = await verifyApiTokenRequest(req, reqUrl);
      if (!isAuthorized) {
        return sendJson(res, 401, {
          ok: false,
          error: "Avtorizatsiyadan o'tilmadi. 'Authorization: Bearer <TOKEN>', 'apikey: <TOKEN>' yoki '?token=<TOKEN>' parametrini yuboring."
        });
      }
      return handleExternalApi(req, res, pathname, reqUrl);
    }

    // Tashqi tizimlar uchun PostgREST / Supabase mos REST API (/rest/v1/*)
    if (pathname.startsWith('/rest/v1/')) {
      const isAuthorized = await verifyApiTokenRequest(req, reqUrl);
      if (!isAuthorized) {
        return sendJson(res, 401, {
          error: "Avtorizatsiyadan o'tilmadi. 'Authorization: Bearer <TOKEN>' yoki 'apikey: <TOKEN>' yuboring."
        });
      }
      const table = pathname.replace('/rest/v1/', '').split('/')[0].split('?')[0].trim();
      return handleRestV1Api(req, res, table, reqUrl);
    }

    // 6. Notifications API (Bildirishnomalar)
    if (pathname === '/api/notifications') {
      if (req.method === 'GET') return handleGetNotifications(req, res, reqUrl);
      if (req.method === 'POST') return handleCreateNotification(req, res);
    }
    if (pathname.startsWith('/api/notifications/') && req.method === 'PATCH') {
      const notifId = pathname.replace('/api/notifications/', '').trim();
      return handleMarkNotificationRead(req, res, notifId);
    }

    // 7. Feedback API (Fikr va shikoyatlar)
    if (pathname === '/api/feedback') {
      if (req.method === 'GET') return handleGetFeedback(req, res, reqUrl);
      if (req.method === 'POST') return handleCreateFeedback(req, res);
    }
    if (pathname.startsWith('/api/feedback/') && req.method === 'PATCH') {
      const fbId = pathname.replace('/api/feedback/', '').trim();
      return handleReplyFeedback(req, res, fbId);
    }

    // 8. Lunch Plans API (Tushlik rejalari)
    if (pathname === '/api/lunch-plans') {
      if (req.method === 'GET') return handleGetLunchPlans(req, res, reqUrl);
      if (req.method === 'POST') return handleSaveLunchPlan(req, res);
    }

    // 9. Employee Leaves API (Ta'tillar)
    if (pathname === '/api/employee-leaves') {
      if (req.method === 'GET') return handleGetEmployeeLeaves(req, res, reqUrl);
      if (req.method === 'POST') return handleSaveEmployeeLeave(req, res);
    }
    if (pathname.startsWith('/api/employee-leaves/')) {
      const leaveId = pathname.replace('/api/employee-leaves/', '').trim();
      if (req.method === 'DELETE') return handleDeleteEmployeeLeave(req, res, leaveId);
    }

    // Statik fayllarni tarqatish
    return serveStatic(pathname, res);
  } catch (error) {
    console.error('Server xatoligi:', error);
    sendJson(res, 500, { error: error.message || 'Ichki server xatosi' });
  }
});

// Faqat to'g'ridan-to'g'ri ishga tushirilganda listen qilish
if (require.main === module) {
  function startListening(portToTry, attempt = 0) {
    const onError = (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`\n====================================================`);
        console.error(`[XATOLIK]: ${portToTry}-port band! Eski yoki qolib ketgan node jarayoni ushbu portni band qilib turibdi.`);
        console.error(`Eski jarayonni to'xtatib, serverni to'g'ri ishga tushirish uchun terminalda bajaring:`);
        console.error(`  sudo fuser -k ${portToTry}/tcp`);
        console.error(`  pm2 restart aloqapro --update-env`);
        console.error(`====================================================\n`);
        if (attempt < 5 && process.env.ALLOW_PORT_FALLBACK === 'true') {
          const nextPort = portToTry + 1;
          console.warn(`[DIQQAT]: Keyingi ${nextPort}-portda sinab ko'rilmoqda...`);
          server.removeListener('error', onError);
          startListening(nextPort, attempt + 1);
        } else {
          process.exit(1);
        }
      } else {
        console.error('\n[Server xatoligi]:', err.message);
        process.exit(1);
      }
    };

    server.once('error', onError);

    server.listen(portToTry, HOST, () => {
      server.removeListener('error', onError);
      console.log(`====================================================`);
      console.log(`  AloqaPro Server muvaffaqiyatli ishga tushdi`);
      console.log(`  Manzil: http://${HOST}:${portToTry}`);
      console.log(`  Lokal test: http://localhost:${portToTry}`);
      console.log(`  Ma'lumotlar bazasi: PostgreSQL (${process.env.DATABASE_URL ? 'sozlangan' : 'lokal zaxira'})`);
      console.log(`  Supabase: BUTUNLAY O'CHIRILGAN (100% Server & PostgreSQL)`);
      console.log(`  Google Sheets: TO'XTATILGAN (Faqat xavfsiz baza)`);
      console.log(`  Tozalash siyosati: Har ${process.env.RETENTION_INTERVAL_MONTHS || 2} oyda, 3 oydan eski ma'lumotlar o'chiriladi`);
      console.log(`====================================================`);

      // Ma'lumotlar bazasi sxemasini tekshirish va yangilash
      ensureDatabaseSchema();

      // Tozalash vazifasini ishga tushirish
      initRetentionScheduler();

      // 18:30 avtomatik yakunlash va 17:55 eslatma rejalashtiruvchisi
      initAutoEndScheduler();

      // Telegram bot /diyor buyrug'ini tinglash
      initTelegramBotListener();

      // OnlinePBX 7 kunlik qo'ng'iroqlarni yuklash va har 25 soniyada yangilab turish
      initOnlinePbxSync();

      // Samarqand OnlinePBX qo'ng'iroqlarni yuklash va davriy sinxronlash
      initSamarkandOnlinePbxSync();
    });
  }

  startListening(PORT);

  // Toza to'xtatish (graceful shutdown)
  const shutdown = () => {
    console.log('\n[AloqaPro]: Server to\'xtatilmoqda...');
    server.close(() => {
      console.log('[AloqaPro]: Server to\'xtatildi.');
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// ============================================================
//  FUNKSIYALAR VA YORDAMCHILAR
// ============================================================

function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  const examplePath = path.join(__dirname, '.env.example');
  if (!fs.existsSync(envPath) && fs.existsSync(examplePath)) {
    try {
      fs.copyFileSync(examplePath, envPath);
      console.log("[AloqaPro]: .env fayli topilmadi, .env.example asosida avtomatik yaratildi.");
    } catch (_) { }
  }

  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    content.split(/\r?\n/).forEach(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const match = trimmed.match(/^([^=]+)=(.*)$/);
      if (match) {
        const key = match[1].trim();
        let val = match[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (process.env[key] === undefined || (key.startsWith('ONLINEPBX_SAMARKAND_') && val)) {
          process.env[key] = val;
        }
      }
    });
  }

  // Standart PostgreSQL ulanish manzili (hech qachon DATABASE_URL yo'q deb xato bermaydi)
  if (!process.env.DATABASE_URL) {
    const dbUser = process.env.DB_USER || 'aloqa_user';
    const dbPass = process.env.DB_PASSWORD || 'aloqa_password';
    const dbHost = process.env.DB_HOST || 'localhost';
    const dbPort = process.env.DB_PORT || '5432';
    const dbName = process.env.DB_NAME || 'aloqapro';
    process.env.DATABASE_URL = `postgres://${dbUser}:${dbPass}@${dbHost}:${dbPort}/${dbName}`;
  }
}

function parseBool(val) {
  return String(val || '').toLowerCase() === 'true';
}

function sendEnv(res) {
  const config = {
    DATABASE_TYPE: 'postgresql',
    API_BASE: '/api',
    FUNCTIONS_BASE: '/api/functions/v1',
    ENABLE_GOOGLE_SHEETS: false
  };
  const content = `window.ALOQA_CONFIG = ${JSON.stringify(config, null, 2)};\n`;
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate'
  });
  res.end(content);
}

// Edge functions handler
async function handleFunction(req, res, name) {
  const body = await readJson(req);

  // create-employee
  if (name === 'create-employee') {
    return handleCreateEmployee(res, body);
  }

  // delete-employee
  if (name === 'delete-employee') {
    return handleDeleteEmployee(res, body);
  }

  // reset-employee-password
  if (name === 'reset-employee-password') {
    return handleResetEmployeePassword(res, body);
  }

  // update-employee-operator
  if (name === 'update-employee-operator') {
    return handleUpdateEmployeeOperator(res, body);
  }

  return sendJson(res, 404, { ok: false, error: `Noma'lum funksiya: ${name}` });
}

function normalizePbxBranch(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'samarkand' || s === 'samarqand') return 'samarkand';
  return 'tashkent';
}

async function handleCreateEmployee(res, body) {
  const name = String(body.name || '').trim();
  const email = String(body.email || body.login || '').trim().toLowerCase();
  const password = String(body.password || '').trim();
  const validRoles = ['manager', 'operator', 'sales_operator', 'intern', 'senior', 'junior'];
  const rawRole = String(body.role || body.kpi_type || 'operator').toLowerCase();
  const kpiType = validRoles.includes(rawRole) ? rawRole : 'operator';
  const operatorNumber = String(body.operator_number || body.pbx_extension || '').trim() || null;
  const pbxBranch = normalizePbxBranch(body.pbx_branch || body.branch);

  if (!name || !email || !password) {
    return sendJson(res, 400, { ok: false, error: 'Ism, email va parol kiritilishi shart' });
  }

  const newEmpId = `emp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const pool = getDbPool();
  let created = null;

  if (pool) {
    await ensureSamarkandCallsTable(pool);
    try {
      // Faqat shu filial (Toshkent yoki Samarqand) ichida bir xil operator raqamini bo'shatamiz
      if (operatorNumber) {
        await pool.query(
          "UPDATE public.employees SET operator_number = NULL, pbx_extension = NULL WHERE (operator_number = $1 OR pbx_extension = $1) AND COALESCE(pbx_branch, 'tashkent') = $2",
          [operatorNumber, pbxBranch]
        );
      }

      const query = `
        INSERT INTO public.employees (id, user_id, name, login, password, kpi_type, operator_number, pbx_extension, pbx_branch, active, face_registered, created_at, updated_at)
        VALUES ($1, $1, $2, $3, $4, $5, $6, $6, $7, true, false, now(), now())
        RETURNING id, name, login, password, kpi_type, operator_number, pbx_extension, pbx_branch, active;
      `;
      const result = await pool.query(query, [newEmpId, name, email, password, kpiType, operatorNumber, pbxBranch]);
      created = result.rows[0];
      if (created?.id && operatorNumber) {
        if (pbxBranch === 'samarkand') {
          await pool.query(
            'UPDATE public.samarkand_calls SET employee_id = $1, employee_name = $2, updated_at = now() WHERE operator_number = $3',
            [created.id, name, operatorNumber]
          ).catch(() => {});
          await relinkAllSamarkandPbxCalls().catch(() => {});
        } else {
          await pool.query(
            'UPDATE public.calls SET employee_id = $1, employee_name = $2, updated_at = now() WHERE operator_number = $3 AND (employee_id IS NULL OR employee_id <> $1)',
            [created.id, name, operatorNumber]
          ).catch(() => {});
          await relinkAllPbxCalls().catch(() => {});
        }
      }
    } catch (dbErr) {
      console.error('handleCreateEmployee DB xatosi:', dbErr.message);
      return sendJson(res, 500, { ok: false, error: 'Baza xatosi: ' + dbErr.message });
    }
  }

  const localItem = created || {
    id: newEmpId,
    user_id: newEmpId,
    name,
    login: email,
    password,
    kpi_type: kpiType,
    operator_number: operatorNumber,
    pbx_extension: operatorNumber,
    pbx_branch: pbxBranch,
    active: true,
    face_registered: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  const emps = readJsonData('employees.json', []);
  if (operatorNumber) {
    emps.forEach(e => {
      if (normalizePbxBranch(e.pbx_branch) === pbxBranch && (e.operator_number === operatorNumber || e.pbx_extension === operatorNumber)) {
        e.operator_number = null;
        e.pbx_extension = null;
      }
    });
  }
  emps.push(localItem);
  writeJsonData('employees.json', emps);

  return sendJson(res, 200, { ok: true, employee_id: localItem.id, employee: localItem });
}

async function handleDeleteEmployee(res, body) {
  const employeeId = body.employee_id || body.id;
  if (!employeeId) return sendJson(res, 400, { ok: false, error: 'employee_id berilmadi' });

  const pool = getDbPool();
  if (pool) {
    try {
      // Ishdan ketgan xodim o'chirilganda: active=false qilish va operator raqamlarini tozalash!
      await pool.query(
        'UPDATE public.employees SET active = false, operator_number = NULL, pbx_extension = NULL, updated_at = now() WHERE id = $1',
        [employeeId]
      );
    } catch (dbErr) {
      console.error('handleDeleteEmployee DB xatosi:', dbErr.message);
    }
  }

  const emps = readJsonData('employees.json', []);
  const emp = emps.find(e => e.id === employeeId);
  if (emp) {
    emp.active = false;
    emp.operator_number = null;
    emp.pbx_extension = null;
    emp.updated_at = new Date().toISOString();
    writeJsonData('employees.json', emps);
  }

  // Barcha PBX qo'ng'iroqlarni va operatorlar bog'lanishini yangilaymiz (har biri o'z filialida)
  await relinkAllPbxCalls().catch(() => {});
  await relinkAllSamarkandPbxCalls().catch(() => {});

  return sendJson(res, 200, { ok: true });
}

async function handleResetEmployeePassword(res, body) {
  const employeeId = body.employee_id || body.id;
  const newPassword = body.new_password;
  if (!employeeId || !newPassword) {
    return sendJson(res, 400, { ok: false, error: 'employee_id va new_password kiritilishi shart' });
  }

  const pool = getDbPool();
  if (pool) {
    try {
      await pool.query('UPDATE public.employees SET password = $1, updated_at = now() WHERE id = $2', [newPassword, employeeId]);
    } catch (err) {
      console.error('handleResetEmployeePassword DB xatosi:', err.message);
    }
  }

  const emps = readJsonData('employees.json', []);
  const emp = emps.find(e => e.id === employeeId);
  if (emp) {
    emp.password = newPassword;
    emp.updated_at = new Date().toISOString();
    writeJsonData('employees.json', emps);
  }

  return sendJson(res, 200, { ok: true, message: 'Parol muvaffaqiyatli yangilandi' });
}

async function handleUpdateEmployeeOperator(res, body) {
  const employeeId = body.employee_id || body.id;
  const operatorNumber = String(body.operator_number || body.pbx_extension || '').trim() || null;
  const hasBranchParam = (body.pbx_branch !== undefined || body.branch !== undefined);
  let pbxBranch = hasBranchParam ? normalizePbxBranch(body.pbx_branch || body.branch) : null;
  if (!employeeId) {
    return sendJson(res, 400, { ok: false, error: 'employee_id berilmadi' });
  }

  let employeeName = null;

  // 1. PostgreSQL DB
  const pool = getDbPool();
  if (pool) {
    await ensureSamarkandCallsTable(pool);
    try {
      if (!pbxBranch) {
        const curRes = await pool.query('SELECT pbx_branch FROM public.employees WHERE id = $1 LIMIT 1', [employeeId]).catch(() => ({ rows: [] }));
        pbxBranch = normalizePbxBranch(curRes.rows?.[0]?.pbx_branch);
      }

      // Faqat SHU FILIAL ichida boshqa xodimdan bu operator raqamini bo'shatamiz (Toshkent va Samarqand aralashmaydi!)
      if (operatorNumber) {
        await pool.query(
          "UPDATE public.employees SET operator_number = NULL, pbx_extension = NULL WHERE (operator_number = $1 OR pbx_extension = $1) AND COALESCE(pbx_branch, 'tashkent') = $2 AND id <> $3",
          [operatorNumber, pbxBranch, employeeId]
        );
      }

      const uRes = await pool.query(
        'UPDATE public.employees SET operator_number = $1, pbx_extension = $1, pbx_branch = $2, updated_at = now() WHERE id = $3 RETURNING id, name, pbx_branch',
        [operatorNumber, pbxBranch, employeeId]
      );
      if (uRes.rows && uRes.rows[0]) {
        employeeName = uRes.rows[0].name;
      }

      // Xodimning o'z filialidagi qo'ng'iroqlarida employee_id va employee_name ni darhol yangilaymiz
      if (operatorNumber && employeeName) {
        if (pbxBranch === 'samarkand') {
          await pool.query(
            'UPDATE public.samarkand_calls SET employee_id = $1, employee_name = $2, updated_at = now() WHERE operator_number = $3',
            [employeeId, employeeName, operatorNumber]
          ).catch(() => {});
        } else {
          await pool.query(
            'UPDATE public.calls SET employee_id = $1, employee_name = $2, updated_at = now() WHERE operator_number = $3',
            [employeeId, employeeName, operatorNumber]
          ).catch(() => {});
        }
      }
    } catch (dbErr) {
      console.error('[handleUpdateEmployeeOperator DB xatosi]:', dbErr.message);
    }
  }

  // 2. Local employees.json
  const emps = readJsonData('employees.json', []);
  const empIdx = emps.findIndex(e => e.id === employeeId);
  if (!pbxBranch) {
    pbxBranch = normalizePbxBranch(empIdx >= 0 ? emps[empIdx].pbx_branch : 'tashkent');
  }
  if (operatorNumber) {
    emps.forEach(e => {
      if (e.id !== employeeId && normalizePbxBranch(e.pbx_branch) === pbxBranch && (e.operator_number === operatorNumber || e.pbx_extension === operatorNumber)) {
        e.operator_number = null;
        e.pbx_extension = null;
      }
    });
  }
  if (empIdx >= 0) {
    emps[empIdx].operator_number = operatorNumber;
    emps[empIdx].pbx_extension = operatorNumber;
    emps[empIdx].pbx_branch = pbxBranch;
    emps[empIdx].updated_at = new Date().toISOString();
    employeeName = employeeName || emps[empIdx].name;
    writeJsonData('employees.json', emps);
  }

  // 3. Ikkala filial qo'ng'iroqlarini ham o'z filiali xodimlariga qayta bog'laymiz (agar xodim filial o'zgartirgan bo'lsa eskisi tozalanadi)
  const relinkTash = await relinkAllPbxCalls().catch(() => ({ updated_count: 0 }));
  const relinkSam = await relinkAllSamarkandPbxCalls().catch(() => ({ updated_count: 0 }));
  pbxStatsCacheMap.clear();
  samarkandPbxStatsCacheMap.clear();

  return sendJson(res, 200, {
    ok: true,
    employee_id: employeeId,
    operator_number: operatorNumber,
    pbx_branch: pbxBranch,
    employee_name: employeeName,
    relinked: (relinkTash?.updated_count || 0) + (relinkSam?.updated_count || 0)
  });
}

// ============================================================
//  ONLINEPBX INTEGRATSIYASI VA QO'NG'IROQLAR MONITORINGI
// ============================================================

const CALLS_DATA_FILE = path.join(ROOT, 'data', 'calls.json');

function readLocalCalls() {
  try {
    if (fs.existsSync(CALLS_DATA_FILE)) {
      const txt = fs.readFileSync(CALLS_DATA_FILE, 'utf8');
      return JSON.parse(txt) || [];
    }
  } catch (e) { }
  return [];
}

function writeLocalCalls(calls) {
  try {
    const dataDir = path.join(ROOT, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    const trimmed = (calls || []).slice(-50000);
    fs.writeFileSync(CALLS_DATA_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  } catch (e) {
    console.warn('[writeLocalCalls xatosi]:', e.message);
  }
}


async function saveCallRecord(call) {
  const pool = getDbPool();
  if (pool) {
    try {
      const query = `
        INSERT INTO public.calls (
          call_id, caller, callee, operator_number, employee_id, employee_name, direction, status,
          duration, talk_time, record_url, raw_data, call_date, started_at, rating, rating_comment
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, $12, $13, $14, $15)
        ON CONFLICT (call_id) DO UPDATE SET
          caller = COALESCE(NULLIF(EXCLUDED.caller, ''), public.calls.caller),
          callee = COALESCE(NULLIF(EXCLUDED.callee, ''), public.calls.callee),
          operator_number = COALESCE(NULLIF(EXCLUDED.operator_number, ''), public.calls.operator_number),
          employee_id = COALESCE(EXCLUDED.employee_id, public.calls.employee_id),
          employee_name = COALESCE(EXCLUDED.employee_name, public.calls.employee_name),
          direction = COALESCE(EXCLUDED.direction, public.calls.direction),
          status = EXCLUDED.status,
          duration = GREATEST(public.calls.duration, EXCLUDED.duration),
          talk_time = GREATEST(public.calls.talk_time, EXCLUDED.talk_time),
          rating = COALESCE(EXCLUDED.rating, public.calls.rating),
          rating_comment = COALESCE(EXCLUDED.rating_comment, public.calls.rating_comment),
          call_date = COALESCE(EXCLUDED.call_date, public.calls.call_date),
          started_at = COALESCE(EXCLUDED.started_at, public.calls.started_at),
          raw_data = EXCLUDED.raw_data,
          updated_at = now()
        RETURNING *;
      `;
      const res = await pool.query(query, [
        call.call_id,
        call.caller,
        call.callee,
        call.operator_number,
        call.employee_id,
        call.employee_name || null,
        call.direction,
        call.status,
        call.duration,
        call.talk_time,
        JSON.stringify(call.raw_data || {}),
        call.call_date,
        call.started_at,
        call.rating !== undefined ? call.rating : null,
        call.rating_comment || null
      ]);
      if (res.rows && res.rows[0]) {
        call = { ...call, ...res.rows[0] };
      }
    } catch (dbErr) {
      if (dbErr.message && dbErr.message.includes('employee_name')) {
        try {
          const fallbackQuery = `
            INSERT INTO public.calls (
              call_id, caller, callee, operator_number, employee_id, direction, status,
              duration, talk_time, record_url, raw_data, call_date, started_at, rating, rating_comment
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, $11, $12, $13, $14)
            ON CONFLICT (call_id) DO UPDATE SET
              caller = COALESCE(NULLIF(EXCLUDED.caller, ''), public.calls.caller),
              callee = COALESCE(NULLIF(EXCLUDED.callee, ''), public.calls.callee),
              operator_number = COALESCE(NULLIF(EXCLUDED.operator_number, ''), public.calls.operator_number),
              employee_id = COALESCE(EXCLUDED.employee_id, public.calls.employee_id),
              direction = COALESCE(EXCLUDED.direction, public.calls.direction),
              status = EXCLUDED.status,
              duration = GREATEST(public.calls.duration, EXCLUDED.duration),
              talk_time = GREATEST(public.calls.talk_time, EXCLUDED.talk_time),
              rating = COALESCE(EXCLUDED.rating, public.calls.rating),
              rating_comment = COALESCE(EXCLUDED.rating_comment, public.calls.rating_comment),
              raw_data = EXCLUDED.raw_data,
              updated_at = now()
            RETURNING *;
          `;
          const res2 = await pool.query(fallbackQuery, [
            call.call_id, call.caller, call.callee, call.operator_number, call.employee_id,
            call.direction, call.status, call.duration, call.talk_time,
            JSON.stringify(call.raw_data || {}), call.call_date, call.started_at,
            call.rating !== undefined ? call.rating : null, call.rating_comment || null
          ]);
          if (res2.rows && res2.rows[0]) call = { ...call, ...res2.rows[0] };
        } catch (e2) {
          console.error('[saveCallRecord fallback xatosi]:', e2.message);
        }
      } else {
        console.error('[saveCallRecord DB xatosi]:', dbErr.message);
      }
    }
  }

  // Har doim data/calls.json ga ham saqlash (zaxira va real-time monitoring uchun)
  try {
    const list = readLocalCalls();
    const idx = list.findIndex(c => c.call_id === call.call_id);
    if (idx >= 0) {
      list[idx] = {
        ...list[idx],
        ...call,
        rating: call.rating !== undefined ? call.rating : list[idx].rating,
        rating_comment: call.rating_comment !== undefined ? call.rating_comment : list[idx].rating_comment,
        updated_at: new Date().toISOString()
      };
    } else {
      list.push({ ...call, created_at: new Date().toISOString() });
    }
    writeLocalCalls(list);
  } catch (e) {
    console.warn('[saveCallRecord local write error]:', e.message);
  }

  try { pbxStatsCacheMap.clear(); } catch (_) {}
  return call;
}

// ============================================================
//  ONLINEPBX QO'NG'IROQLARINI XODIMLARGA BIRIKTIRISH (RELINK)
// ============================================================
const ALLOWED_PBX_OPERATORS = ['100', '101', '102', '103', '104', '105', '5002'];
const DEFAULT_PBX_OPERATOR_NAMES = {
  '100': "O'rinova Durdona",
  '101': 'Ergashbayeva Donoxon',
  '102': 'Ergasheva Shaxzoda',
  '103': 'Mamarajabova Mohinur',
  '104': "Zakirova Ra'no",
  '105': 'Ismatullayeva Parizod',
  '5002': '5002-operator'
};

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    const ips = String(forwarded).split(',').map(s => s.trim());
    if (ips[0]) return ips[0];
  }
  const realIp = req.headers['x-real-ip'];
  if (realIp) return String(realIp).trim();
  const cfIp = req.headers['cf-connecting-ip'];
  if (cfIp) return String(cfIp).trim();
  let remote = req.socket?.remoteAddress || '';
  if (remote.startsWith('::ffff:')) remote = remote.slice(7);
  if (remote === '::1') remote = '127.0.0.1';
  return remote || '127.0.0.1';
}

function getOnlinePbxDomain() { return process.env.ONLINEPBX_DOMAIN || 'pbx27644.onpbx.ru'; }
function getOnlinePbxToken() { return process.env.ONLINEPBX_TOKEN || ''; }

let lastPbxSyncTime = 0;
let isPbxSyncing = false;
const pbxStatsCacheMap = new Map();
const PBX_STATS_CACHE_TTL_MS = 15000; // 15 soniya kesh (server qotmasligi uchun)

async function getSyncState(key) {
  const pool = getDbPool();
  if (pool) {
    try {
      const r = await pool.query('SELECT value FROM public.settings WHERE key = $1 LIMIT 1', [key]);
      if (r.rows && r.rows[0]) return r.rows[0].value;
    } catch (_) {}
  }
  const settings = readJsonData('settings.json', []);
  const item = settings.find(s => s.key === key);
  return item ? item.value : null;
}

async function setSyncState(key, value) {
  const pool = getDbPool();
  const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value || '');
  if (pool) {
    try {
      await pool.query(
        'INSERT INTO public.settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
        [key, strVal]
      );
    } catch (_) {}
  }
  const settings = readJsonData('settings.json', []);
  const idx = settings.findIndex(s => s.key === key);
  if (idx >= 0) settings[idx] = { key, value: strVal, updated_at: new Date().toISOString() };
  else settings.push({ key, value: strVal, updated_at: new Date().toISOString() });
  writeJsonData('settings.json', settings);
}

async function authenticateOnlinePbx() {
  if (!getOnlinePbxToken()) {
    console.warn('[OnlinePBX Sync]: getOnlinePbxToken() (.env) topilmadi!');
    return null;
  }
  const authUrl = `https://api2.onlinepbx.ru/${getOnlinePbxDomain()}/auth.json`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const authRes = await fetch(authUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `auth_key=${encodeURIComponent(getOnlinePbxToken())}`,
        signal: AbortSignal.timeout(15000)
      }).catch(() => null);
      const authData = authRes && authRes.ok ? await authRes.json().catch(() => ({})) : null;
      if (authData?.data?.key && authData?.data?.key_id) {
        return { key: authData.data.key, key_id: authData.data.key_id };
      }
      if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
    } catch (e) {
      if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
  return null;
}

async function fetchPbxRangeChunkWithPagination(interval, auth, allowedSet, empByOp, pool) {
  const searchUrl = `https://api2.onlinepbx.ru/${getOnlinePbxDomain()}/mongo_history/search.json`;
  let totalSaved = 0;
  let totalFetched = 0;
  let totalSkippedShort = 0;
  let page = 1;
  const PAGE_LIMIT = 100;

  while (true) {
    let rawCalls = null;
    let lastErr = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const bodyParams = `start_stamp_from=${interval.from}&start_stamp_to=${interval.to}&page=${page}&limit=${PAGE_LIMIT}`;
        const res = await fetch(searchUrl, {
          method: 'POST',
          headers: {
            'x-pbx-authentication': `${auth.key_id}:${auth.key}`,
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: bodyParams,
          signal: AbortSignal.timeout(60000)
        });
        const result = await res.json().catch(() => ({}));
        if (Array.isArray(result?.data)) {
          rawCalls = result.data;
          break;
        } else {
          const comment = String(result?.comment || '');
          if (comment.includes('auth') || comment.includes('API_KEY') || comment.includes('key')) {
            const freshAuth = await authenticateOnlinePbx();
            if (freshAuth) {
              auth.key = freshAuth.key;
              auth.key_id = freshAuth.key_id;
            }
          }
          lastErr = new Error(result?.comment || 'Invalid API response format');
          if (attempt < 3) await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      } catch (err) {
        lastErr = err;
        if (attempt < 3) await new Promise(r => setTimeout(r, 1500 * attempt));
      }
    }

    if (!rawCalls) {
      throw new Error(`PBX fetch failed for interval ${interval.from}..${interval.to} page ${page}: ${lastErr?.message || 'Unknown network error'}`);
    }

    totalFetched += rawCalls.length;
    if (rawCalls.length === 0) {
      break;
    }

    const chunkPreparedCalls = [];
    for (const raw of rawCalls) {
      const uuid = raw.uuid;
      if (!uuid) continue;

      const startStamp = Number(raw.start_stamp) || 0;
      if (!startStamp) continue;
      const startedAt = new Date(startStamp * 1000).toISOString();
      const tashkentDate = new Date(startStamp * 1000 + 5 * 3600 * 1000).toISOString().split('T')[0];

      const duration = Number(raw.duration) || 0;
      const talkTime = Number(raw.user_talk_time || raw.billsec) || 0;
      const hangupCause = String(raw.hangup_cause || '').toUpperCase();
      const isAnswered = (hangupCause === 'NORMAL_CLEARING' && talkTime > 0) || (raw.contacted === true && talkTime > 0) || (talkTime > 0);
      const status = isAnswered ? 'answered' : 'missed';

      const caller = String(raw.caller_id_number || raw.caller || '').trim();
      const callee = String(raw.destination_number || raw.callee || '').trim();

      let operatorNumber = null;
      if (Array.isArray(raw.events)) {
        for (const ev of raw.events) {
          const num = String(ev.number || ev.user || '').trim();
          if (ev.answered_stamp && allowedSet.has(num)) {
            operatorNumber = num;
            break;
          }
        }
      }
      if (!operatorNumber && allowedSet.has(callee)) operatorNumber = callee;
      if (!operatorNumber && allowedSet.has(caller)) operatorNumber = caller;
      if (!operatorNumber && Array.isArray(raw.events)) {
        for (const ev of raw.events) {
          const num = String(ev.number || ev.user || '').trim();
          if (allowedSet.has(num)) {
            operatorNumber = num;
            break;
          }
        }
      }
      if (!operatorNumber && raw.user && allowedSet.has(String(raw.user).trim())) operatorNumber = String(raw.user).trim();

      const acct = String(raw.accountcode || '').toLowerCase();
      const isOutbound = acct.includes('out') || (operatorNumber && caller === operatorNumber);
      if (isOutbound) continue;
      const direction = 'in';

      if (duration <= 22) {
        totalSkippedShort++;
        continue;
      }

      const matchedEmp = operatorNumber ? empByOp.get(operatorNumber) : null;
      const employeeId = matchedEmp ? matchedEmp.id : null;
      const employeeName = matchedEmp ? matchedEmp.name : (operatorNumber === '5002' ? '5002-operator' : null);

      const rawScore = raw.quality_score ?? raw.rating ?? raw.score;
      let rating = null;
      if (rawScore !== undefined && rawScore !== null && rawScore !== '') {
        const num = parseFloat(rawScore);
        if (!isNaN(num) && num >= 1 && num <= 5) {
          rating = Math.round(num * 10) / 10;
        }
      }

      chunkPreparedCalls.push({
        call_id: uuid,
        caller,
        callee,
        operator_number: operatorNumber,
        employee_id: employeeId,
        employee_name: employeeName,
        direction,
        status,
        duration,
        talk_time: talkTime,
        record_url: null,
        rating,
        rating_comment: rating ? 'OnlinePBX bahosi' : null,
        raw_data: raw,
        call_date: tashkentDate,
        started_at: startedAt
      });
    }

    if (pool && chunkPreparedCalls.length > 0) {
      const BATCH_SIZE = 100;
      for (let i = 0; i < chunkPreparedCalls.length; i += BATCH_SIZE) {
        const chunk = chunkPreparedCalls.slice(i, i + BATCH_SIZE);
        const valuePlaceholders = [];
        const params = [];
        chunk.forEach((c, idx) => {
          const offset = idx * 15;
          valuePlaceholders.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, NULL, $${offset + 11}, $${offset + 12}, $${offset + 13}, $${offset + 14}, $${offset + 15})`);
          params.push(
            c.call_id, c.caller, c.callee, c.operator_number, c.employee_id, c.employee_name,
            c.direction, c.status, c.duration, c.talk_time,
            JSON.stringify(c.raw_data || {}), c.call_date, c.started_at, c.rating, c.rating_comment
          );
        });

        const batchQuery = `
          INSERT INTO public.calls (
            call_id, caller, callee, operator_number, employee_id, employee_name, direction, status,
            duration, talk_time, record_url, raw_data, call_date, started_at, rating, rating_comment
          ) VALUES ${valuePlaceholders.join(', ')}
          ON CONFLICT (call_id) DO UPDATE SET
            caller = COALESCE(NULLIF(EXCLUDED.caller, ''), public.calls.caller),
            callee = COALESCE(NULLIF(EXCLUDED.callee, ''), public.calls.callee),
            operator_number = COALESCE(NULLIF(EXCLUDED.operator_number, ''), public.calls.operator_number),
            employee_id = COALESCE(EXCLUDED.employee_id, public.calls.employee_id),
            employee_name = COALESCE(EXCLUDED.employee_name, public.calls.employee_name),
            direction = COALESCE(EXCLUDED.direction, public.calls.direction),
            status = EXCLUDED.status,
            duration = GREATEST(public.calls.duration, EXCLUDED.duration),
            talk_time = GREATEST(public.calls.talk_time, EXCLUDED.talk_time),
            rating = COALESCE(EXCLUDED.rating, public.calls.rating),
            rating_comment = COALESCE(EXCLUDED.rating_comment, public.calls.rating_comment),
            call_date = COALESCE(EXCLUDED.call_date, public.calls.call_date),
            started_at = COALESCE(EXCLUDED.started_at, public.calls.started_at),
            raw_data = EXCLUDED.raw_data,
            updated_at = now();
        `;
        try {
          await pool.query(batchQuery, params);
          totalSaved += chunk.length;
        } catch (bErr) {
          for (const c of chunk) {
            try {
              await saveCallRecord(c);
              totalSaved++;
            } catch (_) {}
          }
        }
      }
    } else if (chunkPreparedCalls.length > 0) {
      const list = readLocalCalls();
      const localMap = new Map();
      list.forEach(c => { if (c.call_id) localMap.set(c.call_id, c); });
      let localChanged = false;

      for (const c of chunkPreparedCalls) {
        if (localMap.has(c.call_id)) {
          const existing = localMap.get(c.call_id);
          Object.assign(existing, c, {
            rating: c.rating !== undefined ? c.rating : existing.rating,
            rating_comment: c.rating_comment !== undefined ? c.rating_comment : existing.rating_comment,
            updated_at: new Date().toISOString()
          });
        } else {
          const newRec = { ...c, created_at: new Date().toISOString() };
          list.push(newRec);
          localMap.set(c.call_id, newRec);
        }
        totalSaved++;
        localChanged = true;
      }
      if (localChanged) {
        writeLocalCalls(list);
      }
    }

    // OnlinePBX da so'rov berilgan barcha qo'ng'iroqlar to'liq bitta javobda qaytadi
    break;
  }

  return { fetched: totalFetched, saved: totalSaved, skipped: totalSkippedShort };
}

async function syncOnlinePbxCalls(options = {}) {
  if (isPbxSyncing) {
    return { ok: false, busy: true, message: "Sinxronlash allaqachon bajarilmoqda" };
  }
  const pool = getDbPool();
  let lockClient = null;
  let advisoryLockAcquired = false;
  if (pool) {
    try {
      lockClient = await pool.connect();
      const lockRes = await lockClient.query("SELECT pg_try_advisory_lock(847291) AS acquired");
      advisoryLockAcquired = Boolean(lockRes.rows[0]?.acquired);
      if (!advisoryLockAcquired) {
        lockClient.release();
        lockClient = null;
        return { ok: false, busy: true, message: "Sinxronlash boshqa jarayonda bajarilmoqda" };
      }
    } catch (_) {
      if (lockClient) { lockClient.release(); lockClient = null; }
    }
  }
  isPbxSyncing = true;
  try {
    const auth = await authenticateOnlinePbx();
    if (!auth) {
      throw new Error("OnlinePBX auth error");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const SAFETY_OVERLAP_SEC = 10 * 60; // 10 daqiqalik xavfsizlik oraliq
    const todayDateStr = new Date(Date.now() + 5 * 3600 * 1000).toISOString().split('T')[0];
    const todayStartSec = Math.floor(new Date(todayDateStr + 'T00:00:00+05:00').getTime() / 1000);

    let startStampFrom = null;
    let endStampTo = nowSec;

    if (typeof options === "object" && options !== null) {
      if (options.fromStamp) {
        startStampFrom = Number(options.fromStamp);
      } else if (options.from) {
        startStampFrom = String(options.from).length === 10 && !options.from.includes('-')
          ? Number(options.from)
          : Math.floor(new Date(options.from + 'T00:00:00+05:00').getTime() / 1000);
      } else if (options.days) {
        startStampFrom = nowSec - (Number(options.days) * 86400);
      }

      if (options.toStamp) {
        endStampTo = Number(options.toStamp);
      } else if (options.to) {
        endStampTo = String(options.to).length === 10 && !options.to.includes('-')
          ? Number(options.to)
          : Math.floor(new Date(options.to + 'T23:59:59+05:00').getTime() / 1000);
        if (endStampTo > nowSec && options.to === todayDateStr) {
          endStampTo = nowSec;
        }
      }
    }

    if (!startStampFrom) {
      // Standart yoki qo'lda sinxronlash:
      // Ertalabki qo'ng'iroqlar tushib qolmasligi uchun har doim kamida bugungi kun boshidan (00:00:00) olinadi!
      startStampFrom = todayStartSec;
    }

    if (startStampFrom >= endStampTo) {
      startStampFrom = endStampTo - SAFETY_OVERLAP_SEC;
    }

    const CHUNK_SECONDS = 24 * 3600; // Har bir so'rov maksimal 1 kunlik
    const intervals = [];
    let curr = startStampFrom;
    while (curr < endStampTo) {
      let nxt = curr + CHUNK_SECONDS;
      if (nxt > endStampTo) nxt = endStampTo;
      intervals.push({ from: curr, to: nxt });
      curr = nxt;
    }

    const allowedSet = new Set(ALLOWED_PBX_OPERATORS);
    const pool = getDbPool();
    let totalFetched = 0;
    let totalSaved = 0;

    let employees = [];
    if (pool) {
      await ensureSamarkandCallsTable(pool);
      const eRes = await pool.query("SELECT id, name, operator_number, pbx_extension FROM public.employees WHERE active = true AND COALESCE(pbx_branch, 'tashkent') = 'tashkent'").catch(() => ({ rows: [] }));
      employees = eRes.rows || [];
    } else {
      employees = readJsonData("employees.json", []).filter(e => e.active !== false && normalizePbxBranch(e.pbx_branch) === 'tashkent');
    }
    const empByOp = new Map();
    employees.forEach(emp => {
      const op = String(emp.operator_number || "").trim();
      const pbx = String(emp.pbx_extension || "").trim();
      if (op && allowedSet.has(op) && !empByOp.has(op)) empByOp.set(op, emp);
      if (pbx && allowedSet.has(pbx) && !empByOp.has(pbx)) empByOp.set(pbx, emp);
    });

    for (const interval of intervals) {
      const fromDateStr = new Date(interval.from * 1000 + 5 * 3600 * 1000).toISOString().split("T")[0];
      const toDateStr = new Date(interval.to * 1000 + 5 * 3600 * 1000).toISOString().split("T")[0];

      const res = await fetchPbxRangeChunkWithPagination(interval, auth, allowedSet, empByOp, pool);
      totalFetched += res.fetched;
      totalSaved += res.saved;
      console.log(`[OnlinePBX Sync] ${fromDateStr} → ${toDateStr}: fetched ${res.fetched}, skipped (<=22s) ${res.skipped || 0}, saved ${res.saved}`);
    }

    const syncFinishTime = Math.floor(Date.now() / 1000);
    await setSyncState("last_sync_at", syncFinishTime);
    lastPbxSyncTime = Date.now();
    pbxStatsCacheMap.clear();

    return {
      ok: true,
      total_fetched: totalFetched,
      saved_count: totalSaved,
      from_stamp: startStampFrom,
      to_stamp: endStampTo,
      last_sync_at: syncFinishTime
    };
  } catch (err) {
    console.warn("[OnlinePBX Sync error]:", err.message);
    return { ok: false, error: err.message };
  } finally {
    isPbxSyncing = false;
    if (lockClient) {
      if (advisoryLockAcquired) {
        try { await lockClient.query("SELECT pg_advisory_unlock(847291)"); } catch (_) {}
      }
      lockClient.release();
      lockClient = null;
    }
  }
}

async function runInitialPbxBackfillIfNeeded() {
  if (isPbxSyncing) {
    console.log("[OnlinePBX Backfill]: Boshqa sinxronlash jarayoni faol, kutib turamiz...");
    return;
  }

  const pool = getDbPool();
  let lockClient = null;
  let advisoryLockAcquired = false;
  if (pool) {
    try {
      lockClient = await pool.connect();
      const lockRes = await lockClient.query("SELECT pg_try_advisory_lock(847291) AS acquired");
      advisoryLockAcquired = Boolean(lockRes.rows[0]?.acquired);
      if (!advisoryLockAcquired) {
        console.log("[OnlinePBX Backfill]: Boshqa jarayonda sinxronlash ketmoqda, o'tkazib yuborildi.");
        lockClient.release();
        lockClient = null;
        return;
      }
    } catch (_) {
      if (lockClient) { lockClient.release(); lockClient = null; }
    }
  }

  try {
    const existingDaysSet = new Set();
    if (pool) {
      try {
        const r = await pool.query("SELECT to_char(call_date, 'YYYY-MM-DD') as day, count(*) as cnt FROM public.calls GROUP BY call_date");
        (r.rows || []).forEach(row => {
          if (Number(row.cnt) > 0 && row.day) existingDaysSet.add(row.day);
        });
      } catch (e) {
        console.warn("[Backfill DB query check]:", e.message);
      }
    }

    const missingDays = [];
    const startDay = new Date("2026-10-13T00:00:00+05:00");
    const todayDateStr = new Date(Date.now() + 5 * 3600 * 1000).toISOString().split('T')[0];
    const todayDate = new Date(todayDateStr + "T00:00:00+05:00");

    let curDay = new Date(startDay);
    while (curDay < todayDate) {
      const y = curDay.getFullYear();
      const m = String(curDay.getMonth() + 1).padStart(2, "0");
      const d = String(curDay.getDate()).padStart(2, "0");
      const dayStr = `${y}-${m}-${d}`;
      if (!existingDaysSet.has(dayStr)) {
        missingDays.push(dayStr);
      }
      curDay.setDate(curDay.getDate() + 1);
    }

    // Release advisory lock before calling syncOnlinePbxCalls
    if (lockClient) {
      if (advisoryLockAcquired) {
        try { await lockClient.query("SELECT pg_advisory_unlock(847291)"); } catch (_) {}
      }
      lockClient.release();
      lockClient = null;
    }

    // 1. Startup: Bugungi kunni (00:00 dan hozirgacha) har doim to'liq yangilash!
    console.log(`[OnlinePBX Startup]: Bugungi kun (${todayDateStr}) to'liq yangilanmoqda...`);
    await syncOnlinePbxCalls({ from: todayDateStr, to: todayDateStr });

    // 2. O'tgan bo'sh kunlarni (masalan kechagi kun) to'ldirish
    if (missingDays.length > 0) {
      console.log(`[OnlinePBX Backfill]: Topilgan bo'sh kunlar (${missingDays.length} ta): ${missingDays.join(", ")}`);
      for (const mDay of missingDays) {
        console.log(`[OnlinePBX Backfill]: Kun yuklanmoqda: ${mDay}...`);
        await syncOnlinePbxCalls({ from: mDay, to: mDay });
      }
      console.log(`[OnlinePBX Backfill]: Barcha bo'sh kunlar to'ldirildi!`);
    } else {
      console.log("[OnlinePBX Backfill]: Barcha o'tgan kunlar bazada mavjud.");
    }
  } catch (err) {
    console.warn("[OnlinePBX Backfill error]:", err.message);
  } finally {
    if (lockClient) {
      if (advisoryLockAcquired) {
        try { await lockClient.query("SELECT pg_advisory_unlock(847291)"); } catch (_) {}
      }
      lockClient.release();
      lockClient = null;
    }
  }
}

function initOnlinePbxSync() {
  // 1. Startup: Bo'sh qolgan kunlarni aniqlash va to'ldirish (Gap-detection backfill)
  setTimeout(async () => {
    try {
      await runInitialPbxBackfillIfNeeded();
    } catch (e) {
      console.warn("[PBX init backfill error]:", e.message);
    }
  }, 1000);

  // 2. Har 30 daqiqada incremental sinxronlash: last_sync_at - 10 minut dan hozirgacha
  setInterval(async () => {
    console.log("[OnlinePBX API 30-min Sync]: 30 daqiqalik davriy sinxronlash boshlandi...");
    try {
      const res = await syncOnlinePbxCalls();
      console.log("[OnlinePBX API 30-min Sync]: Yangilanish yakunlandi:", res);
    } catch (e) {
      console.warn("[PBX 30-min sync error]:", e.message);
    }
  }, 30 * 60 * 1000);
}

async function relinkAllPbxCalls() {
  const pool = getDbPool();
  let updatedCount = 0;

  // 0. Inactive (ishdan ketgan) xodimlardan operator raqamini tozalash
  if (pool) {
    try {
      await pool.query(`
        UPDATE public.employees
        SET operator_number = NULL, pbx_extension = NULL
        WHERE active = false AND (operator_number IS NOT NULL OR pbx_extension IS NOT NULL)
      `);
    } catch (_) {}
  }

  // 1. Xodimlar ro'yxatini olamiz (faqat TOSHKENT ACTIVE xodimlari!)
  let employees = [];
  if (pool) {
    await ensureSamarkandCallsTable(pool);
    try {
      const empRes = await pool.query("SELECT id, name, operator_number, pbx_extension FROM public.employees WHERE active = true AND COALESCE(pbx_branch, 'tashkent') = 'tashkent' ORDER BY updated_at DESC, created_at DESC");
      employees = empRes.rows || [];
    } catch (e) {
      console.warn('[relinkAllPbxCalls] Emp query xatosi:', e.message);
    }
  }
  if (!employees.length) {
    employees = readJsonData('employees.json', []).filter(e => e.active !== false && normalizePbxBranch(e.pbx_branch) === 'tashkent');
  }

  // Xodimlar xaritasi: faqat ruxsat berilgan 7 ta operator bo'yicha (eng yangi aktiv xodim)
  const empByOp = new Map();
  employees.forEach(emp => {
    const op = String(emp.operator_number || '').trim();
    const pbx = String(emp.pbx_extension || '').trim();
    if (op && ALLOWED_PBX_OPERATORS.includes(op) && !empByOp.has(op)) empByOp.set(op, emp);
    if (pbx && ALLOWED_PBX_OPERATORS.includes(pbx) && !empByOp.has(pbx)) empByOp.set(pbx, emp);
  });

  // 2. PostgreSQL dagi calls jadvalini to'liq qayta bog'laymiz
  if (pool) {
    try {
      // Begona / noto'g'ri raqamlarni (10, 5000, 5001, 5004, 6200 va hk) tozalash
      await pool.query(`
        UPDATE public.calls
        SET operator_number = NULL, employee_id = NULL, employee_name = NULL
        WHERE operator_number IS NOT NULL
          AND NOT (operator_number = ANY($1::text[]))
      `, [ALLOWED_PBX_OPERATORS]).catch(() => {});

      // Samarqand filialiga o'tkazilgan xodimlarni Toshkent calls jadvalidan uzish
      await pool.query(`
        UPDATE public.calls c
        SET employee_id = NULL, employee_name = NULL
        WHERE c.employee_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.employees e
            WHERE e.id = c.employee_id AND e.pbx_branch = 'samarkand'
          )
      `).catch(() => {});

      if (empByOp.size > 0) {
        for (const [opNum, emp] of empByOp.entries()) {
          if (!opNum) continue;

          // A. Ushbu operator raqamidagi BARCHA qo'ng'iroqlarni hozirgi faol xodimga to'liq yangilash
          const resExistingOp = await pool.query(`
            UPDATE public.calls
            SET employee_id = $2,
                employee_name = $3,
                updated_at = now()
            WHERE operator_number = $1
              AND (employee_id IS NULL OR employee_id <> $2 OR employee_name IS NULL OR employee_name <> $3)
          `, [opNum, emp.id, emp.name]);
          updatedCount += (resExistingOp.rowCount || 0);

          // B. callee operator raqamiga to'g'ri keladigan kiruvchi qo'ng'iroqlar
          const resCallee = await pool.query(`
            UPDATE public.calls
            SET operator_number = $1,
                employee_id = $2,
                employee_name = $3,
                direction = COALESCE(NULLIF(direction, ''), 'in'),
                updated_at = now()
            WHERE (operator_number IS NULL OR operator_number = '' OR operator_number = '—' OR employee_id IS NULL OR employee_id <> $2)
              AND (callee = $1 OR callee = ('SIP/' || $1) OR callee LIKE ($1 || '@%') OR callee LIKE ('%/' || $1))
          `, [opNum, emp.id, emp.name]);
          updatedCount += (resCallee.rowCount || 0);

          // C. caller operator raqamiga to'g'ri keladigan chiquvchi qo'ng'iroqlar
          const resCaller = await pool.query(`
            UPDATE public.calls
            SET operator_number = $1,
                employee_id = $2,
                employee_name = $3,
                direction = 'out',
                updated_at = now()
            WHERE (operator_number IS NULL OR operator_number = '' OR operator_number = '—' OR employee_id IS NULL OR employee_id <> $2)
              AND (caller = $1 OR caller = ('SIP/' || $1) OR caller LIKE ($1 || '@%') OR caller LIKE ('%/' || $1))
          `, [opNum, emp.id, emp.name]);
          updatedCount += (resCaller.rowCount || 0);

          // D. raw_data JSON ichida user/extension/agent mavjud bo'lgan holatlar
          const resRaw = await pool.query(`
            UPDATE public.calls
            SET operator_number = $1,
                employee_id = $2,
                employee_name = $3,
                updated_at = now()
            WHERE (operator_number IS NULL OR operator_number = '' OR operator_number = '—' OR employee_id IS NULL OR employee_id <> $2)
              AND (
                raw_data->>'user' = $1 OR
                raw_data->>'extension' = $1 OR
                raw_data->>'ext' = $1 OR
                raw_data->>'agent' = $1 OR
                raw_data->>'operator' = $1 OR
                raw_data->'user'->>'number' = $1
              )
          `, [opNum, emp.id, emp.name]);
          updatedCount += (resRaw.rowCount || 0);
        }
      }

      // E. Agar operator_number hali ham bo'sh bo'lsa, lekin callee yoki caller ruxsat berilgan 7 ta operatordan biri bo'lsa
      await pool.query(`
        UPDATE public.calls
        SET operator_number = callee,
            direction = COALESCE(NULLIF(direction, ''), 'in'),
            updated_at = now()
        WHERE (operator_number IS NULL OR operator_number = '' OR operator_number = '—')
          AND callee = ANY($1::text[])
      `, [ALLOWED_PBX_OPERATORS]).catch(() => {});

      await pool.query(`
        UPDATE public.calls
        SET operator_number = caller,
            direction = 'out',
            updated_at = now()
        WHERE (operator_number IS NULL OR operator_number = '' OR operator_number = '—')
          AND caller = ANY($1::text[])
      `, [ALLOWED_PBX_OPERATORS]).catch(() => {});
    } catch (dbErr) {
      console.warn('[relinkAllPbxCalls DB]:', dbErr.message);
    }
  }

  // 3. Lokal data/calls.json faylini ham to'g'rilaymiz
  try {
    const localCalls = readLocalCalls();
    let localChanged = false;
    const allowedSet = new Set(ALLOWED_PBX_OPERATORS);

    localCalls.forEach(c => {
      let op = String(c.operator_number || '').trim();
      if (op && !allowedSet.has(op)) {
        c.operator_number = null;
        c.employee_id = null;
        c.employee_name = null;
        localChanged = true;
      }
      const callee = String(c.callee || '').trim();
      const caller = String(c.caller || '').trim();

      let detectedOp = op && allowedSet.has(op) ? op : null;
      if (!detectedOp) {
        if (allowedSet.has(callee)) {
          detectedOp = callee;
          c.direction = c.direction || 'in';
        } else if (allowedSet.has(caller)) {
          detectedOp = caller;
          c.direction = 'out';
        }
      }

      if (detectedOp) {
        c.operator_number = detectedOp;
        if (empByOp.has(detectedOp)) {
          const matchedEmp = empByOp.get(detectedOp);
          if (c.employee_id !== matchedEmp.id || c.employee_name !== matchedEmp.name) {
            c.employee_id = matchedEmp.id;
            c.employee_name = matchedEmp.name;
            localChanged = true;
            updatedCount++;
          }
        }
      }
    });
    if (localChanged) {
      writeLocalCalls(localCalls);
    }
  } catch (e) { }

  if (updatedCount > 0) {
    console.log(`[relinkAllPbxCalls]: Jami ${updatedCount} ta qo'ng'iroq xodimlarga muvaffaqiyatli qayta biriktirildi.`);
  }
  return { ok: true, updated_count: updatedCount };
}

async function getCallsStats(from, to, operator = 'all', status = 'all') {
  const cacheKey = `${from}_${to}_${operator}_${status}`;
  const now = Date.now();
  const cached = pbxStatsCacheMap.get(cacheKey);
  if (cached && (now - cached.timestamp < PBX_STATS_CACHE_TTL_MS)) {
    return cached.data;
  }

  const allowedSet = new Set(ALLOWED_PBX_OPERATORS);
  const OPERATOR_ACCOUNTS_COUNT = 6; // Foydalanuvchi talabi: qat'iy 6 ta inson operator akkaunti (5002 hisobga olinmaydi)
  const pool = getDbPool();
  if (pool) {
    try {
      // 1. Kompaniyaga kelgan barcha umumiy kiruvchi qo'ng'iroqlar soni (X)
      // PBX dagi bor ma'lumot (hech qanday filtrsiz)
      const companyQuery = `
        SELECT
          COUNT(c.id)::int AS total_company_incoming,
          COUNT(c.id) FILTER (WHERE c.status = 'answered')::int AS total_company_answered,
          COUNT(c.id) FILTER (WHERE c.status = 'missed')::int AS total_company_missed
        FROM public.calls c
        WHERE c.call_date BETWEEN $1 AND $2
          AND (LOWER(COALESCE(c.direction, 'in')) IN ('in', 'inbound', '') OR c.direction IS NULL);
      `;
      const companyRes = await pool.query(companyQuery, [from, to]).catch(() => ({ rows: [] }));
      const totalCompanyIncoming = Number(companyRes.rows[0]?.total_company_incoming) || 0;
      const totalCompanyAnswered = Number(companyRes.rows[0]?.total_company_answered) || 0;
      const totalCompanyMissed = Number(companyRes.rows[0]?.total_company_missed) || 0;

      // X: Jami kiruvchilar soni (Kompaniyaga kelgan)
      const X = totalCompanyIncoming;
      // Z: Har bir akkaunt uchun norma: X / 6 (faqat inson operatorlar uchun, 5002 ga norma qo'shilmaydi)
      const Z = OPERATOR_ACCOUNTS_COUNT > 0 ? (X / OPERATOR_ACCOUNTS_COUNT) : 0;

      let statsQuery = `
        SELECT
          c.operator_number,
          COUNT(c.id)::int AS assigned_calls,
          COUNT(c.id) FILTER (WHERE c.status = 'answered')::int AS answered_calls,
          COUNT(c.id) FILTER (WHERE c.status = 'missed')::int AS missed_calls,
          COALESCE(SUM(c.talk_time), 0)::int AS total_talk_seconds,
          CASE
            WHEN COUNT(c.id) FILTER (WHERE c.status = 'answered') > 0
            THEN ROUND(COALESCE(SUM(c.talk_time), 0) / COUNT(c.id) FILTER (WHERE c.status = 'answered'))::int
            ELSE 0
          END AS avg_talk_seconds,
          ROUND(COALESCE(AVG(c.rating) FILTER (WHERE c.rating IS NOT NULL AND c.rating > 0), 0)::numeric, 1)::float AS avg_rating,
          COUNT(c.id) FILTER (WHERE c.rating IS NOT NULL AND c.rating > 0)::int AS rated_calls_count
        FROM public.calls c
        WHERE c.call_date BETWEEN $1 AND $2
          AND (LOWER(COALESCE(c.direction, 'in')) IN ('in', 'inbound', '') OR c.direction IS NULL)
          AND c.operator_number = ANY($3::text[])
      `;
      const params = [from, to, ALLOWED_PBX_OPERATORS];
      if (operator && operator !== 'all') {
        params.push(operator);
        statsQuery += ` AND c.operator_number = $${params.length}`;
      }
      if (status && status !== 'all') {
        params.push(status);
        statsQuery += ` AND c.status = $${params.length}`;
      }
      statsQuery += ` GROUP BY c.operator_number ORDER BY answered_calls DESC, assigned_calls DESC;`;
      const statsRes = await pool.query(statsQuery, params);

      const empQuery = `
        SELECT id, name, operator_number, pbx_extension
        FROM public.employees
        WHERE active = true
          AND COALESCE(pbx_branch, 'tashkent') = 'tashkent'
        ORDER BY updated_at DESC, created_at DESC;
      `;
      const empRes = await pool.query(empQuery).catch(() => ({ rows: [] }));
      const emps = empRes.rows || [];

      const opMap = new Map();
      ALLOWED_PBX_OPERATORS.forEach(opNum => {
        const emp = emps.find(e => (String(e.operator_number || '').trim() === opNum || String(e.pbx_extension || '').trim() === opNum));
        const is5002 = (opNum === '5002');
        const defaultName = DEFAULT_PBX_OPERATOR_NAMES[opNum] || (is5002 ? '5002-operator' : '—');
        opMap.set(opNum, {
          operator_number: opNum,
          employee_id: emp?.id || null,
          employee_name: emp?.name || defaultName,
          total_calls: X, // Barcha akkauntlar uchun bir xil (PBX umumiy kiruvchilar)
          assigned_calls: 0,
          answered_calls: 0,
          missed_calls: 0,
          target_quota: is5002 ? null : (Math.round(Z * 10) / 10),
          answered_percent: is5002 ? null : 0,
          total_talk_seconds: 0,
          avg_talk_seconds: 0,
          avg_rating: null,
          rated_calls_count: 0
        });
      });

      (statsRes.rows || []).forEach(r => {
        const rawOp = String(r.operator_number || '').trim();
        if (opMap.has(rawOp)) {
          const item = opMap.get(rawOp);
          const is5002 = (rawOp === '5002');
          item.total_calls = X; // Barcha akkauntlar uchun bir xil kompaniya kiruvchi qo'ng'iroqlari
          item.assigned_calls = Number(r.assigned_calls) || 0;
          item.answered_calls = Number(r.answered_calls) || 0;
          item.missed_calls = Number(r.missed_calls) || 0;
          if (is5002) {
            item.target_quota = null; // 5002 ga norma qo'shilmaydi
            item.answered_percent = null;
          } else {
            item.target_quota = Math.round(Z * 10) / 10;
            // FORMULA: Y / Z * 100% (Y: gaplashilgan qo'ng'iroqlar, Z: har bir akkaunt normasi X/6)
            item.answered_percent = Z > 0 ? Math.round((item.answered_calls / Z) * 100 * 10) / 10 : 0;
          }
          item.total_talk_seconds = Number(r.total_talk_seconds) || 0;
          item.avg_talk_seconds = Number(r.avg_talk_seconds) || 0;
          item.avg_rating = r.rated_calls_count > 0 ? Number(r.avg_rating) : null;
          item.rated_calls_count = Number(r.rated_calls_count) || 0;
        }
      });

      let operators = Array.from(opMap.values()).sort((a, b) => {
        if (a.operator_number === '5002') return 1;
        if (b.operator_number === '5002') return -1;
        return b.answered_calls - a.answered_calls;
      });
      if (operator && operator !== 'all') {
        operators = operators.filter(o => o.operator_number === operator);
      }

      const totalCalls = X;
      const answeredCalls = totalCompanyAnswered > 0 ? totalCompanyAnswered : operators.reduce((s, x) => s + x.answered_calls, 0);
      const missedCalls = totalCompanyMissed > 0 ? totalCompanyMissed : Math.max(0, totalCalls - answeredCalls);
      const totalTalkSec = operators.reduce((s, x) => s + x.total_talk_seconds, 0);
      const avgTalkSec = answeredCalls > 0 ? Math.round(totalTalkSec / answeredCalls) : 0;
      const answeredPercent = totalCalls > 0 ? Math.round((answeredCalls / totalCalls) * 100 * 10) / 10 : 0;

      const totalRatedCount = operators.reduce((s, x) => s + (x.rated_calls_count || 0), 0);
      const totalWeightedRating = operators.reduce((s, x) => s + ((x.avg_rating || 0) * (x.rated_calls_count || 0)), 0);
      const avgRating = totalRatedCount > 0 ? Math.round((totalWeightedRating / totalRatedCount) * 10) / 10 : null;

      const responseData = {
        ok: true,
        from,
        to,
        operator,
        status,
        summary: {
          total_calls: totalCalls,
          accounts_count: OPERATOR_ACCOUNTS_COUNT,
          target_quota: Math.round(Z * 10) / 10,
          answered_calls: answeredCalls,
          missed_calls: missedCalls,
          answered_percent: answeredPercent,
          total_talk_seconds: totalTalkSec,
          avg_talk_seconds: avgTalkSec,
          avg_rating: avgRating,
          rated_calls_count: totalRatedCount
        },
        operators
      };

      pbxStatsCacheMap.set(cacheKey, { timestamp: Date.now(), data: responseData });
      return responseData;
    } catch (err) {
      console.error('[getCallsStats DB xatosi]:', err.message);
    }
  }

  // Fallback: local calls.json va employees.json dan
  const allEmployees = readJsonData('employees.json', []);
  const allLocalCalls = readLocalCalls();

  const allCompanyIncoming = allLocalCalls.filter(c => {
    const cd = c.call_date || (c.started_at ? c.started_at.split('T')[0] : '');
    const dateMatch = (!from || cd >= from) && (!to || cd <= to);
    const dir = String(c.direction || 'in').toLowerCase().trim();
    const isIncoming = (dir === 'in' || dir === 'inbound' || dir === '');
    const statusMatch = (!status || status === 'all' || c.status === status);
    return dateMatch && isIncoming && statusMatch;
  });

  const X = allCompanyIncoming.length;
  const Z = OPERATOR_ACCOUNTS_COUNT > 0 ? (X / OPERATOR_ACCOUNTS_COUNT) : 0;

  let calls = allCompanyIncoming.filter(c => {
    const op = String(c.operator_number || '').trim();
    const isAllowed = allowedSet.has(op);
    const opMatch = (!operator || operator === 'all' || op === String(operator).trim());
    return isAllowed && opMatch;
  });

  const opMap = new Map();
  ALLOWED_PBX_OPERATORS.forEach(opNum => {
    const emp = allEmployees.find(e => (String(e.operator_number || '').trim() === opNum || String(e.pbx_extension || '').trim() === opNum));
    const is5002 = (opNum === '5002');
    const defaultName = DEFAULT_PBX_OPERATOR_NAMES[opNum] || (is5002 ? '5002-operator' : '—');
    opMap.set(opNum, {
      operator_number: opNum,
      employee_id: emp?.id || null,
      employee_name: emp?.name || defaultName,
      total_calls: X, // Barcha akkauntlar uchun bir xil
      assigned_calls: 0,
      answered_calls: 0,
      missed_calls: 0,
      target_quota: is5002 ? null : (Math.round(Z * 10) / 10),
      answered_percent: is5002 ? null : 0,
      total_talk_seconds: 0,
      avg_talk_seconds: 0,
      total_rating_sum: 0,
      rated_calls_count: 0
    });
  });

  calls.forEach(c => {
    const op = String(c.operator_number || '').trim();
    if (opMap.has(op)) {
      const item = opMap.get(op);
      const is5002 = (op === '5002');
      item.total_calls = X;
      item.assigned_calls = (item.assigned_calls || 0) + 1;
      if (c.status === 'answered') {
        item.answered_calls++;
        item.total_talk_seconds += (c.talk_time || 0);
      } else {
        item.missed_calls++;
      }
      if (is5002) {
        item.target_quota = null;
        item.answered_percent = null;
      } else {
        item.target_quota = Math.round(Z * 10) / 10;
        item.answered_percent = Z > 0 ? Math.round((item.answered_calls / Z) * 100 * 10) / 10 : 0;
      }

      const r = parseFloat(c.rating);
      if (!isNaN(r) && r > 0) {
        item.total_rating_sum += r;
        item.rated_calls_count++;
      }
    }
  });

  let operators = Array.from(opMap.values()).map(x => ({
    operator_number: x.operator_number,
    employee_id: x.employee_id,
    employee_name: x.employee_name,
    total_calls: X,
    assigned_calls: x.assigned_calls,
    answered_calls: x.answered_calls,
    missed_calls: x.missed_calls,
    target_quota: x.operator_number === '5002' ? null : Math.round(Z * 10) / 10,
    answered_percent: x.operator_number === '5002' ? null : (Z > 0 ? Math.round((x.answered_calls / Z) * 100 * 10) / 10 : 0),
    total_talk_seconds: x.total_talk_seconds,
    avg_talk_seconds: x.answered_calls > 0 ? Math.round(x.total_talk_seconds / x.answered_calls) : 0,
    avg_rating: x.rated_calls_count > 0 ? Math.round((x.total_rating_sum / x.rated_calls_count) * 10) / 10 : null,
    rated_calls_count: x.rated_calls_count
  })).sort((a, b) => {
    if (a.operator_number === '5002') return 1;
    if (b.operator_number === '5002') return -1;
    return b.answered_calls - a.answered_calls;
  });

  if (operator && operator !== 'all') {
    operators = operators.filter(o => o.operator_number === operator);
  }

  const totalCalls = X > 0 ? X : calls.length;
  const answeredCalls = allCompanyIncoming.filter(c => c.status === 'answered').length;
  const missedCalls = allCompanyIncoming.filter(c => c.status === 'missed').length;
  const totalTalkSec = calls.reduce((s, c) => s + (c.talk_time || 0), 0);
  const avgTalkSec = answeredCalls > 0 ? Math.round(totalTalkSec / answeredCalls) : 0;

  const allRatedCalls = calls.filter(c => parseFloat(c.rating) > 0);
  const totalRatingSum = allRatedCalls.reduce((s, c) => s + parseFloat(c.rating), 0);
  const avgRating = allRatedCalls.length > 0 ? Math.round((totalRatingSum / allRatedCalls.length) * 10) / 10 : null;

  const responseData = {
    ok: true,
    from,
    to,
    operator,
    status,
    summary: {
      total_calls: totalCalls,
      accounts_count: OPERATOR_ACCOUNTS_COUNT,
      target_quota: Math.round(Z * 10) / 10,
      answered_calls: answeredCalls,
      missed_calls: missedCalls,
      answered_percent: totalCalls > 0 ? Math.round((answeredCalls / totalCalls) * 100 * 10) / 10 : 0,
      total_talk_seconds: totalTalkSec,
      avg_talk_seconds: avgTalkSec,
      avg_rating: avgRating,
      rated_calls_count: allRatedCalls.length
    },
    operators
  };

  pbxStatsCacheMap.set(cacheKey, { timestamp: Date.now(), data: responseData });
  return responseData;
}

async function getCallsList(from, to, operator, status, limit = 50, employeeId = null) {
  limit = Math.min(300, Math.max(1, parseInt(limit, 10) || 50));
  const pool = getDbPool();
  if (pool) {
    try {
      let query = `
        SELECT
          c.id,
          c.call_id,
          c.caller,
          c.callee,
          c.operator_number,
          COALESCE(e.name, c.employee_name, '—') AS employee_name,
          c.direction,
          c.status,
          c.duration,
          c.talk_time,
          c.record_url,
          c.rating,
          c.rating_comment,
          c.call_date,
          c.started_at
        FROM public.calls c
        LEFT JOIN LATERAL (
          SELECT name
          FROM public.employees emp
          WHERE emp.active = true
            AND COALESCE(emp.pbx_branch, 'tashkent') = 'tashkent'
            AND (
              (c.operator_number IS NOT NULL AND c.operator_number <> '' AND (emp.operator_number = c.operator_number OR emp.pbx_extension = c.operator_number))
              OR emp.id::text = c.employee_id
            )
          ORDER BY (emp.operator_number = c.operator_number) DESC, emp.updated_at DESC
          LIMIT 1
        ) e ON true
        WHERE c.operator_number = ANY($1::text[])
      `;
      const params = [ALLOWED_PBX_OPERATORS];
      if (from) {
        params.push(from);
        query += ` AND c.call_date >= $${params.length}`;
      }
      if (to) {
        params.push(to);
        query += ` AND c.call_date <= $${params.length}`;
      }
      if (operator && operator !== 'all') {
        params.push(operator);
        query += ` AND c.operator_number = $${params.length}`;
      }
      if (status && status !== 'all') {
        params.push(status);
        query += ` AND c.status = $${params.length}`;
      }
      if (employeeId) {
        params.push(employeeId);
        query += ` AND (c.employee_id = $${params.length} OR c.operator_number IN (SELECT operator_number FROM public.employees WHERE id = $${params.length} AND operator_number IS NOT NULL))`;
      }
      params.push(limit);
      query += ` ORDER BY c.started_at DESC LIMIT $${params.length}`;

      const res = await pool.query(query, params);
      return { ok: true, calls: res.rows || [] };
    } catch (err) {
      console.error('[getCallsList DB xatosi]:', err.message);
    }
  }

  let calls = readLocalCalls();
  const allEmployees = readJsonData('employees.json', []);
  const empMapByOp = new Map();
  allEmployees.forEach(e => {
    if (e.operator_number) empMapByOp.set(String(e.operator_number).trim(), e.name);
    if (e.pbx_extension) empMapByOp.set(String(e.pbx_extension).trim(), e.name);
  });

  calls = calls.filter(c => ALLOWED_PBX_OPERATORS.includes(String(c.operator_number || '').trim()));
  if (from) calls = calls.filter(c => (c.call_date || '').substring(0, 10) >= from);
  if (to) calls = calls.filter(c => (c.call_date || '').substring(0, 10) <= to);
  if (operator && operator !== 'all') {
    calls = calls.filter(c => c.operator_number === operator);
  }
  if (status && status !== 'all') calls = calls.filter(c => c.status === status);

  // Operatorlar bo'yicha filtrlash
  calls = calls.filter(c => {
    if (employeeId) {
      const emp = allEmployees.find(e => e.id === employeeId);
      const op = emp?.operator_number || emp?.pbx_extension;
      if (c.employee_id !== employeeId && (!op || c.operator_number !== op)) return false;
    }
    return true;
  });

  calls.sort((a, b) => new Date(b.started_at || 0) - new Date(a.started_at || 0));

  const enriched = calls.slice(0, limit).map(c => {
    let empName = c.employee_name;
    let opNum = c.operator_number;

    if (!empName || empName === '—' || empName === 'Biriktirilmagan') {
      const found = empMapByOp.get(String(opNum || '').trim()) ||
                    empMapByOp.get(String(c.callee || '').trim()) ||
                    empMapByOp.get(String(c.caller || '').trim());
      if (found) empName = found;
    }
    if (!opNum || opNum === '—') {
      if (empMapByOp.has(String(c.callee || '').trim())) opNum = String(c.callee).trim();
      else if (empMapByOp.has(String(c.caller || '').trim())) opNum = String(c.caller).trim();
    }

    return {
      ...c,
      operator_number: opNum || '—',
      employee_name: empName || '—'
    };
  });

  return { ok: true, calls: enriched };
}


async function handlePbxStats(req, res, reqUrl) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const from = reqUrl.searchParams.get('from') || today;
    const to = reqUrl.searchParams.get('to') || today;
    const operator = reqUrl.searchParams.get('operator') || 'all';
    const status = reqUrl.searchParams.get('status') || 'all';

    const result = await getCallsStats(from, to, operator, status);
    return sendJson(res, 200, result);
  } catch (e) {
    console.error('[handlePbxStats error]:', e);
    return sendJson(res, 500, { ok: false, error: e.message });
  }
}

async function handlePbxCalls(req, res, reqUrl) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const from = reqUrl.searchParams.get('from') || today;
    const to = reqUrl.searchParams.get('to') || today;
    const operator = reqUrl.searchParams.get('operator') || 'all';
    const status = reqUrl.searchParams.get('status') || 'all';
    const limit = reqUrl.searchParams.get('limit') || 50;
    const employeeId = reqUrl.searchParams.get('employee_id') || null;

    const result = await getCallsList(from, to, operator, status, limit, employeeId);
    return sendJson(res, 200, result);
  } catch (e) {
    console.error('[handlePbxCalls error]:', e);
    return sendJson(res, 500, { ok: false, error: e.message });
  }
}

async function handlePbxRelink(req, res) {
  try {
    const result = await relinkAllPbxCalls();
    return sendJson(res, 200, result);
  } catch (err) {
    console.error('[handlePbxRelink error]:', err);
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleRatePbxCall(req, res, targetCallId = null) {
  try {
    const body = await readJson(req);
    const callId = targetCallId || body.call_id || body.id;
    const rating = Math.max(1, Math.min(5, parseFloat(body.rating || 5)));
    const comment = String(body.comment || body.rating_comment || '').trim() || null;

    if (!callId) {
      return sendJson(res, 400, { ok: false, error: 'call_id berilmadi' });
    }

    const pool = getDbPool();
    if (pool) {
      try {
        await pool.query(
          'UPDATE public.calls SET rating = $1, rating_comment = $2, updated_at = now() WHERE call_id = $3',
          [rating, comment, callId]
        );
      } catch (e) {
        console.warn('[handleRatePbxCall DB xatosi]:', e.message);
      }
    }

    const list = readLocalCalls();
    const idx = list.findIndex(c => c.call_id === callId);
    if (idx >= 0) {
      list[idx].rating = rating;
      list[idx].rating_comment = comment;
      list[idx].updated_at = new Date().toISOString();
      writeLocalCalls(list);
    }

    return sendJson(res, 200, { ok: true, call_id: callId, rating, comment });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

// ============================================================
//  SAMARQAND ONLINEPBX INTEGRATSIYASI VA MONITORINGI
//  (Toshkent xodimlaridan to'liq ajratilgan - Alohida tizim)
// ============================================================

const SAMARKAND_CALLS_DATA_FILE = path.join(ROOT, 'data', 'calls_samarkand.json');
const SAMARKAND_USERS_DATA_FILE = path.join(ROOT, 'data', 'samarkand_users.json');
const EXCLUDED_SAMARKAND_PBX_OPERATORS = new Set(['10', '5000', '5100', '5101']);

function isExcludedSamarkandOperator(num) {
  const s = String(num || '').trim();
  if (!s) return true;
  if (EXCLUDED_SAMARKAND_PBX_OPERATORS.has(s)) return true;
  if (/^5\d{3}$/.test(s)) return true;
  if (s === '10' || s.length <= 2) return true; // 1-2 xonali texnik raqamlar operator hisoblanmaydi
  return false;
}

function getSamarkandPbxDomain() {
  const domain = (process.env.ONLINEPBX_SAMARKAND_DOMAIN || '').trim();
  if (domain === 'pbx39081.onpbx.ru') return '';
  return domain;
}

function getSamarkandPbxToken() {
  return (process.env.ONLINEPBX_SAMARKAND_TOKEN || 'aHdjTUwwR3pGbXhRMUZNYmRuOVVlU2huWWFaa1pobG4').trim();
}

let lastSamarkandPbxSyncTime = 0;
let isSamarkandPbxSyncing = false;
const samarkandPbxStatsCacheMap = new Map();
const SAMARKAND_PBX_STATS_CACHE_TTL_MS = 15000;

function readLocalSamarkandCalls() {
  try {
    if (fs.existsSync(SAMARKAND_CALLS_DATA_FILE)) {
      const txt = fs.readFileSync(SAMARKAND_CALLS_DATA_FILE, 'utf8');
      return JSON.parse(txt) || [];
    }
  } catch (e) { }
  return [];
}

function writeLocalSamarkandCalls(calls) {
  try {
    const dataDir = path.join(ROOT, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    const trimmed = (calls || []).slice(-50000);
    fs.writeFileSync(SAMARKAND_CALLS_DATA_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  } catch (e) {
    console.warn('[writeLocalSamarkandCalls xatosi]:', e.message);
  }
}

function readLocalSamarkandUsers() {
  try {
    if (fs.existsSync(SAMARKAND_USERS_DATA_FILE)) {
      const txt = fs.readFileSync(SAMARKAND_USERS_DATA_FILE, 'utf8');
      const arr = JSON.parse(txt) || [];
      return arr.filter(u => !isExcludedSamarkandOperator(u?.auth_name || u?.number));
    }
  } catch (e) { }
  return [];
}

function writeLocalSamarkandUsers(users) {
  try {
    const dataDir = path.join(ROOT, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(SAMARKAND_USERS_DATA_FILE, JSON.stringify(users || [], null, 2), 'utf8');
  } catch (e) {
    console.warn('[writeLocalSamarkandUsers xatosi]:', e.message);
  }
}

async function fetchSamarkandOnlinePbxUsers(auth) {
  if (!auth) return readLocalSamarkandUsers();
  const domain = getSamarkandPbxDomain();
  if (!domain) return readLocalSamarkandUsers();
  const url = `https://api2.onlinepbx.ru/${domain}/user/get.json`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'x-pbx-authentication': `${auth.key_id}:${auth.key}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      signal: AbortSignal.timeout(15000)
    });
    const json = await res.json().catch(() => ({}));
    if (Array.isArray(json?.data)) {
      const users = json.data.map(u => {
        const ext = String(u.num || u.auth_name || u.number || u.extension || u.login || '').trim();
        const fullName = String(u.name || u.fullname || u.full_name || u.fio || ext || '').trim();
        return {
          id: u.id || ext,
          auth_name: ext,
          name: fullName,
          email: u.email || null
        };
      }).filter(u => u.auth_name && !isExcludedSamarkandOperator(u.auth_name));
      writeLocalSamarkandUsers(users);
      console.log(`[Samarkand OnlinePBX]: ${users.length} ta foydalanuvchi akkaunti topildi.`);
      return users;
    }
  } catch (err) {
    console.warn('[fetchSamarkandOnlinePbxUsers xatosi]:', err.message);
  }
  return readLocalSamarkandUsers();
}

let samarkandTableReady = false;
async function ensureSamarkandCallsTable(pool) {
  const db = pool || getDbPool();
  if (!db || samarkandTableReady) return;
  try {
    await db.query(`ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS pbx_branch TEXT DEFAULT 'tashkent';`).catch(() => {});
    await db.query(`UPDATE public.employees SET pbx_branch = 'tashkent' WHERE pbx_branch IS NULL OR pbx_branch = '';`).catch(() => {});
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.samarkand_calls (
        id TEXT PRIMARY KEY DEFAULT md5(random()::text || clock_timestamp()::text),
        call_id TEXT UNIQUE,
        caller TEXT,
        callee TEXT,
        operator_number TEXT,
        employee_id TEXT,
        employee_name TEXT,
        direction TEXT DEFAULT 'in',
        status TEXT NOT NULL DEFAULT 'missed',
        duration INTEGER NOT NULL DEFAULT 0,
        talk_time INTEGER NOT NULL DEFAULT 0,
        record_url TEXT,
        rating NUMERIC,
        rating_comment TEXT,
        raw_data JSONB,
        call_date DATE NOT NULL DEFAULT CURRENT_DATE,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_samarkand_calls_call_date ON public.samarkand_calls(call_date);`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS idx_samarkand_calls_operator_number ON public.samarkand_calls(operator_number);`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS idx_samarkand_calls_employee_id ON public.samarkand_calls(employee_id);`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS idx_samarkand_calls_status ON public.samarkand_calls(status);`).catch(() => {});
    await db.query(`CREATE INDEX IF NOT EXISTS idx_samarkand_calls_started_at ON public.samarkand_calls(started_at);`).catch(() => {});
    await db.query(`
      UPDATE public.samarkand_calls sc
      SET employee_id = NULL, employee_name = NULL
      WHERE sc.employee_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.employees e
          WHERE e.id = sc.employee_id AND e.pbx_branch = 'samarkand' AND e.active = true
        );
    `).catch(() => {});
    await db.query(`
      UPDATE public.samarkand_calls
      SET operator_number = callee
      WHERE (operator_number = '10' OR operator_number IS NULL OR operator_number = '' OR operator_number ~ '^5[0-9]{3}$')
        AND callee IN ('100', '101', '102', '103', '104', '105', '106', '107', '108', '109');
    `).catch(() => {});
    await db.query(`UPDATE public.samarkand_calls SET operator_number = NULL WHERE operator_number ~ '^5[0-9]{3}$' OR operator_number = '10' OR LENGTH(operator_number) <= 2;`).catch(() => {});
    await db.query(`DELETE FROM public.samarkand_calls WHERE (operator_number = '10' AND (callee IS NULL OR callee = '10')) OR (callee = '10' AND status = 'missed') OR (status = 'missed' AND duration <= 22);`).catch(() => {});
    await db.query(`
      UPDATE public.samarkand_calls sc
      SET employee_id = e.id, employee_name = e.name
      FROM public.employees e
      WHERE e.active = true AND e.pbx_branch = 'samarkand'
        AND (sc.operator_number = e.operator_number OR sc.operator_number = e.pbx_extension)
        AND (sc.employee_id IS NULL OR sc.employee_id <> e.id OR sc.employee_name IS NULL OR sc.employee_name <> e.name);
    `).catch(() => {});
    samarkandTableReady = true;
    console.log('[PostgreSQL]: public.samarkand_calls jadvali va pbx_branch ustuni tayyor.');
  } catch (err) {
    console.error('[ensureSamarkandCallsTable xatosi]:', err.message);
  }
}

async function saveSamarkandCallRecord(call) {
  const pool = getDbPool();
  if (pool) {
    await ensureSamarkandCallsTable(pool);
    try {
      const query = `
        INSERT INTO public.samarkand_calls (
          call_id, caller, callee, operator_number, employee_id, employee_name, direction, status,
          duration, talk_time, record_url, raw_data, call_date, started_at, rating, rating_comment
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, $12, $13, $14, $15)
        ON CONFLICT (call_id) DO UPDATE SET
          caller = COALESCE(NULLIF(EXCLUDED.caller, ''), public.samarkand_calls.caller),
          callee = COALESCE(NULLIF(EXCLUDED.callee, ''), public.samarkand_calls.callee),
          operator_number = COALESCE(NULLIF(EXCLUDED.operator_number, ''), public.samarkand_calls.operator_number),
          employee_id = COALESCE(EXCLUDED.employee_id, public.samarkand_calls.employee_id),
          employee_name = COALESCE(EXCLUDED.employee_name, public.samarkand_calls.employee_name),
          direction = COALESCE(EXCLUDED.direction, public.samarkand_calls.direction),
          status = EXCLUDED.status,
          duration = GREATEST(public.samarkand_calls.duration, EXCLUDED.duration),
          talk_time = GREATEST(public.samarkand_calls.talk_time, EXCLUDED.talk_time),
          rating = COALESCE(EXCLUDED.rating, public.samarkand_calls.rating),
          rating_comment = COALESCE(EXCLUDED.rating_comment, public.samarkand_calls.rating_comment),
          call_date = COALESCE(EXCLUDED.call_date, public.samarkand_calls.call_date),
          started_at = COALESCE(EXCLUDED.started_at, public.samarkand_calls.started_at),
          raw_data = EXCLUDED.raw_data,
          updated_at = now()
        RETURNING *;
      `;
      const res = await pool.query(query, [
        call.call_id,
        call.caller,
        call.callee,
        call.operator_number,
        call.employee_id || null,
        call.employee_name || null,
        call.direction,
        call.status,
        call.duration,
        call.talk_time,
        JSON.stringify(call.raw_data || {}),
        call.call_date,
        call.started_at,
        call.rating !== undefined ? call.rating : null,
        call.rating_comment || null
      ]);
      if (res.rows && res.rows[0]) {
        call = { ...call, ...res.rows[0] };
      }
    } catch (dbErr) {
      console.warn('[saveSamarkandCallRecord DB xatosi]:', dbErr.message);
    }
  }

  try {
    const list = readLocalSamarkandCalls();
    const idx = list.findIndex(c => c.call_id === call.call_id);
    if (idx >= 0) {
      list[idx] = {
        ...list[idx],
        ...call,
        employee_id: call.employee_id !== undefined ? call.employee_id : list[idx].employee_id,
        rating: call.rating !== undefined ? call.rating : list[idx].rating,
        rating_comment: call.rating_comment !== undefined ? call.rating_comment : list[idx].rating_comment,
        updated_at: new Date().toISOString()
      };
    } else {
      list.push({ ...call, employee_id: call.employee_id || null, created_at: new Date().toISOString() });
    }
    writeLocalSamarkandCalls(list);
  } catch (e) {
    console.warn('[saveSamarkandCallRecord local write error]:', e.message);
  }

  try { samarkandPbxStatsCacheMap.clear(); } catch (_) {}
  return call;
}

async function authenticateSamarkandOnlinePbx() {
  const token = getSamarkandPbxToken();
  if (!token) {
    console.warn('[Samarkand OnlinePBX Sync]: getSamarkandPbxToken() topilmadi!');
    return null;
  }
  const domain = getSamarkandPbxDomain();
  if (!domain) {
    console.warn('[Samarkand OnlinePBX Sync]: ONLINEPBX_SAMARKAND_DOMAIN kiritilmagan. .env faylida ONLINEPBX_SAMARKAND_DOMAIN=... ko\'rsatilishi kerak.');
    return null;
  }
  const authUrl = `https://api2.onlinepbx.ru/${domain}/auth.json`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const authRes = await fetch(authUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `auth_key=${encodeURIComponent(token)}`,
        signal: AbortSignal.timeout(15000)
      }).catch(() => null);
      const authData = authRes && authRes.ok ? await authRes.json().catch(() => ({})) : null;
      if (authData?.data?.key && authData?.data?.key_id) {
        return { key: authData.data.key, key_id: authData.data.key_id };
      }
      if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
    } catch (e) {
      if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
  return null;
}

async function fetchSamarkandPbxRangeChunkWithPagination(interval, auth, samarkandUserMap, samarkandEmpByOp, pool) {
  const domain = getSamarkandPbxDomain();
  const searchUrl = `https://api2.onlinepbx.ru/${domain}/mongo_history/search.json`;
  let totalSaved = 0;
  let totalFetched = 0;
  let totalSkippedShort = 0;
  let page = 1;
  const PAGE_LIMIT = 100;

  while (true) {
    let rawCalls = null;
    let lastErr = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const bodyParams = `start_stamp_from=${interval.from}&start_stamp_to=${interval.to}&page=${page}&limit=${PAGE_LIMIT}`;
        const res = await fetch(searchUrl, {
          method: 'POST',
          headers: {
            'x-pbx-authentication': `${auth.key_id}:${auth.key}`,
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: bodyParams,
          signal: AbortSignal.timeout(60000)
        });
        const result = await res.json().catch(() => ({}));
        if (Array.isArray(result?.data)) {
          rawCalls = result.data;
          break;
        } else {
          const comment = String(result?.comment || '');
          if (comment.includes('auth') || comment.includes('API_KEY') || comment.includes('key')) {
            const freshAuth = await authenticateSamarkandOnlinePbx();
            if (freshAuth) {
              auth.key = freshAuth.key;
              auth.key_id = freshAuth.key_id;
            }
          }
          lastErr = new Error(result?.comment || 'Invalid API response format');
          if (attempt < 3) await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      } catch (err) {
        lastErr = err;
        if (attempt < 3) await new Promise(r => setTimeout(r, 1500 * attempt));
      }
    }

    if (!rawCalls) {
      throw new Error(`Samarkand PBX fetch failed for interval ${interval.from}..${interval.to} page ${page}: ${lastErr?.message || 'Unknown network error'}`);
    }

    totalFetched += rawCalls.length;
    if (rawCalls.length === 0) break;

    const chunkPreparedCalls = [];
    for (const raw of rawCalls) {
      const uuid = raw.uuid;
      if (!uuid) continue;

      const startStamp = Number(raw.start_stamp) || 0;
      if (!startStamp) continue;
      const startedAt = new Date(startStamp * 1000).toISOString();
      const tashkentDate = new Date(startStamp * 1000 + 5 * 3600 * 1000).toISOString().split('T')[0];

      const duration = Number(raw.duration) || 0;
      const talkTime = Number(raw.user_talk_time || raw.billsec) || 0;
      const hangupCause = String(raw.hangup_cause || '').toUpperCase();
      const isAnswered = (hangupCause === 'NORMAL_CLEARING' && talkTime > 0) || (raw.contacted === true && talkTime > 0) || (talkTime > 0);
      const status = isAnswered ? 'answered' : 'missed';

      const caller = String(raw.caller_id_number || raw.caller || '').trim();
      const callee = String(raw.destination_number || raw.callee || '').trim();

      const isExcludedOp = (n) => isExcludedSamarkandOperator(n);
      let operatorNumber = null;
      // 1. Javob bergan haqiqiy operator (5000, 5100, 5101, 10 kabi texnik raqamlarni tashlab o'tamiz)
      if (Array.isArray(raw.events)) {
        for (const ev of raw.events) {
          const num = String(ev.number || ev.user || '').trim();
          if (ev.answered_stamp && !isExcludedOp(num) && num.length >= 3) {
            operatorNumber = num;
            break;
          }
        }
      }
      // 2. Events ichidan haqiqiy operator (3-4 xonali)
      if (!operatorNumber && Array.isArray(raw.events)) {
        for (const ev of raw.events) {
          const num = String(ev.number || ev.user || '').trim();
          if (!isExcludedOp(num) && num.length >= 3 && num.length <= 4) {
            operatorNumber = num;
            break;
          }
        }
      }
      // 3. Callee (haqiqiy operator raqami, masalan 100, 101)
      if (!operatorNumber) {
        if (callee && callee.length >= 3 && callee.length <= 4 && !isExcludedOp(callee)) operatorNumber = callee;
        else if (caller && caller.length >= 3 && caller.length <= 4 && !isExcludedOp(caller)) operatorNumber = caller;
      }
      // 4. OnlinePBX user (faqat 3-4 xonali va taqiqlanmagan)
      if (!operatorNumber && raw.user) {
        const uNum = String(raw.user).trim();
        if (!isExcludedOp(uNum) && uNum.length >= 3 && uNum.length <= 4) operatorNumber = uNum;
      }

      const acct = String(raw.accountcode || '').toLowerCase();
      const isOutbound = acct.includes('out') || acct === 'local' || (operatorNumber && caller === operatorNumber);
      if (isOutbound) continue;
      const direction = 'in';

      if (duration <= 22 && status === 'missed') {
        totalSkippedShort++;
        continue;
      }

      const is5002 = (operatorNumber === '5002');
      const matchedEmp = (operatorNumber && samarkandEmpByOp) ? samarkandEmpByOp.get(operatorNumber) : null;
      const samarkandUser = (operatorNumber && samarkandUserMap) ? samarkandUserMap.get(operatorNumber) : null;
      const employeeId = matchedEmp ? matchedEmp.id : null;
      const employeeName = matchedEmp?.name || samarkandUser?.name || (is5002 ? '5002-operator' : (operatorNumber ? `Operator ${operatorNumber}` : null));

      const rawScore = raw.quality_score ?? raw.rating ?? raw.score;
      let rating = null;
      if (rawScore !== undefined && rawScore !== null && rawScore !== '') {
        const num = parseFloat(rawScore);
        if (!isNaN(num) && num >= 1 && num <= 5) {
          rating = Math.round(num * 10) / 10;
        }
      }

      chunkPreparedCalls.push({
        call_id: uuid,
        caller,
        callee,
        operator_number: operatorNumber,
        employee_id: employeeId, // Faqat Samarqand filiali xodimi (Toshkent xodimi hech qachon ulanmaydi)
        employee_name: employeeName,
        direction,
        status,
        duration,
        talk_time: talkTime,
        record_url: null,
        rating,
        rating_comment: rating ? 'Samarqand OnlinePBX bahosi' : null,
        raw_data: raw,
        call_date: tashkentDate,
        started_at: startedAt
      });
    }

    if (pool && chunkPreparedCalls.length > 0) {
      const BATCH_SIZE = 100;
      for (let i = 0; i < chunkPreparedCalls.length; i += BATCH_SIZE) {
        const chunk = chunkPreparedCalls.slice(i, i + BATCH_SIZE);
        const valuePlaceholders = [];
        const params = [];
        chunk.forEach((c, idx) => {
          const offset = idx * 15;
          valuePlaceholders.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, NULL, $${offset + 11}, $${offset + 12}, $${offset + 13}, $${offset + 14}, $${offset + 15})`);
          params.push(
            c.call_id, c.caller, c.callee, c.operator_number, c.employee_id, c.employee_name,
            c.direction, c.status, c.duration, c.talk_time,
            JSON.stringify(c.raw_data || {}), c.call_date, c.started_at, c.rating, c.rating_comment
          );
        });

        const batchQuery = `
          INSERT INTO public.samarkand_calls (
            call_id, caller, callee, operator_number, employee_id, employee_name, direction, status,
            duration, talk_time, record_url, raw_data, call_date, started_at, rating, rating_comment
          ) VALUES ${valuePlaceholders.join(', ')}
          ON CONFLICT (call_id) DO UPDATE SET
            caller = COALESCE(NULLIF(EXCLUDED.caller, ''), public.samarkand_calls.caller),
            callee = COALESCE(NULLIF(EXCLUDED.callee, ''), public.samarkand_calls.callee),
            operator_number = COALESCE(NULLIF(EXCLUDED.operator_number, ''), public.samarkand_calls.operator_number),
            employee_id = COALESCE(EXCLUDED.employee_id, public.samarkand_calls.employee_id),
            employee_name = COALESCE(EXCLUDED.employee_name, public.samarkand_calls.employee_name),
            direction = COALESCE(EXCLUDED.direction, public.samarkand_calls.direction),
            status = EXCLUDED.status,
            duration = GREATEST(public.samarkand_calls.duration, EXCLUDED.duration),
            talk_time = GREATEST(public.samarkand_calls.talk_time, EXCLUDED.talk_time),
            rating = COALESCE(EXCLUDED.rating, public.samarkand_calls.rating),
            rating_comment = COALESCE(EXCLUDED.rating_comment, public.samarkand_calls.rating_comment),
            call_date = COALESCE(EXCLUDED.call_date, public.samarkand_calls.call_date),
            started_at = COALESCE(EXCLUDED.started_at, public.samarkand_calls.started_at),
            raw_data = EXCLUDED.raw_data,
            updated_at = now();
        `;
        try {
          await pool.query(batchQuery, params);
          totalSaved += chunk.length;
        } catch (bErr) {
          for (const c of chunk) {
            try {
              await saveSamarkandCallRecord(c);
              totalSaved++;
            } catch (_) {}
          }
        }
      }
    } else if (chunkPreparedCalls.length > 0) {
      const list = readLocalSamarkandCalls();
      const localMap = new Map();
      list.forEach(c => { if (c.call_id) localMap.set(c.call_id, c); });
      let localChanged = false;

      for (const c of chunkPreparedCalls) {
        if (localMap.has(c.call_id)) {
          const existing = localMap.get(c.call_id);
          Object.assign(existing, c, {
            employee_id: c.employee_id || existing.employee_id || null,
            rating: c.rating !== undefined ? c.rating : existing.rating,
            rating_comment: c.rating_comment !== undefined ? c.rating_comment : existing.rating_comment,
            updated_at: new Date().toISOString()
          });
        } else {
          const newRec = { ...c, employee_id: c.employee_id || null, created_at: new Date().toISOString() };
          list.push(newRec);
          localMap.set(c.call_id, newRec);
        }
        totalSaved++;
        localChanged = true;
      }
      if (localChanged) {
        writeLocalSamarkandCalls(list);
      }
    }

    // OnlinePBX da so'rov berilgan barcha qo'ng'iroqlar to'liq bitta javobda qaytadi
    break;
  }

  return { fetched: totalFetched, saved: totalSaved, skipped: totalSkippedShort };
}

async function syncSamarkandOnlinePbxCalls(options = {}) {
  if (isSamarkandPbxSyncing) {
    return { ok: false, busy: true, message: "Samarqand PBX sinxronlash allaqachon bajarilmoqda" };
  }
  const pool = getDbPool();
  if (pool) {
    await ensureSamarkandCallsTable(pool);
  }
  let lockClient = null;
  let advisoryLockAcquired = false;
  if (pool) {
    try {
      lockClient = await pool.connect();
      const lockRes = await lockClient.query("SELECT pg_try_advisory_lock(847293) AS acquired");
      advisoryLockAcquired = Boolean(lockRes.rows[0]?.acquired);
      if (!advisoryLockAcquired) {
        lockClient.release();
        lockClient = null;
        return { ok: false, busy: true, message: "Samarqand PBX sinxronlash boshqa jarayonda bajarilmoqda" };
      }
    } catch (_) {
      if (lockClient) { lockClient.release(); lockClient = null; }
    }
  }
  isSamarkandPbxSyncing = true;
  try {
    const domain = getSamarkandPbxDomain();
    if (!domain) {
      throw new Error("ONLINEPBX_SAMARKAND_DOMAIN kiritilmagan. .env fayliga ONLINEPBX_SAMARKAND_DOMAIN=<sizning_domen>.onpbx.ru ni yozing.");
    }
    const auth = await authenticateSamarkandOnlinePbx();
    if (!auth) {
      throw new Error(`Samarqand OnlinePBX auth xatosi: '${domain}' domeni berilgan token bilan mos kelmadi. OnlinePBX kabinetingizdagi aniq domen nomini tekshiring.`);
    }

    // Samarqand OnlinePBX dagi barcha foydalanuvchilar (SIP akkauntlar)ni yuklab olamiz
    const samarkandUsers = await fetchSamarkandOnlinePbxUsers(auth).catch(() => []);
    const samarkandUserMap = new Map();
    (samarkandUsers || []).forEach(u => {
      const num = String(u.auth_name || u.number || '').trim();
      if (num) samarkandUserMap.set(num, u);
    });

    // Faqat SAMARQAND filialiga tegishli aktiv xodimlarni yuklaymiz (Toshkent xodimlari aralashmaydi!)
    let samarkandEmps = [];
    if (pool) {
      const eRes = await pool.query(
        "SELECT id, name, operator_number, pbx_extension FROM public.employees WHERE active = true AND pbx_branch = 'samarkand' ORDER BY updated_at DESC, created_at DESC"
      ).catch(() => ({ rows: [] }));
      samarkandEmps = eRes.rows || [];
    } else {
      samarkandEmps = readJsonData('employees.json', []).filter(e => e.active !== false && normalizePbxBranch(e.pbx_branch) === 'samarkand');
    }
    const samarkandEmpByOp = new Map();
    samarkandEmps.forEach(emp => {
      const op = String(emp.operator_number || '').trim();
      const pbx = String(emp.pbx_extension || '').trim();
      if (op && !samarkandEmpByOp.has(op)) samarkandEmpByOp.set(op, emp);
      if (pbx && !samarkandEmpByOp.has(pbx)) samarkandEmpByOp.set(pbx, emp);
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const SAFETY_OVERLAP_SEC = 10 * 60;
    const todayDateStr = new Date(Date.now() + 5 * 3600 * 1000).toISOString().split('T')[0];
    const todayStartSec = Math.floor(new Date(todayDateStr + 'T00:00:00+05:00').getTime() / 1000);

    let startStampFrom = null;
    let endStampTo = nowSec;

    if (typeof options === "object" && options !== null) {
      if (options.fromStamp) {
        startStampFrom = Number(options.fromStamp);
      } else if (options.from) {
        startStampFrom = String(options.from).length === 10 && !options.from.includes('-')
          ? Number(options.from)
          : Math.floor(new Date(options.from + 'T00:00:00+05:00').getTime() / 1000);
      } else if (options.days) {
        startStampFrom = nowSec - (Number(options.days) * 86400);
      }

      if (options.toStamp) {
        endStampTo = Number(options.toStamp);
      } else if (options.to) {
        endStampTo = String(options.to).length === 10 && !options.to.includes('-')
          ? Number(options.to)
          : Math.floor(new Date(options.to + 'T23:59:59+05:00').getTime() / 1000);
        if (endStampTo > nowSec && options.to === todayDateStr) {
          endStampTo = nowSec;
        }
      }
    }

    if (!startStampFrom) startStampFrom = todayStartSec;
    if (startStampFrom >= endStampTo) startStampFrom = endStampTo - SAFETY_OVERLAP_SEC;

    const CHUNK_SECONDS = 24 * 3600;
    const intervals = [];
    let curr = startStampFrom;
    while (curr < endStampTo) {
      let nxt = curr + CHUNK_SECONDS;
      if (nxt > endStampTo) nxt = endStampTo;
      intervals.push({ from: curr, to: nxt });
      curr = nxt;
    }

    let totalFetched = 0;
    let totalSaved = 0;

    for (const interval of intervals) {
      const fromDateStr = new Date(interval.from * 1000 + 5 * 3600 * 1000).toISOString().split("T")[0];
      const toDateStr = new Date(interval.to * 1000 + 5 * 3600 * 1000).toISOString().split("T")[0];

      const res = await fetchSamarkandPbxRangeChunkWithPagination(interval, auth, samarkandUserMap, samarkandEmpByOp, pool);
      totalFetched += res.fetched;
      totalSaved += res.saved;
      console.log(`[Samarkand OnlinePBX Sync] ${fromDateStr} → ${toDateStr}: fetched ${res.fetched}, saved ${res.saved}`);
    }

    const syncFinishTime = Math.floor(Date.now() / 1000);
    await setSyncState("samarkand_last_sync_at", syncFinishTime);
    lastSamarkandPbxSyncTime = Date.now();
    samarkandPbxStatsCacheMap.clear();

    return {
      ok: true,
      total_fetched: totalFetched,
      saved_count: totalSaved,
      from_stamp: startStampFrom,
      to_stamp: endStampTo,
      last_sync_at: syncFinishTime,
      accounts_count: samarkandUsers.length
    };
  } catch (err) {
    console.warn("[Samarkand OnlinePBX Sync error]:", err.message);
    return { ok: false, error: err.message };
  } finally {
    isSamarkandPbxSyncing = false;
    if (lockClient) {
      if (advisoryLockAcquired) {
        try { await lockClient.query("SELECT pg_advisory_unlock(847293)"); } catch (_) {}
      }
      lockClient.release();
      lockClient = null;
    }
  }
}

async function runInitialSamarkandPbxBackfillIfNeeded() {
  const domain = getSamarkandPbxDomain();
  if (!domain) return;
  if (isSamarkandPbxSyncing) return;
  const pool = getDbPool();
  if (pool) {
    await ensureSamarkandCallsTable(pool);
  }
  let lockClient = null;
  let advisoryLockAcquired = false;
  if (pool) {
    try {
      lockClient = await pool.connect();
      const lockRes = await lockClient.query("SELECT pg_try_advisory_lock(847293) AS acquired");
      advisoryLockAcquired = Boolean(lockRes.rows[0]?.acquired);
      if (!advisoryLockAcquired) {
        lockClient.release();
        lockClient = null;
        return;
      }
    } catch (_) {
      if (lockClient) { lockClient.release(); lockClient = null; }
    }
  }

  try {
    const existingDaysSet = new Set();
    if (pool) {
      try {
        const r = await pool.query("SELECT to_char(call_date, 'YYYY-MM-DD') as day, count(*) as cnt FROM public.samarkand_calls GROUP BY call_date");
        (r.rows || []).forEach(row => {
          if (Number(row.cnt) > 0 && row.day) existingDaysSet.add(row.day);
        });
      } catch (e) {
        console.warn("[Samarkand Backfill DB check]:", e.message);
      }
    }

    const missingDays = [];
    const startDay = new Date("2026-10-13T00:00:00+05:00");
    const todayDateStr = new Date(Date.now() + 5 * 3600 * 1000).toISOString().split('T')[0];
    const todayDate = new Date(todayDateStr + "T00:00:00+05:00");

    let curDay = new Date(startDay);
    while (curDay < todayDate) {
      const y = curDay.getFullYear();
      const m = String(curDay.getMonth() + 1).padStart(2, "0");
      const d = String(curDay.getDate()).padStart(2, "0");
      const dayStr = `${y}-${m}-${d}`;
      if (!existingDaysSet.has(dayStr)) {
        missingDays.push(dayStr);
      }
      curDay.setDate(curDay.getDate() + 1);
    }

    if (lockClient) {
      if (advisoryLockAcquired) {
        try { await lockClient.query("SELECT pg_advisory_unlock(847293)"); } catch (_) {}
      }
      lockClient.release();
      lockClient = null;
    }

    console.log(`[Samarkand OnlinePBX Startup]: Bugungi kun (${todayDateStr}) yangilanmoqda...`);
    await syncSamarkandOnlinePbxCalls({ from: todayDateStr, to: todayDateStr });

    if (missingDays.length > 0) {
      console.log(`[Samarkand OnlinePBX Backfill]: Topilgan bo'sh kunlar (${missingDays.length} ta) yuklanmoqda...`);
      for (const mDay of missingDays) {
        await syncSamarkandOnlinePbxCalls({ from: mDay, to: mDay });
      }
      console.log(`[Samarkand OnlinePBX Backfill]: Barcha bo'sh kunlar to'ldirildi!`);
    }
  } catch (err) {
    console.warn("[Samarkand OnlinePBX Backfill error]:", err.message);
  } finally {
    if (lockClient) {
      if (advisoryLockAcquired) {
        try { await lockClient.query("SELECT pg_advisory_unlock(847293)"); } catch (_) {}
      }
      lockClient.release();
      lockClient = null;
    }
  }
}

function initSamarkandOnlinePbxSync() {
  setTimeout(async () => {
    try {
      await runInitialSamarkandPbxBackfillIfNeeded();
    } catch (e) {
      console.warn("[Samarkand PBX init error]:", e.message);
    }
  }, 3000);

  setInterval(async () => {
    try {
      const domain = getSamarkandPbxDomain();
      if (domain) {
        console.log("[Samarkand OnlinePBX 30-min Sync]: Davriy sinxronlash boshlandi...");
        await syncSamarkandOnlinePbxCalls();
      }
    } catch (e) {
      console.warn("[Samarkand PBX sync error]:", e.message);
    }
  }, 30 * 60 * 1000);
}

async function relinkAllSamarkandPbxCalls() {
  const pool = getDbPool();
  let updatedCount = 0;

  let samarkandEmps = [];
  if (pool) {
    await ensureSamarkandCallsTable(pool);
    try {
      const empRes = await pool.query(
        "SELECT id, name, operator_number, pbx_extension FROM public.employees WHERE active = true AND pbx_branch = 'samarkand' ORDER BY updated_at DESC, created_at DESC"
      );
      samarkandEmps = empRes.rows || [];
    } catch (e) {
      console.warn('[relinkAllSamarkandPbxCalls Emp]:', e.message);
    }
  }
  if (!samarkandEmps.length) {
    samarkandEmps = readJsonData('employees.json', []).filter(e => e.active !== false && normalizePbxBranch(e.pbx_branch) === 'samarkand');
  }

  const empByOp = new Map();
  samarkandEmps.forEach(emp => {
    const op = String(emp.operator_number || '').trim();
    const pbx = String(emp.pbx_extension || '').trim();
    if (op && !empByOp.has(op)) empByOp.set(op, emp);
    if (pbx && !empByOp.has(pbx)) empByOp.set(pbx, emp);
  });

  if (pool) {
    try {
      // 1. Agar oldin Toshkent xodimiga yoki o'chirilgan xodimga bog'langan bo'lsa, tozalaymiz
      const cleanRes = await pool.query(`
        UPDATE public.samarkand_calls sc
        SET employee_id = NULL, employee_name = NULL
        WHERE sc.employee_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.employees e
            WHERE e.id = sc.employee_id AND e.pbx_branch = 'samarkand' AND e.active = true
          )
      `);
      updatedCount += (cleanRes.rowCount || 0);

      // 1-B. Texnik IVR/navbat raqamlarini (5000, 5100, 5101, 5xxx va 10) operator sifatida ko'rsatmaslik va qisqa missed qo'ng'iroqlarni tozalash
      await pool.query(`
        UPDATE public.samarkand_calls
        SET operator_number = callee
        WHERE (operator_number = '10' OR operator_number IS NULL OR operator_number = '' OR operator_number ~ '^5[0-9]{3}$')
          AND callee IN ('100', '101', '102', '103', '104', '105', '106', '107', '108', '109');
      `).catch(() => {});
      await pool.query("UPDATE public.samarkand_calls SET operator_number = NULL WHERE operator_number = '10' OR operator_number ~ '^5[0-9]{3}$' OR LENGTH(operator_number) <= 2").catch(() => {});
      await pool.query("DELETE FROM public.samarkand_calls WHERE (operator_number = '10' AND (callee IS NULL OR callee = '10')) OR (callee = '10' AND status = 'missed') OR (status = 'missed' AND duration <= 22)").catch(() => {});

      // 2. Faqat Samarqand filiali aktiv xodimlariga biriktiramiz
      for (const [opNum, emp] of empByOp.entries()) {
        const r = await pool.query(
          'UPDATE public.samarkand_calls SET employee_id = $1, employee_name = $2, updated_at = now() WHERE operator_number = $3 AND (employee_id IS NULL OR employee_id <> $1 OR employee_name IS NULL OR employee_name <> $2)',
          [emp.id, emp.name, opNum]
        );
        updatedCount += (r.rowCount || 0);
      }

      // 3. Xodimga biriktirilmagan operatorlar uchun Samarqand OnlinePBX foydalanuvchilari nomini qo'yamiz
      const samarkandUsers = readLocalSamarkandUsers();
      for (const u of samarkandUsers) {
        const num = String(u.auth_name || u.number || '').trim();
        if (num && u.name && !empByOp.has(num)) {
          const r = await pool.query(
            'UPDATE public.samarkand_calls SET employee_name = $1, updated_at = now() WHERE operator_number = $2 AND employee_id IS NULL AND (employee_name IS NULL OR employee_name <> $1)',
            [u.name, num]
          );
          updatedCount += (r.rowCount || 0);
        }
      }
    } catch (dbErr) {
      console.warn('[relinkAllSamarkandPbxCalls DB]:', dbErr.message);
    }
  }

  try {
    const localCalls = readLocalSamarkandCalls();
    const samarkandUsers = readLocalSamarkandUsers();
    const userMap = new Map();
    samarkandUsers.forEach(u => {
      const num = String(u.auth_name || u.number || '').trim();
      if (num) userMap.set(num, u.name);
    });

    let localChanged = false;
    localCalls.forEach(c => {
      const op = String(c.operator_number || '').trim();
      if (op && empByOp.has(op)) {
        const emp = empByOp.get(op);
        if (c.employee_id !== emp.id || c.employee_name !== emp.name) {
          c.employee_id = emp.id;
          c.employee_name = emp.name;
          localChanged = true;
          updatedCount++;
        }
      } else {
        if (c.employee_id) {
          c.employee_id = null;
          localChanged = true;
        }
        if (op && userMap.has(op)) {
          const expectedName = userMap.get(op);
          if (c.employee_name !== expectedName) {
            c.employee_name = expectedName;
            localChanged = true;
            updatedCount++;
          }
        }
      }
    });
    if (localChanged) writeLocalSamarkandCalls(localCalls);
  } catch (e) { }

  samarkandPbxStatsCacheMap.clear();
  return { ok: true, updated_count: updatedCount };
}

async function getSamarkandCallsStats(from, to, operator = 'all', status = 'all') {
  const cacheKey = `${from}_${to}_${operator}_${status}`;
  const now = Date.now();
  const cached = samarkandPbxStatsCacheMap.get(cacheKey);
  if (cached && (now - cached.timestamp < SAMARKAND_PBX_STATS_CACHE_TTL_MS)) {
    return cached.data;
  }

  const pool = getDbPool();
  if (pool) {
    await ensureSamarkandCallsTable(pool);
    try {
      const companyQuery = `
        SELECT
          COUNT(c.id)::int AS total_company_incoming,
          COUNT(c.id) FILTER (WHERE c.status = 'answered')::int AS total_company_answered,
          COUNT(c.id) FILTER (WHERE c.status = 'missed')::int AS total_company_missed
        FROM public.samarkand_calls c
        WHERE c.call_date BETWEEN $1 AND $2
          AND (LOWER(COALESCE(c.direction, 'in')) IN ('in', 'inbound', '') OR c.direction IS NULL);
      `;
      const companyRes = await pool.query(companyQuery, [from, to]).catch(() => ({ rows: [] }));
      const totalCompanyIncoming = Number(companyRes.rows[0]?.total_company_incoming) || 0;
      const totalCompanyAnswered = Number(companyRes.rows[0]?.total_company_answered) || 0;
      const totalCompanyMissed = Number(companyRes.rows[0]?.total_company_missed) || 0;
      const X = totalCompanyIncoming;

      let statsQuery = `
        SELECT
          c.operator_number,
          COUNT(c.id)::int AS assigned_calls,
          COUNT(c.id) FILTER (WHERE c.status = 'answered')::int AS answered_calls,
          COUNT(c.id) FILTER (WHERE c.status = 'missed')::int AS missed_calls,
          COALESCE(SUM(c.talk_time), 0)::int AS total_talk_seconds,
          CASE
            WHEN COUNT(c.id) FILTER (WHERE c.status = 'answered') > 0
            THEN ROUND(COALESCE(SUM(c.talk_time), 0) / COUNT(c.id) FILTER (WHERE c.status = 'answered'))::int
            ELSE 0
          END AS avg_talk_seconds,
          ROUND(COALESCE(AVG(c.rating) FILTER (WHERE c.rating IS NOT NULL AND c.rating > 0), 0)::numeric, 1)::float AS avg_rating,
          COUNT(c.id) FILTER (WHERE c.rating IS NOT NULL AND c.rating > 0)::int AS rated_calls_count
        FROM public.samarkand_calls c
        WHERE c.call_date BETWEEN $1 AND $2
          AND (LOWER(COALESCE(c.direction, 'in')) IN ('in', 'inbound', '') OR c.direction IS NULL)
          AND c.operator_number IS NOT NULL AND c.operator_number <> '' AND c.operator_number <> '—'
          AND c.operator_number !~ '^5[0-9]{3}$'
          AND c.operator_number <> '10'
          AND LENGTH(c.operator_number) >= 3
      `;
      const params = [from, to];
      if (operator && operator !== 'all') {
        params.push(operator);
        statsQuery += ` AND c.operator_number = $${params.length}`;
      }
      if (status && status !== 'all') {
        params.push(status);
        statsQuery += ` AND c.status = $${params.length}`;
      }
      statsQuery += ` GROUP BY c.operator_number ORDER BY answered_calls DESC, assigned_calls DESC;`;
      const statsRes = await pool.query(statsQuery, params).catch(() => ({ rows: [] }));

      // Faqat SAMARQAND filiali aktiv xodimlarini yuklaymiz (Toshkent xodimlari aralashmaydi!)
      const samEmpRes = await pool.query(`
        SELECT id, name, operator_number, pbx_extension
        FROM public.employees
        WHERE active = true AND pbx_branch = 'samarkand'
        ORDER BY updated_at DESC, created_at DESC;
      `).catch(() => ({ rows: [] }));
      const samarkandEmps = samEmpRes.rows || [];
      const samarkandEmpByOp = new Map();
      samarkandEmps.forEach(emp => {
        const op = String(emp.operator_number || '').trim();
        const pbx = String(emp.pbx_extension || '').trim();
        if (op && !samarkandEmpByOp.has(op)) samarkandEmpByOp.set(op, emp);
        if (pbx && !samarkandEmpByOp.has(pbx)) samarkandEmpByOp.set(pbx, emp);
      });

      // Samarqand foydalanuvchilari (OnlinePBX dan yuklangan haqiqiy SIP akkauntlar + Samarqand xodimlari)
      const samarkandUsers = readLocalSamarkandUsers();
      const detectedOps = new Set();
      (samarkandUsers || []).forEach(u => {
        const num = String(u.auth_name || u.number || '').trim();
        if (num) detectedOps.add(num);
      });
      samarkandEmpByOp.forEach((_, num) => {
        if (num) detectedOps.add(num);
      });
      (statsRes.rows || []).forEach(r => {
        if (r.operator_number) detectedOps.add(String(r.operator_number).trim());
      });
      Array.from(detectedOps).forEach(op => {
        if (isExcludedSamarkandOperator(op)) detectedOps.delete(op);
      });

      // Agar birorta ham Samarqand operatori yoki qo'ng'irog'i mavjud bo'lmasa:
      // Bo'sh holat qaytaramiz (Toshkent xodimlari 100% aralashtirilmaydi)
      if (detectedOps.size === 0 && totalCompanyIncoming === 0) {
        const emptyResponse = {
          ok: true,
          from,
          to,
          operator,
          status,
          summary: {
            total_calls: 0,
            accounts_count: 0,
            target_quota: 0,
            answered_calls: 0,
            missed_calls: 0,
            answered_percent: 0,
            total_talk_seconds: 0,
            avg_talk_seconds: 0,
            avg_rating: null,
            rated_calls_count: 0
          },
          operators: []
        };
        samarkandPbxStatsCacheMap.set(cacheKey, { timestamp: Date.now(), data: emptyResponse });
        return emptyResponse;
      }

      const samarkandUserMap = new Map();
      (samarkandUsers || []).forEach(u => {
        const num = String(u.auth_name || u.number || '').trim();
        if (num) samarkandUserMap.set(num, u.name || `Operator ${num}`);
      });

      const SAMARKAND_OPERATOR_ACCOUNTS_COUNT = 2; // Samarqandda qat'iy 2 ta operatorga bo'linadi (Z = X / 2)
      const humanOpsCount = SAMARKAND_OPERATOR_ACCOUNTS_COUNT;
      const Z = SAMARKAND_OPERATOR_ACCOUNTS_COUNT > 0 ? (X / SAMARKAND_OPERATOR_ACCOUNTS_COUNT) : 0;

      const opMap = new Map();
      detectedOps.forEach(opNum => {
        const is5002 = (opNum === '5002');
        const matchedEmp = samarkandEmpByOp.get(opNum);
        const customName = matchedEmp?.name || samarkandUserMap.get(opNum) || (is5002 ? '5002-operator' : `Operator ${opNum}`);
        opMap.set(opNum, {
          operator_number: opNum,
          employee_id: matchedEmp?.id || null,
          employee_name: customName,
          total_calls: X,
          assigned_calls: 0,
          answered_calls: 0,
          missed_calls: 0,
          target_quota: is5002 ? null : Math.round(Z * 10) / 10,
          answered_percent: is5002 ? null : 0,
          total_talk_seconds: 0,
          avg_talk_seconds: 0,
          avg_rating: null,
          rated_calls_count: 0
        });
      });

      (statsRes.rows || []).forEach(r => {
        const rawOp = String(r.operator_number || '').trim();
        if (opMap.has(rawOp)) {
          const item = opMap.get(rawOp);
          const is5002 = (rawOp === '5002');
          item.total_calls = X;
          item.assigned_calls = Number(r.assigned_calls) || 0;
          item.answered_calls = Number(r.answered_calls) || 0;
          item.missed_calls = Number(r.missed_calls) || 0;
          if (is5002) {
            item.target_quota = null;
            item.answered_percent = null;
          } else {
            item.target_quota = Math.round(Z * 10) / 10;
            item.answered_percent = Z > 0 ? Math.round((item.answered_calls / Z) * 100 * 10) / 10 : 0;
          }
          item.total_talk_seconds = Number(r.total_talk_seconds) || 0;
          item.avg_talk_seconds = Number(r.avg_talk_seconds) || 0;
          item.avg_rating = r.rated_calls_count > 0 ? Number(r.avg_rating) : null;
          item.rated_calls_count = Number(r.rated_calls_count) || 0;
        }
      });

      let operators = Array.from(opMap.values()).sort((a, b) => {
        if (a.operator_number === '5002') return 1;
        if (b.operator_number === '5002') return -1;
        return b.answered_calls - a.answered_calls;
      });
      if (operator && operator !== 'all') {
        operators = operators.filter(o => o.operator_number === operator);
      }

      const totalCalls = X;
      const answeredCalls = totalCompanyAnswered > 0 ? totalCompanyAnswered : operators.reduce((s, x) => s + x.answered_calls, 0);
      const missedCalls = totalCompanyMissed > 0 ? totalCompanyMissed : Math.max(0, totalCalls - answeredCalls);
      const totalTalkSec = operators.reduce((s, x) => s + x.total_talk_seconds, 0);
      const avgTalkSec = answeredCalls > 0 ? Math.round(totalTalkSec / answeredCalls) : 0;
      const answeredPercent = totalCalls > 0 ? Math.round((answeredCalls / totalCalls) * 100 * 10) / 10 : 0;

      const totalRatedCount = operators.reduce((s, x) => s + (x.rated_calls_count || 0), 0);
      const totalWeightedRating = operators.reduce((s, x) => s + ((x.avg_rating || 0) * (x.rated_calls_count || 0)), 0);
      const avgRating = totalRatedCount > 0 ? Math.round((totalWeightedRating / totalRatedCount) * 10) / 10 : null;

      const responseData = {
        ok: true,
        from,
        to,
        operator,
        status,
        summary: {
          total_calls: totalCalls,
          accounts_count: humanOpsCount,
          target_quota: Math.round(Z * 10) / 10,
          answered_calls: answeredCalls,
          missed_calls: missedCalls,
          answered_percent: answeredPercent,
          total_talk_seconds: totalTalkSec,
          avg_talk_seconds: avgTalkSec,
          avg_rating: avgRating,
          rated_calls_count: totalRatedCount
        },
        operators
      };

      samarkandPbxStatsCacheMap.set(cacheKey, { timestamp: Date.now(), data: responseData });
      return responseData;
    } catch (err) {
      console.error('[getSamarkandCallsStats DB xatosi]:', err.message);
    }
  }

  // Fallback: Faqat Samarqand ma'lumotlari (Toshkent mutlaqo aralashtirilmaydi)
  const allLocalCalls = readLocalSamarkandCalls();
  const samarkandUsers = readLocalSamarkandUsers();
  const allCompanyIncoming = allLocalCalls.filter(c => {
    const cd = c.call_date || (c.started_at ? c.started_at.split('T')[0] : '');
    const dateMatch = (!from || cd >= from) && (!to || cd <= to);
    const dir = String(c.direction || 'in').toLowerCase().trim();
    const isIncoming = (dir === 'in' || dir === 'inbound' || dir === '');
    const statusMatch = (!status || status === 'all' || c.status === status);
    return dateMatch && isIncoming && statusMatch;
  });

  const X = allCompanyIncoming.length;
  const detectedOps = new Set();
  (samarkandUsers || []).forEach(u => {
    const num = String(u.auth_name || u.number || '').trim();
    if (num) detectedOps.add(num);
  });
  allCompanyIncoming.forEach(c => {
    const op = String(c.operator_number || '').trim();
    if (op && op !== '—') detectedOps.add(op);
  });

  if (detectedOps.size === 0 && X === 0) {
    return {
      ok: true,
      from,
      to,
      operator,
      status,
      summary: {
        total_calls: 0,
        accounts_count: 0,
        target_quota: 0,
        answered_calls: 0,
        missed_calls: 0,
        answered_percent: 0,
        total_talk_seconds: 0,
        avg_talk_seconds: 0,
        avg_rating: null,
        rated_calls_count: 0
      },
      operators: []
    };
  }

  const SAMARKAND_OPERATOR_ACCOUNTS_COUNT = 2; // Samarqandda qat'iy 2 ta operatorga bo'linadi (Z = X / 2)
  const humanOpsCount = SAMARKAND_OPERATOR_ACCOUNTS_COUNT;
  const Z = SAMARKAND_OPERATOR_ACCOUNTS_COUNT > 0 ? (X / SAMARKAND_OPERATOR_ACCOUNTS_COUNT) : 0;

  const samarkandUserMap = new Map();
  (samarkandUsers || []).forEach(u => {
    const num = String(u.auth_name || u.number || '').trim();
    if (num) samarkandUserMap.set(num, u.name || `Operator ${num}`);
  });

  const opMap = new Map();
  detectedOps.forEach(opNum => {
    const is5002 = (opNum === '5002');
    const customName = samarkandUserMap.get(opNum) || (is5002 ? '5002-operator' : `Operator ${opNum}`);
    opMap.set(opNum, {
      operator_number: opNum,
      employee_id: null,
      employee_name: customName,
      total_calls: X,
      assigned_calls: 0,
      answered_calls: 0,
      missed_calls: 0,
      target_quota: is5002 ? null : (Math.round(Z * 10) / 10),
      answered_percent: is5002 ? null : 0,
      total_talk_seconds: 0,
      avg_talk_seconds: 0,
      total_rating_sum: 0,
      rated_calls_count: 0
    });
  });

  allCompanyIncoming.forEach(c => {
    const op = String(c.operator_number || '').trim();
    if (opMap.has(op)) {
      const item = opMap.get(op);
      const is5002 = (op === '5002');
      item.assigned_calls++;
      if (c.status === 'answered') {
        item.answered_calls++;
        item.total_talk_seconds += (c.talk_time || 0);
      } else {
        item.missed_calls++;
      }
      if (!is5002) {
        item.answered_percent = Z > 0 ? Math.round((item.answered_calls / Z) * 100 * 10) / 10 : 0;
      }
    }
  });

  let operators = Array.from(opMap.values()).sort((a, b) => {
    if (a.operator_number === '5002') return 1;
    if (b.operator_number === '5002') return -1;
    return b.answered_calls - a.answered_calls;
  });
  if (operator && operator !== 'all') {
    operators = operators.filter(o => o.operator_number === operator);
  }

  const answeredCalls = allCompanyIncoming.filter(c => c.status === 'answered').length;
  const missedCalls = allCompanyIncoming.filter(c => c.status === 'missed').length;
  const totalTalkSec = allCompanyIncoming.reduce((s, c) => s + (c.talk_time || 0), 0);
  const avgTalkSec = answeredCalls > 0 ? Math.round(totalTalkSec / answeredCalls) : 0;

  return {
    ok: true,
    from,
    to,
    operator,
    status,
    summary: {
      total_calls: X,
      accounts_count: humanOpsCount,
      target_quota: Math.round(Z * 10) / 10,
      answered_calls: answeredCalls,
      missed_calls: missedCalls,
      answered_percent: X > 0 ? Math.round((answeredCalls / X) * 100 * 10) / 10 : 0,
      total_talk_seconds: totalTalkSec,
      avg_talk_seconds: avgTalkSec,
      avg_rating: null,
      rated_calls_count: 0
    },
    operators
  };
}

async function getSamarkandCallsList(from, to, operator, status, limit = 50, employeeId = null) {
  limit = Math.min(300, Math.max(1, parseInt(limit, 10) || 50));
  const pool = getDbPool();
  if (pool) {
    await ensureSamarkandCallsTable(pool);
    try {
      let query = `
        SELECT
          c.id, c.call_id, c.caller, c.callee, c.operator_number,
          COALESCE(e.name, c.employee_name, ('Operator ' || c.operator_number), '—') AS employee_name,
          c.direction, c.status, c.duration, c.talk_time, c.record_url,
          c.rating, c.rating_comment, c.call_date, c.started_at
        FROM public.samarkand_calls c
        LEFT JOIN LATERAL (
          SELECT name
          FROM public.employees emp
          WHERE emp.active = true
            AND emp.pbx_branch = 'samarkand'
            AND (
              (c.operator_number IS NOT NULL AND c.operator_number <> '' AND (emp.operator_number = c.operator_number OR emp.pbx_extension = c.operator_number))
              OR emp.id::text = c.employee_id
            )
          ORDER BY (emp.operator_number = c.operator_number) DESC, emp.updated_at DESC
          LIMIT 1
        ) e ON true
        WHERE COALESCE(c.operator_number, '') !~ '^5[0-9]{3}$'
          AND COALESCE(c.operator_number, '') <> '10'
          AND LENGTH(COALESCE(c.operator_number, '')) >= 3
      `;
      const params = [];
      if (from) {
        params.push(from);
        query += ` AND c.call_date >= $${params.length}`;
      }
      if (to) {
        params.push(to);
        query += ` AND c.call_date <= $${params.length}`;
      }
      if (operator && operator !== 'all') {
        params.push(operator);
        query += ` AND c.operator_number = $${params.length}`;
      }
      if (status && status !== 'all') {
        params.push(status);
        query += ` AND c.status = $${params.length}`;
      }
      params.push(limit);
      query += ` ORDER BY c.started_at DESC LIMIT $${params.length}`;

      const res = await pool.query(query, params);
      return { ok: true, calls: res.rows || [] };
    } catch (err) {
      console.error('[getSamarkandCallsList DB xatosi]:', err.message);
    }
  }

  let calls = readLocalSamarkandCalls();
  if (from) calls = calls.filter(c => (c.call_date || '').substring(0, 10) >= from);
  if (to) calls = calls.filter(c => (c.call_date || '').substring(0, 10) <= to);
  if (operator && operator !== 'all') calls = calls.filter(c => c.operator_number === operator);
  if (status && status !== 'all') calls = calls.filter(c => c.status === status);
  calls.sort((a, b) => new Date(b.started_at || 0) - new Date(a.started_at || 0));
  return { ok: true, calls: calls.slice(0, limit) };
}

async function handleSamarkandPbxStats(req, res, reqUrl) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const from = reqUrl.searchParams.get('from') || today;
    const to = reqUrl.searchParams.get('to') || today;
    const operator = reqUrl.searchParams.get('operator') || 'all';
    const status = reqUrl.searchParams.get('status') || 'all';

    const result = await getSamarkandCallsStats(from, to, operator, status);
    return sendJson(res, 200, result);
  } catch (e) {
    console.error('[handleSamarkandPbxStats error]:', e);
    return sendJson(res, 500, { ok: false, error: e.message });
  }
}

async function handleSamarkandPbxCalls(req, res, reqUrl) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const from = reqUrl.searchParams.get('from') || today;
    const to = reqUrl.searchParams.get('to') || today;
    const operator = reqUrl.searchParams.get('operator') || 'all';
    const status = reqUrl.searchParams.get('status') || 'all';
    const limit = reqUrl.searchParams.get('limit') || 50;
    const employeeId = reqUrl.searchParams.get('employee_id') || null;

    const result = await getSamarkandCallsList(from, to, operator, status, limit, employeeId);
    return sendJson(res, 200, result);
  } catch (e) {
    console.error('[handleSamarkandPbxCalls error]:', e);
    return sendJson(res, 500, { ok: false, error: e.message });
  }
}

async function handleSamarkandPbxRelink(req, res) {
  try {
    const result = await relinkAllSamarkandPbxCalls();
    return sendJson(res, 200, result);
  } catch (err) {
    console.error('[handleSamarkandPbxRelink error]:', err);
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleRateSamarkandPbxCall(req, res, targetCallId = null) {
  try {
    const body = await readJson(req);
    const callId = targetCallId || body.call_id || body.id;
    const rating = Math.max(1, Math.min(5, parseFloat(body.rating || 5)));
    const comment = String(body.comment || body.rating_comment || '').trim() || null;

    if (!callId) {
      return sendJson(res, 400, { ok: false, error: 'call_id berilmadi' });
    }

    const pool = getDbPool();
    if (pool) {
      try {
        await pool.query(
          'UPDATE public.samarkand_calls SET rating = $1, rating_comment = $2, updated_at = now() WHERE call_id = $3',
          [rating, comment, callId]
        );
      } catch (e) {
        console.warn('[handleRateSamarkandPbxCall DB xatosi]:', e.message);
      }
    }

    const list = readLocalSamarkandCalls();
    const idx = list.findIndex(c => c.call_id === callId);
    if (idx >= 0) {
      list[idx].rating = rating;
      list[idx].rating_comment = comment;
      list[idx].updated_at = new Date().toISOString();
      writeLocalSamarkandCalls(list);
    }

    return sendJson(res, 200, { ok: true, call_id: callId, rating, comment });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleSamarkandPbxWebhook(req, res) {
  try {
    let body = {};
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('application/json')) {
      body = await readJson(req).catch(() => ({}));
    } else {
      const rawText = await new Promise((resolve) => {
        let data = '';
        req.on('data', chunk => data += chunk);
        req.on('end', () => resolve(data));
      });
      try {
        body = JSON.parse(rawText);
      } catch (_) {
        const params = new URLSearchParams(rawText);
        body = Object.fromEntries(params.entries());
      }
    }

    const eventType = String(body.event || '').toLowerCase().trim();
    if (body.domain) {
      console.log(`[Samarkand Webhook]: domain=${body.domain}, event=${eventType || 'unknown'}, uuid=${body.uuid || body.call_id || ''}`);
    }

    // Faqat qo'ng'iroq boshlanishi (call_start) hodisasini saqlab qolmaslik, yakuniy/javob berilgan hodisalarni yozish
    if (eventType === 'call_start' || eventType === 'call_user_start') {
      return sendJson(res, 200, { ok: true, comment: 'Ignored start event' });
    }

    const callId = body.uuid || body.call_id || body.id;
    if (!callId) {
      return sendJson(res, 200, { ok: true, comment: 'No uuid/call_id received' });
    }

    const startStamp = Number(body.start_stamp || body.date || body.timestamp) || Math.floor(Date.now() / 1000);
    const startedAt = body.started_at ? new Date(body.started_at).toISOString() : new Date(startStamp * 1000).toISOString();
    const tashkentDate = body.call_date || new Date(startStamp * 1000 + 5 * 3600 * 1000).toISOString().split('T')[0];

    const duration = Number(body.call_duration ?? body.duration) || 0;
    const talkTime = Number(body.dialog_duration ?? body.user_talk_time ?? body.billsec ?? body.talk_time) || 0;
    const hangupCause = String(body.hangup_cause || body.state || '').toUpperCase();
    const isAnswered =
      eventType === 'call_answered' ||
      eventType === 'call_user_answered' ||
      (hangupCause === 'NORMAL_CLEARING' && talkTime > 0) ||
      (body.contacted === true && talkTime > 0) ||
      (talkTime > 0);
    const status = isAnswered ? 'answered' : 'missed';

    const caller = String(body.caller_id_number || body.caller || '').trim();
    const callee = String(body.destination_number || body.callee || '').trim();

    const isExcludedOp = (n) => isExcludedSamarkandOperator(n);
    let operatorNumber = String(body.user || body.operator || body.auth_name || '').trim();
    if (isExcludedOp(operatorNumber)) operatorNumber = '';
    if (!operatorNumber && Array.isArray(body.events)) {
      for (const ev of body.events) {
        const num = String(ev.number || ev.user || '').trim();
        if (!isExcludedOp(num) && (ev.answered_stamp || num)) {
          operatorNumber = num;
          break;
        }
      }
    }
    if (!operatorNumber) {
      if (callee && callee.length >= 3 && callee.length <= 4 && !isExcludedOp(callee)) operatorNumber = callee;
      else if (caller && caller.length >= 3 && caller.length <= 4 && !isExcludedOp(caller)) operatorNumber = caller;
    }

    const dirRaw = String(body.direction || body.accountcode || 'in').toLowerCase();
    const direction = (dirRaw.includes('out') || (operatorNumber && caller === operatorNumber)) ? 'out' : 'in';

    if (duration > 0 && duration <= 22 && status === 'missed') {
      return sendJson(res, 200, { ok: true, comment: 'Skipped short missed call (<= 22s)' });
    }

    let matchedEmp = null;
    if (operatorNumber) {
      const pool = getDbPool();
      if (pool) {
        await ensureSamarkandCallsTable(pool);
        const eRes = await pool.query(
          "SELECT id, name FROM public.employees WHERE active = true AND pbx_branch = 'samarkand' AND (operator_number = $1 OR pbx_extension = $1) ORDER BY updated_at DESC LIMIT 1",
          [operatorNumber]
        ).catch(() => ({ rows: [] }));
        matchedEmp = eRes.rows?.[0] || null;
      } else {
        matchedEmp = readJsonData('employees.json', []).find(e =>
          e.active !== false && normalizePbxBranch(e.pbx_branch) === 'samarkand' &&
          (String(e.operator_number || '').trim() === operatorNumber || String(e.pbx_extension || '').trim() === operatorNumber)
        ) || null;
      }
    }

    const samarkandUsers = readLocalSamarkandUsers();
    const sUser = samarkandUsers.find(u => String(u.auth_name || u.number || '').trim() === operatorNumber);
    const is5002 = (operatorNumber === '5002');
    const employeeId = matchedEmp?.id || null;
    const employeeName = matchedEmp?.name || sUser?.name || (is5002 ? '5002-operator' : (operatorNumber ? `Operator ${operatorNumber}` : null));

    const rawScore = body.quality_score ?? body.rating ?? body.score;
    let rating = null;
    if (rawScore !== undefined && rawScore !== null && rawScore !== '') {
      const num = parseFloat(rawScore);
      if (!isNaN(num) && num >= 1 && num <= 5) rating = Math.round(num * 10) / 10;
    }

    const record = {
      call_id: callId,
      caller,
      callee,
      operator_number: operatorNumber || null,
      employee_id: employeeId,
      employee_name: employeeName,
      direction,
      status,
      duration,
      talk_time: talkTime,
      record_url: body.download_url || body.record_url || null,
      rating,
      rating_comment: body.rating_comment || (rating ? 'Samarqand OnlinePBX bahosi' : null),
      raw_data: body,
      call_date: tashkentDate,
      started_at: startedAt
    };

    await saveSamarkandCallRecord(record);
    samarkandPbxStatsCacheMap.clear();
    console.log(`[Samarkand Webhook]: Saqlandi uuid=${callId}, op=${operatorNumber || '-'}, dir=${direction}, status=${status}, dur=${duration}s, talk=${talkTime}s`);
    return sendJson(res, 200, { ok: true, status: 1 });
  } catch (err) {
    console.error('[handleSamarkandPbxWebhook xatosi]:', err);
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handlePbxWebhook(req, res) {
  try {
    let body = {};
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('application/json')) {
      body = await readJson(req).catch(() => ({}));
    } else {
      const rawText = await new Promise((resolve) => {
        let data = '';
        req.on('data', chunk => data += chunk);
        req.on('end', () => resolve(data));
      });
      try {
        body = JSON.parse(rawText);
      } catch (_) {
        const params = new URLSearchParams(rawText);
        body = Object.fromEntries(params.entries());
      }
    }

    const callId = body.uuid || body.call_id || body.id;
    if (!callId) {
      return sendJson(res, 200, { ok: true, comment: 'No uuid/call_id received' });
    }

    const startStamp = Number(body.start_stamp || body.timestamp) || Math.floor(Date.now() / 1000);
    const startedAt = body.started_at ? new Date(body.started_at).toISOString() : new Date(startStamp * 1000).toISOString();
    const tashkentDate = body.call_date || new Date(startStamp * 1000 + 5 * 3600 * 1000).toISOString().split('T')[0];

    const duration = Number(body.duration) || 0;
    const talkTime = Number(body.user_talk_time || body.billsec || body.talk_time) || 0;
    const hangupCause = String(body.hangup_cause || '').toUpperCase();
    const isAnswered = (hangupCause === 'NORMAL_CLEARING' && talkTime > 0) || (body.contacted === true && talkTime > 0) || (talkTime > 0);
    const status = isAnswered ? 'answered' : 'missed';

    const caller = String(body.caller_id_number || body.caller || '').trim();
    const callee = String(body.destination_number || body.callee || '').trim();

    let operatorNumber = String(body.user || body.operator || body.auth_name || '').trim();
    if (!operatorNumber && Array.isArray(body.events)) {
      for (const ev of body.events) {
        const num = String(ev.number || ev.user || '').trim();
        if (ev.answered_stamp || num) {
          operatorNumber = num;
          break;
        }
      }
    }
    if (!operatorNumber) {
      if (callee && ALLOWED_PBX_OPERATORS.includes(callee)) operatorNumber = callee;
      else if (caller && ALLOWED_PBX_OPERATORS.includes(caller)) operatorNumber = caller;
    }

    const dirRaw = String(body.direction || body.accountcode || 'in').toLowerCase();
    const direction = (dirRaw.includes('out') || (operatorNumber && caller === operatorNumber)) ? 'out' : 'in';

    if (duration <= 22 && status === 'missed') {
      return sendJson(res, 200, { ok: true, comment: 'Skipped short missed call' });
    }

    const rawScore = body.quality_score ?? body.rating ?? body.score;
    let rating = null;
    if (rawScore !== undefined && rawScore !== null && rawScore !== '') {
      const num = parseFloat(rawScore);
      if (!isNaN(num) && num >= 1 && num <= 5) rating = Math.round(num * 10) / 10;
    }

    const record = {
      call_id: callId,
      caller,
      callee,
      operator_number: operatorNumber || null,
      employee_id: null,
      employee_name: operatorNumber ? (DEFAULT_PBX_OPERATOR_NAMES[operatorNumber] || `Operator ${operatorNumber}`) : null,
      direction,
      status,
      duration,
      talk_time: talkTime,
      record_url: body.record_url || null,
      rating,
      rating_comment: body.rating_comment || (rating ? 'OnlinePBX bahosi' : null),
      raw_data: body,
      call_date: tashkentDate,
      started_at: startedAt
    };

    await saveCallRecord(record);
    await relinkAllPbxCalls().catch(() => {});
    return sendJson(res, 200, { ok: true, status: 1 });
  } catch (err) {
    console.error('[handlePbxWebhook xatosi]:', err);
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}


// ============================================================
//  PRAYER TIMES API (Namoz vaqtlari - Ishonchli manbalardan)
// ============================================================
let prayerTimesMemoryCache = { date: '', data: null };

async function fetchJsonWithTimeout(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AloqaPro/2.1'
      }
    });
    clearTimeout(id);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    clearTimeout(id);
    throw err;
  }
}

async function handlePrayerTimes(req, res, reqUrl) {
  const today = todayISO();
  const region = reqUrl.searchParams.get('region') || 'toshkent-shahri';

  if (prayerTimesMemoryCache.date === today && prayerTimesMemoryCache.data) {
    return sendJson(res, 200, prayerTimesMemoryCache.data);
  }

  // 1-manba: namoz-vaqti.uz (O'zbekiston Musulmonlar idorasi rasmiy taqvimi)
  try {
    const pUrl = `https://www.namoz-vaqti.uz/index.php?region=${encodeURIComponent(region)}&period=today&format=json`;
    const json = await fetchJsonWithTimeout(pUrl, 4500);
    const times = json?.today?.times;
    if (times && times.bomdod && times.peshin && times.asr && times.shom && times.xufton) {
      const payload = {
        ok: true,
        source: 'namoz-vaqti.uz (O‘zbekiston Musulmonlar idorasi)',
        region: json?.meta?.region?.name || 'Toshkent shahri',
        date: today,
        times: {
          fajr: times.bomdod,
          sunrise: times.quyosh,
          dhuhr: times.peshin,
          asr: times.asr,
          maghrib: times.shom,
          isha: times.xufton
        }
      };
      prayerTimesMemoryCache = { date: today, data: payload };
      return sendJson(res, 200, payload);
    }
  } catch (err1) {
    console.warn('[Prayer API 1 xatosi (namoz-vaqti.uz)]:', err1.message);
  }

  // 2-manba: Aladhan API (Xalqaro eng ishonchli 99.9% uptime islomiy API / Hanafi)
  try {
    const aUrl = 'https://api.aladhan.com/v1/timingsByCity?city=Tashkent&country=Uzbekistan&method=3&school=1';
    const json = await fetchJsonWithTimeout(aUrl, 4500);
    const timings = json?.data?.timings;
    if (timings && timings.Fajr && timings.Dhuhr && timings.Asr && timings.Maghrib && timings.Isha) {
      const payload = {
        ok: true,
        source: 'api.aladhan.com (Muslim World League / Hanafi)',
        region: 'Toshkent shahri',
        date: today,
        times: {
          fajr: timings.Fajr.substring(0, 5),
          sunrise: timings.Sunrise.substring(0, 5),
          dhuhr: timings.Dhuhr.substring(0, 5),
          asr: timings.Asr.substring(0, 5),
          maghrib: timings.Maghrib.substring(0, 5),
          isha: timings.Isha.substring(0, 5)
        }
      };
      prayerTimesMemoryCache = { date: today, data: payload };
      return sendJson(res, 200, payload);
    }
  } catch (err2) {
    console.warn('[Prayer API 2 xatosi (aladhan.com)]:', err2.message);
  }

  // Zaxira: Oxirgi muvaffaqiyatli kesh yoki standart Toshkent taqvimi
  if (prayerTimesMemoryCache.data) {
    return sendJson(res, 200, prayerTimesMemoryCache.data);
  }

  return sendJson(res, 200, {
    ok: true,
    source: 'Toshkent taqvimi (Standart)',
    region: 'Toshkent shahri',
    date: today,
    times: {
      fajr: '05:16',
      sunrise: '06:35',
      dhuhr: '12:09',
      asr: '15:59',
      maghrib: '17:46',
      isha: '19:01'
    }
  });
}

// Himoyalangan ichki fayllar ro'yxati (hech qachon brauzerga berilmaydi)
const PROTECTED_FILES = new Set([
  '.env',
  '.env.example',
  '.env.local',
  '.gitignore',
  '.dockerignore',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'server.js',
  'package.json',
  'package-lock.json',
  'schema.sql',
  'ubuntu_deploy.md',
  'readme.md',
  '.cleanup_last_run'
]);

// Statik fayllarni xavfsiz tarqatish
function serveStatic(requestPath, res) {
  try {
    let cleanPath = '/';
    try {
      cleanPath = decodeURIComponent(requestPath.split('?')[0]);
    } catch {
      cleanPath = requestPath.split('?')[0];
    }
    const safePath = cleanPath === '/' ? '/index.html' : cleanPath;

    // 1. Xavfsizlik: Nuqta bilan boshlanuvchi yashirin fayl va papkalarni taqiqlash (.env, .git, va h.k.)
    if (/(?:^|\/)\.[^\/]/.test(safePath)) {
      return sendText(res, 403, 'Taqiqlangan (Forbidden)');
    }

    // 2. Xavfsizlik: Path traversal hujumlarini bartaraf etish
    const fullPath = path.resolve(ROOT, '.' + safePath);
    if (!fullPath.startsWith(ROOT + path.sep) && fullPath !== ROOT) {
      return sendText(res, 403, 'Taqiqlangan (Forbidden)');
    }

    // 3. Xavfsizlik: Server kodlari, konfiguratsiyalar va ma'lumotlar bazasi fayllarini yashirish
    const baseName = path.basename(fullPath).toLowerCase();
    const relPath = path.relative(ROOT, fullPath).replace(/\\/g, '/').toLowerCase();
    if (
      PROTECTED_FILES.has(baseName) ||
      baseName.endsWith('.sql') ||
      relPath.startsWith('data/') ||
      relPath.startsWith('.git/') ||
      relPath.startsWith('.vscode/')
    ) {
      return sendText(res, 403, 'Taqiqlangan (Forbidden)');
    }

    fs.stat(fullPath, (err, stats) => {
      if (res.writableEnded) return;

      if (err || !stats.isFile()) {
        // API marshrutlari uchun HECH QACHON HTML (index.html) qaytarmaslik
        if (safePath.startsWith('/api/')) {
          return sendJson(res, 404, { ok: false, error: `API marshruti topilmadi: ${safePath}` });
        }
        // index.html fallback faqat SPA frontend sahifalari uchun
        if (!path.extname(safePath)) {
          return fs.readFile(path.join(ROOT, 'index.html'), (err2, data) => {
            if (res.writableEnded) return;
            if (err2) return sendText(res, 404, 'Sahifa topilmadi');
            try {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end(data);
            } catch (_) { }
          });
        }
        return sendText(res, 404, 'Fayl topilmadi');
      }

      const ext = path.extname(fullPath).toLowerCase();
      const contentType = MIME[ext] || 'application/octet-stream';

      // Model va og'ir kutubxona fayllari uchun uzoq muddatli keshlash
      const isImmutable = fullPath.includes('model') || ext === '.wasm' || ext === '.bin';
      const cacheControl = isImmutable
        ? 'public, max-age=2592000, immutable'
        : 'no-cache';

      try {
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': stats.size,
          'Cache-Control': cacheControl
        });
      } catch (_) {
        return;
      }

      const stream = fs.createReadStream(fullPath);
      stream.on('error', () => {
        stream.destroy();
        if (!res.headersSent && !res.writableEnded) sendText(res, 500, 'Faylni o\'qishda xatolik');
      });
      res.on('close', () => {
        stream.destroy();
      });
      res.on('error', () => {
        stream.destroy();
      });
      stream.pipe(res);
    });
  } catch (err) {
    if (!res.headersSent && !res.writableEnded) sendText(res, 500, 'Ichki server xatosi');
  }
}

function setCors(res) {
  try {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS,PATCH,DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,apikey,x-admin-key');
  } catch (_) { }
}

function sendJson(res, status, payload) {
  try {
    if (res.writableEnded || res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  } catch (_) { }
}

function sendText(res, status, text) {
  try {
    if (res.writableEnded || res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(text);
  } catch (_) { }
}

function readJson(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

// ============================================================
//  3 OYDAN ESKI MA'LUMOTLARNI HAR 2 OYDA TOZALASH (RETENTION CRON)
// ============================================================

async function runRetentionCleanup(isManual = false) {
  const retentionMonths = Number(process.env.RETENTION_MONTHS || 3);
  console.log(`[Tozalash]: ${retentionMonths} oydan eski ma'lumotlarni tozalash jarayoni boshlandi... (${isManual ? 'qo\'lda' : 'avtomatik'})`);

  const dbUrl = process.env.DATABASE_URL;

  // 1-USUL: PostgreSQL bazasi to'g'ridan-to'g'ri ulangan bo'lsa
  const pool = getDbPool();
  if (pool) {
    try {
      // 1. Stored procedure cleanup_old_records orqali tozalash
      const procResult = await pool.query('SELECT public.cleanup_old_records($1) AS res', [retentionMonths]).catch(() => null);
      if (procResult && procResult.rows && procResult.rows[0]?.res) {
        const summary = procResult.rows[0].res;
        console.log(`[Tozalash muvaffaqiyatli]:`, summary);
        saveLastCleanupTimestamp();
        return summary;
      }

      // 2. Aks holda SQL so'rovlari orqali xavfsiz tozalash
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const cutoffDateQuery = `(CURRENT_DATE - INTERVAL '${retentionMonths} months')::date`;
        const cutoffTzQuery = `(now() - INTERVAL '${retentionMonths} months')`;

        const r1 = await client.query(`DELETE FROM public.attendance WHERE work_date < ${cutoffDateQuery}`);
        const r2 = await client.query(`DELETE FROM public.notifications WHERE sent_at < ${cutoffTzQuery}`);
        const r3 = await client.query(`DELETE FROM public.feedback WHERE created_at < ${cutoffTzQuery}`);
        const r4 = await client.query(`DELETE FROM public.employee_leaves WHERE return_date < ${cutoffDateQuery}`);

        let r5Count = 0;
        const callsExists = await client.query(`SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='calls'`);
        if (callsExists.rowCount > 0) {
          const r5 = await client.query(`DELETE FROM public.calls WHERE started_at < ${cutoffTzQuery}`);
          r5Count = r5.rowCount;
        }

        await client.query('COMMIT');

        const summary = {
          ok: true,
          method: 'postgresql_direct',
          retention_months: retentionMonths,
          deleted_attendance: r1.rowCount,
          deleted_notifications: r2.rowCount,
          deleted_feedback: r3.rowCount,
          deleted_leaves: r4.rowCount,
          deleted_calls: r5Count,
          cleaned_at: new Date().toISOString()
        };
        console.log(`[Tozalash muvaffaqiyatli]:`, summary);
        saveLastCleanupTimestamp();
        return summary;
      } catch (sqlErr) {
        await client.query('ROLLBACK').catch(() => { });
        throw sqlErr;
      } finally {
        client.release();
      }
    } catch (err) {
      console.warn('[Tozalash ogohlantirish - PostgreSQL]: Baza xatosi (' + err.message + '). Lokal fayllar tozalanadi.');
    }
  }

  // 2-USUL: Lokal JSON fayllarni tozalash (PostgreSQL mavjud bo'lmaganda)
  try {
    const cutoffDate = new Date();
    cutoffDate.setMonth(cutoffDate.getMonth() - retentionMonths);
    const cutoffDateStr = cutoffDate.toISOString().split('T')[0];
    const cutoffIso = cutoffDate.toISOString();

    const att = readJsonData('attendance.json', []).filter(r => (r.work_date || '') >= cutoffDateStr);
    writeJsonData('attendance.json', att);

    const notifs = readJsonData('notifications.json', []).filter(r => (r.sent_at || '') >= cutoffIso);
    writeJsonData('notifications.json', notifs);

    const fb = readJsonData('feedback.json', []).filter(r => (r.created_at || '') >= cutoffIso);
    writeJsonData('feedback.json', fb);

    const leaves = readJsonData('employee_leaves.json', []).filter(r => (r.return_date || '') >= cutoffDateStr);
    writeJsonData('employee_leaves.json', leaves);

    saveLastCleanupTimestamp();
    const summary = {
      ok: true,
      method: 'local_json_cleanup',
      retention_months: retentionMonths,
      cutoff_date: cutoffDateStr,
      cleaned_at: new Date().toISOString()
    };
    console.log('[Tozalash muvaffaqiyatli - Lokal JSON]:', summary);
    return summary;
  } catch (jsonErr) {
    console.error('[Tozalash xatosi - Lokal JSON]:', jsonErr.message);
    return { ok: false, error: jsonErr.message };
  }
}

const CLEANUP_TIMESTAMP_FILE = path.join(__dirname, '.cleanup_last_run');

function saveLastCleanupTimestamp() {
  try {
    // Agar docker bind-mount sababli katalog bo'lib qolgan bo'lsa ichiga yozish
    if (fs.existsSync(CLEANUP_TIMESTAMP_FILE) && fs.statSync(CLEANUP_TIMESTAMP_FILE).isDirectory()) {
      fs.writeFileSync(path.join(CLEANUP_TIMESTAMP_FILE, 'timestamp'), new Date().toISOString(), 'utf8');
    } else {
      fs.writeFileSync(CLEANUP_TIMESTAMP_FILE, new Date().toISOString(), 'utf8');
    }
  } catch (e) {
    console.warn('[saveLastCleanupTimestamp]:', e.message);
  }
}

function getLastCleanupTimestamp() {
  try {
    if (fs.existsSync(CLEANUP_TIMESTAMP_FILE)) {
      const isDir = fs.statSync(CLEANUP_TIMESTAMP_FILE).isDirectory();
      const targetFile = isDir ? path.join(CLEANUP_TIMESTAMP_FILE, 'timestamp') : CLEANUP_TIMESTAMP_FILE;
      if (fs.existsSync(targetFile)) {
        const content = fs.readFileSync(targetFile, 'utf8').trim();
        const d = new Date(content);
        return Number.isNaN(d.getTime()) ? null : d;
      }
    }
  } catch (e) { }
  return null;
}

function initRetentionScheduler() {
  const intervalMonths = Number(process.env.RETENTION_INTERVAL_MONTHS || 2);
  const intervalMs = intervalMonths * 30 * 24 * 60 * 60 * 1000; // ~60 kun

  // Server yoqilganda: Agar oxirgi tozalash 2 oydan oldin bo'lgan bo'lsa yoki bo'lmagan bo'lsa tekshirish
  const lastRun = getLastCleanupTimestamp();
  const now = Date.now();
  if (!lastRun || (now - lastRun.getTime() >= intervalMs)) {
    console.log(`[Scheduler]: Oxirgi tozalash muddati o'tgan yoki topilmadi. Tozalash tekshiruvi boshlanmoqda...`);
    setTimeout(() => {
      try {
        runRetentionCleanup(false).catch(err => console.warn('[Scheduler ogohlantirish]:', err?.message || err));
      } catch (e) {
        console.warn('[Scheduler ogohlantirish]:', e.message);
      }
    }, 10000); // Server ishga tushgach 10 soniyadan so'ng
  } else {
    const nextDays = Math.round((intervalMs - (now - lastRun.getTime())) / (24 * 3600 * 1000));
    console.log(`[Scheduler]: Oxirgi tozalash: ${lastRun.toISOString()}. Keyingi tozalash taxminan ${nextDays} kundan so'ng.`);
  }

  // Har 24 soatda bir tekshirib turadigan kunlik tekshiruv taymeri
  const dailyTimer = setInterval(() => {
    const lr = getLastCleanupTimestamp();
    const current = Date.now();
    if (!lr || (current - lr.getTime() >= intervalMs)) {
      runRetentionCleanup(false).catch(err => console.error('[Scheduler periodic err]:', err));
    }
  }, 24 * 60 * 60 * 1000);

  if (dailyTimer && typeof dailyTimer.unref === 'function') {
    dailyTimer.unref();
  }
}

// ============================================================
//  18:30 AUTO-END & 17:55 REMINDER SCHEDULER (Server-Side)
// ============================================================
let serverSentRemindersToday = {};
let serverAutoEndDoneToday = {};

async function runServerScheduledChecks() {
  try {
    const now = new Date();
    // Toshkent vaqti
    const dStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' }); // YYYY-MM-DD
    const tStr = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Tashkent', hour12: false }); // HH:MM:SS
    const [h, m] = tStr.split(':').map(Number);
    const pool = getDbPool();

    // 1. 17:55 da "Ishni yakunlashni unutmang ⏰" eslatmasi
    if (((h === 17 && m >= 55) || (h === 18 && m < 30)) && !serverSentRemindersToday[dStr]) {
      serverSentRemindersToday[dStr] = true;
      const title = 'AloqaPro | Eslatma';
      const body = 'Ishni yakunlashni unutmang ⏰';

      if (pool) {
        try {
          const res = await pool.query(`
            SELECT DISTINCT a.employee_id 
            FROM public.attendance a
            WHERE a.work_date = $1 AND a.start_time IS NOT NULL AND a.end_time IS NULL
          `, [dStr]);

          if (res.rows && res.rows.length > 0) {
            for (const row of res.rows) {
              await pool.query(`
                INSERT INTO public.notifications (employee_id, title, body, type, created_at)
                VALUES ($1, $2, $3, 'work_end_reminder', now())
              `, [row.employee_id, title, body]);
            }
            console.log(`[AutoEnd Scheduler]: ${res.rows.length} ta xodimga 17:55 ishni yakunlash eslatmasi yuborildi.`);
          }
        } catch (dbErr) {
          console.warn('[AutoEnd Scheduler] 17:55 eslatma xatosi:', dbErr.message);
        }
      } else {
        // Lokal JSON eslatmasi
        const att = readJsonData('attendance.json', []);
        const activeToday = att.filter(r => r.work_date === dStr && r.start_time && !r.end_time);
        if (activeToday.length > 0) {
          const notifs = readJsonData('notifications.json', []);
          activeToday.forEach(r => {
            notifs.unshift({
              id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
              employee_id: r.employee_id,
              title,
              body,
              type: 'work_end_reminder',
              is_read: false,
              sent_at: new Date().toISOString()
            });
          });
          writeJsonData('notifications.json', notifs.slice(0, 1000));
        }
      }
    }

    // 2. 18:30 da barcha xodimlarda ishni avtomatik yakunlash
    if ((h > 18 || (h === 18 && m >= 30)) && !serverAutoEndDoneToday[dStr]) {
      serverAutoEndDoneToday[dStr] = true;
      console.log(`[AutoEnd Scheduler]: Soat 18:30 dan o'tdi (${dStr} ${tStr}). Barcha xodimlar ishi avtomatik yakunlanmoqda...`);

      if (pool) {
        try {
          // 1. Kechagi va undan oldingi kunlardan qolib ketgan ochiq sessiyalarni to'g'irlash
          await pool.query(`
            UPDATE public.attendance
            SET end_time = '18:30:00',
                auto_ended = true,
                updated_at = now()
            WHERE work_date < $1 AND start_time IS NOT NULL AND end_time IS NULL
          `, [dStr]);

          const res = await pool.query(`
            SELECT id, employee_id, start_time, work_seconds, lunch_seconds, late_minutes
            FROM public.attendance
            WHERE work_date = $1 AND start_time IS NOT NULL AND end_time IS NULL
          `, [dStr]);

          if (res.rows && res.rows.length > 0) {
            for (const r of res.rows) {
              let finalWorkSec = Number(r.work_seconds) || 0;
              if (r.start_time) {
                const [sh, sm] = String(r.start_time).split(':').map(Number);
                const startSec = (sh * 3600) + (sm * 60);
                const endSec = (18 * 3600) + (30 * 60); // 18:30:00
                const lunchSec = Number(r.lunch_seconds) || 0;
                const calcSec = Math.max(0, endSec - startSec - lunchSec);
                if (calcSec > finalWorkSec) {
                  finalWorkSec = calcSec;
                }
              }

              await pool.query(`
                UPDATE public.attendance
                SET end_time = '18:30:00',
                    work_seconds = $2,
                    auto_ended = true,
                    updated_at = now()
                WHERE id = $1
              `, [r.id, finalWorkSec]);
            }
            console.log(`[AutoEnd Scheduler]: ${res.rows.length} ta xodimning davomati 18:30 holatiga muvaffaqiyatli yakunlandi.`);
          }
        } catch (dbErr) {
          console.warn('[AutoEnd Scheduler] 18:30 auto-end DB xatosi:', dbErr.message);
        }
      } else {
        // Lokal JSON avtomatik yakunlash
        const att = readJsonData('attendance.json', []);
        let updatedCount = 0;
        att.forEach(r => {
          if (r.work_date === dStr && r.start_time && !r.end_time) {
            r.end_time = '18:30:00';
            r.auto_ended = true;
            r.updated_at = new Date().toISOString();
            updatedCount++;
          }
        });
        if (updatedCount > 0) {
          writeJsonData('attendance.json', att);
          console.log(`[AutoEnd Scheduler - Lokal]: ${updatedCount} ta xodimning davomati 18:30 holatiga yakunlandi.`);
        }
      }
    }

    // 3. Har kuni belgilangan vaqtda (standart 17:01) Telegram guruhga kunlik hisobot skrinshotlarini yuborish
    await checkAndSendDailyTelegramReport(dStr, h, m);
  } catch (err) {
    console.warn('[runServerScheduledChecks] xatolik:', err.message);
  }
}

function initAutoEndScheduler() {
  const timer = setInterval(runServerScheduledChecks, 20000);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  setTimeout(runServerScheduledChecks, 2000);
}

// ============================================================
//  ALOQAPRO SERVER MA'LUMOTLAR OMBORI VA API ISHLOVCHILARI
// ============================================================

function readJsonData(filename, defaultVal = []) {
  try {
    const p = path.join(ROOT, 'data', filename);
    if (fs.existsSync(p)) {
      const txt = fs.readFileSync(p, 'utf8');
      return JSON.parse(txt) || defaultVal;
    }
  } catch (e) {
    console.warn(`[readJsonData ${filename}]:`, e.message);
  }
  return defaultVal;
}

function writeJsonData(filename, data) {
  try {
    const dataDir = path.join(ROOT, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, filename), JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error(`[writeJsonData ${filename}]:`, e.message);
    return false;
  }
}

// ============================================================
//  POSTGRESQL TO'G'RIDAN-TO'G'RI REST VA RPC ISHLOVCHILARI
// ============================================================

async function handleDatabaseTableApi(req, res, table, reqUrl) {
  const allowedTables = [
    'admins', 'employees', 'attendance', 'kpi_bonuses', 'settings',
    'notifications', 'feedback', 'lunch_plans', 'employee_leaves', 'face_profiles', 'calls'
  ];
  if (!allowedTables.includes(table)) {
    return sendJson(res, 404, { ok: false, error: `Noma'lum jadval: ${table}` });
  }

  const pool = getDbPool();

  // 1. GET (Select & Filter)
  if (req.method === 'GET') {
    const selectParam = reqUrl.searchParams.get('select') || '*';
    const orderParam = reqUrl.searchParams.get('order');
    const limitParam = reqUrl.searchParams.get('limit');
    const offsetParam = reqUrl.searchParams.get('offset');

    if (pool) {
      try {
        const whereClauses = [];
        const params = [];

        for (const [key, val] of reqUrl.searchParams.entries()) {
          if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) continue;
          if (val.startsWith('eq.')) {
            params.push(val.slice(3));
            whereClauses.push(`t."${key}" = $${params.length}`);
          } else if (val.startsWith('neq.')) {
            params.push(val.slice(4));
            whereClauses.push(`t."${key}" != $${params.length}`);
          } else if (val.startsWith('gte.')) {
            params.push(val.slice(4));
            whereClauses.push(`t."${key}" >= $${params.length}`);
          } else if (val.startsWith('lte.')) {
            params.push(val.slice(4));
            whereClauses.push(`t."${key}" <= $${params.length}`);
          } else if (val.startsWith('gt.')) {
            params.push(val.slice(3));
            whereClauses.push(`t."${key}" > $${params.length}`);
          } else if (val.startsWith('lt.')) {
            params.push(val.slice(3));
            whereClauses.push(`t."${key}" < $${params.length}`);
          } else if (val.startsWith('like.')) {
            params.push(val.slice(5));
            whereClauses.push(`t."${key}" LIKE $${params.length}`);
          } else if (val.startsWith('ilike.')) {
            params.push(val.slice(6));
            whereClauses.push(`t."${key}" ILIKE $${params.length}`);
          } else if (val === 'is.null') {
            whereClauses.push(`t."${key}" IS NULL`);
          } else if (val === 'not.is.null') {
            whereClauses.push(`t."${key}" IS NOT NULL`);
          }
        }

        let selectClause = 't.*';
        let joinClause = '';
        if (selectParam.includes('employees(name)')) {
          selectClause = `t.*, json_build_object('name', e.name) AS employees`;
          joinClause = `LEFT JOIN public.employees e ON t.employee_id = e.id`;
        } else if (selectParam !== '*') {
          const cols = selectParam.split(',').map(c => c.trim()).filter(Boolean);
          selectClause = cols.map(c => c.includes('(') ? c : `t."${c}"`).join(', ');
        }

        let query = `SELECT ${selectClause} FROM public."${table}" t ${joinClause}`;
        if (whereClauses.length > 0) {
          query += ` WHERE ${whereClauses.join(' AND ')}`;
        }
        if (orderParam) {
          const [oCol, oDir] = orderParam.split('.');
          const dir = (oDir && oDir.toLowerCase() === 'desc') ? 'DESC' : 'ASC';
          query += ` ORDER BY t."${oCol}" ${dir}`;
        }
        if (limitParam && !isNaN(Number(limitParam))) {
          params.push(Number(limitParam));
          query += ` LIMIT $${params.length}`;
        }
        if (offsetParam && !isNaN(Number(offsetParam))) {
          params.push(Number(offsetParam));
          query += ` OFFSET $${params.length}`;
        }

        const dbRes = await pool.query(query, params);
        return sendJson(res, 200, { ok: true, data: dbRes.rows || [] });
      } catch (err) {
        console.warn(`[handleDatabaseTableApi GET ${table} DB xatosi]:`, err.message);
      }
    }

    // Local JSON fallback
    let list = readJsonData(`${table}.json`, []);
    for (const [key, val] of reqUrl.searchParams.entries()) {
      if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) continue;
      if (val.startsWith('eq.')) {
        const target = val.slice(3);
        list = list.filter(item => String(item[key] ?? '') === target);
      } else if (val.startsWith('neq.')) {
        const target = val.slice(4);
        list = list.filter(item => String(item[key] ?? '') !== target);
      } else if (val.startsWith('gte.')) {
        const target = val.slice(4);
        list = list.filter(item => (item[key] ?? '') >= target);
      } else if (val.startsWith('lte.')) {
        const target = val.slice(4);
        list = list.filter(item => (item[key] ?? '') <= target);
      } else if (val === 'is.null') {
        list = list.filter(item => item[key] == null);
      } else if (val === 'not.is.null') {
        list = list.filter(item => item[key] != null);
      }
    }

    if (orderParam) {
      const [oCol, oDir] = orderParam.split('.');
      const isDesc = oDir && oDir.toLowerCase() === 'desc';
      list.sort((a, b) => {
        const valA = a[oCol] ?? '';
        const valB = b[oCol] ?? '';
        if (valA < valB) return isDesc ? 1 : -1;
        if (valA > valB) return isDesc ? -1 : 1;
        return 0;
      });
    }

    if (offsetParam && !isNaN(Number(offsetParam))) {
      list = list.slice(Number(offsetParam));
    }
    if (limitParam && !isNaN(Number(limitParam))) {
      list = list.slice(0, Number(limitParam));
    }

    return sendJson(res, 200, { ok: true, data: list });
  }

  // 2. POST (Insert / Upsert)
  if (req.method === 'POST') {
    const rawBody = await readJson(req);
    const rows = Array.isArray(rawBody) ? rawBody : [rawBody];
    const onConflict = reqUrl.searchParams.get('on_conflict');
    const insertedRows = [];

    if (pool) {
      try {
        for (const item of rows) {
          const keys = Object.keys(item).filter(k => item[k] !== undefined);
          if (keys.length === 0) continue;

          // Dublikatlarni tekshirish (feedback va notifications uchun)
          if (table === 'feedback' && item.employee_id && item.message) {
            const dup = await pool.query(
              `SELECT * FROM public.feedback WHERE employee_id = $1 AND message = $2 AND created_at > (now() - interval '10 seconds') LIMIT 1`,
              [item.employee_id, String(item.message).trim()]
            ).catch(() => ({ rows: [] }));
            if (dup.rows && dup.rows.length > 0) {
              insertedRows.push(dup.rows[0]);
              continue;
            }
          }
          if (table === 'notifications' && item.employee_id && item.title && item.body) {
            const dup = await pool.query(
              `SELECT * FROM public.notifications WHERE employee_id = $1 AND title = $2 AND body = $3 AND sent_at > (now() - interval '10 seconds') LIMIT 1`,
              [item.employee_id, item.title, item.body]
            ).catch(() => ({ rows: [] }));
            if (dup.rows && dup.rows.length > 0) {
              insertedRows.push(dup.rows[0]);
              continue;
            }
          }

          let query = '';
          const params = keys.map(k => {
            const v = item[k];
            if (typeof v === 'object' && v !== null && (table === 'face_profiles' || k === 'descriptor' || k === 'raw_data')) {
              return JSON.stringify(v);
            }
            return v;
          });

          if (onConflict) {
            const conflictCols = onConflict.split(',').map(c => c.trim());
            const updateCols = keys.filter(k => !conflictCols.includes(k));
            const updateSet = updateCols.map(k => `"${k}" = EXCLUDED."${k}"`).join(', ');
            query = `
              INSERT INTO public."${table}" (${keys.map(k => `"${k}"`).join(', ')})
              VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})
              ON CONFLICT (${conflictCols.map(c => `"${c}"`).join(', ')})
              DO UPDATE SET ${updateSet || `"${conflictCols[0]}" = EXCLUDED."${conflictCols[0]}"`}
              RETURNING *;
            `;
          } else {
            query = `
              INSERT INTO public."${table}" (${keys.map(k => `"${k}"`).join(', ')})
              VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})
              RETURNING *;
            `;
          }
          const resDb = await pool.query(query, params);
          if (resDb.rows && resDb.rows[0]) insertedRows.push(resDb.rows[0]);
        }
      } catch (err) {
        console.warn(`[handleDatabaseTableApi POST ${table} DB xatosi]:`, err.message);
      }
    }

    // Local JSON update
    const currentList = readJsonData(`${table}.json`, []);
    for (const item of rows) {
      if (table === 'feedback' && item.employee_id && item.message) {
        const localDup = currentList.find(f => f.employee_id === item.employee_id && f.message === item.message && Date.now() - new Date(f.created_at).getTime() < 10000);
        if (localDup) continue;
      }
      if (table === 'notifications' && item.employee_id && item.title && item.body) {
        const localDup = currentList.find(n => n.employee_id === item.employee_id && n.title === item.title && n.body === item.body && Date.now() - new Date(n.sent_at).getTime() < 10000);
        if (localDup) continue;
      }

      if (!item.id && !item.employee_id) {
        item.id = `${table}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      }
      let foundIdx = -1;
      if (onConflict) {
        const conflictCols = onConflict.split(',').map(c => c.trim());
        foundIdx = currentList.findIndex(entry => conflictCols.every(c => entry[c] === item[c]));
      } else if (item.id) {
        foundIdx = currentList.findIndex(entry => entry.id === item.id);
      }

      if (foundIdx >= 0) {
        currentList[foundIdx] = { ...currentList[foundIdx], ...item, updated_at: new Date().toISOString() };
      } else {
        currentList.push({ ...item, created_at: item.created_at || new Date().toISOString() });
      }
    }
    writeJsonData(`${table}.json`, currentList);

    return sendJson(res, 200, { ok: true, data: insertedRows.length > 0 ? insertedRows : rows });
  }

  // 3. PATCH (Update)
  if (req.method === 'PATCH') {
    const body = await readJson(req);
    const updateKeys = Object.keys(body).filter(k => body[k] !== undefined);
    const updatedRows = [];

    if (pool && updateKeys.length > 0) {
      try {
        const setClauses = updateKeys.map((k, i) => `"${k}" = $${i + 1}`);
        const params = updateKeys.map(k => body[k]);
        const whereClauses = [];

        for (const [key, val] of reqUrl.searchParams.entries()) {
          if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) continue;
          if (val.startsWith('eq.')) {
            params.push(val.slice(3));
            whereClauses.push(`"${key}" = $${params.length}`);
          }
        }

        let query = `UPDATE public."${table}" SET ${setClauses.join(', ')}`;
        if (whereClauses.length > 0) {
          query += ` WHERE ${whereClauses.join(' AND ')}`;
        }
        query += ' RETURNING *;';

        const dbRes = await pool.query(query, params);
        if (dbRes.rows) updatedRows.push(...dbRes.rows);
      } catch (err) {
        console.warn(`[handleDatabaseTableApi PATCH ${table} DB xatosi]:`, err.message);
      }
    }

    // Local JSON update
    const currentList = readJsonData(`${table}.json`, []);
    for (const item of currentList) {
      let match = true;
      for (const [key, val] of reqUrl.searchParams.entries()) {
        if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) continue;
        if (val.startsWith('eq.') && String(item[key] ?? '') !== val.slice(3)) {
          match = false;
          break;
        }
      }
      if (match) {
        Object.assign(item, body, { updated_at: new Date().toISOString() });
        if (updatedRows.length === 0) updatedRows.push(item);
      }
    }
    writeJsonData(`${table}.json`, currentList);

    return sendJson(res, 200, { ok: true, data: updatedRows });
  }

  // 4. DELETE
  if (req.method === 'DELETE') {
    const deletedRows = [];
    if (pool) {
      try {
        const whereClauses = [];
        const params = [];
        for (const [key, val] of reqUrl.searchParams.entries()) {
          if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) continue;
          if (val.startsWith('eq.')) {
            params.push(val.slice(3));
            whereClauses.push(`"${key}" = $${params.length}`);
          }
        }
        let query = `DELETE FROM public."${table}"`;
        if (whereClauses.length > 0) {
          query += ` WHERE ${whereClauses.join(' AND ')}`;
        }
        query += ' RETURNING *;';
        const dbRes = await pool.query(query, params);
        if (dbRes.rows) deletedRows.push(...dbRes.rows);
      } catch (err) {
        console.warn(`[handleDatabaseTableApi DELETE ${table} DB xatosi]:`, err.message);
      }
    }

    // Local JSON delete
    let currentList = readJsonData(`${table}.json`, []);
    currentList = currentList.filter(item => {
      for (const [key, val] of reqUrl.searchParams.entries()) {
        if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) continue;
        if (val.startsWith('eq.') && String(item[key] ?? '') === val.slice(3)) {
          return false;
        }
      }
      return true;
    });
    writeJsonData(`${table}.json`, currentList);

    return sendJson(res, 200, { ok: true, data: deletedRows });
  }

  return sendJson(res, 405, { ok: false, error: 'Usul qo\'llab-quvvatlanmaydi' });
}

// Database RPC API (Stored procedures)
async function handleDatabaseRpcApi(req, res, func) {
  const body = await readJson(req);
  const pool = getDbPool();

  if (func === 'admin_attendance_range') {
    const pFrom = body.p_from || todayISO();
    const pTo = body.p_to || todayISO();
    const pSearch = body.p_search || '';
    const pStatus = body.p_status || '';

    if (pool) {
      try {
        const r = await pool.query(
          'SELECT * FROM public.admin_attendance_range($1, $2, $3, $4)',
          [pFrom, pTo, pSearch, pStatus]
        );
        return sendJson(res, 200, { ok: true, data: r.rows || [] });
      } catch (err) {
        console.warn('[handleDatabaseRpcApi admin_attendance_range DB]:', err.message);
      }
    }

    // Local fallback for admin_attendance_range
    const emps = readJsonData('employees.json', []).filter(e => e.active !== false);
    const attendance = readJsonData('attendance.json', []);
    const results = [];

    emps.forEach(emp => {
      if (pSearch) {
        const s = pSearch.toLowerCase();
        const matchName = String(emp.name || '').toLowerCase().includes(s);
        const matchLogin = String(emp.login || '').toLowerCase().includes(s);
        if (!matchName && !matchLogin) return;
      }
      const rec = attendance.find(a => a.employee_id === emp.id && a.work_date >= pFrom && a.work_date <= pTo);
      if (pStatus && (!rec || rec.status !== pStatus)) return;

      results.push({
        employee_id: emp.id,
        employee_name: emp.name,
        employee_login: emp.login,
        name: emp.name,
        login: emp.login,
        work_date: rec?.work_date || pFrom,
        start_time: rec?.start_time || null,
        end_time: rec?.end_time || null,
        lunch_start: rec?.lunch_start || null,
        lunch_end: rec?.lunch_end || null,
        late_minutes: Number(rec?.late_minutes) || 0,
        worked_seconds: Number(rec?.work_seconds || rec?.worked_seconds) || 0,
        work_seconds: Number(rec?.work_seconds || rec?.worked_seconds) || 0,
        afk_seconds: Number(rec?.afk_seconds) || 0,
        status: rec?.status || 'kelmadi'
      });
    });

    return sendJson(res, 200, { ok: true, data: results });
  }

  return sendJson(res, 404, { ok: false, error: `Noma'lum funksiya: ${func}` });
}

// 1. LOGIN API
async function handleApiLogin(req, res) {
  const body = await readJson(req);
  const email = String(body.email || body.login || '').trim().toLowerCase();
  const password = String(body.password || '').trim();

  if (!email || !password) {
    return sendJson(res, 400, { ok: false, error: 'Email va parol kiritilishi shart' });
  }

  const isKnownAdmin = (val) => {
    const l = String(val || '').trim().toLowerCase();
    return l === 'admin' ||
      l === 'admin@aloqapro.uz' ||
      l === 'umirbekovdiyorbek@gmail.com' ||
      l.startsWith('admin@') ||
      l.includes('admin');
  };

  const pool = getDbPool();
  const admins = readJsonData('admins.json', []);
  const employees = readJsonData('employees.json', []);

  // 1-bosqich: Administrator tekshirish (PostgreSQL & Lokal JSON & Tizim adminlari)
  // Barcha admin tekshiruvlari xodimlardan OLDIN bajariladi!
  if (pool) {
    try {
      const adminRes = await pool.query(
        `SELECT * FROM public.admins 
         WHERE LOWER(login) = $1 
            OR LOWER(name) = $1 
            OR ($1 = 'admin' AND LOWER(login) LIKE 'admin%')
            OR ($1 = 'admin@aloqapro.uz' AND (LOWER(login) = 'admin' OR LOWER(login) = 'admin@aloqapro.uz'))
            OR ($1 = 'umirbekovdiyorbek@gmail.com' AND LOWER(login) = 'umirbekovdiyorbek@gmail.com')
         LIMIT 1`,
        [email]
      );
      if (adminRes.rows && adminRes.rows.length > 0) {
        const adm = adminRes.rows[0];
        return sendJson(res, 200, { ok: true, user: { ...adm, role: 'admin' } });
      }
    } catch (dbErr) {
      console.warn('[handleApiLogin DB admin xatosi]:', dbErr.message);
    }
  }

  // Lokal admins.json tekshirish
  const admMatch = admins.find(a => {
    const l = String(a.login || a.email || '').toLowerCase();
    return l === email ||
      (email === 'admin' && (l === 'admin' || l === 'admin@aloqapro.uz' || l.startsWith('admin@'))) ||
      (email === 'admin@aloqapro.uz' && (l === 'admin' || l === 'admin@aloqapro.uz')) ||
      (email === 'umirbekovdiyorbek@gmail.com' && l === 'umirbekovdiyorbek@gmail.com');
  });
  if (admMatch) {
    return sendJson(res, 200, { ok: true, user: { ...admMatch, role: 'admin' } });
  }

  // Tizim adminlari fallback
  if (isKnownAdmin(email)) {
    const defaultAdmin = {
      id: 'admin_' + email.replace(/[^a-z0-9]/g, '_'),
      user_id: 'admin_root',
      name: email === 'umirbekovdiyorbek@gmail.com' ? 'Administrator (Diyorbek)' : 'Bosh Administrator',
      login: email,
      role: 'admin'
    };
    if (!admins.some(a => String(a.login || '').toLowerCase() === email)) {
      admins.push(defaultAdmin);
      writeJsonData('admins.json', admins);
    }
    return sendJson(res, 200, { ok: true, user: defaultAdmin });
  }

  // 2-bosqich: Xodim tekshirish (PostgreSQL & JSON)
  if (pool) {
    try {
      const empRes = await pool.query(
        'SELECT * FROM public.employees WHERE LOWER(login) = $1 AND active = true LIMIT 1',
        [email]
      );
      if (empRes.rows && empRes.rows.length > 0) {
        const emp = empRes.rows[0];
        if (!emp.password || emp.password === password) {
          return sendJson(res, 200, {
            ok: true,
            user: { ...emp, role: 'employee' },
            token: 'local_token_' + Date.now()
          });
        }
      }
    } catch (dbErr) {
      console.warn('[handleApiLogin DB xodim xatosi]:', dbErr.message);
    }
  }

  const empMatch = employees.find(e => String(e.login || e.email || '').toLowerCase() === email && e.active !== false);
  if (empMatch) {
    if (!empMatch.password || empMatch.password === password) {
      return sendJson(res, 200, {
        ok: true,
        user: { ...empMatch, role: 'employee' },
        token: 'local_token_' + Date.now()
      });
    }
  }

  return sendJson(res, 401, { ok: false, error: 'Login yoki parol noto\'g\'ri' });
}

// 2. ATTENDANCE (Davomat)
async function handleResetTodayAttendance(req, res) {
  await readJson(req).catch(() => ({}));
  const pool = getDbPool();
  let deleted = 0;
  if (pool) {
    try {
      const r = await pool.query('DELETE FROM public.attendance WHERE work_date = CURRENT_DATE');
      deleted = r.rowCount || 0;
      console.log(`[handleResetTodayAttendance]: Bugungi ${deleted} ta davomat o'chirildi.`);
    } catch(e) {
      console.error('[handleResetTodayAttendance DB xatosi]:', e.message);
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }
  const todayStr = new Date(Date.now() + (5 * 3600 * 1000)).toISOString().substring(0, 10);
  let att = readJsonData('attendance.json', []);
  att = att.filter(r => (r.work_date || '').substring(0, 10) !== todayStr);
  writeJsonData('attendance.json', att);
  return sendJson(res, 200, { ok: true, deleted, message: "Bugungi barcha davomat yozuvlari muvaffaqiyatli tozalandi." });
}

async function handleGetAttendance(req, res, reqUrl) {
  const from = reqUrl.searchParams.get('from');
  const to = reqUrl.searchParams.get('to');
  const month = reqUrl.searchParams.get('month');
  const employeeId = reqUrl.searchParams.get('employee_id');

  const pool = getDbPool();
  if (pool) {
    try {
      // Kunlik ko'rinish (from === to va employeeId ko'rsatilmagan): Barcha faol xodimlar LEFT JOIN qilinadi
      if (from && to && from === to && !employeeId) {
        const dailyQuery = `
          SELECT
            e.id AS employee_id,
            e.name AS employee_name,
            e.login AS employee_login,
            e.operator_number,
            COALESCE(a.work_date::text, $1::text) AS work_date,
            a.start_time,
            a.end_time,
            a.lunch_start,
            a.lunch_end,
            COALESCE(a.late_minutes, 0)::int AS late_minutes,
            LEAST(COALESCE(a.work_seconds, 0)::int, 57600) AS worked_seconds,
            LEAST(COALESCE(a.work_seconds, 0)::int, 57600) AS work_seconds,
            COALESCE(a.afk_seconds, 0)::int AS afk_seconds,
            COALESCE(a.afk_count, 0)::int AS afk_count,
            CASE 
              WHEN a.start_time IS NOT NULL OR COALESCE(a.work_seconds, 0) > 0 THEN COALESCE(a.status, 'keldi')
              ELSE 'kelmadi'
            END AS status,
            COALESCE(a.auto_ended, false) AS auto_ended
          FROM public.employees e
          LEFT JOIN public.attendance a
            ON a.employee_id = e.id AND a.work_date = $1::date
          WHERE e.active = true
          ORDER BY e.name ASC;
        `;
        const dbRes = await pool.query(dailyQuery, [from]);
        return sendJson(res, 200, { ok: true, data: dbRes.rows || [] });
      }

      let query = `
        SELECT a.*,
          a.work_date::text AS work_date,
          e.name AS employee_name,
          e.login AS employee_login,
          e.operator_number,
          LEAST(COALESCE(a.work_seconds, 0)::int, 57600) AS worked_seconds,
          LEAST(COALESCE(a.work_seconds, 0)::int, 57600) AS work_seconds
        FROM public.attendance a
        LEFT JOIN public.employees e ON a.employee_id = e.id
        WHERE 1=1
      `;
      const params = [];
      if (employeeId) {
        params.push(employeeId);
        query += ` AND a.employee_id = $${params.length}`;
      }
      if (month) {
        params.push(`${month}-%`);
        query += ` AND a.work_date::text LIKE $${params.length}`;
      }
      if (from) {
        params.push(from);
        query += ` AND a.work_date >= $${params.length}`;
      }
      if (to) {
        params.push(to);
        query += ` AND a.work_date <= $${params.length}`;
      }
      query += ' ORDER BY a.work_date ASC, a.start_time ASC';

      const dbRes = await pool.query(query, params);
      return sendJson(res, 200, { ok: true, data: dbRes.rows || [] });
    } catch (err) {
      console.warn('[handleGetAttendance DB]:', err.message);
    }
  }

  // Fallback: local attendance.json va employees.json
  const emps = readJsonData('employees.json', []);
  const activeEmps = emps.filter(e => e.active !== false);
  const empMap = new Map(emps.map(e => [e.id, e]));
  let list = readJsonData('attendance.json', []);

  // Kunlik ko'rinish (from === to va employeeId ko'rsatilmagan): Barcha faol xodimlar ko'rsatiladi
  if (from && to && from === to && !employeeId) {
    const dayList = list.filter(r => r.work_date === from);
    const dayMap = new Map(dayList.map(r => [r.employee_id, r]));

    const result = activeEmps.map(e => {
      const rec = dayMap.get(e.id);
      if (rec) {
        return {
          ...rec,
          employee_id: e.id,
          employee_name: rec.employee_name || e.name || '—',
          employee_login: rec.employee_login || e.login || '',
          operator_number: rec.operator_number || e.operator_number || null,
          work_date: from,
          start_time: rec.start_time || null,
          end_time: rec.end_time || null,
          lunch_start: rec.lunch_start || null,
          lunch_end: rec.lunch_end || null,
          late_minutes: Number(rec.late_minutes) || 0,
          worked_seconds: Number(rec.work_seconds || rec.worked_seconds) || 0,
          work_seconds: Number(rec.work_seconds || rec.worked_seconds) || 0,
          afk_seconds: Number(rec.afk_seconds) || 0,
          afk_count: Number(rec.afk_count) || 0,
          status: rec.status || 'kelmadi',
          auto_ended: Boolean(rec.auto_ended)
        };
      }
      return {
        id: `att_abs_${e.id}_${from}`,
        employee_id: e.id,
        employee_name: e.name || '—',
        employee_login: e.login || '',
        operator_number: e.operator_number || null,
        work_date: from,
        start_time: null,
        end_time: null,
        lunch_start: null,
        lunch_end: null,
        late_minutes: 0,
        worked_seconds: 0,
        work_seconds: 0,
        afk_seconds: 0,
        afk_count: 0,
        status: 'kelmadi',
        auto_ended: false
      };
    });

    result.sort((a, b) => String(a.employee_name || '').localeCompare(String(b.employee_name || '')));
    return sendJson(res, 200, { ok: true, data: result });
  }

  if (employeeId) list = list.filter(r => r.employee_id === employeeId);
  if (month) list = list.filter(r => String(r.work_date || '').startsWith(month));
  if (from) list = list.filter(r => String(r.work_date || '') >= from);
  if (to) list = list.filter(r => String(r.work_date || '') <= to);

  const mapped = list.map(r => {
    const e = empMap.get(r.employee_id) || {};
    return {
      ...r,
      employee_name: r.employee_name || e.name || '—',
      employee_login: r.employee_login || e.login || '',
      operator_number: r.operator_number || e.operator_number || null,
      worked_seconds: Number(r.work_seconds || r.worked_seconds) || 0,
      work_seconds: Number(r.work_seconds || r.worked_seconds) || 0
    };
  });

  return sendJson(res, 200, { ok: true, data: mapped });
}

async function handleSaveAttendance(req, res) {
  const body = await readJson(req);
  const employeeId = body.employee_id;
  const workDate = body.work_date || todayISO();

  if (!employeeId) {
    return sendJson(res, 400, { ok: false, error: 'employee_id kiritilishi shart' });
  }

  let attStatus = body.status || 'kelmadi';
  if (!body.start_time && (!body.work_seconds || Number(body.work_seconds) <= 0)) {
    attStatus = 'kelmadi';
  }

  const payload = {
    employee_id: employeeId,
    work_date: workDate,
    start_time: body.start_time || null,
    end_time: body.end_time || null,
    lunch_start: body.lunch_start || null,
    lunch_end: body.lunch_end || null,
    work_seconds: Number(body.work_seconds || body.worked_seconds) || 0,
    worked_seconds: Number(body.work_seconds || body.worked_seconds) || 0,
    lunch_seconds: Number(body.lunch_seconds) || 0,
    afk_seconds: Number(body.afk_seconds) || 0,
    afk_count: Number(body.afk_count) || 0,
    late_minutes: Number(body.late_minutes) || 0,
    status: attStatus,
    auto_ended: Boolean(body.auto_ended),
    updated_at: new Date().toISOString()
  };

  const emps = readJsonData('employees.json', []);
  const emp = emps.find(e => e.id === employeeId);
  if (emp) {
    payload.employee_name = emp.name || '';
    payload.employee_login = emp.login || '';
    payload.operator_number = emp.operator_number || emp.pbx_extension || null;
  }

  // 1. PostgreSQL ga yozish
  const pool = getDbPool();
  if (pool) {
    try {
      const q = `
        INSERT INTO public.attendance (
          employee_id, work_date, start_time, end_time, lunch_start, lunch_end,
          work_seconds, lunch_seconds, afk_seconds, afk_count, late_minutes, status, auto_ended, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())
        ON CONFLICT (employee_id, work_date) DO UPDATE SET
          start_time = COALESCE(EXCLUDED.start_time, public.attendance.start_time),
          end_time = COALESCE(EXCLUDED.end_time, public.attendance.end_time),
          lunch_start = COALESCE(EXCLUDED.lunch_start, public.attendance.lunch_start),
          lunch_end = COALESCE(EXCLUDED.lunch_end, public.attendance.lunch_end),
          work_seconds = GREATEST(EXCLUDED.work_seconds, public.attendance.work_seconds),
          lunch_seconds = GREATEST(EXCLUDED.lunch_seconds, public.attendance.lunch_seconds),
          afk_seconds = GREATEST(EXCLUDED.afk_seconds, public.attendance.afk_seconds),
          afk_count = GREATEST(EXCLUDED.afk_count, public.attendance.afk_count),
          late_minutes = EXCLUDED.late_minutes,
          status = CASE 
            WHEN COALESCE(EXCLUDED.start_time, public.attendance.start_time) IS NOT NULL 
                 OR GREATEST(EXCLUDED.work_seconds, public.attendance.work_seconds) > 0 
            THEN EXCLUDED.status
            ELSE 'kelmadi'
          END,
          auto_ended = EXCLUDED.auto_ended,
          updated_at = now()
        RETURNING *;
      `;
      const result = await pool.query(q, [
        payload.employee_id,
        payload.work_date,
        payload.start_time,
        payload.end_time,
        payload.lunch_start,
        payload.lunch_end,
        payload.work_seconds,
        payload.lunch_seconds,
        payload.afk_seconds,
        payload.afk_count,
        payload.late_minutes,
        payload.status,
        payload.auto_ended
      ]);
      if (result.rows && result.rows[0]) {
        Object.assign(payload, result.rows[0]);
      }
    } catch (dbErr) {
      console.warn('[handleSaveAttendance DB xatosi]:', dbErr.message);
    }
  }

  // 2. Local JSON omboriga har doim yozish (to'liq ishonchlilik)
  const list = readJsonData('attendance.json', []);
  const idx = list.findIndex(r => r.employee_id === payload.employee_id && r.work_date === payload.work_date);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...payload };
  } else {
    payload.id = payload.id || `att_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    list.push(payload);
  }
  writeJsonData('attendance.json', list);

  return sendJson(res, 200, { ok: true, data: payload });
}

// 3. EMPLOYEES
async function handleGetEmployees(req, res, reqUrl) {
  const activeOnly = reqUrl.searchParams.get('active_only') !== 'false';
  const pool = getDbPool();
  if (pool) {
    try {
      const q = activeOnly
        ? 'SELECT * FROM public.employees WHERE active = true ORDER BY name ASC'
        : 'SELECT * FROM public.employees ORDER BY name ASC';
      const r = await pool.query(q);
      return sendJson(res, 200, { ok: true, data: r.rows || [] });
    } catch (e) {
      console.warn('[handleGetEmployees DB]:', e.message);
    }
  }

  let list = readJsonData('employees.json', []);
  if (activeOnly) list = list.filter(e => e.active !== false);
  list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  return sendJson(res, 200, { ok: true, data: list });
}

async function handleCreateEmployeeApi(req, res) {
  const body = await readJson(req);
  return handleCreateEmployee(res, body);
}

async function handleUpdateEmployeeApi(req, res) {
  const body = await readJson(req);
  const id = body.id || body.employee_id;
  if (!id) return sendJson(res, 400, { ok: false, error: 'id berilmadi' });
  return handleUpdateEmployeeByIdApi(req, res, id, body);
}

async function handleUpdateEmployeeByIdApi(req, res, empId, preBody = null) {
  const body = preBody || await readJson(req);
  const pool = getDbPool();

  if (body.active === false) {
    body.operator_number = null;
    body.pbx_extension = null;
  }

  if (body.pbx_branch !== undefined || body.branch !== undefined) {
    body.pbx_branch = normalizePbxBranch(body.pbx_branch || body.branch);
  }

  const opVal = String(body.operator_number || body.pbx_extension || '').trim() || null;
  let effectiveBranch = body.pbx_branch || null;

  if (pool) {
    await ensureSamarkandCallsTable(pool);
    try {
      if (!effectiveBranch) {
        const curRes = await pool.query('SELECT pbx_branch FROM public.employees WHERE id = $1 LIMIT 1', [empId]).catch(() => ({ rows: [] }));
        effectiveBranch = normalizePbxBranch(curRes.rows?.[0]?.pbx_branch);
      }

      // Faqat SHU FILIAL ichidagi boshqa xodimlardan operator raqamini bo'shatamiz
      if (opVal) {
        await pool.query(
          "UPDATE public.employees SET operator_number = NULL, pbx_extension = NULL WHERE (operator_number = $1 OR pbx_extension = $1) AND COALESCE(pbx_branch, 'tashkent') = $2 AND id <> $3",
          [opVal, effectiveBranch, empId]
        );
      }

      const fields = [];
      const values = [];
      const allowed = ['name', 'login', 'password', 'kpi_type', 'operator_number', 'pbx_extension', 'pbx_branch', 'active', 'face_registered'];
      allowed.forEach(k => {
        if (body[k] !== undefined) {
          values.push(body[k]);
          fields.push(`${k} = $${values.length}`);
        }
      });
      if (fields.length > 0) {
        values.push(empId);
        await pool.query(`UPDATE public.employees SET ${fields.join(', ')}, updated_at = now() WHERE id = $${values.length}`, values);
      }

      // Agar operator yoki ism o'zgargan bo'lsa, o'z filialidagi jadvalni ham yangilaymiz
      if (opVal && body.name) {
        if (effectiveBranch === 'samarkand') {
          await pool.query(
            'UPDATE public.samarkand_calls SET employee_id = $1, employee_name = $2, updated_at = now() WHERE operator_number = $3',
            [empId, body.name, opVal]
          ).catch(() => {});
        } else {
          await pool.query(
            'UPDATE public.calls SET employee_id = $1, employee_name = $2, updated_at = now() WHERE operator_number = $3',
            [empId, body.name, opVal]
          ).catch(() => {});
        }
      }

      if (body.operator_number !== undefined || body.pbx_extension !== undefined || body.pbx_branch !== undefined || body.active !== undefined || body.name !== undefined) {
        await relinkAllPbxCalls().catch(() => {});
        await relinkAllSamarkandPbxCalls().catch(() => {});
        pbxStatsCacheMap.clear();
        samarkandPbxStatsCacheMap.clear();
      }
    } catch (e) {
      console.warn('[handleUpdateEmployeeByIdApi DB]:', e.message);
    }
  }

  const list = readJsonData('employees.json', []);
  const idx = list.findIndex(e => e.id === empId);
  if (idx >= 0) {
    const branchForLocal = effectiveBranch || normalizePbxBranch(list[idx].pbx_branch);
    if (opVal) {
      list.forEach(e => {
        if (e.id !== empId && normalizePbxBranch(e.pbx_branch) === branchForLocal && (e.operator_number === opVal || e.pbx_extension === opVal)) {
          e.operator_number = null;
          e.pbx_extension = null;
        }
      });
    }
    list[idx] = { ...list[idx], ...body, pbx_branch: branchForLocal, updated_at: new Date().toISOString() };
    writeJsonData('employees.json', list);
    if (body.operator_number !== undefined || body.pbx_extension !== undefined || body.pbx_branch !== undefined || body.active !== undefined || body.name !== undefined) {
      await relinkAllPbxCalls().catch(() => {});
      await relinkAllSamarkandPbxCalls().catch(() => {});
    }
    return sendJson(res, 200, { ok: true, employee: list[idx] });
  }

  return sendJson(res, 200, { ok: true });
}

async function handleDeleteEmployeeByIdApi(req, res, empId) {
  return handleDeleteEmployee(res, { employee_id: empId });
}

// 4. ADMINS
async function handleGetAdmins(req, res) {
  const pool = getDbPool();
  if (pool) {
    try {
      const r = await pool.query('SELECT id, user_id, name, login, active FROM public.admins WHERE active = true');
      return sendJson(res, 200, { ok: true, data: r.rows || [] });
    } catch (e) {
      console.warn('[handleGetAdmins DB]:', e.message);
    }
  }
  const admins = readJsonData('admins.json', []);
  return sendJson(res, 200, { ok: true, data: admins });
}

// 5. SETTINGS
async function handleGetSettings(req, res, reqUrl) {
  const key = reqUrl.searchParams.get('key');
  const pool = getDbPool();
  if (pool) {
    try {
      if (key) {
        const r = await pool.query('SELECT key, value FROM public.settings WHERE key = $1 LIMIT 1', [key]);
        return sendJson(res, 200, { ok: true, data: r.rows[0] || null });
      }
      const r = await pool.query('SELECT key, value FROM public.settings');
      return sendJson(res, 200, { ok: true, data: r.rows || [] });
    } catch (e) {
      console.warn('[handleGetSettings DB]:', e.message);
    }
  }

  const settings = readJsonData('settings.json', []);
  if (key) {
    const item = settings.find(s => s.key === key) || null;
    return sendJson(res, 200, { ok: true, data: item });
  }
  return sendJson(res, 200, { ok: true, data: settings });
}

async function handleSaveSettings(req, res) {
  const body = await readJson(req);
  const key = body.key;
  const value = typeof body.value === 'object' ? JSON.stringify(body.value) : String(body.value || '');

  if (!key) return sendJson(res, 400, { ok: false, error: 'key berilmadi' });

  const pool = getDbPool();
  if (pool) {
    try {
      await pool.query(
        'INSERT INTO public.settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
        [key, value]
      );
    } catch (e) {
      console.warn('[handleSaveSettings DB]:', e.message);
    }
  }

  const list = readJsonData('settings.json', []);
  const idx = list.findIndex(s => s.key === key);
  if (idx >= 0) list[idx] = { key, value, updated_at: new Date().toISOString() };
  else list.push({ key, value, created_at: new Date().toISOString() });
  writeJsonData('settings.json', list);

  return sendJson(res, 200, { ok: true, key, value });
}

// 6. NOTIFICATIONS
async function handleGetNotifications(req, res, reqUrl) {
  const employeeId = reqUrl.searchParams.get('employee_id');
  const limit = Math.min(100, parseInt(reqUrl.searchParams.get('limit') || 30, 10));

  const pool = getDbPool();
  if (pool) {
    try {
      let q = 'SELECT n.*, e.name AS employee_name FROM public.notifications n LEFT JOIN public.employees e ON n.employee_id = e.id WHERE 1=1';
      const params = [];
      if (employeeId) {
        params.push(employeeId);
        q += ` AND n.employee_id = $${params.length}`;
      }
      params.push(limit);
      q += ` ORDER BY n.sent_at DESC LIMIT $${params.length}`;
      const r = await pool.query(q, params);
      return sendJson(res, 200, { ok: true, data: r.rows || [] });
    } catch (e) {
      console.warn('[handleGetNotifications DB]:', e.message);
    }
  }

  let list = readJsonData('notifications.json', []);
  const emps = readJsonData('employees.json', []);
  const empMap = new Map(emps.map(e => [e.id, e.name]));

  if (employeeId) list = list.filter(n => n.employee_id === employeeId);
  list.sort((a, b) => new Date(b.sent_at || 0) - new Date(a.sent_at || 0));

  const mapped = list.slice(0, limit).map(n => ({
    ...n,
    employee_name: empMap.get(n.employee_id) || '—'
  }));

  return sendJson(res, 200, { ok: true, data: mapped });
}

async function handleCreateNotification(req, res) {
  const body = await readJson(req);
  const items = Array.isArray(body) ? body : [body];

  const pool = getDbPool();
  const created = [];
  const list = readJsonData('notifications.json', []);
  const tenSecAgo = Date.now() - 10000;

  for (const item of items) {
    const employeeId = item.employee_id || null;
    const title = item.title || 'AloqaPro';
    const bodyText = item.body || '';
    const type = item.type || 'admin';

    // 10 soniya ichida aynan shu xodimga bir xil sarlavha va matn bilan bildirishnoma kelgan bo'lsa
    if (pool && employeeId) {
      try {
        const dup = await pool.query(
          `SELECT * FROM public.notifications
           WHERE employee_id = $1 AND title = $2 AND body = $3 AND sent_at > (now() - interval '10 seconds')
           ORDER BY sent_at DESC LIMIT 1`,
          [employeeId, title, bodyText]
        );
        if (dup.rows && dup.rows.length > 0) {
          created.push(dup.rows[0]);
          continue;
        }
      } catch (e) {}
    }

    const localDup = list.find(n => n.employee_id === employeeId && n.title === title && n.body === bodyText && new Date(n.sent_at).getTime() > tenSecAgo);
    if (localDup) {
      created.push(localDup);
      continue;
    }

    const notif = {
      id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      employee_id: employeeId,
      title,
      body: bodyText,
      type,
      is_read: false,
      sent_at: new Date().toISOString()
    };

    if (pool) {
      try {
        const r = await pool.query(
          'INSERT INTO public.notifications (id, employee_id, title, body, type, is_read, sent_at) VALUES ($1, $2, $3, $4, $5, false, now()) RETURNING *',
          [notif.id, notif.employee_id, notif.title, notif.body, notif.type]
        );
        if (r.rows && r.rows[0]) Object.assign(notif, r.rows[0]);
      } catch (e) {
        console.warn('[handleCreateNotification DB]:', e.message);
      }
    }
    created.push(notif);
  }

  list.unshift(...created);
  writeJsonData('notifications.json', list.slice(0, 1000));

  return sendJson(res, 200, { ok: true, data: created });
}

async function handleMarkNotificationRead(req, res, notifId) {
  const pool = getDbPool();
  if (pool) {
    try {
      await pool.query('UPDATE public.notifications SET is_read = true WHERE id = $1', [notifId]);
    } catch (e) { }
  }
  const list = readJsonData('notifications.json', []);
  const item = list.find(n => n.id === notifId);
  if (item) {
    item.is_read = true;
    writeJsonData('notifications.json', list);
  }
  return sendJson(res, 200, { ok: true });
}

// 7. FEEDBACK
async function handleGetFeedback(req, res, reqUrl) {
  const employeeId = reqUrl.searchParams.get('employee_id');
  const filter = reqUrl.searchParams.get('filter');
  const pool = getDbPool();

  if (pool) {
    try {
      let q = 'SELECT f.*, e.name AS employee_name FROM public.feedback f LEFT JOIN public.employees e ON f.employee_id = e.id WHERE 1=1';
      const params = [];
      if (employeeId) {
        params.push(employeeId);
        q += ` AND f.employee_id = $${params.length}`;
      }
      if (filter === 'new') q += " AND f.status = 'new'";
      if (filter === 'replied') q += " AND f.status = 'replied'";
      if (filter === 'complaint') q += " AND f.type = 'complaint'";
      if (filter === 'suggestion') q += " AND f.type = 'suggestion'";
      q += ' ORDER BY f.created_at DESC LIMIT 50';

      const r = await pool.query(q, params);
      return sendJson(res, 200, { ok: true, data: r.rows || [] });
    } catch (e) {
      console.warn('[handleGetFeedback DB]:', e.message);
    }
  }

  let list = readJsonData('feedback.json', []);
  if (employeeId) list = list.filter(f => f.employee_id === employeeId);
  if (filter === 'new') list = list.filter(f => f.status === 'new');
  if (filter === 'replied') list = list.filter(f => f.status === 'replied');
  if (filter === 'complaint') list = list.filter(f => f.type === 'complaint');
  if (filter === 'suggestion') list = list.filter(f => f.type === 'suggestion');
  list.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

  return sendJson(res, 200, { ok: true, data: list.slice(0, 50) });
}

async function handleCreateFeedback(req, res) {
  const body = await readJson(req);
  const employeeId = body.employee_id || null;
  const message = String(body.message || '').trim();
  const type = body.type || 'other';
  const employeeName = body.employee_name || '';

  if (!message) {
    return sendJson(res, 400, { ok: false, error: 'Xabar matni kiritilishi shart' });
  }

  const pool = getDbPool();
  if (pool && employeeId) {
    try {
      // 10 soniya ichida aynan shu xodimdan bir xil xabar kelgan bo'lsa (dublikatdan himoya)
      const dup = await pool.query(
        `SELECT * FROM public.feedback
         WHERE employee_id = $1 AND message = $2 AND created_at > (now() - interval '10 seconds')
         ORDER BY created_at DESC LIMIT 1`,
        [employeeId, message]
      );
      if (dup.rows && dup.rows.length > 0) {
        return sendJson(res, 200, { ok: true, data: dup.rows[0], duplicate: true });
      }
    } catch (_) {}
  }

  // Lokal fayldagi dublikat tekshiruvi (oxirgi 10 soniya)
  const list = readJsonData('feedback.json', []);
  const tenSecAgo = Date.now() - 10000;
  const localDup = list.find(f => f.employee_id === employeeId && f.message === message && new Date(f.created_at).getTime() > tenSecAgo);
  if (localDup) {
    return sendJson(res, 200, { ok: true, data: localDup, duplicate: true });
  }

  const fb = {
    id: `fb_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    employee_id: employeeId,
    employee_name: employeeName,
    type,
    message,
    status: 'new',
    admin_reply: null,
    created_at: new Date().toISOString()
  };

  if (pool) {
    try {
      const r = await pool.query(
        'INSERT INTO public.feedback (id, employee_id, employee_name, type, message, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, now()) RETURNING *',
        [fb.id, fb.employee_id, fb.employee_name, fb.type, fb.message, fb.status]
      );
      if (r.rows && r.rows[0]) Object.assign(fb, r.rows[0]);
    } catch (e) {
      console.warn('[handleCreateFeedback DB]:', e.message);
    }
  }

  list.unshift(fb);
  writeJsonData('feedback.json', list);

  return sendJson(res, 200, { ok: true, data: fb });
}

async function handleReplyFeedback(req, res, fbId) {
  const body = await readJson(req);
  const reply = body.admin_reply || body.reply || '';

  const pool = getDbPool();
  let updated = null;

  if (pool) {
    try {
      const r = await pool.query(
        'UPDATE public.feedback SET admin_reply = $1, status = \'replied\', replied_at = now() WHERE id = $2 RETURNING *',
        [reply, fbId]
      );
      if (r.rows && r.rows[0]) updated = r.rows[0];
    } catch (e) {
      console.warn('[handleReplyFeedback DB]:', e.message);
    }
  }

  const list = readJsonData('feedback.json', []);
  const item = list.find(f => f.id === fbId);
  if (item) {
    item.admin_reply = reply;
    item.status = 'replied';
    item.replied_at = new Date().toISOString();
    writeJsonData('feedback.json', list);
    updated = updated || item;
  }

  // Xodimga javob yozilgani haqida bildirishnoma yaratamiz
  const targetEmployeeId = updated?.employee_id || item?.employee_id;
  if (targetEmployeeId && reply) {
    const notif = {
      id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      employee_id: targetEmployeeId,
      title: "Murojaatingizga javob berildi",
      body: reply,
      type: 'admin',
      is_read: false,
      sent_at: new Date().toISOString()
    };
    if (pool) {
      try {
        await pool.query(
          'INSERT INTO public.notifications (id, employee_id, title, body, type, is_read, sent_at) VALUES ($1, $2, $3, $4, $5, false, now())',
          [notif.id, notif.employee_id, notif.title, notif.body, notif.type]
        );
      } catch (_) {}
    }
    const notifList = readJsonData('notifications.json', []);
    notifList.unshift(notif);
    writeJsonData('notifications.json', notifList.slice(0, 1000));
  }

  return sendJson(res, 200, { ok: true, data: updated });
}

// 8. LUNCH PLANS
async function handleGetLunchPlans(req, res, reqUrl) {
  const employeeId = reqUrl.searchParams.get('employee_id');
  const workDate = reqUrl.searchParams.get('work_date') || todayISO();

  const pool = getDbPool();
  if (pool) {
    try {
      const r = await pool.query(
        'SELECT * FROM public.lunch_plans WHERE employee_id = $1 AND work_date = $2 LIMIT 1',
        [employeeId, workDate]
      );
      return sendJson(res, 200, { ok: true, data: r.rows[0] || null });
    } catch (e) { }
  }

  const list = readJsonData('lunch_plans.json', []);
  const item = list.find(lp => lp.employee_id === employeeId && lp.work_date === workDate) || null;
  return sendJson(res, 200, { ok: true, data: item });
}

async function handleSaveLunchPlan(req, res) {
  const body = await readJson(req);
  const employeeId = body.employee_id;
  const workDate = body.work_date || todayISO();
  const shift = body.shift;

  const pool = getDbPool();
  if (pool) {
    try {
      await pool.query(`
        INSERT INTO public.lunch_plans (employee_id, work_date, shift, created_at)
        VALUES ($1, $2, $3, now())
        ON CONFLICT (employee_id, work_date) DO UPDATE SET shift = EXCLUDED.shift
      `, [employeeId, workDate, shift]);
    } catch (e) { }
  }

  const list = readJsonData('lunch_plans.json', []);
  const idx = list.findIndex(lp => lp.employee_id === employeeId && lp.work_date === workDate);
  if (idx >= 0) list[idx].shift = shift;
  else list.push({ employee_id: employeeId, work_date: workDate, shift, created_at: new Date().toISOString() });
  writeJsonData('lunch_plans.json', list);

  return sendJson(res, 200, { ok: true });
}

// 9. EMPLOYEE LEAVES
async function handleGetEmployeeLeaves(req, res, reqUrl) {
  const from = reqUrl.searchParams.get('from');
  const to = reqUrl.searchParams.get('to');
  const pool = getDbPool();

  if (pool) {
    try {
      const q = from && to
        ? `SELECT id, employee_id, to_char(leave_start_date, 'YYYY-MM-DD') AS leave_start_date, to_char(return_date, 'YYYY-MM-DD') AS return_date, created_at FROM public.employee_leaves WHERE return_date >= $1 AND leave_start_date <= $2 ORDER BY leave_start_date DESC`
        : `SELECT id, employee_id, to_char(leave_start_date, 'YYYY-MM-DD') AS leave_start_date, to_char(return_date, 'YYYY-MM-DD') AS return_date, created_at FROM public.employee_leaves ORDER BY leave_start_date DESC`;
      const r = from && to ? await pool.query(q, [from, to]) : await pool.query(q);
      return sendJson(res, 200, { ok: true, data: r.rows || [] });
    } catch (e) {
      console.warn('[handleGetEmployeeLeaves DB]:', e.message);
    }
  }

  let list = readJsonData('employee_leaves.json', []);
  if (from && to) list = list.filter(l => l.return_date >= from && l.leave_start_date <= to);
  return sendJson(res, 200, { ok: true, data: list });
}

async function handleSaveEmployeeLeave(req, res) {
  const body = await readJson(req);
  const pool = getDbPool();
  const leave = {
    id: `leave_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    employee_id: String(body.employee_id || '').trim(),
    leave_start_date: String(body.leave_start_date || '').substring(0, 10),
    return_date: String(body.return_date || '').substring(0, 10),
    created_at: new Date().toISOString()
  };

  if (!leave.employee_id || !leave.leave_start_date || !leave.return_date) {
    return sendJson(res, 400, { ok: false, error: 'employee_id, leave_start_date va return_date kiritilishi shart' });
  }

  if (pool) {
    try {
      const r = await pool.query(
        `INSERT INTO public.employee_leaves (id, employee_id, leave_start_date, return_date, created_at)
         VALUES ($1, $2, $3::date, $4::date, now())
         RETURNING id, employee_id, to_char(leave_start_date, 'YYYY-MM-DD') AS leave_start_date, to_char(return_date, 'YYYY-MM-DD') AS return_date, created_at`,
        [leave.id, leave.employee_id, leave.leave_start_date, leave.return_date]
      );
      if (r.rows && r.rows[0]) Object.assign(leave, r.rows[0]);
    } catch (e) {
      console.error('[handleSaveEmployeeLeave DB]:', e.message);
      return sendJson(res, 500, { ok: false, error: 'Bazaga saqlashda xatolik: ' + e.message });
    }
  }

  const list = readJsonData('employee_leaves.json', []);
  list.unshift(leave);
  writeJsonData('employee_leaves.json', list);

  return sendJson(res, 200, { ok: true, data: leave });
}

async function handleDeleteEmployeeLeave(req, res, leaveId) {
  const pool = getDbPool();
  if (pool) {
    try {
      await pool.query('DELETE FROM public.employee_leaves WHERE id = $1', [leaveId]);
    } catch (e) {
      console.warn('[handleDeleteEmployeeLeave DB]:', e.message);
    }
  }

  let list = readJsonData('employee_leaves.json', []);
  list = list.filter(l => l.id !== leaveId);
  writeJsonData('employee_leaves.json', list);

  return sendJson(res, 200, { ok: true });
}

// ============================================================
//  TASHQI DASTURLAR UCHUN API TOKEN VA INTEGRATSIYA ENDPOINTLARI
// ============================================================

async function getActiveApiToken() {
  const pool = getDbPool();
  if (pool) {
    try {
      const r = await pool.query("SELECT value FROM public.settings WHERE key = 'api_token' LIMIT 1");
      if (r.rows[0]?.value) return String(r.rows[0].value).trim();
    } catch (_) {}
  }
  const settings = readJsonData('settings.json', []);
  const item = settings.find(s => s.key === 'api_token');
  if (item?.value) return String(item.value).trim();
  return (process.env.API_TOKEN || '').trim();
}

async function verifyApiTokenRequest(req, reqUrl) {
  const authHeader = req.headers['authorization'] || '';
  const xToken = req.headers['x-api-token'] || req.headers['x-api-key'] || req.headers['apikey'] || '';
  const qToken = reqUrl?.searchParams?.get('api_token') || reqUrl?.searchParams?.get('token') || '';

  let givenToken = '';
  if (authHeader.startsWith('Bearer ')) {
    givenToken = authHeader.slice(7).trim();
  } else if (authHeader) {
    givenToken = authHeader.trim();
  } else if (xToken) {
    givenToken = String(xToken).trim();
  } else if (qToken) {
    givenToken = String(qToken).trim();
  }

  if (!givenToken) return false;
  const activeToken = await getActiveApiToken();
  if (!activeToken) return false;
  return givenToken === activeToken;
}

function generateSecureApiToken() {
  const rand = crypto.randomBytes(24).toString('hex');
  return `aloqa_live_${rand}`;
}

async function saveActiveApiToken(token) {
  const pool = getDbPool();
  if (pool) {
    try {
      await pool.query(
        "INSERT INTO public.settings (key, value, updated_at) VALUES ('api_token', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        [token]
      );
    } catch (_) {}
  }
  const list = readJsonData('settings.json', []);
  const idx = list.findIndex(s => s.key === 'api_token');
  if (idx >= 0) list[idx] = { key: 'api_token', value: token, updated_at: new Date().toISOString() };
  else list.push({ key: 'api_token', value: token, created_at: new Date().toISOString() });
  writeJsonData('settings.json', list);
}

async function handleGetApiToken(req, res) {
  try {
    let token = await getActiveApiToken();
    let createdAt = null;
    const pool = getDbPool();
    if (pool) {
      try {
        const r = await pool.query("SELECT value, updated_at, created_at FROM public.settings WHERE key = 'api_token' LIMIT 1");
        if (r.rows[0]) {
          token = r.rows[0].value;
          createdAt = r.rows[0].updated_at || r.rows[0].created_at;
        }
      } catch (_) {}
    }
    if (!token) {
      token = generateSecureApiToken();
      createdAt = new Date().toISOString();
      await saveActiveApiToken(token);
    }
    return sendJson(res, 200, { ok: true, token, created_at: createdAt });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleGenerateApiToken(req, res) {
  try {
    const newToken = generateSecureApiToken();
    await saveActiveApiToken(newToken);
    return sendJson(res, 200, { ok: true, token: newToken, created_at: new Date().toISOString() });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleRevokeApiToken(req, res) {
  try {
    const pool = getDbPool();
    if (pool) {
      try {
        await pool.query("DELETE FROM public.settings WHERE key = 'api_token'");
      } catch (_) {}
    }
    const list = readJsonData('settings.json', []).filter(s => s.key !== 'api_token');
    writeJsonData('settings.json', list);
    return sendJson(res, 200, { ok: true, message: 'API Token bekor qilindi' });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleExternalApi(req, res, pathname, reqUrl) {
  const sub = pathname.replace('/api/external/', '').split('?')[0].trim();

  if (sub === 'ping' || sub === 'me' || sub === 'check') {
    return sendJson(res, 200, {
      ok: true,
      message: "AloqaPro API integratsiyasi faol va token to'g'ri tasdiqlandi",
      server_time: new Date().toISOString(),
      version: '2.0.0',
      domain: process.env.APP_DOMAIN || 'workmeter.uz'
    });
  }

  if (sub === 'employees') {
    return handleExternalGetEmployees(req, res, reqUrl);
  }

  if (sub === 'attendance') {
    return handleExternalGetAttendance(req, res, reqUrl);
  }

  if (sub === 'calls') {
    return handleExternalGetCalls(req, res, reqUrl);
  }

  if (sub === 'stats') {
    return handleExternalGetStats(req, res, reqUrl);
  }

  return sendJson(res, 404, { ok: false, error: `External API marshruti topilmadi: ${sub}` });
}

async function handleExternalGetEmployees(req, res, reqUrl) {
  try {
    const branch = String(reqUrl.searchParams.get('branch') || 'all').toLowerCase();
    const activeParam = reqUrl.searchParams.get('active');

    let employees = [];
    const pool = getDbPool();
    if (pool) {
      try {
        let q = `
          SELECT id, name, login, kpi_type, operator_number, pbx_extension, pbx_branch, active, face_registered, created_at, updated_at
          FROM public.employees
          WHERE 1=1
        `;
        const params = [];
        if (activeParam !== 'all') {
          const isActive = (activeParam !== 'false');
          params.push(isActive);
          q += ` AND active = $${params.length}`;
        }
        if (branch && branch !== 'all') {
          params.push(branch);
          q += ` AND LOWER(COALESCE(pbx_branch, 'tashkent')) = $${params.length}`;
        }
        q += ' ORDER BY name ASC';
        const r = await pool.query(q, params);
        employees = r.rows || [];
      } catch (dbErr) {
        console.warn('[handleExternalGetEmployees DB]:', dbErr.message);
      }
    }

    if (!employees.length) {
      let list = readJsonData('employees.json', []);
      if (activeParam !== 'all') {
        const isActive = (activeParam !== 'false');
        list = list.filter(e => (e.active !== false) === isActive);
      }
      if (branch && branch !== 'all') {
        list = list.filter(e => String(e.pbx_branch || 'tashkent').toLowerCase() === branch);
      }
      employees = list.map(e => {
        const copy = { ...e };
        delete copy.password;
        return copy;
      });
    }

    return sendJson(res, 200, {
      ok: true,
      count: employees.length,
      data: employees
    });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleExternalGetAttendance(req, res, reqUrl) {
  try {
    const today = todayISO();
    const dateParam = reqUrl.searchParams.get('date');
    const from = dateParam || reqUrl.searchParams.get('from') || today;
    const to = dateParam || reqUrl.searchParams.get('to') || today;
    const employeeId = reqUrl.searchParams.get('employee_id');

    let attendance = [];
    const pool = getDbPool();
    if (pool) {
      try {
        let q = `
          SELECT
            a.id, a.employee_id, COALESCE(e.name, '—') AS employee_name,
            e.operator_number, e.pbx_branch,
            a.work_date::text AS work_date, a.start_time, a.end_time,
            a.lunch_start, a.lunch_end,
            LEAST(COALESCE(a.work_seconds, 0)::int, 57600) AS work_seconds,
            a.afk_seconds, a.status, a.late_minutes, a.auto_ended,
            a.created_at, a.updated_at
          FROM public.attendance a
          LEFT JOIN public.employees e ON a.employee_id = e.id
          WHERE a.work_date >= $1 AND a.work_date <= $2
        `;
        const params = [from, to];
        if (employeeId) {
          params.push(employeeId);
          q += ` AND a.employee_id = $${params.length}`;
        }
        q += ' ORDER BY a.work_date DESC, a.start_time ASC';
        const r = await pool.query(q, params);
        attendance = r.rows || [];
      } catch (dbErr) {
        console.warn('[handleExternalGetAttendance DB]:', dbErr.message);
      }
    }

    if (!attendance.length) {
      const emps = readJsonData('employees.json', []);
      const empMap = new Map(emps.map(e => [e.id, e]));
      let list = readJsonData('attendance.json', []);
      list = list.filter(a => {
        const d = String(a.work_date || '').substring(0, 10);
        return d >= from && d <= to && (!employeeId || a.employee_id === employeeId);
      });
      attendance = list.map(a => {
        const emp = empMap.get(a.employee_id);
        return {
          ...a,
          employee_name: emp?.name || '—',
          operator_number: emp?.operator_number || null,
          pbx_branch: emp?.pbx_branch || 'tashkent'
        };
      });
    }

    return sendJson(res, 200, {
      ok: true,
      from,
      to,
      count: attendance.length,
      data: attendance
    });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleExternalGetCalls(req, res, reqUrl) {
  try {
    const branch = String(reqUrl.searchParams.get('branch') || 'all').toLowerCase();
    const today = todayISO();
    const from = reqUrl.searchParams.get('from') || reqUrl.searchParams.get('date') || today;
    const to = reqUrl.searchParams.get('to') || reqUrl.searchParams.get('date') || today;
    const operator = reqUrl.searchParams.get('operator') || 'all';
    const status = reqUrl.searchParams.get('status') || 'all';
    const limit = Math.min(500, Math.max(1, Number(reqUrl.searchParams.get('limit') || 100)));

    let calls = [];
    const pool = getDbPool();

    if (branch === 'samarkand') {
      if (pool) {
        let q = `
          SELECT id, started_at, caller, callee, gateway, operator_number, duration, talk_time, status, call_date, recording_url
          FROM public.samarkand_calls
          WHERE call_date >= $1 AND call_date <= $2
        `;
        const params = [from, to];
        if (operator !== 'all') {
          params.push(operator);
          q += ` AND operator_number = $${params.length}`;
        }
        if (status !== 'all') {
          params.push(status);
          q += ` AND status = $${params.length}`;
        }
        q += ' ORDER BY started_at DESC LIMIT ' + limit;
        const r = await pool.query(q, params).catch(() => ({ rows: [] }));
        calls = r.rows || [];
      } else {
        calls = readLocalSamarkandCalls().slice(0, limit);
      }
    } else {
      if (pool) {
        let q = `
          SELECT id, started_at, caller, callee, gateway, operator_number, duration, talk_time, status, call_date, recording_url
          FROM public.calls
          WHERE call_date >= $1 AND call_date <= $2
        `;
        const params = [from, to];
        if (operator !== 'all') {
          params.push(operator);
          q += ` AND operator_number = $${params.length}`;
        }
        if (status !== 'all') {
          params.push(status);
          q += ` AND status = $${params.length}`;
        }
        q += ' ORDER BY started_at DESC LIMIT ' + limit;
        const r = await pool.query(q, params).catch(() => ({ rows: [] }));
        calls = r.rows || [];
      } else {
        calls = readJsonData('calls.json', []).slice(0, limit);
      }
    }

    return sendJson(res, 200, {
      ok: true,
      branch,
      from,
      to,
      count: calls.length,
      data: calls
    });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleExternalGetStats(req, res, reqUrl) {
  try {
    const branch = String(reqUrl.searchParams.get('branch') || 'tashkent').toLowerCase();
    const today = todayISO();
    const from = reqUrl.searchParams.get('from') || reqUrl.searchParams.get('date') || today;
    const to = reqUrl.searchParams.get('to') || reqUrl.searchParams.get('date') || today;

    if (branch === 'samarkand') {
      const stats = await getSamarkandCallsStats(from, to);
      return sendJson(res, 200, { ok: true, branch: 'samarkand', stats });
    } else {
      const stats = await getCallsStats(from, to);
      return sendJson(res, 200, { ok: true, branch: 'tashkent', stats });
    }
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleRestV1Api(req, res, table, reqUrl) {
  const allowedTables = [
    'admins', 'employees', 'attendance', 'kpi_bonuses', 'settings',
    'notifications', 'feedback', 'lunch_plans', 'employee_leaves', 'face_profiles', 'calls', 'samarkand_calls'
  ];
  if (!allowedTables.includes(table)) {
    return sendJson(res, 404, { error: `Noma'lum jadval: ${table}` });
  }

  const pool = getDbPool();
  if (!pool) {
    return sendJson(res, 200, []);
  }

  try {
    const selectParam = reqUrl.searchParams.get('select') || '*';
    const orderParam = reqUrl.searchParams.get('order');
    const limitParam = reqUrl.searchParams.get('limit');
    const offsetParam = reqUrl.searchParams.get('offset');

    const whereClauses = [];
    const params = [];

    for (const [key, val] of reqUrl.searchParams.entries()) {
      if (['select', 'order', 'limit', 'offset', 'on_conflict', 'token', 'api_token', 'apikey'].includes(key)) continue;
      if (val.startsWith('eq.')) {
        params.push(val.slice(3));
        whereClauses.push(`t."${key}" = $${params.length}`);
      } else if (val.startsWith('neq.')) {
        params.push(val.slice(4));
        whereClauses.push(`t."${key}" != $${params.length}`);
      } else if (val.startsWith('gte.')) {
        params.push(val.slice(4));
        whereClauses.push(`t."${key}" >= $${params.length}`);
      } else if (val.startsWith('lte.')) {
        params.push(val.slice(4));
        whereClauses.push(`t."${key}" <= $${params.length}`);
      } else if (val.startsWith('gt.')) {
        params.push(val.slice(3));
        whereClauses.push(`t."${key}" > $${params.length}`);
      } else if (val.startsWith('lt.')) {
        params.push(val.slice(3));
        whereClauses.push(`t."${key}" < $${params.length}`);
      } else if (val.startsWith('like.')) {
        params.push(val.slice(5));
        whereClauses.push(`t."${key}" LIKE $${params.length}`);
      } else if (val.startsWith('ilike.')) {
        params.push(val.slice(6));
        whereClauses.push(`t."${key}" ILIKE $${params.length}`);
      } else if (val === 'is.null') {
        whereClauses.push(`t."${key}" IS NULL`);
      } else if (val === 'not.is.null') {
        whereClauses.push(`t."${key}" IS NOT NULL`);
      }
    }

    let selectClause = 't.*';
    if (selectParam !== '*') {
      const cols = selectParam.split(',').map(c => c.trim()).filter(Boolean);
      selectClause = cols.map(c => c.includes('(') ? c : `t."${c}"`).join(', ');
    }

    let query = `SELECT ${selectClause} FROM public."${table}" t`;
    if (whereClauses.length > 0) {
      query += ` WHERE ${whereClauses.join(' AND ')}`;
    }
    if (orderParam) {
      const [oCol, oDir] = orderParam.split('.');
      const dir = (oDir && oDir.toLowerCase() === 'desc') ? 'DESC' : 'ASC';
      query += ` ORDER BY t."${oCol}" ${dir}`;
    }
    if (limitParam && !isNaN(Number(limitParam))) {
      params.push(Number(limitParam));
      query += ` LIMIT $${params.length}`;
    }
    if (offsetParam && !isNaN(Number(offsetParam))) {
      params.push(Number(offsetParam));
      query += ` OFFSET $${params.length}`;
    }

    const dbRes = await pool.query(query, params);
    const rows = (dbRes.rows || []).map(r => {
      if (r.password) delete r.password;
      if (r.work_date instanceof Date) {
        r.work_date = r.work_date.toISOString().split('T')[0];
      }
      return r;
    });

    return sendJson(res, 200, rows);
  } catch (err) {
    console.warn(`[handleRestV1Api GET ${table} DB xatosi]:`, err.message);
    return sendJson(res, 500, { error: err.message });
  }
}

// ============================================================
//  TELEGRAM GURUHGA KUNLIK HISOBOT (17:01)
// ============================================================
const telegramReportSentToday = {};
let telegramReportInFlight = false;

async function getTelegramReportSettings() {
  const defaults = {
    enabled: process.env.TELEGRAM_REPORT_ENABLED !== 'false',
    bot_token: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
    chat_id: (process.env.TELEGRAM_CHAT_ID || '').trim(),
    send_time: (process.env.TELEGRAM_REPORT_TIME || '17:01').trim(),
    last_sent_date: null,
    last_sent_at: null,
    last_error: null
  };

  const pool = getDbPool();
  if (pool) {
    try {
      const r = await pool.query("SELECT value FROM public.settings WHERE key = 'telegram_report' LIMIT 1");
      if (r.rows[0]?.value) {
        const parsed = typeof r.rows[0].value === 'string' ? JSON.parse(r.rows[0].value) : r.rows[0].value;
        return { ...defaults, ...parsed };
      }
    } catch (_) {}
  }

  const settings = readJsonData('settings.json', []);
  const item = settings.find(s => s.key === 'telegram_report');
  if (item?.value) {
    try {
      const parsed = typeof item.value === 'string' ? JSON.parse(item.value) : item.value;
      return { ...defaults, ...parsed };
    } catch (_) {}
  }
  return defaults;
}

async function saveTelegramReportSettings(data) {
  const strVal = JSON.stringify(data);
  const pool = getDbPool();
  if (pool) {
    try {
      await pool.query(
        "INSERT INTO public.settings (key, value, updated_at) VALUES ('telegram_report', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        [strVal]
      );
    } catch (_) {}
  }
  const list = readJsonData('settings.json', []);
  const idx = list.findIndex(s => s.key === 'telegram_report');
  if (idx >= 0) list[idx] = { key: 'telegram_report', value: data, updated_at: new Date().toISOString() };
  else list.push({ key: 'telegram_report', value: data, created_at: new Date().toISOString() });
  writeJsonData('settings.json', list);
}

async function generateBranchReportPng(branch, dateIso) {
  if (branch === 'samarkand') {
    samarkandPbxStatsCacheMap.clear();
    const stats = await getSamarkandCallsStats(dateIso, dateIso, 'all', 'all');
    const png = renderPbxReportPng({
      branch: 'samarkand',
      title: "Samarqand OnlinePBX — Operatorlar hisoboti",
      dateIso,
      statsData: stats
    });
    return { png, stats };
  }
  pbxStatsCacheMap.clear();
  const stats = await getCallsStats(dateIso, dateIso, 'all', 'all');
  const png = renderPbxReportPng({
    branch: 'tashkent',
    title: "Toshkent OnlinePBX — Operatorlar hisoboti",
    dateIso,
    statsData: stats
  });
  return { png, stats };
}

async function sendDailyTelegramReportForDate(dateIso, overrideConfig = null) {
  const cfg = overrideConfig || await getTelegramReportSettings();
  if (!cfg.bot_token || !cfg.chat_id) {
    throw new Error("Telegram Bot Token yoki Guruh Chat ID kiritilmagan");
  }

  // Avval OnlinePBX dan bugungi eng yangi ma'lumotlarni sinxronlab olamiz
  await Promise.allSettled([
    syncOnlinePbxCalls({ days: 1 }).catch(() => {}),
    typeof syncSamarkandOnlinePbxCalls === 'function'
      ? syncSamarkandOnlinePbxCalls({ days: 1 }).catch(() => {})
      : Promise.resolve()
  ]);

  const tashkent = await generateBranchReportPng('tashkent', dateIso);
  const samarkand = await generateBranchReportPng('samarkand', dateIso);

  await sendTelegramPhoto(
    cfg.bot_token,
    cfg.chat_id,
    tashkent.png,
    `tashkent_pbx_${dateIso}.png`,
    buildTelegramCaption("Toshkent OnlinePBX — Kunlik hisobot", dateIso, tashkent.stats)
  );

  await sendTelegramPhoto(
    cfg.bot_token,
    cfg.chat_id,
    samarkand.png,
    `samarkand_pbx_${dateIso}.png`,
    buildTelegramCaption("Samarqand OnlinePBX — Kunlik hisobot", dateIso, samarkand.stats)
  );

  return { ok: true, date: dateIso };
}

async function checkAndSendDailyTelegramReport(dStr, h, m) {
  if (telegramReportInFlight || telegramReportSentToday[dStr]) return;
  const cfg = await getTelegramReportSettings();
  if (!cfg.enabled || !cfg.bot_token || !cfg.chat_id) return;
  if (cfg.last_sent_date === dStr) {
    telegramReportSentToday[dStr] = true;
    return;
  }

  const timeParts = String(cfg.send_time || '17:01').split(':').map(Number);
  const targetH = Number.isFinite(timeParts[0]) ? timeParts[0] : 17;
  const targetM = Number.isFinite(timeParts[1]) ? timeParts[1] : 1;

  const nowTotalMin = h * 60 + m;
  const targetTotalMin = targetH * 60 + targetM;
  // Belgilangan vaqtdan boshlab 15 daqiqalik oraliq ichida yuboriladi
  if (nowTotalMin < targetTotalMin || nowTotalMin > targetTotalMin + 15) return;

  telegramReportInFlight = true;
  telegramReportSentToday[dStr] = true;
  try {
    console.log(`[TelegramReport]: ${dStr} uchun kunlik hisobot (${cfg.send_time}) Telegram guruhga yuborilmoqda...`);
    await sendDailyTelegramReportForDate(dStr, cfg);
    cfg.last_sent_date = dStr;
    cfg.last_sent_at = new Date().toISOString();
    cfg.last_error = null;
    await saveTelegramReportSettings(cfg);
    console.log(`[TelegramReport]: ${dStr} hisoboti Telegram guruhga muvaffaqiyatli yuborildi.`);
  } catch (err) {
    console.error('[TelegramReport] yuborish xatosi:', err.message);
    cfg.last_error = err.message;
    await saveTelegramReportSettings(cfg).catch(() => {});
  } finally {
    telegramReportInFlight = false;
  }
}

async function handleGetTelegramReportSettings(req, res) {
  try {
    const cfg = await getTelegramReportSettings();
    return sendJson(res, 200, { ok: true, data: cfg });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleSaveTelegramReportSettings(req, res) {
  try {
    const body = await readJson(req);
    const current = await getTelegramReportSettings();
    const updated = {
      ...current,
      enabled: body.enabled !== false,
      bot_token: String(body.bot_token != null ? body.bot_token : current.bot_token || '').trim(),
      chat_id: String(body.chat_id != null ? body.chat_id : current.chat_id || '').trim(),
      send_time: /^\d{2}:\d{2}$/.test(String(body.send_time || '').trim())
        ? String(body.send_time).trim()
        : (current.send_time || '17:01')
    };
    await saveTelegramReportSettings(updated);
    return sendJson(res, 200, { ok: true, data: updated });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handleTestTelegramReport(req, res) {
  try {
    const body = await readJson(req);
    const current = await getTelegramReportSettings();
    const cfg = {
      ...current,
      bot_token: String(body.bot_token || current.bot_token || '').trim(),
      chat_id: String(body.chat_id || current.chat_id || '').trim()
    };
    const dateIso = body.date || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
    await sendDailyTelegramReportForDate(dateIso, cfg);
    cfg.last_sent_at = new Date().toISOString();
    cfg.last_error = null;
    await saveTelegramReportSettings(cfg);
    return sendJson(res, 200, { ok: true, message: "Bugungi hisobot skrinshotlari Telegram guruhga yuborildi!", date: dateIso });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

async function handlePreviewTelegramReport(req, res, reqUrl) {
  try {
    const branch = String(reqUrl.searchParams.get('branch') || 'tashkent').toLowerCase();
    const dateIso = reqUrl.searchParams.get('date') || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
    const { png } = await generateBranchReportPng(branch, dateIso);
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': png.length,
      'Cache-Control': 'no-store'
    });
    res.end(png);
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

let tgBotUpdateOffset = 0;
let tgBotPollingActive = false;
const tgBotStartUnix = Math.floor(Date.now() / 1000) - 5;

async function pollTelegramBotUpdates() {
  if (!tgBotPollingActive) return;
  try {
    const cfg = await getTelegramReportSettings();
    if (cfg.bot_token) {
      const url = `https://api.telegram.org/bot${cfg.bot_token}/getUpdates?offset=${tgBotUpdateOffset}&timeout=10&allowed_updates=${encodeURIComponent(JSON.stringify(['message']))}`;
      const resp = await fetch(url);
      const data = await resp.json().catch(() => null);
      if (data && data.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          if (upd.update_id >= tgBotUpdateOffset) {
            tgBotUpdateOffset = upd.update_id + 1;
          }
          const msg = upd.message;
          if (!msg || !msg.text || !msg.chat) continue;
          if (msg.date && msg.date < tgBotStartUnix) continue;

          const txt = String(msg.text).trim().toLowerCase();
          const cmd = txt.split(/\s+/)[0].split('@')[0];
          if (cmd === '/diyor') {
            const chatId = String(msg.chat.id);
            if (cfg.chat_id && chatId !== String(cfg.chat_id)) continue;
            const dateIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
            console.log(`[TelegramBot]: /diyor buyrug'i keldi (chat: ${chatId}). ${dateIso} skrinshotlari yuborilmoqda...`);
            sendDailyTelegramReportForDate(dateIso, { ...cfg, chat_id: chatId }).catch((e) => {
              console.warn('[TelegramBot /diyor xatosi]:', e.message);
            });
          }
        }
      }
    }
  } catch (_) {
    // Tarmoq vaqtincha uzilsa keyingi siklda davom etadi
  }
  if (tgBotPollingActive) {
    setTimeout(pollTelegramBotUpdates, 2000);
  }
}

function initTelegramBotListener() {
  if (tgBotPollingActive) return;
  tgBotPollingActive = true;
  setTimeout(pollTelegramBotUpdates, 3000);
}

module.exports = {
  server,
  runRetentionCleanup,
  initAutoEndScheduler,
  runServerScheduledChecks,
  getCallsStats,
  getCallsList,
  handleGetAttendance,
  syncOnlinePbxCalls,
  runInitialPbxBackfillIfNeeded,
  getSyncState,
  getDbPool
};
