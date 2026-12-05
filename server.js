const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const https = require('https');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'deals-poa-kenya-secret-key-2026';
const PENDING_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SINGLE_DEAL_FEE = 200;
const LIFETIME_PLAN_FEE = 3000;

// Resolve persistent data directory safely
const DEFAULT_DATA_DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : DEFAULT_DATA_DIR;
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DEALS_FILES_DIR = path.join(UPLOADS_DIR, 'deals');
const DB_PATH = path.join(DATA_DIR, 'dealspoa.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DEALS_FILES_DIR, { recursive: true });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOADS_DIR));

// Multer storage for KYC uploads
const kycStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${safeName}`);
  }
});
const upload = multer({ storage: kycStorage });

// Multer storage for deal agreements / scanned paper photos
const dealFileStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, DEALS_FILES_DIR),
  filename: (req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `deal-${Date.now()}-${safeName}`);
  }
});
const uploadDealFile = multer({
  storage: dealFileStorage,
  limits: { fileSize: 15 * 1024 * 1024 }
});

// Initialize SQLite Database
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) {
    console.error('Failed to connect to SQLite database:', err.message);
    process.exit(1);
  }
  console.log('Connected to Deals Poa SQLite database at:', DB_PATH);
});

db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      dob TEXT,
      sex TEXT,
      home_address TEXT,
      password_hash TEXT NOT NULL,
      passport_photo TEXT,
      id_photo TEXT,
      plan_type TEXT DEFAULT 'NONE',
      mpesa_checkout_id TEXT,
      mpesa_receipt TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS deals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      party1_id INTEGER NOT NULL,
      party1_name TEXT,
      party1_email TEXT,
      party1_id_number TEXT,
      party1_date TEXT,
      party2_id INTEGER NOT NULL,
      party2_name TEXT,
      party2_email TEXT,
      party2_id_number TEXT,
      party2_date TEXT,
      body TEXT NOT NULL,
      amount INTEGER DEFAULT 0,
      document_file TEXT,
      document_name TEXT,
      status TEXT DEFAULT 'ON',
      status_note TEXT,
      status_updated_by TEXT,
      status_updated_at TEXT,
      party2_confirmed INTEGER DEFAULT 0,
      payment_status TEXT DEFAULT 'PENDING',
      mpesa_checkout_id TEXT,
      mpesa_receipt TEXT,
      created_at_ms INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Safe column additions for existing databases
  db.run(`ALTER TABLE users ADD COLUMN mpesa_checkout_id TEXT`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN mpesa_receipt TEXT`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN amount INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN document_file TEXT`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN document_name TEXT`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN status_note TEXT`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN status_updated_by TEXT`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN status_updated_at TEXT`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN party2_confirmed INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN mpesa_checkout_id TEXT`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN mpesa_receipt TEXT`, () => {});
  db.run(`ALTER TABLE deals ADD COLUMN created_at_ms INTEGER`, () => {});

  db.run(`UPDATE deals SET created_at_ms = (strftime('%s', created_at) * 1000) WHERE created_at_ms IS NULL`, () => {});
});

function removeUploadedFileIfPresent(documentFilePath) {
  if (!documentFilePath || typeof documentFilePath !== 'string') return;
  const baseName = path.basename(documentFilePath);
  const fullPath = path.join(DEALS_FILES_DIR, baseName);
  fs.unlink(fullPath, () => {});
}

// Deletes unpaid PENDING deals older than 30 minutes along with attached files
function purgeExpiredPendingDeals(callback) {
  const cutoffMs = Date.now() - PENDING_TTL_MS;
  db.all(
    `SELECT id, document_file FROM deals WHERE payment_status = 'PENDING' AND COALESCE(created_at_ms, 0) <= ?`,
    [cutoffMs],
    (err, expiredRows) => {
      if (err) {
        if (callback) callback(err);
        return;
      }
      if (!expiredRows || expiredRows.length === 0) {
        if (callback) callback(null, 0);
        return;
      }

      for (const row of expiredRows) {
        removeUploadedFileIfPresent(row.document_file);
      }

      const placeholders = expiredRows.map(() => '?').join(',');
      const ids = expiredRows.map((r) => r.id);

      db.run(`DELETE FROM deals WHERE id IN (${placeholders})`, ids, (delErr) => {
        if (callback) callback(delErr, expiredRows.length);
      });
    }
  );
}

// Run cleanup every 60 seconds
setInterval(() => {
  purgeExpiredPendingDeals((err, count) => {
    if (!err && count > 0) {
      console.log(`Purged ${count} expired PENDING deal(s) after 30 minutes.`);
    }
  });
}, 60 * 1000);

// JWT Auth Middleware
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please log in first.' });
  }

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired session token.' });
    }
    req.user = decoded;
    next();
  });
}

function normalizeKenyaPhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.startsWith('254') && digits.length === 12) return digits;
  if (digits.startsWith('0') && digits.length === 10) return '254' + digits.slice(1);
  if ((digits.startsWith('7') || digits.startsWith('1')) && digits.length === 9) return '254' + digits;
  return null;
}

function getEatTimestamp() {
  const eatDate = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    eatDate.getUTCFullYear().toString() +
    pad(eatDate.getUTCMonth() + 1) +
    pad(eatDate.getUTCDate()) +
    pad(eatDate.getUTCHours()) +
    pad(eatDate.getUTCMinutes()) +
    pad(eatDate.getUTCSeconds())
  );
}

function httpsRequestJson(urlString, { method = 'GET', headers = {}, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlString);
    const payload = body != null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        family: 4,
        headers: {
          Connection: 'close',
          ...headers,
          ...(payload != null ? { 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch (_) {
            data = { raw };
          }
          resolve({ status: res.statusCode || 500, data, raw });
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Safaricom HTTPS request timed out after ${timeoutMs}ms (${parsedUrl.hostname})`));
    });

    req.on('error', (err) => {
      reject(err);
    });

    if (payload != null) {
      req.write(payload);
    }
    req.end();
  });
}

