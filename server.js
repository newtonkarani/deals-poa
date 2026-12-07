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
const BET_ENTRY_FEE = 100; // KES 100 platform fee per bettor
const MIN_WITHDRAWAL_KES = 10;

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
      wallet_balance INTEGER DEFAULT 0,
      mpesa_checkout_id TEXT,
      mpesa_receipt TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      phone TEXT NOT NULL,
      amount INTEGER NOT NULL,
      status TEXT DEFAULT 'PENDING',
      originator_conversation_id TEXT,
      conversation_id TEXT,
      mpesa_receipt TEXT,
      failure_reason TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT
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

  // Any-topic 1v1 bets table
  db.run(`
    CREATE TABLE IF NOT EXISTS bets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic TEXT NOT NULL,
      option_a TEXT NOT NULL,
      option_b TEXT NOT NULL,
      stake INTEGER NOT NULL DEFAULT 500,
      fee_per_user INTEGER NOT NULL DEFAULT 100,
      user1_id INTEGER NOT NULL,
      user1_name TEXT,
      user1_pick TEXT NOT NULL DEFAULT 'OPTION_A',
      user1_total_due INTEGER NOT NULL DEFAULT 600,
      user1_paid INTEGER DEFAULT 0,
      user1_checkout_id TEXT,
      user2_id INTEGER,
      user2_name TEXT,
      user2_pick TEXT DEFAULT 'OPTION_B',
      user2_total_due INTEGER NOT NULL DEFAULT 600,
      user2_paid INTEGER DEFAULT 0,
      user2_checkout_id TEXT,
      status TEXT DEFAULT 'PENDING_DEPOSIT',
      outcome_summary TEXT,
      winner_id INTEGER,
      payout_amount INTEGER DEFAULT 0,
      settled_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Dedicated Sports 1v1 bets table with live API scoreboard & Full-Time settlement
  db.run(`
    CREATE TABLE IF NOT EXISTS sports_bets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sport_provider TEXT DEFAULT 'api-football',
      fixture_id TEXT NOT NULL,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      stake INTEGER NOT NULL DEFAULT 500,
      fee_per_user INTEGER NOT NULL DEFAULT 100,
      user1_id INTEGER NOT NULL,
      user1_name TEXT,
      user1_pick TEXT NOT NULL DEFAULT 'HOME',
      user1_total_due INTEGER NOT NULL DEFAULT 600,
      user1_paid INTEGER DEFAULT 0,
      user1_checkout_id TEXT,
      user2_id INTEGER,
      user2_name TEXT,
      user2_pick TEXT DEFAULT 'AWAY',
      user2_total_due INTEGER NOT NULL DEFAULT 600,
      user2_paid INTEGER DEFAULT 0,
      user2_checkout_id TEXT,
      match_status TEXT DEFAULT 'NS',
      match_clock TEXT DEFAULT '',
      home_goals INTEGER DEFAULT 0,
      away_goals INTEGER DEFAULT 0,
      last_live_sync TEXT,
      status TEXT DEFAULT 'PENDING_DEPOSIT',
      winner_id INTEGER,
      payout_amount INTEGER DEFAULT 0,
      settled_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Safe column additions for existing databases
  db.run(`ALTER TABLE users ADD COLUMN wallet_balance INTEGER DEFAULT 0`, () => {});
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

  db.run(`ALTER TABLE bets ADD COLUMN topic TEXT`, () => {});
  db.run(`ALTER TABLE bets ADD COLUMN option_a TEXT`, () => {});
  db.run(`ALTER TABLE bets ADD COLUMN option_b TEXT`, () => {});
  db.run(`ALTER TABLE bets ADD COLUMN fee_per_user INTEGER DEFAULT 100`, () => {});
  db.run(`ALTER TABLE bets ADD COLUMN user1_total_due INTEGER DEFAULT 600`, () => {});
  db.run(`ALTER TABLE bets ADD COLUMN user2_total_due INTEGER DEFAULT 600`, () => {});
  db.run(`ALTER TABLE bets ADD COLUMN outcome_summary TEXT`, () => {});

  db.run(`UPDATE deals SET created_at_ms = (strftime('%s', created_at) * 1000) WHERE created_at_ms IS NULL`, () => {});
});

function removeUploadedFileIfPresent(documentFilePath) {
  if (!documentFilePath || typeof documentFilePath !== 'string') return;
  const baseName = path.basename(documentFilePath);
  const fullPath = path.join(DEALS_FILES_DIR, baseName);
  fs.unlink(fullPath, () => {});
}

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

setInterval(() => {
  purgeExpiredPendingDeals((err, count) => {
    if (!err && count > 0) {
      console.log(`Purged ${count} expired PENDING deal(s) after 30 minutes.`);
    }
  });
}, 60 * 1000);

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

