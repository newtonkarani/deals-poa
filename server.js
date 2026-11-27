require('dotenv').config();
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const cors = require('cors');
const axios = require('axios');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'deals_poa_secret_key';

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.warn('WARNING: Set JWT_SECRET in your hosting environment variables for production security.');
}

// Use DATA_DIR on cloud hosts with persistent storage, otherwise current project folder
const baseDataDir = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(baseDataDir)) {
  fs.mkdirSync(baseDataDir, { recursive: true });
}

// Ensure uploads directory exists inside baseDataDir
const uploadDir = path.join(baseDataDir, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'))); // Serves your frontend

// Multer setup for Passport & ID photos
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB max per image
});

// Initialize SQLite Database inside baseDataDir so data persists across restarts
const dbPath = path.join(baseDataDir, 'dealspoa.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) console.error('Database connection error:', err.message);
  else console.log('Connected to Deals Poa SQLite database at:', dbPath);
});

db.serialize(() => {
  // Users Table
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      dob TEXT NOT NULL,
      sex TEXT NOT NULL,
      home_address TEXT NOT NULL,
      passport_photo TEXT NOT NULL,
      id_photo TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      plan_type TEXT DEFAULT 'NONE', -- 'NONE', 'OPTION_1_UNLIMITED', 'OPTION_2_PAY_PER_DEAL'
      plan_paid INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Deals Table
  db.run(`
    CREATE TABLE IF NOT EXISTS deals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      party1_id INTEGER NOT NULL,
      party1_name TEXT NOT NULL,
      party1_email TEXT NOT NULL,
      party1_id_number TEXT NOT NULL,
      party1_date TEXT NOT NULL,
      party2_id INTEGER NOT NULL,
      party2_name TEXT NOT NULL,
      party2_email TEXT NOT NULL,
      party2_id_number TEXT NOT NULL,
      party2_date TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT DEFAULT 'ON', -- 'ON' (Active) or 'OFF' (Mutually Closed)
      party1_agreed_off INTEGER DEFAULT 0,
      party2_agreed_off INTEGER DEFAULT 0,
      payment_status TEXT DEFAULT 'PENDING', -- 'PENDING' or 'PAID'
      mpesa_receipt TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(party1_id) REFERENCES users(id),
      FOREIGN KEY(party2_id) REFERENCES users(id)
    )
  `);
});

// Middleware: Verify JWT Token so user stays logged in across page refreshes
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Access denied. Please log in.' });

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) return res.status(403).json({ error: 'Invalid or expired session.' });
    req.user = decoded;
    next();
  });
}

// ==========================================
// 1. ACCOUNT ROUTES (Register, Login, Session, Delete Lock)
// ==========================================