async function getDarajaAccessToken() {
  const key = (process.env.MPESA_CONSUMER_KEY || '').trim();
  const secret = (process.env.MPESA_CONSUMER_SECRET || '').trim();
  const env = (process.env.MPESA_ENV || 'sandbox').trim().toLowerCase();

  if (!key || !secret) {
    throw new Error('M-Pesa API keys are not configured yet on the server (MPESA_CONSUMER_KEY / MPESA_CONSUMER_SECRET).');
  }

  const baseUrl = env === 'live' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
  const auth = Buffer.from(`${key}:${secret}`).toString('base64');

  const response = await httpsRequestJson(`${baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    method: 'GET',
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: 'application/json'
    }
  });

  const data = response.data || {};
  if (response.status < 200 || response.status >= 300 || !data.access_token) {
    console.error('DARAJA OAUTH FAILED:', response.status, response.raw);
    const err = new Error(data.error_description || data.errorMessage || `Failed to get M-Pesa access token (${response.status}).`);
    err.cause = data;
    throw err;
  }

  return { token: data.access_token, baseUrl };
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'Deals Poa API' });
});

// Register User
app.post(
  '/api/auth/register',
  upload.fields([
    { name: 'passport_photo', maxCount: 1 },
    { name: 'id_photo', maxCount: 1 }
  ]),
  async (req, res) => {
    try {
      const full_name = (req.body.full_name || '').trim();
      const username = (req.body.username || '').trim();
      const email = (req.body.email || '').trim().toLowerCase();
      const dob = (req.body.dob || '').trim();
      const sex = (req.body.sex || '').trim();
      const home_address = (req.body.home_address || '').trim();
      const password = req.body.password || '';

      if (!full_name || !username || !email || !password) {
        return res.status(400).json({ error: 'Full name, username, email, and password are required.' });
      }

      const passportPhoto = req.files?.passport_photo?.[0]?.filename || null;
      const idPhoto = req.files?.id_photo?.[0]?.filename || null;
      const passwordHash = await bcrypt.hash(password, 10);

      const sql = `
        INSERT INTO users (
          full_name, username, email, dob, sex, home_address,
          password_hash, passport_photo, id_photo, plan_type
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'NONE')
      `;

      db.run(
        sql,
        [full_name, username, email, dob, sex, home_address, passwordHash, passportPhoto, idPhoto],
        function (err) {
          if (err) {
            if (err.message.includes('UNIQUE')) {
              return res.status(409).json({ error: 'An account with that email or username already exists.' });
            }
            return res.status(500).json({ error: err.message });
          }

          const user = {
            id: this.lastID,
            full_name,
            username,
            email,
            dob,
            sex,
            home_address,
            plan_type: 'NONE'
          };

          const token = jwt.sign({ id: user.id, username: user.username, email: user.email }, JWT_SECRET, {
            expiresIn: '7d'
          });

          res.status(201).json({ message: 'Registration successful.', token, user });
        }
      );
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Login User
app.post('/api/auth/login', (req, res) => {
  const identifier = (req.body.identifier || req.body.email || req.body.username || '').trim();
  const password = req.body.password || '';

  if (!identifier || !password) {
    return res.status(400).json({ error: 'Email/username and password are required.' });
  }

  db.get(
    'SELECT * FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)',
    [identifier, identifier],
    async (err, user) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!user) return res.status(401).json({ error: 'Invalid credentials.' });

      const match = await bcrypt.compare(password, user.password_hash);
      if (!match) return res.status(401).json({ error: 'Invalid credentials.' });

      const safeUser = {
        id: user.id,
        full_name: user.full_name,
        username: user.username,
        email: user.email,
        dob: user.dob,
        sex: user.sex,
        home_address: user.home_address,
        plan_type: user.plan_type || 'NONE'
      };

      const token = jwt.sign({ id: user.id, username: user.username, email: user.email }, JWT_SECRET, {
        expiresIn: '7d'
      });

      res.json({ message: 'Login successful.', token, user: safeUser });
    }
  );
});

// Get Current User Profile & Plan Status
app.get('/api/auth/me', authenticateToken, (req, res) => {
  db.get(
    'SELECT id, full_name, username, email, dob, sex, home_address, plan_type, mpesa_receipt FROM users WHERE id = ?',
    [req.user.id],
    (err, user) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!user) return res.status(404).json({ error: 'User not found.' });
      res.json({ user: { ...user, plan_type: user.plan_type || 'NONE' } });
    }
  );
});

// Create a Deal from the Workspace Draft form
app.post('/api/deals', authenticateToken, (req, res) => {
  purgeExpiredPendingDeals();

  const cleanTitle = (req.body.title || '').trim();
  const cleanTerms = (req.body.terms || '').trim();
  const numericAmount = Math.round(Number(req.body.amount));

  if (!cleanTitle || !cleanTerms || Number.isNaN(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Deal title, valid amount (KES), and agreement terms are required.' });
  }

  const nowMs = Date.now();
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const formattedBody = `[${cleanTitle} | Amount: KES ${numericAmount}]\n${cleanTerms}`;

  db.get('SELECT id, full_name, email, plan_type FROM users WHERE id = ?', [req.user.id], (err, creator) => {
    if (err || !creator) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const isLifetime = creator.plan_type === 'LIFETIME';
    const initialPaymentStatus = isLifetime ? 'PAID' : 'PENDING';

    const insertSql = `
      INSERT INTO deals (
        party1_id, party1_name, party1_email, party1_id_number, party1_date,
        party2_id, party2_name, party2_email, party2_id_number, party2_date,
        body, amount, status, payment_status, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ON', ?, ?)
    `;

    db.run(
      insertSql,
      [
        creator.id, creator.full_name, creator.email, 'PENDING-KYC', today,
        creator.id, creator.full_name, creator.email, 'PENDING-KYC', today,
        formattedBody, numericAmount, initialPaymentStatus, nowMs
      ],
      function (insertErr) {
        if (insertErr) return res.status(500).json({ error: insertErr.message });

        res.status(201).json({
          message: isLifetime
            ? 'Deal created for FREE under your Lifetime Unlimited Plan!'
            : 'Deal created. Complete M-Pesa payment (KES 200) within 30 minutes or it will be removed automatically.',
          deal: {
            id: this.lastID,
            title: cleanTitle,
            amount: numericAmount,
            terms: cleanTerms,
            status: 'ON',
            payment_status: initialPaymentStatus,
            expires_at_ms: isLifetime ? null : nowMs + PENDING_TTL_MS
          }
        });
      }
    );
  });
});

// Upload Deal Document or Scanned/Photographed Paper Agreement
app.post('/api/deals/upload-doc', authenticateToken, uploadDealFile.single('deal_file'), (req, res) => {
  purgeExpiredPendingDeals();

  if (!req.file) {
    return res.status(400).json({ error: 'Please choose a document or take a photo first.' });
  }

  const fileUrl = `/uploads/deals/${req.file.filename}`;
  const originalName = req.file.originalname;
  const nowMs = Date.now();
  const today = new Date(nowMs).toISOString().slice(0, 10);

  db.get('SELECT id, full_name, email, plan_type FROM users WHERE id = ?', [req.user.id], (uErr, creator) => {
    if (uErr || !creator) {
      removeUploadedFileIfPresent(fileUrl);
      return res.status(404).json({ error: 'Account not found.' });
    }

    const isLifetime = creator.plan_type === 'LIFETIME';
    const initialPaymentStatus = isLifetime ? 'PAID' : 'PENDING';

    db.run(
      `INSERT INTO deals (
        party1_id, party1_name, party1_email, party1_id_number, party1_date,
        party2_id, party2_name, party2_email, party2_id_number, party2_date,
        body, amount, document_file, document_name, status, payment_status, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'ON', ?, ?)`,
      [
        creator.id, creator.full_name, creator.email, 'PENDING-KYC', today,
        creator.id, creator.full_name, creator.email, 'PENDING-KYC', today,
        `[Uploaded Agreement | ${originalName}]\nAttached signed/written deal file.`,
        fileUrl, originalName, initialPaymentStatus, nowMs
      ],
      function (insErr) {
        if (insErr) {
          removeUploadedFileIfPresent(fileUrl);
          return res.status(500).json({ error: insErr.message });
        }
        res.status(201).json({
          message: isLifetime
            ? `Uploaded "${originalName}" for FREE under your Lifetime Unlimited Plan!`
            : `Uploaded "${originalName}". Pay KES 200 via M-Pesa within 30 minutes or this upload will be removed.`,
          deal_id: this.lastID,
          document_file: fileUrl,
          document_name: originalName,
          payment_status: initialPaymentStatus,
          expires_at_ms: isLifetime ? null : nowMs + PENDING_TTL_MS
        });
      }
    );
  });
});

// Update Deal Lifecycle Status with Two-Party Rules & Audit Log
app.patch('/api/deals/:id/status', authenticateToken, (req, res) => {
  const dealId = Number(req.params.id);
  const nextStatus = String(req.body.status || '').trim().toUpperCase();
  const note = String(req.body.note || '').trim();

  const allowedStatuses = ['ON', 'COMPLETION_REQUESTED', 'COMPLETED', 'DISPUTED', 'CANCELLED'];
  if (!dealId || !allowedStatuses.includes(nextStatus)) {
    return res.status(400).json({ error: 'Invalid deal ID or target status.' });
  }

  db.get('SELECT * FROM deals WHERE id = ?', [dealId], (err, deal) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!deal) return res.status(404).json({ error: 'Deal not found.' });

    const isParty1 = Number(deal.party1_id) === Number(req.user.id);
    const isParty2 = Number(deal.party2_id) === Number(req.user.id);
    if (!isParty1 && !isParty2) {
      return res.status(403).json({ error: 'Only parties on this deal can change its status.' });
    }

    const currentStatus = String(deal.status || 'ON').toUpperCase();

    if (currentStatus === 'COMPLETED' || currentStatus === 'CANCELLED') {
      return res.status(409).json({
        error: `This deal is already ${currentStatus} and permanently locked.`
      });
    }

    db.get('SELECT id, full_name, username, plan_type FROM users WHERE id = ?', [req.user.id], (uErr, actor) => {
      if (uErr || !actor) return res.status(404).json({ error: 'Account not found.' });

      const hasLifetime = actor.plan_type === 'LIFETIME';
      const isPaid = deal.payment_status === 'PAID' || hasLifetime;

      if (!isPaid && nextStatus !== 'CANCELLED') {
        return res.status(402).json({
          error: 'Complete deal payment (or activate Lifetime Free Access) before updating active deal status.'
        });
      }

      if ((nextStatus === 'DISPUTED' || nextStatus === 'CANCELLED') && !note) {
        return res.status(400).json({
          error: `Please provide a brief reason when setting a deal to ${nextStatus}.`
        });
      }

      let finalStatus = nextStatus;
      let party2Confirmed = deal.party2_confirmed ? 1 : 0;
      const isSameAccountDeal = Number(deal.party1_id) === Number(deal.party2_id);

      if (nextStatus === 'COMPLETED') {
        if (isSameAccountDeal || currentStatus === 'COMPLETION_REQUESTED') {
          finalStatus = 'COMPLETED';
          party2Confirmed = 1;
        } else {
          finalStatus = 'COMPLETION_REQUESTED';
        }
      } else if (nextStatus === 'COMPLETION_REQUESTED' && isSameAccountDeal) {
        finalStatus = 'COMPLETED';
        party2Confirmed = 1;
      } else if (nextStatus === 'DISPUTED') {
        finalStatus = 'DISPUTED';
      } else if (nextStatus === 'CANCELLED') {
        finalStatus = 'CANCELLED';
      } else if (nextStatus === 'ON') {
        finalStatus = 'ON';
        party2Confirmed = 0;
      }

      const actorLabel = actor.full_name || actor.username || `User #${actor.id}`;
      const updatedAt = new Date().toISOString();
      const combinedNote = note || deal.status_note || null;

      db.run(
        `UPDATE deals
         SET status = ?, status_note = ?, status_updated_by = ?, status_updated_at = ?, party2_confirmed = ?
         WHERE id = ?`,
        [finalStatus, combinedNote, actorLabel, updatedAt, party2Confirmed, dealId],
        function (upErr) {
          if (upErr) return res.status(500).json({ error: upErr.message });

          res.json({
            message:
              finalStatus === 'COMPLETION_REQUESTED'
                ? 'Completion requested. Waiting for second-party confirmation to finalize COMPLETED.'
                : `Deal status updated to ${finalStatus}.`,
            deal: {
              ...deal,
              status: finalStatus,
              status_note: combinedNote,
              status_updated_by: actorLabel,
              status_updated_at: updatedAt,
              party2_confirmed: party2Confirmed
            }
          });
        }
      );
    });
  });
});