function getEatDateString(offsetDays = 0) {
  const eatDate = new Date(Date.now() + 3 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${eatDate.getUTCFullYear()}-${pad(eatDate.getUTCMonth() + 1)}-${pad(eatDate.getUTCDate())}`;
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
      req.destroy(new Error(`HTTPS request timed out after ${timeoutMs}ms (${parsedUrl.hostname})`));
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

// Fetch live, today's, or upcoming selectable fixtures so users don't need to know raw Fixture IDs
async function fetchSelectableFixtures(mode = 'live') {
  const normalizedMode = String(mode || 'live').trim().toLowerCase() === 'upcoming' ? 'upcoming' : 'live';
  const provider = (process.env.SPORTS_PROVIDER || '').trim().toLowerCase();
  const apiFootballKey = (process.env.SPORTS_API_KEY || '').trim();
  const footballDataToken = (process.env.FOOTBALL_DATA_TOKEN || '').trim();

  if (provider === 'football-data' || (!apiFootballKey && footballDataToken)) {
    if (!footballDataToken) {
      throw new Error('FOOTBALL_DATA_TOKEN is not configured on the server.');
    }
    const targetDate = normalizedMode === 'upcoming' ? getEatDateString(1) : getEatDateString(0);
    const resp = await httpsRequestJson(
      `https://api.football-data.org/v4/matches?dateFrom=${targetDate}&dateTo=${targetDate}`,
      {
        method: 'GET',
        headers: {
          'X-Auth-Token': footballDataToken,
          Accept: 'application/json'
        }
      }
    );
    if (resp.status < 200 || resp.status >= 300 || !Array.isArray(resp.data?.matches)) {
      throw new Error(resp.data?.message || 'Failed to load matches from football-data.org.');
    }

    return resp.data.matches
      .map((m) => {
        const rawStatus = String(m.status || 'SCHEDULED').toUpperCase();
        const isLive = ['IN_PLAY', 'PAUSED'].includes(rawStatus);
        return {
          fixture_id: String(m.id || ''),
          provider: 'football-data',
          league: m.competition?.name || 'Football',
          home_team: m.homeTeam?.name || 'Home',
          away_team: m.awayTeam?.name || 'Away',
          home_goals: Number(m.score?.fullTime?.home ?? m.score?.regularTime?.home ?? 0),
          away_goals: Number(m.score?.fullTime?.away ?? m.score?.regularTime?.away ?? 0),
          kickoff: m.utcDate || '',
          status: rawStatus,
          clock: m.minute ? `${m.minute}'` : rawStatus,
          is_live: isLive
        };
      })
      .filter((f) => f.fixture_id);
  }

  if (!apiFootballKey) {
    throw new Error('SPORTS_API_KEY (or FOOTBALL_DATA_TOKEN) is not configured yet on the server.');
  }

  const mapApiFootballItems = (items) =>
    (Array.isArray(items) ? items : [])
      .map((item) => {
        const shortStatus = String(item.fixture?.status?.short || 'NS').toUpperCase();
        const elapsed = item.fixture?.status?.elapsed;
        const isLive = ['1H', 'HT', '2H', 'ET', 'P', 'LIVE'].includes(shortStatus);
        const clock = ['FT', 'AET', 'PEN'].includes(shortStatus)
          ? shortStatus
          : elapsed
            ? `${elapsed}'`
            : shortStatus;

        return {
          fixture_id: String(item.fixture?.id || ''),
          provider: 'api-football',
          league: item.league?.name || 'Football',
          home_team: item.teams?.home?.name || 'Home',
          away_team: item.teams?.away?.name || 'Away',
          home_goals: Number(item.goals?.home ?? 0),
          away_goals: Number(item.goals?.away ?? 0),
          kickoff: item.fixture?.date || '',
          status: shortStatus,
          clock,
          is_live: isLive
        };
      })
      .filter((f) => f.fixture_id);

  if (normalizedMode === 'upcoming') {
    const tomorrowStr = getEatDateString(1);
    const upcomingResp = await httpsRequestJson(
      `https://v3.football.api-sports.io/fixtures?date=${encodeURIComponent(tomorrowStr)}&status=NS`,
      {
        method: 'GET',
        headers: {
          'x-apisports-key': apiFootballKey,
          Accept: 'application/json'
        }
      }
    );

    if (upcomingResp.status >= 200 && upcomingResp.status < 300) {
      const upcomingFixtures = mapApiFootballItems(upcomingResp.data?.response);
      if (upcomingFixtures.length > 0) {
        return upcomingFixtures.slice(0, 80);
      }
    }

    const todayStr = getEatDateString(0);
    const todayNsResp = await httpsRequestJson(
      `https://v3.football.api-sports.io/fixtures?date=${encodeURIComponent(todayStr)}&status=NS`,
      {
        method: 'GET',
        headers: {
          'x-apisports-key': apiFootballKey,
          Accept: 'application/json'
        }
      }
    );

    if (todayNsResp.status < 200 || todayNsResp.status >= 300) {
      throw new Error('Failed to load upcoming fixtures from sports API.');
    }

    return mapApiFootballItems(todayNsResp.data?.response).slice(0, 80);
  }

  const liveResp = await httpsRequestJson('https://v3.football.api-sports.io/fixtures?live=all', {
    method: 'GET',
    headers: {
      'x-apisports-key': apiFootballKey,
      Accept: 'application/json'
    }
  });

  if (liveResp.status >= 200 && liveResp.status < 300) {
    const liveFixtures = mapApiFootballItems(liveResp.data?.response);
    if (liveFixtures.length > 0) {
      return liveFixtures;
    }
  }

  const todayStr = getEatDateString(0);
  const todayResp = await httpsRequestJson(
    `https://v3.football.api-sports.io/fixtures?date=${encodeURIComponent(todayStr)}`,
    {
      method: 'GET',
      headers: {
        'x-apisports-key': apiFootballKey,
        Accept: 'application/json'
      }
    }
  );

  if (todayResp.status < 200 || todayResp.status >= 300) {
    throw new Error('Failed to load fixtures from sports API.');
  }

  return mapApiFootballItems(todayResp.data?.response).slice(0, 80);
}

// Fetch live fixture data (score, status, minute/clock) from API-Football or football-data.org
async function fetchLiveSportsFixture(fixtureId, preferredProvider) {
  const cleanId = String(fixtureId || '').trim();
  if (!cleanId) {
    throw new Error('Fixture ID is required to fetch live match updates.');
  }

  const provider = (preferredProvider || process.env.SPORTS_PROVIDER || '').trim().toLowerCase();
  const apiFootballKey = (process.env.SPORTS_API_KEY || '').trim();
  const footballDataToken = (process.env.FOOTBALL_DATA_TOKEN || '').trim();

  if (provider === 'football-data' || (!apiFootballKey && footballDataToken)) {
    if (!footballDataToken) {
      throw new Error('FOOTBALL_DATA_TOKEN is not configured on the server.');
    }
    const resp = await httpsRequestJson(`https://api.football-data.org/v4/matches/${encodeURIComponent(cleanId)}`, {
      method: 'GET',
      headers: {
        'X-Auth-Token': footballDataToken,
        Accept: 'application/json'
      }
    });
    if (resp.status < 200 || resp.status >= 300 || !resp.data?.id) {
      throw new Error(resp.data?.message || `Failed to fetch match ${cleanId} from football-data.org.`);
    }
    const m = resp.data;
    const rawStatus = String(m.status || 'SCHEDULED').toUpperCase();
    const isFinished = rawStatus === 'FINISHED';
    const homeGoals = Number(m.score?.fullTime?.home ?? m.score?.regularTime?.home ?? 0);
    const awayGoals = Number(m.score?.fullTime?.away ?? m.score?.regularTime?.away ?? 0);

    return {
      provider: 'football-data',
      homeTeam: m.homeTeam?.name || null,
      awayTeam: m.awayTeam?.name || null,
      matchStatus: rawStatus,
      matchClock: m.minute ? `${m.minute}'` : rawStatus,
      homeGoals,
      awayGoals,
      isFullTime: isFinished
    };
  }

  if (!apiFootballKey) {
    throw new Error('SPORTS_API_KEY (or FOOTBALL_DATA_TOKEN) is not configured yet in Render.');
  }

  const resp = await httpsRequestJson(`https://v3.football.api-sports.io/fixtures?id=${encodeURIComponent(cleanId)}`, {
    method: 'GET',
    headers: {
      'x-apisports-key': apiFootballKey,
      Accept: 'application/json'
    }
  });

  const item = resp.data?.response?.[0];
  if (resp.status < 200 || resp.status >= 300 || !item) {
    throw new Error(`Fixture #${cleanId} not found in live sports API.`);
  }

  const shortStatus = String(item.fixture?.status?.short || 'NS').toUpperCase();
  const elapsed = item.fixture?.status?.elapsed;
  const clock = ['FT', 'AET', 'PEN'].includes(shortStatus)
    ? shortStatus
    : elapsed
      ? `${elapsed}'`
      : shortStatus;

  const isFullTime = ['FT', 'AET', 'PEN'].includes(shortStatus);
  const homeGoals = Number(item.goals?.home ?? 0);
  const awayGoals = Number(item.goals?.away ?? 0);

  return {
    provider: 'api-football',
    homeTeam: item.teams?.home?.name || null,
    awayTeam: item.teams?.away?.name || null,
    matchStatus: shortStatus,
    matchClock: clock,
    homeGoals,
    awayGoals,
    isFullTime
  };
}

