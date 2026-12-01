const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'deals-poa-kenya-secret-key-2026';

// Resolve persistent data directory safely (avoids /data permission errors if unmounted)
const DEFAULT_DATA_DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : DEFAULT_DATA_DIR;
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'dealspoa.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOADS_DIR));

// Multer storage for KYC uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${safeName}`);
  }
});
const upload = multer({ storage });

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
      status TEXT DEFAULT 'ON',
      payment_status TEXT DEFAULT 'PENDING',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
});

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
        plan_type: user.plan_type
      };

      const token = jwt.sign({ id: user.id, username: user.username, email: user.email }, JWT_SECRET, {
        expiresIn: '7d'
      });

      res.json({ message: 'Login successful.', token, user: safeUser });
    }
  );
});

// Create a Deal from the Workspace Draft form
app.post('/api/deals', authenticateToken, (req, res) => {
  const cleanTitle = (req.body.title || '').trim();
  const cleanTerms = (req.body.terms || '').trim();
  const numericAmount = Number(req.body.amount);

  if (!cleanTitle || !cleanTerms || Number.isNaN(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Deal title, valid amount (KES), and agreement terms are required.' });
  }

  const today = new Date().toISOString().slice(0, 10);
  const formattedBody = `[${cleanTitle} | Amount: KES ${numericAmount}]\n${cleanTerms}`;

  db.get('SELECT id, full_name, email FROM users WHERE id = ?', [req.user.id], (err, creator) => {
    if (err || !creator) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const insertSql = `
      INSERT INTO deals (
        party1_id, party1_name, party1_email, party1_id_number, party1_date,
        party2_id, party2_name, party2_email, party2_id_number, party2_date,
        body, status, payment_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ON', 'PENDING')
    `;

    db.run(
      insertSql,
      [
        creator.id, creator.full_name, creator.email, 'PENDING-KYC', today,
        creator.id, creator.full_name, creator.email, 'PENDING-KYC', today,
        formattedBody
      ],
      function (insertErr) {
        if (insertErr) return res.status(500).json({ error: insertErr.message });

        res.status(201).json({
          message: 'Deal created successfully.',
          deal: {
            id: this.lastID,
            title: cleanTitle,
            amount: numericAmount,
            terms: cleanTerms,
            status: 'ON',
            payment_status: 'PENDING'
          }
        });
      }
    );
  });
});

// Get All Deals for Logged-In User
app.get('/api/deals', authenticateToken, (req, res) => {
  db.all(
    'SELECT * FROM deals WHERE party1_id = ? OR party2_id = ? ORDER BY id DESC',
    [req.user.id, req.user.id],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ deals: rows || [] });
    }
  );
});

// Fallback to frontend SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Deals Poa server running on port ${PORT}`);
});