// Create Account (multipart/form-data for ID & Passport photos)
app.post(
  '/api/auth/register',
  upload.fields([
    { name: 'passport_photo', maxCount: 1 },
    { name: 'id_photo', maxCount: 1 }
  ]),
  async (req, res) => {
    try {
      const { email, full_name, username, dob, sex, home_address, password } = req.body;
      if (!email || !full_name || !username || !dob || !sex || !home_address || !password) {
        return res.status(400).json({ error: 'All account fields are required.' });
      }
      if (!req.files || !req.files.passport_photo || !req.files.id_photo) {
        return res.status(400).json({ error: 'Both Passport picture and ID picture are required.' });
      }

      const password_hash = await bcrypt.hash(password, 10);
      const passportPath = req.files.passport_photo[0].filename;
      const idPath = req.files.id_photo[0].filename;

      const cleanEmail = email.trim().toLowerCase();
      const cleanUsername = username.trim().toLowerCase();
      const cleanName = full_name.trim();
      const cleanAddress = home_address.trim();

      const sql = `
        INSERT INTO users (email, full_name, username, dob, sex, home_address, passport_photo, id_photo, password_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;

      db.run(
        sql,
        [cleanEmail, cleanName, cleanUsername, dob, sex, cleanAddress, passportPath, idPath, password_hash],
        function (err) {
          if (err) {
            if (err.message.includes('UNIQUE')) {
              return res.status(409).json({ error: 'Email or Username is already registered.' });
            }
            return res.status(500).json({ error: err.message });
          }

          const token = jwt.sign({ id: this.lastID, username: cleanUsername }, JWT_SECRET, { expiresIn: '30d' });
          res.status(201).json({
            message: 'Deals Poa account created successfully.',
            token,
            user: {
              id: this.lastID,
              email: cleanEmail,
              full_name: cleanName,
              username: cleanUsername,
              dob,
              sex,
              home_address: cleanAddress,
              plan_type: 'NONE',
              plan_paid: 0
            }
          });
        }
      );
    } catch (error) {
      res.status(500).json({ error: 'Server error creating account.' });
    }
  }
);

// Login (Accepts username, email, or identifier)
app.post('/api/auth/login', (req, res) => {
  const loginInput = req.body.username || req.body.email || req.body.identifier;
  const { password } = req.body;
  if (!loginInput || !password) {
    return res.status(400).json({ error: 'Email or username and password required.' });
  }

  const normalized = String(loginInput).trim().toLowerCase();

  db.get('SELECT * FROM users WHERE username = ? OR email = ?', [normalized, normalized], async (err, user) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!user) return res.status(401).json({ error: 'Invalid credentials.' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid credentials.' });

    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '30d' });
    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        username: user.username,
        dob: user.dob,
        sex: user.sex,
        home_address: user.home_address,
        plan_type: user.plan_type,
        plan_paid: user.plan_paid
      }
    });
  });
});

// Get Current Logged-In User
app.get('/api/auth/me', authenticateToken, (req, res) => {
  db.get(
    'SELECT id, email, full_name, username, dob, sex, home_address, plan_type, plan_paid FROM users WHERE id = ?',
    [req.user.id],
    (err, user) => {
      if (err || !user) return res.status(404).json({ error: 'User not found.' });
      res.json({ user });
    }
  );
});

// Delete Account (Blocked while ANY deal is still ON)
app.delete('/api/auth/account', authenticateToken, (req, res) => {
  const userId = req.user.id;

  db.get(
    `SELECT COUNT(*) AS activeCount FROM deals WHERE (party1_id = ? OR party2_id = ?) AND status = 'ON'`,
    [userId, userId],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      if (row.activeCount > 0) {
        return res.status(403).json({
          error: `Account deletion blocked: You still have ${row.activeCount} active deal(s) ON. Both parties must agree to turn all deals OFF before deleting your account.`
        });
      }

      db.run('DELETE FROM users WHERE id = ?', [userId], function (delErr) {
        if (delErr) return res.status(500).json({ error: delErr.message });
        res.json({ message: 'Account permanently deleted.' });
      });
    }
  );
});

// ==========================================
// 2. DEAL DRAFTING, SEALING & MUTUAL CLOSURE ROUTES
// ==========================================

// Seal a Deal (Verifies 2nd Party Username & Password on the single drafting device)
app.post('/api/deals/seal', authenticateToken, (req, res) => {
  const {
    party1_name, party1_email, party1_id_number, party1_date,
    party2_name, party2_email, party2_id_number, party2_date,
    body,
    party1_agreed, party2_agreed,
    party2_username, party2_password
  } = req.body;

  if (!party1_agreed || !party2_agreed) {
    return res.status(400).json({ error: 'Both 1st party and 2nd party must tick Agreed before sealing.' });
  }
  if (!party2_username || !party2_password) {
    return res.status(400).json({ error: '2nd party must enter their username and password to seal and sync the deal.' });
  }

  db.get('SELECT * FROM users WHERE username = ?', [party2_username.trim().toLowerCase()], async (err, party2User) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!party2User) return res.status(404).json({ error: '2nd party username not found on Deals Poa.' });
    if (party2User.id === req.user.id) {
      return res.status(400).json({ error: '1st party and 2nd party cannot be the same account.' });
    }

    const validPassword = await bcrypt.compare(party2_password, party2User.password_hash);
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid 2nd party password. Deal could not be sealed.' });
    }

    db.get('SELECT plan_type, plan_paid FROM users WHERE id = ?', [req.user.id], (uErr, party1User) => {
      const isOption1Paid = party1User && party1User.plan_type === 'OPTION_1_UNLIMITED' && party1User.plan_paid === 1;
      const paymentStatus = isOption1Paid ? 'PAID' : 'PENDING';

      const insertSql = `
        INSERT INTO deals (
          party1_id, party1_name, party1_email, party1_id_number, party1_date,
          party2_id, party2_name, party2_email, party2_id_number, party2_date,
          body, status, payment_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ON', ?)
      `;

      db.run(
        insertSql,
        [
          req.user.id, party1_name, party1_email, party1_id_number, party1_date,
          party2User.id, party2_name, party2_email, party2_id_number, party2_date,
          body, paymentStatus
        ],
        function (insertErr) {
          if (insertErr) return res.status(500).json({ error: insertErr.message });

          res.status(201).json({
            message: isOption1Paid
              ? 'Deal sealed and visible on both accounts!'
              : 'Deal sealed! Pay KES 200 (Option 2) or KES 3,000 (Option 1) to unlock visibility on both accounts.',
            dealId: this.lastID,
            paymentStatus
          });
        }
      );
    });
  });
});

// Get All Deals for Logged-In User
app.get('/api/deals', authenticateToken, (req, res) => {
  const userId = req.user.id;
  db.all(
    `SELECT * FROM deals WHERE party1_id = ? OR party2_id = ? ORDER BY created_at DESC`,
    [userId, userId],
    (err, deals) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ deals });
    }
  );
});

// Mutual Agreement to Turn Deal OFF
app.post('/api/deals/:id/agree-off', authenticateToken, (req, res) => {
  const dealId = req.params.id;
  const userId = req.user.id;

  db.get('SELECT * FROM deals WHERE id = ?', [dealId], (err, deal) => {
    if (err || !deal) return res.status(404).json({ error: 'Deal not found.' });

    let p1Off = deal.party1_agreed_off;
    let p2Off = deal.party2_agreed_off;

    if (deal.party1_id === userId) p1Off = 1;
    else if (deal.party2_id === userId) p2Off = 1;
    else return res.status(403).json({ error: 'You are not a party to this deal.' });

    const newStatus = p1Off === 1 && p2Off === 1 ? 'OFF' : 'ON';

    db.run(
      `UPDATE deals SET party1_agreed_off = ?, party2_agreed_off = ?, status = ? WHERE id = ?`,
      [p1Off, p2Off, newStatus, dealId],
      (upErr) => {
        if (upErr) return res.status(500).json({ error: upErr.message });
        res.json({
          message:
            newStatus === 'OFF'
              ? 'Both parties agreed! The deal is now OFF.'
              : 'Your request to end the deal is recorded. Waiting for the other party to agree.',
          status: newStatus
        });
      }
    );
  });
});

// ==========================================
// 3. KES PAYMENT PLANS (Option 1: KES 3,000 | Option 2: KES 200)
// ==========================================

app.post('/api/payments/initiate', authenticateToken, async (req, res) => {
  const { option, phone_number, deal_id } = req.body;
  const amount = option === 'OPTION_1' ? 3000 : 200;

  if (!phone_number) {
    return res.status(400).json({ error: 'M-Pesa phone number (e.g., 2547XXXXXXXX) is required.' });
  }

  const formattedPhone = phone_number.trim().replace(/^0/, '254').replace(/^\+/, '');

  if (process.env.MPESA_CONSUMER_KEY && process.env.MPESA_CONSUMER_KEY !== 'your_consumer_key_here') {
    try {
      const auth = Buffer.from(`${process.env.MPESA_CONSUMER_KEY}:${process.env.MPESA_CONSUMER_SECRET}`).toString('base64');
      const tokenRes = await axios.get(
        'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
        { headers: { Authorization: `Basic ${auth}` } }
      );
      const accessToken = tokenRes.data.access_token;

      const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
      const password = Buffer.from(`${process.env.MPESA_SHORTCODE}${process.env.MPESA_PASSKEY}${timestamp}`).toString('base64');

      const stkRes = await axios.post(
        'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
        {
          BusinessShortCode: process.env.MPESA_SHORTCODE,
          Password: password,
          Timestamp: timestamp,
          TransactionType: 'CustomerPayBillOnline',
          Amount: amount,
          PartyA: formattedPhone,
          PartyB: process.env.MPESA_SHORTCODE,
          PhoneNumber: formattedPhone,
          CallBackURL: process.env.MPESA_CALLBACK_URL,
          AccountReference: 'DealsPoa',
          TransactionDesc: option === 'OPTION_1' ? 'Deals Poa Unlimited Plan' : `Deals Poa Deal #${deal_id}`
        },
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );

      return res.json({ message: `STK Push for KES ${amount} sent to ${formattedPhone}. Enter M-Pesa PIN.`, data: stkRes.data });
    } catch (mpesaErr) {
      return res.status(500).json({ error: 'M-Pesa STK Push failed.', details: mpesaErr.response?.data || mpesaErr.message });
    }
  }

  if (option === 'OPTION_1') {
    db.run(`UPDATE users SET plan_type = 'OPTION_1_UNLIMITED', plan_paid = 1 WHERE id = ?`, [req.user.id]);
    db.run(`UPDATE deals SET payment_status = 'PAID' WHERE party1_id = ?`, [req.user.id]);
    return res.json({ message: 'Sandbox Mode: Option 1 (KES 3,000) marked PAID. All deals unlocked!' });
  } else {
    db.run(`UPDATE deals SET payment_status = 'PAID' WHERE id = ?`, [deal_id]);
    return res.json({ message: `Sandbox Mode: Option 2 (KES 200) marked PAID for Deal #${deal_id}. Visible on both devices!` });
  }
});

// Safaricom M-Pesa Callback Webhook
app.post('/api/mpesa/callback', (req, res) => {
  console.log('M-Pesa Callback received:', JSON.stringify(req.body));
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Deals Poa server running on port ${PORT}`);
});