// Settle a sports bet once Full-Time goals are verified
function settleSportsBetRecord(bet, homeGoals, awayGoals, callback) {
  const stake = Number(bet.stake || 500);
  const totalPot = stake * 2;
  const settledAt = new Date().toISOString();

  let outcome = 'DRAW';
  if (homeGoals > awayGoals) outcome = 'HOME';
  else if (awayGoals > homeGoals) outcome = 'AWAY';

  if (outcome === 'DRAW') {
    if (bet.user1_id) {
      db.run(`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`, [stake, bet.user1_id]);
    }
    if (bet.user2_id) {
      db.run(`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`, [stake, bet.user2_id]);
    }
    db.run(
      `UPDATE sports_bets
       SET status = 'REFUNDED_DRAW', home_goals = ?, away_goals = ?, payout_amount = 0, settled_at = ?
       WHERE id = ?`,
      [homeGoals, awayGoals, settledAt, bet.id],
      (err) => callback(err, { outcome: 'DRAW', homeGoals, awayGoals, payoutAmount: 0, winnerId: null })
    );
    return;
  }

  const winnerId = String(bet.user1_pick).toUpperCase() === outcome ? bet.user1_id : bet.user2_id;
  if (winnerId) {
    db.run(`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`, [totalPot, winnerId]);
  }

  db.run(
    `UPDATE sports_bets
     SET status = 'SETTLED', home_goals = ?, away_goals = ?, winner_id = ?, payout_amount = ?, settled_at = ?
     WHERE id = ?`,
    [homeGoals, awayGoals, winnerId, winnerId ? totalPot : 0, settledAt, bet.id],
    (err) => callback(err, { outcome, homeGoals, awayGoals, payoutAmount: winnerId ? totalPot : 0, winnerId })
  );
}

// Background poller every 2 minutes for ACTIVE sports bets when a sports API key is set
setInterval(() => {
  if (!(process.env.SPORTS_API_KEY || '').trim() && !(process.env.FOOTBALL_DATA_TOKEN || '').trim()) return;

  db.all(`SELECT * FROM sports_bets WHERE status = 'ACTIVE'`, [], async (err, rows) => {
    if (err || !rows || !rows.length) return;
    for (const bet of rows) {
      try {
        const live = await fetchLiveSportsFixture(bet.fixture_id, bet.sport_provider);
        const nowIso = new Date().toISOString();
        db.run(
          `UPDATE sports_bets
           SET home_team = COALESCE(?, home_team), away_team = COALESCE(?, away_team),
               match_status = ?, match_clock = ?, home_goals = ?, away_goals = ?, last_live_sync = ?
           WHERE id = ?`,
          [live.homeTeam, live.awayTeam, live.matchStatus, live.matchClock, live.homeGoals, live.awayGoals, nowIso, bet.id]
        );

        if (live.isFullTime && bet.user1_paid && bet.user2_paid) {
          settleSportsBetRecord({ ...bet, home_goals: live.homeGoals, away_goals: live.awayGoals }, live.homeGoals, live.awayGoals, (sErr, res) => {
            if (!sErr) {
              console.log(`Auto-settled Sports Bet #${bet.id} (${live.homeGoals}-${live.awayGoals}) -> Winner: ${res.winnerId || 'DRAW'}`);
            }
          });
        }
      } catch (e) {
        console.error(`Live sync error on Sports Bet #${bet.id}:`, e.message);
      }
    }
  });
}, 2 * 60 * 1000);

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
          password_hash, passport_photo, id_photo, plan_type, wallet_balance
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'NONE', 0)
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
            plan_type: 'NONE',
            wallet_balance: 0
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
        plan_type: user.plan_type || 'NONE',
        wallet_balance: Number(user.wallet_balance || 0)
      };

      const token = jwt.sign({ id: user.id, username: user.username, email: user.email }, JWT_SECRET, {
        expiresIn: '7d'
      });

      res.json({ message: 'Login successful.', token, user: safeUser });
    }
  );
});

// Get Current User Profile, Plan Status & Winnings Wallet
app.get('/api/auth/me', authenticateToken, (req, res) => {
  db.get(
    'SELECT id, full_name, username, email, dob, sex, home_address, plan_type, wallet_balance, mpesa_receipt FROM users WHERE id = ?',
    [req.user.id],
    (err, user) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!user) return res.status(404).json({ error: 'User not found.' });
      res.json({
        user: {
          ...user,
          plan_type: user.plan_type || 'NONE',
          wallet_balance: Number(user.wallet_balance || 0)
        }
      });
    }
  );
});

// ==================== WALLET WITHDRAWAL (DARAJA B2C) ====================
function refundFailedWithdrawal(withdrawalId, callback) {
  db.get(`SELECT * FROM withdrawals WHERE id = ?`, [withdrawalId], (err, row) => {
    if (err || !row || row.status === 'COMPLETED' || row.status === 'REFUNDED') {
      if (callback) callback();
      return;
    }
    db.run(
      `UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`,
      [Number(row.amount || 0), row.user_id],
      () => {
        db.run(
          `UPDATE withdrawals SET status = 'REFUNDED', completed_at = ? WHERE id = ?`,
          [new Date().toISOString(), withdrawalId],
          () => {
            if (callback) callback();
          }
        );
      }
    );
  });
}

