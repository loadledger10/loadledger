const crypto = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { pipeline } = require('node:stream/promises');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const multer = require('multer');
const yazl = require('yazl');

const app = express();
const port = process.env.PORT || 3000;
const onVercel = Boolean(process.env.VERCEL);
const dataDirectory = onVercel ? '/tmp/loadledger-data' : path.join(__dirname, 'data');
const uploadDirectory = onVercel ? '/tmp/loadledger-uploads' : path.join(__dirname, 'public', 'uploads');
const loadsFile = path.join(dataDirectory, 'loads.json');
const databaseFile = path.join(dataDirectory, 'loads.sqlite');
const allowedStatuses = new Set(['Pending', 'Paid', 'Disputed']);
const buyerRates = Object.freeze({ company: 175, private: 155 });
const allowedBuyerTypes = new Set(Object.keys(buyerRates));
const sessionCookie = 'load_ledger_session';
const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const minimumPasswordLength = 12;
const scrypt = promisify(crypto.scrypt);
const loginAttempts = new Map();
const registrationAttempts = new Map();
const staffMessageAttempts = new Map();
const dummyPasswordHash = `${'00'.repeat(16)}:${'00'.repeat(64)}`;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (request, file, callback) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      const error = new Error('Upload a JPG, PNG, or WebP receipt image.');
      error.status = 400;
      callback(error);
      return;
    }
    callback(null, true);
  },
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === '1' || Boolean(process.env.VERCEL));
app.use((request, response, next) => {
  response.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  });
  if (request.secure) {
    response.set('Strict-Transport-Security', 'max-age=63072000');
  }
  next();
});
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use('/vendor/fontawesome', express.static(path.join(__dirname, 'node_modules', '@fortawesome', 'fontawesome-free')));
app.use('/uploads', requireReceiptAccess, express.static(uploadDirectory));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

let database;

const loadSelect = `
    SELECT
      id,
      lorry_number AS lorryNumber,
      tons,
      amount,
      buyer_type AS buyerType,
      status,
      signature,
      receipt,
      created_at AS createdAt
    FROM loads
  `;

function mapLoads(loads) {
  return loads.map((load) => ({
    ...load,
    buyerRate: buyerRates[load.buyerType],
  }));
}

function getLoads() {
  return mapLoads(database.prepare(`${loadSelect} ORDER BY created_at DESC`).all());
}