// Trigger M-Pesa STK Push for either:
// - payment_type: 'LIFETIME' -> Fixed KES 3,000 one-time unlock
// - payment_type: 'DEAL' (default) -> Fixed KES 200 per deal
app.post('/api/mpesa/stkpush', authenticateToken, async (req, res) => {
  try {
    const phone = normalizeKenyaPhone(req.body.phone);
    const dealId = req.body.deal_id ? Number(req.body.deal_id) : null;
    const paymentType = req.body.payment_type === 'LIFETIME' ? 'LIFETIME' : 'DEAL';
    const requiredAmount = paymentType === 'LIFETIME' ? LIFETIME_PLAN_FEE : SINGLE_DEAL_FEE;

    if (!phone) {
      return res.status(400).json({ error: 'Enter a valid Kenyan M-Pesa number (e.g. 0712345678 or 254712345678).' });
    }

    if (paymentType === 'DEAL' && !dealId) {
      return res.status(400).json({ error: 'Select or create a deal before paying KES 200.' });
    }

    const shortcode = (process.env.MPESA_SHORTCODE || '').trim();
    const partyB = (process.env.MPESA_PARTYB || shortcode).trim();
    const passkey = (process.env.MPESA_PASSKEY || '').trim();
    const callbackUrl = (process.env.MPESA_CALLBACK_URL || '').trim();
    const txType = (process.env.MPESA_TX_TYPE || 'CustomerBuyGoodsOnline').trim();

    if (!shortcode || !passkey || !callbackUrl) {
      return res.status(503).json({
        error: 'M-Pesa STK Push is not configured yet in Render.'
      });
    }

    const { token, baseUrl } = await getDarajaAccessToken();
    const timestamp = getEatTimestamp();
    const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

    const accountRef = paymentType === 'LIFETIME' ? `LIFETIME-${req.user.id}` : `DEAL-${dealId}`;
    const txDesc = paymentType === 'LIFETIME' ? 'Deals Poa Lifetime Free Pass' : `Deals Poa Deal #${dealId}`;

    const stkPayload = {
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: txType,
      Amount: requiredAmount,
      PartyA: phone,
      PartyB: partyB,
      PhoneNumber: phone,
      CallBackURL: callbackUrl,
      AccountReference: accountRef,
      TransactionDesc: txDesc
    };

    const stkResponse = await httpsRequestJson(`${baseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: stkPayload
    });

    const stkData = stkResponse.data || {};
    console.log('STK PUSH RESPONSE:', stkResponse.status, JSON.stringify(stkData));

    if (stkResponse.status < 200 || stkResponse.status >= 300 || stkData.ResponseCode !== '0') {
      return res.status(400).json({
        error: stkData.errorMessage || stkData.ResponseDescription || 'Failed to initiate M-Pesa STK Push.',
        details: stkData
      });
    }

    if (stkData.CheckoutRequestID) {
      if (paymentType === 'LIFETIME') {
        db.run(
          'UPDATE users SET mpesa_checkout_id = ? WHERE id = ?',
          [stkData.CheckoutRequestID, req.user.id],
          (dbErr) => {
            if (dbErr) console.error('Failed to store user lifetime mpesa_checkout_id:', dbErr.message);
          }
        );
      } else if (dealId) {
        db.run(
          'UPDATE deals SET mpesa_checkout_id = ? WHERE id = ? AND (party1_id = ? OR party2_id = ?)',
          [stkData.CheckoutRequestID, dealId, req.user.id, req.user.id],
          (dbErr) => {
            if (dbErr) console.error('Failed to store deal mpesa_checkout_id:', dbErr.message);
          }
        );
      }
    }

    res.json({
      message:
        paymentType === 'LIFETIME'
          ? `M-Pesa prompt sent to ${phone} for KES ${requiredAmount} (One-Time Lifetime Free Access). Enter your PIN on your phone.`
          : `M-Pesa prompt sent to ${phone} for KES ${requiredAmount}. Enter your PIN on your phone to complete.`,
      checkoutRequestId: stkData.CheckoutRequestID,
      paymentType
    });
  } catch (err) {
    console.error('STK PUSH ERROR:', err.message, 'CAUSE:', err.cause || err.code || '');
    res.status(500).json({
      error: err.message,
      cause: err.cause ? String(err.cause) : err.code || undefined
    });
  }
});

// Safaricom Daraja Callback Endpoint (Verifies exact paid amount before unlocking!)
app.post('/api/mpesa/callback', (req, res) => {
  console.log('MPESA CALLBACK RECEIVED:', JSON.stringify(req.body));
  const stkCallback = req.body?.Body?.stkCallback;

  if (stkCallback) {
    const checkoutId = stkCallback.CheckoutRequestID;
    const resultCode = Number(stkCallback.ResultCode);
    const items = stkCallback.CallbackMetadata?.Item || [];
    const paidAmount = Number(items.find((i) => i.Name === 'Amount')?.Value || 0);
    const mpesaReceipt = items.find((i) => i.Name === 'MpesaReceiptNumber')?.Value || null;

    if (checkoutId) {
      db.get('SELECT id FROM users WHERE mpesa_checkout_id = ?', [checkoutId], (uErr, userRow) => {
        if (userRow) {
          if (resultCode === 0 && paidAmount >= LIFETIME_PLAN_FEE) {
            db.run(
              `UPDATE users SET plan_type = 'LIFETIME', mpesa_receipt = ? WHERE id = ?`,
              [mpesaReceipt, userRow.id],
              (upErr) => {
                if (upErr) console.error('Failed to activate LIFETIME plan:', upErr.message);
                else console.log(`User #${userRow.id} upgraded to LIFETIME free access (Receipt: ${mpesaReceipt})`);
              }
            );
            db.run(
              `UPDATE deals SET payment_status = 'PAID', mpesa_receipt = ? WHERE (party1_id = ? OR party2_id = ?) AND payment_status = 'PENDING'`,
              [mpesaReceipt, userRow.id, userRow.id]
            );
          } else if (resultCode === 0) {
            console.warn(`Underpayment for Lifetime Plan by User #${userRow.id}: paid KES ${paidAmount} instead of ${LIFETIME_PLAN_FEE}`);
          }
          return;
        }

        if (resultCode === 0 && paidAmount >= SINGLE_DEAL_FEE) {
          db.run(
            `UPDATE deals SET payment_status = 'PAID', mpesa_receipt = ? WHERE mpesa_checkout_id = ?`,
            [mpesaReceipt, checkoutId],
            (dbErr) => {
              if (dbErr) console.error('Failed to update deal payment_status on callback:', dbErr.message);
            }
          );
        } else if (resultCode === 0) {
          console.warn(`Underpayment for deal checkout ${checkoutId}: paid KES ${paidAmount} instead of ${SINGLE_DEAL_FEE}`);
          db.run(
            `UPDATE deals SET payment_status = 'UNDERPAID', mpesa_receipt = ? WHERE mpesa_checkout_id = ?`,
            [mpesaReceipt, checkoutId]
          );
        } else {
          db.run(
            `UPDATE deals SET payment_status = 'FAILED' WHERE mpesa_checkout_id = ? AND payment_status = 'PENDING'`,
            [checkoutId]
          );
        }
      });
    }
  }

  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

// Get All Active (Non-Expired) Deals for Logged-In User
app.get('/api/deals', authenticateToken, (req, res) => {
  purgeExpiredPendingDeals((purgeErr) => {
    if (purgeErr) {
      console.error('Error purging expired pending deals:', purgeErr.message);
    }

    db.all(
      'SELECT * FROM deals WHERE party1_id = ? OR party2_id = ? ORDER BY id DESC',
      [req.user.id, req.user.id],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ deals: rows || [], pendingTtlMinutes: 30 });
      }
    );
  });
});

// Fallback to frontend SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Deals Poa server running on port ${PORT}`);
});