app.post('/api/wallet/withdraw', authenticateToken, async (req, res) => {
  const amount = Math.round(Number(req.body.amount));
  const phone = normalizeKenyaPhone(req.body.phone);

  if (Number.isNaN(amount) || amount < MIN_WITHDRAWAL_KES) {
    return res.status(400).json({ error: `Enter a valid withdrawal amount (minimum KES ${MIN_WITHDRAWAL_KES}).` });
  }
  if (!phone) {
    return res.status(400).json({ error: 'Enter a valid Kenyan M-Pesa phone number (e.g. 0712345678).' });
  }

  const initiatorName = (process.env.MPESA_B2C_INITIATOR_NAME || '').trim();
  const securityCredential = (process.env.MPESA_SECURITY_CREDENTIAL || '').trim();
  const b2cShortcode = (process.env.MPESA_B2C_SHORTCODE || process.env.MPESA_SHORTCODE || '').trim();
  const resultUrl = (process.env.MPESA_B2C_RESULT_URL || '').trim();
  const timeoutUrl = (process.env.MPESA_B2C_TIMEOUT_URL || resultUrl).trim();
  const commandId = (process.env.MPESA_B2C_COMMAND_ID || 'BusinessPayment').trim();

  if (!initiatorName || !securityCredential || !b2cShortcode || !resultUrl) {
    return res.status(503).json({
      error: 'M-Pesa B2C withdrawal credentials are not configured yet on the server.'
    });
  }

  // Atomically reserve balance only if wallet_balance >= amount
  db.run(
    `UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ? AND COALESCE(wallet_balance, 0) >= ?`,
    [amount, req.user.id, amount],
    async function (updErr) {
      if (updErr) return res.status(500).json({ error: updErr.message });
      if (this.changes === 0) {
        return res.status(400).json({ error: 'Insufficient Winnings Wallet balance for this withdrawal.' });
      }

      db.run(
        `INSERT INTO withdrawals (user_id, phone, amount, status) VALUES (?, ?, ?, 'PENDING')`,
        [req.user.id, phone, amount],
        async function (insErr) {
          if (insErr) {
            db.run(`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`, [amount, req.user.id]);
            return res.status(500).json({ error: insErr.message });
          }

          const withdrawalId = this.lastID;
          try {
            const { token, baseUrl } = await getDarajaAccessToken();
            const b2cUrl =
              (process.env.MPESA_ENV || 'sandbox').trim().toLowerCase() === 'live'
                ? `${baseUrl}/mpesa/b2c/v1/paymentrequest`
                : `${baseUrl}/mpesa/b2c/v3/paymentrequest`;

            const b2cResp = await httpsRequestJson(b2cUrl, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
              },
              body: {
                OriginatorConversationID: `WD-${withdrawalId}-${Date.now()}`,
                InitiatorName: initiatorName,
                SecurityCredential: securityCredential,
                CommandID: commandId,
                Amount: amount,
                PartyA: b2cShortcode,
                PartyB: phone,
                Remarks: `Deals Poa Winnings Withdrawal #${withdrawalId}`,
                QueueTimeOutURL: timeoutUrl,
                ResultURL: resultUrl,
                Occasion: `Withdrawal-${withdrawalId}`
              }
            });

            const b2cData = b2cResp.data || {};
            if (b2cResp.status < 200 || b2cResp.status >= 300 || (b2cData.ResponseCode && b2cData.ResponseCode !== '0')) {
              refundFailedWithdrawal(withdrawalId, () => {
                res.status(400).json({
                  error: b2cData.errorMessage || b2cData.ResponseDescription || 'B2C payout rejected; balance refunded.'
                });
              });
              return;
            }

            db.run(
              `UPDATE withdrawals
               SET originator_conversation_id = ?, conversation_id = ?, status = 'PROCESSING'
               WHERE id = ?`,
              [b2cData.OriginatorConversationID || null, b2cData.ConversationID || null, withdrawalId]
            );

            res.json({
              message: `Withdrawal of KES ${amount} to ${phone} is processing via M-Pesa B2C. Your wallet balance has been updated.`
            });
          } catch (b2cErr) {
            refundFailedWithdrawal(withdrawalId, () => {
              res.status(502).json({
                error: `${b2cErr.message}. Your wallet balance has been refunded.`
              });
            });
          }
        }
      );
    }
  );
});