function getNairobiDayRange() {
  const parts = new Map(new Intl.DateTimeFormat('en', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const midnightUtc = Date.UTC(
    Number(parts.get('year')),
    Number(parts.get('month')) - 1,
    Number(parts.get('day')),
  ) - 3 * 60 * 60 * 1000;
  return [new Date(midnightUtc).toISOString(), new Date(midnightUtc + 24 * 60 * 60 * 1000).toISOString()];
}

function getLoadsForToday() {
  const [start, end] = getNairobiDayRange();
  return mapLoads(database.prepare(`
    ${loadSelect}
    WHERE created_at >= ? AND created_at < ?
    ORDER BY created_at DESC
  `).all(start, end));
}

function getStats() {
  const stats = database.prepare(`
    SELECT
      COUNT(*) AS totalLoads,
      COALESCE(SUM(tons), 0) AS totalTons,
      COALESCE(SUM(amount), 0) AS totalAmount
    FROM loads
  `).get();
  return {
    totalLoads: Number(stats.totalLoads),
    totalTons: Number(stats.totalTons),
    totalAmount: Number(stats.totalAmount),
  };
}

function initializeDatabase() {
  database = new DatabaseSync(databaseFile);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS loads (
      id TEXT PRIMARY KEY,
      lorry_number TEXT NOT NULL,
      tons REAL NOT NULL CHECK (tons > 0),
      amount REAL NOT NULL CHECK (amount >= 0),
      buyer_type TEXT NOT NULL DEFAULT 'private' CHECK (buyer_type IN ('company', 'private')),
      status TEXT NOT NULL CHECK (status IN ('Pending', 'Paid', 'Disputed')),
      signature TEXT,
      receipt TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS loads_created_at_idx ON loads(created_at);

    CREATE TABLE IF NOT EXISTS app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS staff_messages (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 2000),
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx ON auth_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS staff_messages_created_at_idx ON staff_messages(created_at);
  `);
  const loadColumns = database.prepare('PRAGMA table_info(loads)').all();
  if (!loadColumns.some((column) => column.name === 'buyer_type')) {
    database.exec(`
      ALTER TABLE loads
      ADD COLUMN buyer_type TEXT NOT NULL DEFAULT 'private'
      CHECK (buyer_type IN ('company', 'private'))
    `);
  }
}

async function migrateLegacyLoads() {
  const migration = database.prepare('SELECT value FROM app_metadata WHERE key = ?').get('legacy_json_imported');
  if (migration) return;

  let legacyLoads = [];
  try {
    legacyLoads = JSON.parse(await fs.readFile(loadsFile, 'utf8'));
    if (!Array.isArray(legacyLoads)) {
      throw new Error('Legacy load data must be a JSON array.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const insertLoad = database.prepare(`
    INSERT OR IGNORE INTO loads (id, lorry_number, tons, amount, buyer_type, status, signature, receipt, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  database.exec('BEGIN IMMEDIATE');
  try {
    legacyLoads.forEach((load, index) => {
      const validLoad = load
        && typeof load.id === 'string'
        && typeof load.lorryNumber === 'string'
        && Number.isFinite(load.tons)
        && load.tons > 0
        && Number.isFinite(load.amount)
        && load.amount >= 0
        && (load.buyerType === undefined || allowedBuyerTypes.has(load.buyerType))
        && allowedStatuses.has(load.status)
        && typeof load.createdAt === 'string'
        && (load.signature === null || typeof load.signature === 'string')
        && (load.receipt === null || typeof load.receipt === 'string');
      if (!validLoad) {
        throw new Error(`Legacy load record ${index + 1} is invalid.`);
      }
      insertLoad.run(
        load.id,
        load.lorryNumber,
        load.tons,
        load.amount,
        allowedBuyerTypes.has(load.buyerType) ? load.buyerType : 'private',
        load.status,
        load.signature,
        load.receipt,
        load.createdAt,
      );
    });
    database.prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?)').run(
      'legacy_json_imported',
      new Date().toISOString(),
    );
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function getErrorMessage(error) {
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return 'Receipt image must be 5 MB or smaller.';
  }
  return error.message || 'Something went wrong. Please try again.';
}

function getFormValues(body = {}) {
  return {
    lorryNumber: String(body.lorryNumber || ''),
    buyerType: String(body.buyerType || ''),
    tons: String(body.tons || ''),
    status: String(body.status || 'Pending'),
    signature: String(body.signature || ''),
  };
}

function detectImageType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function setupSecretRequired() {
  return Boolean(process.env.SETUP_SECRET);
}

function setupSecretMatches(candidate) {
  const expected = crypto.createHash('sha256').update(String(process.env.SETUP_SECRET || '')).digest();
  const actual = crypto.createHash('sha256').update(String(candidate || '')).digest();
  return crypto.timingSafeEqual(expected, actual);
}

function userCount() {
  return Number(database.prepare('SELECT COUNT(*) AS count FROM auth_users').get().count);
}

function normalizeUsername(value) {
  return String(value || '').trim();
}

function isValidUsername(username) {
  return /^[a-zA-Z0-9._-]{3,30}$/.test(username);
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derivedKey = await scrypt(password, salt, 64);
  return `${salt.toString('hex')}:${derivedKey.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
  const [saltHex, keyHex] = storedHash.split(':');
  if (!/^[a-f0-9]{32}$/i.test(saltHex) || !/^[a-f0-9]{128}$/i.test(keyHex)) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expectedKey = Buffer.from(keyHex, 'hex');
  const actualKey = await scrypt(password, salt, expectedKey.length);
  return crypto.timingSafeEqual(actualKey, expectedKey);
}

function sessionToken(request) {
  const cookies = String(request.headers.cookie || '').split(';');
  const cookie = cookies.map((part) => part.trim()).find((part) => part.startsWith(`${sessionCookie}=`));
  return cookie ? cookie.slice(sessionCookie.length + 1) : '';
}

function clearSessionCookie(response, request) {
  const secure = request.secure ? '; Secure' : '';
  response.setHeader('Set-Cookie', `${sessionCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

function setSessionCookie(response, request, token) {
  const secure = request.secure ? '; Secure' : '';
  const maxAge = Math.floor(sessionLifetimeMs / 1000);
  response.setHeader('Set-Cookie', `${sessionCookie}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

function createSession(response, request, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + sessionLifetimeMs).toISOString();
  database.prepare(`
    INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(
    crypto.createHash('sha256').update(token).digest('hex'),
    userId,
    expiresAt,
    now.toISOString(),
  );
  setSessionCookie(response, request, token);
}

function findSessionUser(request) {
  const token = sessionToken(request);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const user = database.prepare(`
    SELECT users.id, users.username, users.role
    FROM auth_sessions AS sessions
    JOIN auth_users AS users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(tokenHash, new Date().toISOString());
  return user || null;
}

function requireReceiptAccess(request, response, next) {
  const user = findSessionUser(request);
  if (!user) {
    clearSessionCookie(response, request);
    response.redirect(userCount() > 0 ? '/login' : '/setup');
    return;
  }
  if (user.role === 'admin') {
    next();
    return;
  }

  const filename = path.basename(request.path);
  const receiptPath = `/uploads/${filename}`;
  const [start, end] = getNairobiDayRange();
  const todayReceipt = database.prepare(`
    SELECT 1 FROM loads
    WHERE receipt = ? AND created_at >= ? AND created_at < ?
  `).get(receiptPath, start, end);
  if (!todayReceipt) {
    response.sendStatus(404);
    return;
  }
  next();
}

function requireAuth(request, response, next) {
  const user = findSessionUser(request);
  if (!user) {
    clearSessionCookie(response, request);
    response.redirect(userCount() > 0 ? '/login' : '/setup');
    return;
  }
  request.user = user;
  next();
}

function requireAdmin(request, response, next) {
  const user = findSessionUser(request);
  if (!user) {
    clearSessionCookie(response, request);
    response.redirect(userCount() > 0 ? '/login' : '/setup');
    return;
  }
  if (user.role !== 'admin') {
    response.status(404).send('Not found');
    return;
  }
  request.user = user;
  next();
}

function isRateLimited(attempts, ip) {
  const attempt = attempts.get(ip);
  if (!attempt) return false;
  if (attempt.resetAt <= Date.now()) {
    attempts.delete(ip);
    return false;
  }
  return attempt.count >= 8;
}

function recordRateLimitedAttempt(attempts, ip) {
  const now = Date.now();
  let attempt = attempts.get(ip);
  if (!attempt || attempt.resetAt <= now) {
    attempt = { count: 0, resetAt: now + 15 * 60 * 1000 };
    attempts.set(ip, attempt);
  }
  attempt.count += 1;
  if (attempts.size > 10000) {
    for (const [address, entry] of attempts) {
      if (entry.resetAt <= now) attempts.delete(address);
    }
  }
}

function getUsers() {
  return database.prepare(`
    SELECT id, username, role, created_at AS createdAt
    FROM auth_users
    ORDER BY username COLLATE NOCASE
  `).all();
}

function renderUsersPage(response, options = {}) {
  response.render('users', {
    user: options.user,
    users: getUsers(),
    error: options.error || '',
    successMessage: options.successMessage || '',
    formUsername: options.formUsername || '',
  });
}

function getStaffMessages() {
  return database.prepare(`
    SELECT username, message, created_at AS createdAt
    FROM staff_messages
    ORDER BY created_at DESC
  `).all();
}

async function sendBackup(response) {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'load-ledger-backup-'));
  try {
    const snapshotPath = path.join(temporaryDirectory, 'loads.sqlite');
    const archivePath = path.join(temporaryDirectory, 'load-ledger-backup.zip');
    const escapedSnapshotPath = snapshotPath.replace(/'/g, "''");
    database.exec(`VACUUM INTO '${escapedSnapshotPath}'`);

    const snapshot = new DatabaseSync(snapshotPath);
    let receiptReferences;
    try {
      snapshot.prepare('DELETE FROM auth_sessions').run();
      receiptReferences = snapshot.prepare('SELECT DISTINCT receipt FROM loads WHERE receipt IS NOT NULL').all();
    } finally {
      snapshot.close();
    }

    const archive = new yazl.ZipFile();
    archive.addFile(snapshotPath, 'data/loads.sqlite');
    for (const { receipt } of receiptReferences) {
      const prefix = '/uploads/';
      const filename = receipt.startsWith(prefix) ? receipt.slice(prefix.length) : '';
      if (!filename || path.basename(filename) !== filename) {
        throw new Error('A saved receipt has an invalid path; backup was not created.');
      }
      const receiptPath = path.join(uploadDirectory, filename);
      await fs.access(receiptPath);
      archive.addFile(receiptPath, `receipts/${filename}`);
    }
    archive.addBuffer(
      Buffer.from('Restore data/loads.sqlite to the app data folder. Copy files from receipts/ to public/uploads/. Sign-in sessions are not included.'),
      'RESTORE.txt',
    );

    const archiveWritten = pipeline(archive.outputStream, createWriteStream(archivePath));
    archive.end();
    await archiveWritten;

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    response.setHeader('Content-Type', 'application/zip');
    response.setHeader('Content-Disposition', `attachment; filename="load-ledger-backup-${timestamp}.zip"`);
    await pipeline(createReadStream(archivePath), response);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function renderLoadPage(response, options = {}) {
  const isAdmin = options.user.role === 'admin';
  response.render(isAdmin ? 'index' : 'staff', {
    user: options.user,
    isAdmin,
    loads: isAdmin ? getLoads() : getLoadsForToday(),
    stats: isAdmin ? getStats() : { totalLoads: 0, totalTons: 0, totalAmount: 0 },
    staffMessages: isAdmin ? getStaffMessages() : [],
    buyerRates,
    formTitle: isAdmin ? 'Log a load' : 'New delivery',
    formSubtitle: isAdmin ? 'A few details and you’re done.' : 'Complete the details before you leave the site.',
    formStep: isAdmin ? '01 / 02' : 'LOAD ENTRY',
    formError: options.formError || '',
    formValues: options.formValues || {},
    successMessage: options.successMessage || '',
    reportError: options.reportError || '',
    reportSuccess: options.reportSuccess || '',
    reportValue: options.reportValue || '',
  });
}

function dashboardPath(user) {
  return user.role === 'admin' ? '/admin' : '/staff';
}

async function start() {
  await fs.mkdir(dataDirectory, { recursive: true });
  await fs.mkdir(uploadDirectory, { recursive: true });
  initializeDatabase();
  await migrateLegacyLoads();

  app.get('/setup', (request, response) => {
    if (userCount() > 0) {
      response.redirect('/login');
      return;
    }
    response.render('setup', { error: '', username: '', requireSecret: setupSecretRequired() });
  });

  app.post('/setup', async (request, response, next) => {
    const username = normalizeUsername(request.body.username);
    const password = String(request.body.password || '');
    if (setupSecretRequired() && !setupSecretMatches(request.body.setupSecret)) {
      response.status(403).render('setup', {
        error: 'The setup code is incorrect.',
        username,
        requireSecret: true,
      });
      return;
    }
    if (!isValidUsername(username) || password.length < minimumPasswordLength || password.length > 200) {
      response.status(400).render('setup', {
        error: 'Use a 3–30 character username (letters, numbers, dot, underscore or hyphen) and a password of at least 12 characters.',
        username,
      });
      return;
    }

    try {
      const passwordHash = await hashPassword(password);
      database.exec('BEGIN IMMEDIATE');
      if (userCount() > 0) {
        database.exec('ROLLBACK');
        response.redirect('/login');
        return;
      }
      const userId = crypto.randomUUID();
      database.prepare(`
        INSERT INTO auth_users (id, username, password_hash, role, created_at)
        VALUES (?, ?, ?, 'admin', ?)
      `).run(userId, username, passwordHash, new Date().toISOString());
      database.exec('COMMIT');
      createSession(response, request, userId);
      response.redirect('/admin');
    } catch (error) {
      if (database.isTransaction) database.exec('ROLLBACK');
      next(error);
    }
  });

  app.get('/register', (request, response) => {
    if (userCount() === 0) {
      response.redirect('/setup');
      return;
    }
    const user = findSessionUser(request);
    if (user) {
      response.redirect(dashboardPath(user));
      return;
    }
    response.render('register', { error: '', username: '' });
  });

  app.post('/register', async (request, response, next) => {
    if (userCount() === 0) {
      response.redirect('/setup');
      return;
    }
    const signedInUser = findSessionUser(request);
    if (signedInUser) {
      response.redirect(dashboardPath(signedInUser));
      return;
    }

    const username = normalizeUsername(request.body.username);
    const password = String(request.body.password || '');
    const passwordConfirmation = String(request.body.confirmPassword || '');
    const ip = request.ip;
    if (isRateLimited(registrationAttempts, ip)) {
      response.status(429).render('register', {
        error: 'Too many account registration attempts. Try again in 15 minutes.',
        username,
      });
      return;
    }
    recordRateLimitedAttempt(registrationAttempts, ip);

    const reject = (message) => {
      response.status(400).render('register', { error: message, username });
    };
    if (!isValidUsername(username)) {
      reject('Choose a 3–30 character username using only letters, numbers, dot, underscore or hyphen.');
      return;
    }
    if (password.length < minimumPasswordLength || password.length > 200) {
      reject('Password must be at least 12 characters.');
      return;
    }
    if (password !== passwordConfirmation) {
      reject('The passwords do not match.');
      return;
    }

    try {
      const passwordHash = await hashPassword(password);
      database.exec('BEGIN IMMEDIATE');
      const duplicate = database.prepare('SELECT 1 FROM auth_users WHERE username = ? COLLATE NOCASE').get(username);
      if (duplicate) {
        database.exec('ROLLBACK');
        reject('That username is already taken. Choose another one.');
        return;
      }
      const userId = crypto.randomUUID();
      database.prepare(`
        INSERT INTO auth_users (id, username, password_hash, role, created_at)
        VALUES (?, ?, ?, 'user', ?)
      `).run(userId, username, passwordHash, new Date().toISOString());
      database.exec('COMMIT');
      createSession(response, request, userId);
      response.redirect(303, '/staff');
    } catch (error) {
      if (database.isTransaction) database.exec('ROLLBACK');
      next(error);
    }
  });

  app.get('/login', (request, response) => {
    if (userCount() === 0) {
      response.redirect('/setup');
      return;
    }
    const user = findSessionUser(request);
    if (user) {
      response.redirect(dashboardPath(user));
      return;
    }
    response.render('login', {
      error: '',
      username: '',
      successMessage: request.query.created === '1' ? 'Account created. You can now sign in.' : '',
    });
  });

  app.post('/login', async (request, response, next) => {
    const username = normalizeUsername(request.body.username);
    const password = String(request.body.password || '');
    const ip = request.ip;
    if (isRateLimited(loginAttempts, ip)) {
      response.status(429).render('login', {
        error: 'Too many sign-in attempts. Try again in 15 minutes.',
        username,
        successMessage: '',
      });
      return;
    }

    try {
      const user = database.prepare(`
        SELECT id, password_hash, role FROM auth_users WHERE username = ? COLLATE NOCASE
      `).get(username);
      const validPassword = user
        ? await verifyPassword(password, user.password_hash)
        : await verifyPassword(password, dummyPasswordHash);
      if (!user || !validPassword) {
        recordRateLimitedAttempt(loginAttempts, ip);
        response.status(401).render('login', {
          error: 'Username or password is incorrect.',
          username,
          successMessage: '',
        });
        return;
      }

      loginAttempts.delete(ip);
      database.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(new Date().toISOString());
      createSession(response, request, user.id);
      response.redirect(dashboardPath(user));
    } catch (error) {
      next(error);
    }
  });

  app.post('/logout', requireAuth, (request, response) => {
    const token = sessionToken(request);
    if (token) {
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      database.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
    }
    clearSessionCookie(response, request);
    response.redirect('/login');
  });

  app.get('/users', requireAdmin, (request, response) => {
    renderUsersPage(response, {
      user: request.user,
      successMessage: request.query.created === '1'
        ? 'Account created.'
        : request.query.deleted === '1' ? 'Account deleted.' : '',
    });
  });

  app.post('/users', requireAdmin, async (request, response, next) => {
    const username = normalizeUsername(request.body.username);
    const password = String(request.body.password || '');
    const role = request.body.role;
    const reject = (message) => {
      response.status(400);
      renderUsersPage(response, { user: request.user, error: message, formUsername: username });
    };
    if (!isValidUsername(username)) {
      reject('Use a 3–30 character username containing only letters, numbers, dot, underscore or hyphen.');
      return;
    }
    if (password.length < minimumPasswordLength || password.length > 200) {
      reject('Password must be at least 12 characters.');
      return;
    }
    if (!['admin', 'staff'].includes(role)) {
      reject('Choose Admin or Staff for this account.');
      return;
    }

    try {
      const passwordHash = await hashPassword(password);
      const duplicate = database.prepare('SELECT 1 FROM auth_users WHERE username = ? COLLATE NOCASE').get(username);
      if (duplicate) {
        reject('That username is already in use.');
        return;
      }
      database.prepare(`
        INSERT INTO auth_users (id, username, password_hash, role, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(crypto.randomUUID(), username, passwordHash, role === 'staff' ? 'user' : 'admin', new Date().toISOString());
      response.redirect('/users?created=1');
    } catch (error) {
      next(error);
    }
  });

  app.post('/users/:id/delete', requireAdmin, (request, response) => {
    if (request.params.id === request.user.id) {
      response.status(400);
      renderUsersPage(response, { user: request.user, error: 'You cannot delete the account you are using.' });
      return;
    }
    const target = database.prepare('SELECT role FROM auth_users WHERE id = ?').get(request.params.id);
    if (!target) {
      response.status(404).send('Account not found.');
      return;
    }
    const administratorCount = Number(database.prepare(
      "SELECT COUNT(*) AS count FROM auth_users WHERE role = 'admin'",
    ).get().count);
    if (target.role === 'admin' && administratorCount <= 1) {
      response.status(400);
      renderUsersPage(response, { user: request.user, error: 'The last administrator account cannot be deleted.' });
      return;
    }
    database.prepare('DELETE FROM auth_users WHERE id = ?').run(request.params.id);
    response.redirect('/users?deleted=1');
  });

  app.get('/backup', requireAdmin, async (request, response, next) => {
    try {
      await sendBackup(response);
    } catch (error) {
      console.error('Could not create backup:', error);
      next(error);
    }
  });

  app.get('/', requireAuth, (request, response) => {
    response.redirect(dashboardPath(request.user));
  });

  app.get('/admin', requireAdmin, (request, response) => {
    renderLoadPage(response, {
      user: request.user,
      successMessage: request.query.saved === '1' ? 'Load saved successfully.' : '',
    });
  });

  app.get('/staff', requireAuth, (request, response) => {
    if (request.user.role === 'admin') {
      response.redirect('/admin');
      return;
    }
    renderLoadPage(response, {
      user: request.user,
      reportSuccess: request.query.messageSent === '1' ? 'Your message was sent to the admin.' : '',
    });
  });

  app.post('/staff/messages', requireAuth, (request, response, next) => {
    if (request.user.role === 'admin') {
      response.redirect('/admin');
      return;
    }

    const reportValue = typeof request.body.message === 'string' ? request.body.message : '';
    const message = reportValue.trim();
    const reject = (error, status = 400) => {
      response.status(status);
      renderLoadPage(response, {
        user: request.user,
        reportError: error,
        reportValue,
      });
    };

    if (isRateLimited(staffMessageAttempts, request.ip)) {
      reject('Too many messages were sent. Try again in 15 minutes.', 429);
      return;
    }
    recordRateLimitedAttempt(staffMessageAttempts, request.ip);

    if (!message) {
      reject('Enter a message describing the problem.');
      return;
    }
    if (message.length > 2000) {
      reject('Keep your message to 2,000 characters or fewer.');
      return;
    }

    try {
      database.prepare(`
        INSERT INTO staff_messages (id, username, message, created_at)
        VALUES (?, ?, ?, ?)
      `).run(crypto.randomUUID(), request.user.username, message, new Date().toISOString());
      response.redirect(303, '/staff?messageSent=1');
    } catch (error) {
      next(error);
    }
  });

  app.post('/loads', requireAdmin, upload.single('receipt'), async (request, response, next) => {
    try {
      const formValues = getFormValues(request.body);
      const lorryNumber = formValues.lorryNumber.trim();
      const tonsInput = formValues.tons.trim();
      const tons = Number(tonsInput);
      const buyerType = formValues.buyerType;
      const status = formValues.status;
      const signature = formValues.signature;
      const reject = (message) => {
        response.status(400);
        renderLoadPage(response, { user: request.user, formError: message, formValues });
      };

      if (!lorryNumber || lorryNumber.length > 50) {
        reject('Enter a lorry number (up to 50 characters).');
        return;
      }
      if (!tonsInput || !Number.isFinite(tons) || tons <= 0) {
        reject('Enter a valid tonnage.');
        return;
      }
      if (!allowedBuyerTypes.has(buyerType)) {
        reject('Choose Company or Private for this load.');
        return;
      }
      const amount = Math.round(tons * buyerRates[buyerType] * 100) / 100;
      if (!Number.isFinite(amount)) {
        reject('Tonnage is too large to calculate an amount.');
        return;
      }
      if (!allowedStatuses.has(status)) {
        reject('Choose Pending, Paid, or Disputed.');
        return;
      }
      if (signature && !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(signature)) {
        reject('The signature could not be read. Please sign again.');
        return;
      }

      let receipt = null;
      if (request.file) {
        if (detectImageType(request.file.buffer) !== request.file.mimetype) {
          reject('The receipt is not a valid JPG, PNG, or WebP image.');
          return;
        }
        const extension = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[request.file.mimetype];
        const filename = `${crypto.randomUUID()}${extension}`;
        await fs.writeFile(path.join(uploadDirectory, filename), request.file.buffer);
        receipt = `/uploads/${filename}`;
      }

      const load = {
        id: crypto.randomUUID(),
        lorryNumber,
        tons,
        amount,
        buyerType,
        buyerRate: buyerRates[buyerType],
        status,
        signature: signature || null,
        receipt,
        createdAt: new Date().toISOString(),
      };

      try {
        database.prepare(`
          INSERT INTO loads (id, lorry_number, tons, amount, buyer_type, status, signature, receipt, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          load.id,
          load.lorryNumber,
          load.tons,
          load.amount,
          load.buyerType,
          load.status,
          load.signature,
          load.receipt,
          load.createdAt,
        );
      } catch (error) {
        if (receipt) {
          await fs.unlink(path.join(uploadDirectory, path.basename(receipt))).catch(() => {});
        }
        throw error;
      }
      response.redirect(303, `${dashboardPath(request.user)}?saved=1`);
    } catch (error) {
      next(error);
    }
  });

  app.patch('/loads/:id/status', requireAdmin, express.json(), async (request, response, next) => {
    try {
      const currentLoad = database.prepare('SELECT status FROM loads WHERE id = ?').get(request.params.id);
      if (!currentLoad) {
        response.status(404).json({ error: 'Load not found.' });
        return;
      }
      const statuses = ['Pending', 'Paid', 'Disputed'];
      const nextStatus = statuses[(statuses.indexOf(currentLoad.status) + 1) % statuses.length];
      database.prepare('UPDATE loads SET status = ? WHERE id = ?').run(nextStatus, request.params.id);
      response.json({ status: nextStatus });
    } catch (error) {
      next(error);
    }
  });

  app.use((error, request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    if (request.path === '/loads') {
      const clientError = error instanceof multer.MulterError || error.status === 400;
      if (!clientError) console.error('Could not save load:', error);
      response.status(clientError ? 400 : 500);
      renderLoadPage(response, {
        user: request.user,
        formError: clientError ? getErrorMessage(error) : 'Could not save this load. Please try again.',
        formValues: getFormValues(request.body),
      });
      return;
    }
    if (request.path === '/staff/messages' && request.user && request.user.role === 'user') {
      console.error('Could not send staff message:', error);
      response.status(500);
      renderLoadPage(response, {
        user: request.user,
        reportError: 'Could not send your message. Please try again.',
        reportValue: typeof request.body.message === 'string' ? request.body.message : '',
      });
      return;
    }
    response.status(500).send('Something went wrong.');
  });

  if (!onVercel) {
    app.listen(port, () => {
      console.log(`Load ledger running at http://localhost:${port}`);
    });
  }
}

const ready = start().catch((error) => {
  console.error('Could not start the load ledger:', error);
  process.exitCode = 1;
});

module.exports = async (request, response) => {
  await ready;
  return app(request, response);
};