app.post('/api/mpesa/b2c/result', (req, res) => {
  console.log('MPESA B2C RESULT RECEIVED:', JSON.stringify(req.body));
  const result = req.body?.Result;
  if (result) {
    const convId = result.ConversationID;
    const origConvId = result.OriginatorConversationID;
    const resultCode = Number(result.ResultCode);
    const resultDesc = result.ResultDesc || '';
    const params = result.ResultParameters?.ResultParameter || [];
    const receipt = params.find((p) => p.Key === 'TransactionReceipt')?.Value || null;

    db.get(
      `SELECT * FROM withdrawals WHERE conversation_id = ? OR originator_conversation_id = ?`,
      [convId || '', origConvId || ''],
      (err, row) => {
        if (row) {
          if (resultCode === 0) {
            db.run(
              `UPDATE withdrawals
               SET status = 'COMPLETED', mpesa_receipt = ?, completed_at = ?
               WHERE id = ?`,
              [receipt, new Date().toISOString(), row.id]
            );
          } else {
            db.run(
              `UPDATE withdrawals SET status = 'FAILED', failure_reason = ? WHERE id = ?`,
              [resultDesc, row.id],
              () => refundFailedWithdrawal(row.id)
            );
          }
        }
      }
    );
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

app.post('/api/mpesa/b2c/timeout', (req, res) => {
  console.log('MPESA B2C TIMEOUT RECEIVED:', JSON.stringify(req.body));
  const result = req.body?.Result || req.body;
  const convId = result?.ConversationID;
  const origConvId = result?.OriginatorConversationID;
  if (convId || origConvId) {
    db.get(
      `SELECT id FROM withdrawals WHERE conversation_id = ? OR originator_conversation_id = ?`,
      [convId || '', origConvId || ''],
      (err, row) => {
        if (row) {
          db.run(
            `UPDATE withdrawals SET status = 'TIMEOUT', failure_reason = 'M-Pesa B2C queue timeout' WHERE id = ?`,
            [row.id],
            () => refundFailedWithdrawal(row.id)
          );
        }
      }
    );
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

// ==================== DEALS ROUTES ====================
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

// ==================== 1. SPORTS BETTING ROUTES (FIXTURE PICKER + LIVE API + FT SETTLEMENT) ====================
app.get('/api/sports/fixtures', authenticateToken, async (req, res) => {
  try {
    const mode = String(req.query.mode || 'live').trim().toLowerCase() === 'upcoming' ? 'upcoming' : 'live';
    const fixtures = await fetchSelectableFixtures(mode);
    res.json({ mode, fixtures });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/sports-bets', authenticateToken, (req, res) => {
  db.all(`SELECT * FROM sports_bets ORDER BY id DESC`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ sports_bets: rows || [] });
  });
});

app.post('/api/sports-bets', authenticateToken, async (req, res) => {
  try {
    const fixtureId = String(req.body.fixture_id || '').trim();
    let homeTeam = String(req.body.home_team || '').trim();
    let awayTeam = String(req.body.away_team || '').trim();
    const pick = String(req.body.pick || 'HOME').trim().toUpperCase();
    const stake = Math.round(Number(req.body.stake || 500));
    const phone = normalizeKenyaPhone(req.body.phone);
    const provider = String(req.body.sport_provider || process.env.SPORTS_PROVIDER || 'api-football').trim().toLowerCase();

    if (!fixtureId) {
      return res.status(400).json({ error: 'Select a match from the dropdown or enter a Fixture ID.' });
    }
    if (!['HOME', 'AWAY'].includes(pick)) {
      return res.status(400).json({ error: 'Pick must be HOME or AWAY.' });
    }
    if (Number.isNaN(stake) || stake < 10) {
      return res.status(400).json({ error: 'Enter a valid stake amount (minimum KES 10).' });
    }
    if (!phone) {
      return res.status(400).json({ error: 'Enter a valid Kenyan M-Pesa number.' });
    }

    let initialLive = null;
    try {
      initialLive = await fetchLiveSportsFixture(fixtureId, provider);
      if (!homeTeam && initialLive.homeTeam) homeTeam = initialLive.homeTeam;
      if (!awayTeam && initialLive.awayTeam) awayTeam = initialLive.awayTeam;
    } catch (liveErr) {
      if (!homeTeam || !awayTeam) {
        return res.status(400).json({
          error: `${liveErr.message} Enter Home Team and Away Team manually or check your Fixture ID.`
        });
      }
    }

    db.get('SELECT id, full_name, username, plan_type FROM users WHERE id = ?', [req.user.id], async (uErr, user) => {
      if (uErr || !user) return res.status(404).json({ error: 'User not found.' });

      const feeCharged = user.plan_type === 'LIFETIME' ? 0 : BET_ENTRY_FEE;
      const totalDue = stake + feeCharged;

      db.run(
        `INSERT INTO sports_bets (
          sport_provider, fixture_id, home_team, away_team, stake, fee_per_user,
          user1_id, user1_name, user1_pick, user1_total_due, user1_paid,
          match_status, match_clock, home_goals, away_goals, last_live_sync, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'PENDING_DEPOSIT')`,
        [
          initialLive?.provider || provider,
          fixtureId,
          homeTeam,
          awayTeam,
          stake,
          BET_ENTRY_FEE,
          user.id,
          user.full_name || user.username,
          pick,
          totalDue,
          initialLive?.matchStatus || 'NS',
          initialLive?.matchClock || 'NS',
          initialLive?.homeGoals ?? 0,
          initialLive?.awayGoals ?? 0,
          initialLive ? new Date().toISOString() : null
        ],
        async function (insErr) {
          if (insErr) return res.status(500).json({ error: insErr.message });

          const betId = this.lastID;
          try {
            const { token, baseUrl } = await getDarajaAccessToken();
            const shortcode = (process.env.MPESA_SHORTCODE || '').trim();
            const partyB = (process.env.MPESA_PARTYB || shortcode).trim();
            const passkey = (process.env.MPESA_PASSKEY || '').trim();
            const callbackUrl = (process.env.MPESA_CALLBACK_URL || '').trim();
            const txType = (process.env.MPESA_TX_TYPE || 'CustomerBuyGoodsOnline').trim();
            const timestamp = getEatTimestamp();
            const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

            const stkResponse = await httpsRequestJson(`${baseUrl}/mpesa/stkpush/v1/processrequest`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
              },
              body: {
                BusinessShortCode: shortcode,
                Password: password,
                Timestamp: timestamp,
                TransactionType: txType,
                Amount: totalDue,
                PartyA: phone,
                PartyB: partyB,
                PhoneNumber: phone,
                CallBackURL: callbackUrl,
                AccountReference: `SBET1-${betId}`,
                TransactionDesc: `Sports Bet #${betId} (Fee KES ${feeCharged} + Stake KES ${stake})`
              }
            });

            const stkData = stkResponse.data || {};
            if (stkResponse.status < 200 || stkResponse.status >= 300 || stkData.ResponseCode !== '0') {
              return res.status(400).json({
                error: stkData.errorMessage || stkData.ResponseDescription || 'Failed to initiate M-Pesa prompt.',
                bet_id: betId
              });
            }

            if (stkData.CheckoutRequestID) {
              db.run(`UPDATE sports_bets SET user1_checkout_id = ? WHERE id = ?`, [stkData.CheckoutRequestID, betId]);
            }

            res.status(201).json({
              message: `Sports Bet #${betId} created (${homeTeam} vs ${awayTeam}). M-Pesa prompt sent to ${phone} for KES ${totalDue}.`,
              bet_id: betId
            });
          } catch (stkErr) {
            res.status(500).json({ error: stkErr.message, bet_id: betId });
          }
        }
      );
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sports-bets/:id/join', authenticateToken, async (req, res) => {
  try {
    const betId = Number(req.params.id);
    const phone = normalizeKenyaPhone(req.body.phone);

    if (!phone) {
      return res.status(400).json({ error: 'Enter a valid Kenyan M-Pesa number.' });
    }

    db.get('SELECT * FROM sports_bets WHERE id = ?', [betId], async (err, bet) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!bet) return res.status(404).json({ error: 'Sports bet not found.' });
      if (bet.status === 'SETTLED' || bet.status === 'REFUNDED_DRAW') {
        return res.status(409).json({ error: 'This sports bet is already settled.' });
      }
      if (Number(bet.user1_id) === Number(req.user.id)) {
        return res.status(400).json({ error: 'You cannot take both sides of your own sports bet.' });
      }
      if (bet.user2_id && bet.user2_paid) {
        return res.status(409).json({ error: 'Opponent seat is already filled and paid.' });
      }

      db.get('SELECT id, full_name, username, plan_type FROM users WHERE id = ?', [req.user.id], async (uErr, user) => {
        if (uErr || !user) return res.status(404).json({ error: 'User not found.' });

        const opposingPick = String(bet.user1_pick).toUpperCase() === 'HOME' ? 'AWAY' : 'HOME';
        const stake = Number(bet.stake || 500);
        const feeCharged = user.plan_type === 'LIFETIME' ? 0 : BET_ENTRY_FEE;
        const totalDue = stake + feeCharged;

        try {
          const { token, baseUrl } = await getDarajaAccessToken();
          const shortcode = (process.env.MPESA_SHORTCODE || '').trim();
          const partyB = (process.env.MPESA_PARTYB || shortcode).trim();
          const passkey = (process.env.MPESA_PASSKEY || '').trim();
          const callbackUrl = (process.env.MPESA_CALLBACK_URL || '').trim();
          const txType = (process.env.MPESA_TX_TYPE || 'CustomerBuyGoodsOnline').trim();
          const timestamp = getEatTimestamp();
          const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

          const stkResponse = await httpsRequestJson(`${baseUrl}/mpesa/stkpush/v1/processrequest`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json'
            },
            body: {
              BusinessShortCode: shortcode,
              Password: password,
              Timestamp: timestamp,
              TransactionType: txType,
              Amount: totalDue,
              PartyA: phone,
              PartyB: partyB,
              PhoneNumber: phone,
              CallBackURL: callbackUrl,
              AccountReference: `SBET2-${betId}`,
              TransactionDesc: `Join Sports Bet #${betId} (Fee KES ${feeCharged} + Stake KES ${stake})`
            }
          });

          const stkData = stkResponse.data || {};
          if (stkResponse.status < 200 || stkResponse.status >= 300 || stkData.ResponseCode !== '0') {
            return res.status(400).json({
              error: stkData.errorMessage || stkData.ResponseDescription || 'Failed to send M-Pesa prompt.'
            });
          }

          db.run(
            `UPDATE sports_bets
             SET user2_id = ?, user2_name = ?, user2_pick = ?, user2_total_due = ?, user2_checkout_id = ?
             WHERE id = ?`,
            [user.id, user.full_name || user.username, opposingPick, totalDue, stkData.CheckoutRequestID || null, betId]
          );

          res.json({
            message: `M-Pesa prompt sent to ${phone} for KES ${totalDue} (${opposingPick}). Enter your PIN to lock in the KES ${stake * 2} pot!`
          });
        } catch (stkErr) {
          res.status(500).json({ error: stkErr.message });
        }
      });
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fetch live match score & clock from the sports API; auto-settles once Full-Time is reached
app.get('/api/sports-bets/:id/live', authenticateToken, async (req, res) => {
  const betId = Number(req.params.id);

  db.get('SELECT * FROM sports_bets WHERE id = ?', [betId], async (err, bet) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!bet) return res.status(404).json({ error: 'Sports bet not found.' });

    try {
      const live = await fetchLiveSportsFixture(bet.fixture_id, bet.sport_provider);
      const nowIso = new Date().toISOString();

      db.run(
        `UPDATE sports_bets
         SET home_team = COALESCE(?, home_team), away_team = COALESCE(?, away_team),
             match_status = ?, match_clock = ?, home_goals = ?, away_goals = ?, last_live_sync = ?
         WHERE id = ?`,
        [live.homeTeam, live.awayTeam, live.matchStatus, live.matchClock, live.homeGoals, live.awayGoals, nowIso, betId]
      );

      const updatedBet = {
        ...bet,
        home_team: live.homeTeam || bet.home_team,
        away_team: live.awayTeam || bet.away_team,
        match_status: live.matchStatus,
        match_clock: live.matchClock,
        home_goals: live.homeGoals,
        away_goals: live.awayGoals,
        last_live_sync: nowIso
      };

      if (live.isFullTime && bet.user1_paid && bet.user2_paid && !['SETTLED', 'REFUNDED_DRAW'].includes(bet.status)) {
        settleSportsBetRecord(updatedBet, live.homeGoals, live.awayGoals, (sErr, sRes) => {
          if (sErr) return res.status(500).json({ error: sErr.message });
          res.json({
            bet: { ...updatedBet, status: sRes.outcome === 'DRAW' ? 'REFUNDED_DRAW' : 'SETTLED', payout_amount: sRes.payoutAmount },
            settled: true,
            message:
              sRes.outcome === 'DRAW'
                ? `Full-Time ${live.homeGoals}-${live.awayGoals} ended in a DRAW. Stakes refunded.`
                : `Full-Time ${live.homeGoals}-${live.awayGoals}! Winner credited KES ${sRes.payoutAmount}.`
          });
        });
        return;
      }

      res.json({
        bet: updatedBet,
        settled: false,
        message: live.isFullTime
          ? `Match is Full-Time (${live.homeGoals}-${live.awayGoals}). Both deposits are required before payout.`
          : `Live update (${live.matchClock}): ${updatedBet.home_team} ${live.homeGoals} - ${live.awayGoals} ${updatedBet.away_team}`
      });
    } catch (apiErr) {
      res.status(502).json({ error: apiErr.message });
    }
  });
});

// Settle Sports Bet (uses live API Full-Time result or explicit full-time goals if no sports API key is configured)
app.post('/api/sports-bets/:id/settle', authenticateToken, async (req, res) => {
  const betId = Number(req.params.id);

  db.get('SELECT * FROM sports_bets WHERE id = ?', [betId], async (err, bet) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!bet) return res.status(404).json({ error: 'Sports bet not found.' });
    if (bet.status === 'SETTLED' || bet.status === 'REFUNDED_DRAW') {
      return res.status(409).json({ error: `Sports bet #${betId} is already ${bet.status}.` });
    }
    if (!bet.user1_paid || !bet.user2_paid) {
      return res.status(400).json({ error: 'Both users must deposit their stake before settlement.' });
    }

    const hasSportsKey = Boolean((process.env.SPORTS_API_KEY || '').trim() || (process.env.FOOTBALL_DATA_TOKEN || '').trim());
    let homeGoals = req.body.home_goals !== undefined && req.body.home_goals !== '' ? Number(req.body.home_goals) : null;
    let awayGoals = req.body.away_goals !== undefined && req.body.away_goals !== '' ? Number(req.body.away_goals) : null;

    if (hasSportsKey) {
      try {
        const live = await fetchLiveSportsFixture(bet.fixture_id, bet.sport_provider);
        if (!live.isFullTime) {
          return res.status(400).json({
            error: `Match is not Full-Time yet (status: ${live.matchClock}). Settlement only runs after Full-Time.`
          });
        }
        homeGoals = live.homeGoals;
        awayGoals = live.awayGoals;
      } catch (apiErr) {
        return res.status(502).json({ error: 'Live match API check failed: ' + apiErr.message });
      }
    }

    if (homeGoals === null || awayGoals === null || Number.isNaN(homeGoals) || Number.isNaN(awayGoals)) {
      return res.status(400).json({
        error: 'Configure SPORTS_API_KEY for automatic Full-Time results, or enter Full-Time home and away goals.'
      });
    }

    settleSportsBetRecord(bet, Math.round(homeGoals), Math.round(awayGoals), (sErr, result) => {
      if (sErr) return res.status(500).json({ error: sErr.message });
      const totalPot = Number(bet.stake || 500) * 2;
      res.json({
        message:
          result.outcome === 'DRAW'
            ? `Full-Time ${homeGoals}-${awayGoals} ended in a DRAW. Stakes refunded to user wallets.`
            : `Full-Time ${homeGoals}-${awayGoals}! Winner credited KES ${totalPot} to their wallet.`
      });
    });
  });
});

// ==================== 2. ANY-TOPIC 1v1 BETTING ROUTES ====================
app.get('/api/bets', authenticateToken, (req, res) => {
  db.all(`SELECT * FROM bets ORDER BY id DESC`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ bets: rows || [] });
  });
});

app.post('/api/bets', authenticateToken, async (req, res) => {
  try {
    const topic = String(req.body.topic || '').trim();
    const optionA = String(req.body.option_a || '').trim();
    const optionB = String(req.body.option_b || '').trim();
    const stake = Math.round(Number(req.body.stake || 500));
    const phone = normalizeKenyaPhone(req.body.phone);

    if (!topic || !optionA || !optionB) {
      return res.status(400).json({ error: 'Enter the bet topic, User 1 prediction, and User 2 prediction.' });
    }
    if (Number.isNaN(stake) || stake < 10) {
      return res.status(400).json({ error: 'Enter a valid stake amount (minimum KES 10).' });
    }
    if (!phone) {
      return res.status(400).json({ error: 'Enter a valid Kenyan M-Pesa number.' });
    }

    db.get('SELECT id, full_name, username, plan_type FROM users WHERE id = ?', [req.user.id], async (uErr, user) => {
      if (uErr || !user) return res.status(404).json({ error: 'User not found.' });

      const feeCharged = user.plan_type === 'LIFETIME' ? 0 : BET_ENTRY_FEE;
      const totalDue = stake + feeCharged;

      db.run(
        `INSERT INTO bets (
          topic, option_a, option_b, stake, fee_per_user,
          user1_id, user1_name, user1_pick, user1_total_due, user1_paid, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'OPTION_A', ?, 0, 'PENDING_DEPOSIT')`,
        [topic, optionA, optionB, stake, BET_ENTRY_FEE, user.id, user.full_name || user.username, totalDue],
        async function (insErr) {
          if (insErr) return res.status(500).json({ error: insErr.message });

          const betId = this.lastID;
          try {
            const { token, baseUrl } = await getDarajaAccessToken();
            const shortcode = (process.env.MPESA_SHORTCODE || '').trim();
            const partyB = (process.env.MPESA_PARTYB || shortcode).trim();
            const passkey = (process.env.MPESA_PASSKEY || '').trim();
            const callbackUrl = (process.env.MPESA_CALLBACK_URL || '').trim();
            const txType = (process.env.MPESA_TX_TYPE || 'CustomerBuyGoodsOnline').trim();
            const timestamp = getEatTimestamp();
            const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

            const stkResponse = await httpsRequestJson(`${baseUrl}/mpesa/stkpush/v1/processrequest`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
              },
              body: {
                BusinessShortCode: shortcode,
                Password: password,
                Timestamp: timestamp,
                TransactionType: txType,
                Amount: totalDue,
                PartyA: phone,
                PartyB: partyB,
                PhoneNumber: phone,
                CallBackURL: callbackUrl,
                AccountReference: `BET1-${betId}`,
                TransactionDesc: `Bet #${betId} (Fee KES ${feeCharged} + Stake KES ${stake})`
              }
            });

            const stkData = stkResponse.data || {};
            if (stkResponse.status < 200 || stkResponse.status >= 300 || stkData.ResponseCode !== '0') {
              return res.status(400).json({
                error: stkData.errorMessage || stkData.ResponseDescription || 'Failed to initiate M-Pesa prompt.',
                bet_id: betId
              });
            }

            if (stkData.CheckoutRequestID) {
              db.run(`UPDATE bets SET user1_checkout_id = ? WHERE id = ?`, [stkData.CheckoutRequestID, betId]);
            }

            res.status(201).json({
              message: `Bet #${betId} created! M-Pesa prompt sent to ${phone} for KES ${totalDue} (KES ${feeCharged} fee + KES ${stake} stake).`,
              bet_id: betId
            });
          } catch (stkErr) {
            res.status(500).json({ error: stkErr.message, bet_id: betId });
          }
        }
      );
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bets/:id/join', authenticateToken, async (req, res) => {
  try {
    const betId = Number(req.params.id);
    const phone = normalizeKenyaPhone(req.body.phone);

    if (!phone) {
      return res.status(400).json({ error: 'Enter a valid Kenyan M-Pesa number.' });
    }

    db.get('SELECT * FROM bets WHERE id = ?', [betId], async (err, bet) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!bet) return res.status(404).json({ error: 'Bet not found.' });
      if (bet.status === 'SETTLED' || bet.status === 'REFUNDED_TIE') {
        return res.status(409).json({ error: 'This bet is already settled.' });
      }
      if (Number(bet.user1_id) === Number(req.user.id)) {
        return res.status(400).json({ error: 'You cannot bet against yourself.' });
      }
      if (bet.user2_id && bet.user2_paid) {
        return res.status(409).json({ error: 'Another user has already joined and paid for this bet.' });
      }

      db.get('SELECT id, full_name, username, plan_type FROM users WHERE id = ?', [req.user.id], async (uErr, user) => {
        if (uErr || !user) return res.status(404).json({ error: 'User not found.' });

        const stake = Number(bet.stake || 500);
        const feeCharged = user.plan_type === 'LIFETIME' ? 0 : BET_ENTRY_FEE;
        const totalDue = stake + feeCharged;

        try {
          const { token, baseUrl } = await getDarajaAccessToken();
          const shortcode = (process.env.MPESA_SHORTCODE || '').trim();
          const partyB = (process.env.MPESA_PARTYB || shortcode).trim();
          const passkey = (process.env.MPESA_PASSKEY || '').trim();
          const callbackUrl = (process.env.MPESA_CALLBACK_URL || '').trim();
          const txType = (process.env.MPESA_TX_TYPE || 'CustomerBuyGoodsOnline').trim();
          const timestamp = getEatTimestamp();
          const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

          const stkResponse = await httpsRequestJson(`${baseUrl}/mpesa/stkpush/v1/processrequest`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json'
            },
            body: {
              BusinessShortCode: shortcode,
              Password: password,
              Timestamp: timestamp,
              TransactionType: txType,
              Amount: totalDue,
              PartyA: phone,
              PartyB: partyB,
              PhoneNumber: phone,
              CallBackURL: callbackUrl,
              AccountReference: `BET2-${betId}`,
              TransactionDesc: `Join Bet #${betId} (Fee KES ${feeCharged} + Stake KES ${stake})`
            }
          });

          const stkData = stkResponse.data || {};
          if (stkResponse.status < 200 || stkResponse.status >= 300 || stkData.ResponseCode !== '0') {
            return res.status(400).json({
              error: stkData.errorMessage || stkData.ResponseDescription || 'Failed to send M-Pesa prompt.'
            });
          }

          db.run(
            `UPDATE bets
             SET user2_id = ?, user2_name = ?, user2_pick = 'OPTION_B', user2_total_due = ?, user2_checkout_id = ?
             WHERE id = ?`,
            [user.id, user.full_name || user.username, totalDue, stkData.CheckoutRequestID || null, betId]
          );

          res.json({
            message: `M-Pesa prompt sent to ${phone} for KES ${totalDue}. Enter your PIN to lock in the KES ${stake * 2} pot!`
          });
        } catch (stkErr) {
          res.status(500).json({ error: stkErr.message });
        }
      });
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bets/:id/settle', authenticateToken, (req, res) => {
  const betId = Number(req.params.id);
  const winnerSide = String(req.body.winner_side || '').trim().toUpperCase();
  const outcomeSummary = String(req.body.outcome_summary || '').trim();

  if (!['OPTION_A', 'OPTION_B', 'TIE'].includes(winnerSide)) {
    return res.status(400).json({ error: 'Choose OPTION_A, OPTION_B, or TIE to settle the bet.' });
  }

  db.get('SELECT * FROM bets WHERE id = ?', [betId], (err, bet) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!bet) return res.status(404).json({ error: 'Bet not found.' });
    if (bet.status === 'SETTLED' || bet.status === 'REFUNDED_TIE') {
      return res.status(409).json({ error: `Bet #${betId} is already ${bet.status}.` });
    }
    if (!bet.user1_paid || !bet.user2_paid) {
      return res.status(400).json({ error: 'Both users must complete their M-Pesa deposit before settling.' });
    }

    const isParticipant =
      Number(bet.user1_id) === Number(req.user.id) ||
      Number(bet.user2_id) === Number(req.user.id);
    if (!isParticipant) {
      return res.status(403).json({ error: 'Only the two bettors on this bet can settle the outcome.' });
    }

    const stake = Number(bet.stake || 500);
    const totalPot = stake * 2;
    const settledAt = new Date().toISOString();

    if (winnerSide === 'TIE') {
      db.run(`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`, [stake, bet.user1_id]);
      db.run(`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`, [stake, bet.user2_id]);
      const summary = outcomeSummary || 'Event ended in a Tie / Void — stakes refunded.';
      db.run(
        `UPDATE bets SET status = 'REFUNDED_TIE', outcome_summary = ?, payout_amount = 0, settled_at = ? WHERE id = ?`,
        [summary, settledAt, betId],
        (uErr) => {
          if (uErr) return res.status(500).json({ error: uErr.message });
          res.json({
            message: `Bet #${betId} settled as a TIE. Both users had their KES ${stake} stake refunded to their wallet.`
          });
        }
      );
      return;
    }

    const winnerId = winnerSide === 'OPTION_A' ? bet.user1_id : bet.user2_id;
    const winnerName = winnerSide === 'OPTION_A' ? bet.user1_name : bet.user2_name;
    const winningPrediction = winnerSide === 'OPTION_A' ? bet.option_a : bet.option_b;
    const summary = outcomeSummary || `${winningPrediction} (${winnerName} won)`;

    db.run(`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`, [totalPot, winnerId]);
    db.run(
      `UPDATE bets
       SET status = 'SETTLED', outcome_summary = ?, winner_id = ?, payout_amount = ?, settled_at = ?
       WHERE id = ?`,
      [summary, winnerId, totalPot, settledAt, betId],
      (uErr) => {
        if (uErr) return res.status(500).json({ error: uErr.message });
        res.json({
          message: `Bet #${betId} settled! ${winnerName} won "${winningPrediction}" and was credited KES ${totalPot} to their wallet.`
        });
      }
    );
  });
});

// ==================== M-PESA STK PUSH & CALLBACK ====================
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

    const stkResponse = await httpsRequestJson(`${baseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: {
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
      }
    });

    const stkData = stkResponse.data || {};
    if (stkResponse.status < 200 || stkResponse.status >= 300 || stkData.ResponseCode !== '0') {
      return res.status(400).json({
        error: stkData.errorMessage || stkData.ResponseDescription || 'Failed to initiate M-Pesa STK Push.',
        details: stkData
      });
    }

    if (stkData.CheckoutRequestID) {
      if (paymentType === 'LIFETIME') {
        db.run('UPDATE users SET mpesa_checkout_id = ? WHERE id = ?', [stkData.CheckoutRequestID, req.user.id]);
      } else if (dealId) {
        db.run(
          'UPDATE deals SET mpesa_checkout_id = ? WHERE id = ? AND (party1_id = ? OR party2_id = ?)',
          [stkData.CheckoutRequestID, dealId, req.user.id, req.user.id]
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
    res.status(500).json({ error: err.message });
  }
});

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
      // 1. Lifetime Plan (KES 3,000)
      db.get('SELECT id FROM users WHERE mpesa_checkout_id = ?', [checkoutId], (uErr, userRow) => {
        if (userRow) {
          if (resultCode === 0 && paidAmount >= LIFETIME_PLAN_FEE) {
            db.run(`UPDATE users SET plan_type = 'LIFETIME', mpesa_receipt = ? WHERE id = ?`, [mpesaReceipt, userRow.id]);
            db.run(
              `UPDATE deals SET payment_status = 'PAID', mpesa_receipt = ? WHERE (party1_id = ? OR party2_id = ?) AND payment_status = 'PENDING'`,
              [mpesaReceipt, userRow.id, userRow.id]
            );
          }
          return;
        }

        // 2. Sports 1v1 Bet Deposit
        db.get(
          'SELECT * FROM sports_bets WHERE user1_checkout_id = ? OR user2_checkout_id = ?',
          [checkoutId, checkoutId],
          (sbErr, sBet) => {
            if (sBet) {
              if (resultCode === 0) {
                if (sBet.user1_checkout_id === checkoutId && paidAmount >= Number(sBet.user1_total_due || 100)) {
                  const nextStatus = sBet.user2_paid ? 'ACTIVE' : 'WAITING_OPPONENT';
                  db.run(`UPDATE sports_bets SET user1_paid = 1, status = ? WHERE id = ?`, [nextStatus, sBet.id]);
                } else if (sBet.user2_checkout_id === checkoutId && paidAmount >= Number(sBet.user2_total_due || 100)) {
                  const nextStatus = sBet.user1_paid ? 'ACTIVE' : 'WAITING_OPPONENT';
                  db.run(`UPDATE sports_bets SET user2_paid = 1, status = ? WHERE id = ?`, [nextStatus, sBet.id]);
                }
              }
              return;
            }

            // 3. Any-Topic 1v1 Bet Deposit
            db.get(
              'SELECT * FROM bets WHERE user1_checkout_id = ? OR user2_checkout_id = ?',
              [checkoutId, checkoutId],
              (bErr, betRow) => {
                if (betRow) {
                  if (resultCode === 0) {
                    if (betRow.user1_checkout_id === checkoutId && paidAmount >= Number(betRow.user1_total_due || 100)) {
                      const nextStatus = betRow.user2_paid ? 'ACTIVE' : 'WAITING_OPPONENT';
                      db.run(`UPDATE bets SET user1_paid = 1, status = ? WHERE id = ?`, [nextStatus, betRow.id]);
                    } else if (betRow.user2_checkout_id === checkoutId && paidAmount >= Number(betRow.user2_total_due || 100)) {
                      const nextStatus = betRow.user1_paid ? 'ACTIVE' : 'WAITING_OPPONENT';
                      db.run(`UPDATE bets SET user2_paid = 1, status = ? WHERE id = ?`, [nextStatus, betRow.id]);
                    }
                  }
                  return;
                }

                // 4. Single Deal (KES 200)
                if (resultCode === 0 && paidAmount >= SINGLE_DEAL_FEE) {
                  db.run(
                    `UPDATE deals SET payment_status = 'PAID', mpesa_receipt = ? WHERE mpesa_checkout_id = ?`,
                    [mpesaReceipt, checkoutId]
                  );
                } else if (resultCode === 0) {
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
              }
            );
          }
        );
      });
    }
  }

  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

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

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Deals Poa server running on port ${PORT}`);
});
