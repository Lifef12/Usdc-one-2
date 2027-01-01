const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const path = require('path');
require('dns').setDefaultResultOrder('ipv4first');

// =====================================================================
// MASTER SWITCH: anti-fraud / security system.
// false = koi user kabhi auto-block / restrict nahi hota (UA check, timing check, FAST_AD_CYCLE sab band).
// Dobara chalana ho to true kar do.
// =====================================================================
const SECURITY_ON = false;

// ---------- ANTI-FRAUD HELPERS ----------
const AF = (() => {
const CFG = {
    RESTRICT_AT: Infinity,
    BLOCK_AT: 15,
    HARD_WEIGHT: 10,
    RESTRICT_MS: 30 * 60 * 1000,
    MAX_RESTRICTS: 3,
    HALF_LIFE_MS: 60 * 60 * 1000,
    MIN_TIMING_SAMPLES: 8, MACHINE_MEAN_MS: 2000, MACHINE_SD_MS: 50
};
const W = {
    EARLY_CLAIM: 5,
    INVALID_TOKEN: 5,
    FOREIGN_TOKEN: 10,
    FAKE_REWARD: 10,
    MACHINE_TIMING: 10,
    NO_UA: 10,
    AUTOMATION_UA: 10,
    FAST_AD_CYCLE: 5
};
const AUTO_RE = /headless|phantomjs|puppeteer|playwright|selenium|webdriver|python-requests|python-urllib|aiohttp|httpx|curl\/|wget|axios|node-fetch|undici|okhttp\/|go-http-client|java\/|libwww|scrapy|postman|insomnia/i;
const isAutomationUA = ua => AUTO_RE.test(String(ua || ''));
function uaSignal(ua) {
    if (!SECURITY_ON) return null;
    if (!ua || !String(ua).trim()) return { type: 'NO_USER_AGENT', weight: W.NO_UA, reason: 'Missing User-Agent' };
    if (isAutomationUA(ua)) return { type: 'AUTOMATION_UA', weight: W.AUTOMATION_UA, reason: 'Automation User-Agent: ' + String(ua).slice(0, 80) };
    return null;
}
function decayScore(score, atMs, nowMs) {
    score = Number(score) || 0;
    if (score <= 0) return 0;
    const dt = Math.max(0, (Number(nowMs) || 0) - (Number(atMs) || 0));
    return score * Math.pow(0.5, dt / CFG.HALF_LIFE_MS);
}
function escalate({ score, restrictCount, weight }) {
    if (weight >= CFG.HARD_WEIGHT || score >= CFG.BLOCK_AT) return 'BLOCK';
    if (score >= CFG.RESTRICT_AT) return (restrictCount || 0) + 1 >= CFG.MAX_RESTRICTS ? 'BLOCK' : 'RESTRICT';
    return 'NONE';
}
function timingLooksMachine(samples) {
    if (!SECURITY_ON) return false;
    if (!Array.isArray(samples) || samples.length < CFG.MIN_TIMING_SAMPLES) return false;
    const n = samples.length, m = samples.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(samples.reduce((a, b) => a + (b - m) * (b - m), 0) / n);
    return m < CFG.MACHINE_MEAN_MS && sd < CFG.MACHINE_SD_MS;
}
const REWARD_KEYS = ['reward', 'amount', 'rewardZex', 'rewardBD', 'reward_amount'];
const FORBIDDEN_KEYS = ['balance', 'credit', 'points', 'status', 'txId', 'transactionId'];
function badRewardFields(body, expected) {
    const bad = [];
    body = body && typeof body === 'object' ? body : {};
    for (const k of REWARD_KEYS) if (k in body && Number(body[k]) !== Number(expected)) bad.push(k);
    for (const k of FORBIDDEN_KEYS) if (k in body) bad.push(k);
    return bad;
}
return { CFG, W, isAutomationUA, uaSignal, decayScore, escalate, timingLooksMachine, badRewardFields };
})();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
// Real user IP (Render -> Cloudflare)
app.use((req, res, next) => {
    const c = String(req.headers['cf-connecting-ip'] || '').trim();
    if (c && c.length < 64) { try { Object.defineProperty(req, 'ip', { value: c, configurable: true }); } catch (e) { /* ignore */ } }
    next();
});

process.on('unhandledRejection', e => console.log('⚠️ unhandledRejection (ignored):', e && e.message ? e.message : e));
process.on('uncaughtException', e => console.log('⚠️ uncaughtException (ignored):', e && e.message ? e.message : e));

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || '6959332288');
const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');

if (!BOT_TOKEN || !MONGO_URI || !ADMIN_USERNAME || !ADMIN_PASSWORD || !ADMIN_ID) {
    console.error('❌ Missing env: BOT_TOKEN, MONGO_URI, ADMIN_USERNAME, ADMIN_PASSWORD, ADMIN_ID required.');
    process.exit(1);
}

const WEBHOOK_SECRET = crypto.createHash('sha256').update('wh' + BOT_TOKEN).digest('hex').slice(0, 32);

// ---------- MONEY (BabyDoge) ----------
const COIN = 'BabyDoge';
const U = 1e6;
const toMicro = x => Math.round(Number(x) * U);
const fromMicro = m => Math.round(Number(m) || 0) / U;
const fmtU = m => String(Number((Number(m) / U).toFixed(6)));
const fmtD = m => (Number(m) / U).toLocaleString('en-US', { maximumFractionDigits: 2 });

const TASK_REWARD = 5e6 * U;
const REF_BONUS = 8e6 * U;
const JOIN_BONUS = 0.5e6 * U;
const DAILY_BONUS = 0.1e6 * U;
const MIN_WITHDRAW = 60e6 * U;
// ---------- WATCH ADS (Monetag rewarded) ----------
const AD_REWARD = 200000 * U;
const AD_COOLDOWN_MS = 0;
const AD_MIN_WATCH_MS = 15 * 1000;
const AD_TOKEN_TTL_MS = 10 * 60 * 1000;
const MONETAG_ZONE_ID = String(process.env.MONETAG_ZONE_ID || '12452666');
const MONETAG_POSTBACK_SECRET = String(process.env.MONETAG_POSTBACK_SECRET || '');
const MONETAG_REQUIRE_POSTBACK = String(process.env.MONETAG_REQUIRE_POSTBACK || 'false') === 'true';
const AD_MAX_PER_HOUR = 30;
const AD_MAX_PER_DAY = 300;
const AD_NEXT_MIN_MS = 2000;
// Withdraw ke liye referral ki shart khatam (MIN_REFS = 0, har withdraw par new referral bhi nahi chahiye)
const MIN_REFS = 0;
const MIN_ADS = 4;

// ---------- TAP SYSTEM ----------
const TAP_TARGET = 30;
const ROUNDS_PER_DAY = 10;
const ROUND_REWARD = 0.05e6 * U;
const COOLDOWN = 0;
const MAX_TPS = 14;
const BOT_USERNAME = 'BabydogeTapfiTg_Bot';

const YT_CLAIM_DELAY = 10 * 1000;

// ---------- CHANNELS ----------
const CHANNEL_UPDATES = { id: '@updatechanneluta', name: 'Official Updates Channel', url: 'https://t.me/updatechanneluta' };
const CHANNEL_PAYOUTS = { id: '@cryptotech16', name: 'Official Payouts Channel', url: 'https://t.me/cryptotech16' };

const VERIFY_CHANNELS = [CHANNEL_UPDATES, CHANNEL_PAYOUTS];

// IMPORTANT: Bot ko in sab channels me ADMIN banana zaroori hai, warna membership check fail hoga.
const TG_TASKS = {
    tg2: { id: '@paymentchanneluta', name: 'Payment Channel', url: 'https://t.me/paymentchanneluta' },
    tg3: { id: '@freeappsairdrops', name: 'Telegram Task Channel', url: 'https://t.me/freeappsairdrops' }
};
const TG_TASK_IDS = Object.keys(TG_TASKS);

const PAYMENT_CHANNEL = '@cryptotech16';

const YT_TASKS = ['yt1', 'yt2'];

// Welcome image: direct image link (i.ibb.co/...jpg). ibb.co PAGE link (ibb.co/xxxx) Telegram accept nahi karta.
// Render Environment me WELCOME_IMG set karo to ye default override ho jayega.
const WELCOME_IMG = process.env.WELCOME_IMG !== undefined
    ? process.env.WELCOME_IMG
    : 'https://i.ibb.co/m51Xb8Bt/maxresdefault.jpg';

const WELCOME_TEXT = 'Hello, welcome to <b>BabyDoge TapFi</b>! 🐶 Get ready for an exciting earning experience!\n\n' +
    'Join us, tap the coin, complete daily challenges, and invite your friends to earn BabyDoge rewards! ' +
    'Build your team and boost your daily earnings!\n\n' +
    '🔥 <b>Let\'s earn with BabyDoge TapFi!</b>';

// ---------- DATABASE ----------
async function connectDB() {
    try {
        await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 15000 });
        console.log('✅ MongoDB connected');
    } catch (err) {
        console.error('❌ MongoDB error:', err.message, '- retrying in 10s');
        setTimeout(connectDB, 10000);
    }
}
connectDB();

const dbReady = () => mongoose.connection.readyState === 1;

const UserSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    username: { type: String, default: 'User' },
    balance: { type: Number, default: 0 },
    isVerified: { type: Boolean, default: false },
    isBanned: { type: Boolean, default: false },
    deviceOk: { type: Boolean, default: false },
    tasks: {
        tg2: { type: Boolean, default: false },
        tg3: { type: Boolean, default: false },
        yt1: { type: Boolean, default: false },
        yt2: { type: Boolean, default: false }
    },
    tapDay: { type: String, default: '' },
    tapDone: { type: Number, default: 0 },
    tapLine: { type: Number, default: 0 },
    tapNext: { type: Number, default: 0 },
    lastTapAt: { type: Number, default: 0 },
    dailyDay: { type: String, default: '' },
    wallet: { type: String, default: null },
    referredBy: { type: String, default: null },
    refCredited: { type: Boolean, default: false },
    joinBonus: { type: Boolean, default: false },
    refMilestone: { type: Boolean, default: false },
    referrals: { type: Array, default: [] },
    totalWithdrawn: { type: Number, default: 0 },
    adTok: { type: String, default: '' },
    adTokAt: { type: Number, default: 0 },
    adLastClaim: { type: Number, default: 0 },
    adsWatched: { type: Number, default: 0 },
    withdrawals: { type: Array, default: [] },
    contestPaid: { type: [String], default: [] },
    secStatus: { type: String, default: 'OK' },
    secReason: { type: String, default: '' },
    secAt: { type: Number, default: 0 },
    secUntil: { type: Number, default: 0 },
    secScore: { type: Number, default: 0 },
    secScoreAt: { type: Number, default: 0 },
    secRestrictCount: { type: Number, default: 0 },
    secReview: { type: Boolean, default: false },
    wdRefBase: { type: Number, default: null },
    createdAt: { type: Number, default: Date.now }
});
UserSchema.index({ referredBy: 1 });
UserSchema.index({ secStatus: 1 });
UserSchema.index({ secReview: 1 });
const User = mongoose.model('User', UserSchema);

// ONE-TIME FIX (har start par safe)
mongoose.connection.on('open', async () => {
    try {
        const a = await User.collection.updateMany({ referrals: { $not: { $type: 'array' } } }, { $set: { referrals: [] } });
        const b = await User.collection.updateMany({ withdrawals: { $not: { $type: 'array' } } }, { $set: { withdrawals: [] } });
        console.log('🛠 Array fields fixed -> referrals:', a.modifiedCount, '| withdrawals:', b.modifiedCount);
        const c1 = await User.collection.updateMany({ adLastClaim: { $exists: false } }, { $set: { adLastClaim: 0 } });
        const c2 = await User.collection.updateMany({ adTokAt: { $exists: false } }, { $set: { adTokAt: 0 } });
        const c3 = await User.collection.updateMany({ adsWatched: { $exists: false } }, { $set: { adsWatched: 0 } });
        const c4 = await User.collection.updateMany({ adTok: { $exists: false } }, { $set: { adTok: '' } });
        console.log('🛠 Ad fields fixed ->', c1.modifiedCount, c2.modifiedCount, c3.modifiedCount, c4.modifiedCount);
        const c5 = await User.collection.updateMany({ 'tasks.tg3': { $exists: false } }, { $set: { 'tasks.tg3': false } });
        console.log('🛠 tg3 task field fixed ->', c5.modifiedCount);
        const s1 = await User.collection.updateMany({ secStatus: { $exists: false } }, { $set: { secStatus: 'OK', secReason: '', secAt: 0, secUntil: 0, secScore: 0, secScoreAt: 0, secRestrictCount: 0, secReview: false } });
        console.log('🛡 Security fields added ->', s1.modifiedCount);
    } catch (e) { console.log('Array/ad fix error:', e.message); }
    try {
        await User.collection.dropIndex('wallet_1');
        console.log('🛠 Old wallet unique index dropped');
    } catch (e) { /* index pehle se nahi hai: theek hai */ }
});

const PendingRequest = mongoose.model('PendingRequest', new mongoose.Schema({
    reqId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, unique: true },
    amount: { type: Number, required: true },
    address: { type: String, required: true }
}));

// ---------- TELEGRAM BOUNTY (admin manually approve/reject karta hai) ----------
const BOUNTY_MIN = 50000000, BOUNTY_MAX = 2000000000; // BabyDoge
const bountyUrl = p => p.startsWith('yt:') ? 'https://www.youtube.com/watch?v=' + p.slice(3) : 'https://t.me/' + p;
const BountySchema = new mongoose.Schema({
    userId: { type: String, required: true }, post: { type: String, required: true },
    channel: { type: String }, status: { type: String, default: 'PENDING' }, reward: { type: Number, default: 0 }, createdAt: { type: Number, default: Date.now }
});
BountySchema.index({ userId: 1, post: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' } });
BountySchema.index({ post: 1 }, { unique: true, partialFilterExpression: { status: { $in: ['PENDING', 'APPROVED'] } } });
BountySchema.index({ channel: 1 }, { unique: true, partialFilterExpression: { channel: { $type: 'string' } } });
const Bounty = mongoose.model('Bounty', BountySchema);
mongoose.connection.once('open', async () => {
    await Bounty.collection.dropIndex('userId_1').catch(() => {}); // purani "ek hi pending" wali pabandi
    for (const b of await Bounty.find({ channel: { $exists: false }, post: /^(?!yt:)/ }).lean()) // purani Telegram requests
        await Bounty.updateOne({ _id: b._id }, { channel: 'tg:' + b.post.split('/')[0] }).catch(() => {});
});
// Video ka channel YouTube se (oEmbed, key ki zaroorat nahi) - sirf duplicate rokne ke liye
async function ytChannel(videoId) {
    try {
        const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + videoId), { signal: AbortSignal.timeout(8000) });
        const a = r.ok && (await r.json()).author_url;
        return a ? 'yt:' + a.replace(/^https?:\/\/(www\.)?youtube\.com\//, '').toLowerCase() : '';
    } catch (e) { return ''; }
}

const PendingClaim = mongoose.model('PendingClaim', new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    task: { type: String, required: true },
    createdAt: { type: Number, default: Date.now }
}));

// ---------- SECURITY MODELS ----------
const AdSession = mongoose.model('AdSession', new mongoose.Schema({
    token: { type: String, required: true, unique: true },
    txId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    status: { type: String, default: 'OPEN' },
    startedAt: { type: Number, default: Date.now },
    claimedAt: { type: Number, default: 0 },
    reward: { type: Number, default: 0 },
    monetagOk: { type: Boolean, default: false },
    monetagAt: { type: Number, default: 0 },
    monetagPrice: { type: Number, default: 0 },
    ip: { type: String, default: '' },
    ua: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, expires: 30 * 24 * 3600 }
}));

const SecurityLogSchema = new mongoose.Schema({
    at: { type: Number, default: Date.now },
    userId: { type: String, default: '' },
    type: { type: String, default: '' },
    action: { type: String, default: 'LOG' },
    weight: { type: Number, default: 0 },
    score: { type: Number, default: 0 },
    sessionId: { type: String, default: '' },
    txId: { type: String, default: '' },
    ip: { type: String, default: '' },
    reason: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, expires: 90 * 24 * 3600 }
});
SecurityLogSchema.index({ userId: 1, at: -1 });
SecurityLogSchema.index({ type: 1, at: -1 });
const SecurityLog = mongoose.model('SecurityLog', SecurityLogSchema);

// CLEANUP (har start par safe).
// SECURITY_ON = false ho to: SAB security-blocked / restricted users automatically unblock ho jate hain (admin ke manual Ban/isBanned ko ye touch nahi karta).
mongoose.connection.on('open', async () => {
    try {
        const filter = SECURITY_ON
            ? { secStatus: { $in: ['OK', 'RESTRICTED'] }, $or: [{ secReview: true }, { secStatus: 'RESTRICTED' }] }
            : { $or: [{ secStatus: { $in: ['SECURITY_BLOCKED', 'RESTRICTED'] } }, { secReview: true }, { secScore: { $gt: 0 } }] };
        const cf = await User.collection.updateMany(
            filter,
            { $set: { secStatus: 'OK', secReason: '', secUntil: 0, secScore: 0, secRestrictCount: 0, secReview: false } }
        );
        const cl = await SecurityLog.collection.deleteMany({ type: { $in: ['OPEN_WHILE_ACTIVE', 'DUPLICATE_CLAIM', 'RATE_SPAM', 'MULTI_ACCOUNT_SUSPECT', 'REFERRAL_SAME_DEVICE'] } });
        console.log('🛡 Security flags cleared ->', cf.modifiedCount, '| noise logs removed ->', cl.deletedCount, '| SECURITY_ON =', SECURITY_ON);
    } catch (e) { console.log('Security cleanup error (ignored):', e.message); }
});

// ---------- MULTIPLE ACCOUNT DETECTION (1 device = 1 account) ----------
// Mobile network par bohat log ek hi IP share karte hain, isliye asli users bhi block ho rahe the.
// Dono band: koi bhi user "Multiple account" se block nahi hoga.
const DEVICE_LOCK = false;   // false = detection band
const FP_LOCK = false;       // fingerprint+IP matching band

const Device = mongoose.model('Device', new mongoose.Schema({
    deviceId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    fp: { type: String, default: '', index: true },
    fp2: { type: String, default: '', index: true },
    ip: { type: String, default: '' },
    createdAt: { type: Number, default: Date.now },
    lastSeen: { type: Number, default: Date.now }
}));

const conflictLogged = new Set();

function normIp(ip) {
    ip = String(ip || '').replace(/^::ffff:/, '');
    if (ip.includes(':')) return ip.split(':').slice(0, 4).join(':');
    return ip;
}

const secLog = (userId, type, o = {}) => SecurityLog.create({
    at: Date.now(), userId: String(userId || ''), type, action: o.action || 'LOG', weight: o.weight || 0, score: o.score || 0,
    sessionId: o.sessionId || '', txId: o.txId || '', ip: o.ip || '', reason: String(o.reason || '').slice(0, 300)
}).catch(e => console.log('secLog error:', e.message));

// returns null (ok) | 'conflict' | 'missing'
async function deviceConflict(userId, deviceId, fp, fp2, ip, skipFp) {
    if (!deviceId || deviceId.length < 8 || deviceId.length > 100) return 'missing';

    const or = [{ deviceId }];
    if (FP_LOCK && !skipFp && fp && fp2 && ip) or.push({ fp, fp2, ip });

    const others = await Device.find({ userId: { $ne: userId }, $or: or }, { userId: 1, deviceId: 1, createdAt: 1 });
    const mine = await Device.findOne({ deviceId, userId });

    if (others.length) {
        const oldestOther = Math.min(...others.map(o => o.createdAt));
        if (!mine || mine.createdAt >= oldestOther) {
            const first = others.find(o => o.createdAt === oldestOther) || others[0];
            const lk = userId + '>' + first.userId;
            if (!conflictLogged.has(lk)) {
                if (conflictLogged.size > 5000) conflictLogged.clear();
                conflictLogged.add(lk);
                const why = others.some(o => o.deviceId === deviceId) ? 'same deviceId' : 'same fingerprint + IP';
                console.log(`🚫 Multi-account: user ${userId} blocked, matches older user ${first.userId} (${why})`);
            }
            return 'conflict';
        }
    }

    if (!mine) {
        try { await Device.create({ deviceId, userId, fp, fp2, ip }); }
        catch (e) {
            const d = await Device.findOne({ deviceId });
            if (d && d.userId !== userId) return 'conflict';
        }
    } else if (mine.fp !== fp || mine.fp2 !== fp2 || mine.ip !== ip) {
        await Device.updateOne({ deviceId, userId }, { $set: { fp, fp2, ip, lastSeen: Date.now() } });
    }
    return null;
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const wrap = fn => (req, res, next) => fn(req, res, next).catch(e => {
    console.log('Error:', e);
    res.status(500).json({ ok: false, error: 'Server error' });
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);

// ---------- RATE LIMIT / REPLAY PROTECTION / LOCKS ----------
const rlMap = new Map();
function rl(key, max, win) {
    const now = Date.now();
    let e = rlMap.get(key);
    if (!e || now - e.t > win) { e = { n: 0, t: now }; rlMap.set(key, e); }
    e.n++;
    return e.n <= max;
}

const nonces = new Map();
const guardAt = new Map();
const meCheckAt = new Map();
const claimLat = new Map();
const NONCE_TTL = 20 * 60 * 1000;

setInterval(() => {
    const now = Date.now();
    for (const [k, e] of rlMap) if (now - e.t > 120000) rlMap.delete(k);
    for (const [k, t] of nonces) if (t < now) nonces.delete(k);
    for (const [k, t] of guardAt) if (now - t > 3600000) guardAt.delete(k);
    for (const [k, t] of meCheckAt) if (now - t > 3600000) meCheckAt.delete(k);
    for (const [k, e] of claimLat) if (now - e.t > 3600000) claimLat.delete(k);
}, 60000).unref();

const locks = new Map();
async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const cur = new Promise(r => { release = r; });
    const chain = prev.then(() => cur);
    locks.set(key, chain);
    await prev;
    try { return await fn(); }
    finally { release(); if (locks.get(key) === chain) locks.delete(key); }
}

// ---------- SECURITY ENGINE ----------
// SECURITY_ON = false ho to ye kuch nahi karta (hamesha 'LOG').
async function secRecord(userId, type, weight, ctx = {}) {
    if (!SECURITY_ON) return 'LOG';
    try {
        const u = await User.findOne({ id: String(userId) }, { secScore: 1, secScoreAt: 1, secRestrictCount: 1, secStatus: 1 }).lean();
        if (!u) return 'LOG';
        const now = Date.now();
        const score = AF.decayScore(u.secScore, u.secScoreAt || now, now) + weight;
        const wasBlocked = u.secStatus === 'SECURITY_BLOCKED';
        const decision = wasBlocked ? 'NONE' : AF.escalate({ score, restrictCount: u.secRestrictCount || 0, weight });
        const set = { secScore: score, secScoreAt: now };
        const upd = { $set: set };
        let action = wasBlocked ? 'BLOCKED' : 'LOG';
        const reason = `${type}${ctx.reason ? ': ' + ctx.reason : ''}`.slice(0, 250);
        if (decision === 'BLOCK') {
            Object.assign(set, { secStatus: 'SECURITY_BLOCKED', secReason: reason, secAt: now, secUntil: 0, secReview: true });
            action = 'BLOCKED';
        } else if (decision === 'RESTRICT') {
            Object.assign(set, { secStatus: 'RESTRICTED', secReason: reason, secAt: now, secUntil: now + AF.CFG.RESTRICT_MS, secReview: true, secScore: 2 });
            upd.$inc = { secRestrictCount: 1 };
            action = 'RESTRICTED';
        }
        await User.updateOne({ id: String(userId) }, upd);
        await secLog(userId, type, { action, weight, score, sessionId: ctx.sessionId, txId: ctx.txId, ip: ctx.ip, reason: ctx.reason });
        if (action !== 'LOG' && !wasBlocked) console.log(`🛡 ${action}: user ${userId} (${reason})`);
        return action;
    } catch (e) { console.log('secRecord error:', e.message); return 'LOG'; }
}

function secGate(u, kind = 'ads') {
    if (!SECURITY_ON) return null;
    if (!u) return null;
    if (u.secStatus === 'SECURITY_BLOCKED') {
        return { code: 'SECURITY_BLOCKED', error: 'Your account is blocked for security reasons (bot / script activity detected). Please contact support for review.' };
    }
    if (kind === 'ads' && u.secStatus === 'RESTRICTED' && Number(u.secUntil) > Date.now()) {
        return { code: 'SECURITY_RESTRICTED', error: 'Ad rewards are temporarily restricted while we review unusual activity. Please try again later.' };
    }
    return null;
}
const secReply = (action) => action === 'BLOCKED'
    ? { code: 'SECURITY_BLOCKED', error: 'Your account is blocked for security reasons (bot / script activity detected). Please contact support for review.' }
    : { code: 'SECURITY_RESTRICTED', error: 'Ad rewards are temporarily restricted while we review unusual activity. Please try again later.' };

async function secUaCheck(u, req) {
    const s = AF.uaSignal(req.headers['user-agent']);
    if (!s) return null;
    return secRecord(u.id, s.type, s.weight, { reason: s.reason, ip: normIp(req.ip) });
}

async function tg(method, body) {
    try {
        const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(8000)
        });
        return await r.json();
    } catch (e) {
        console.log('Telegram error:', method, e.message);
        return { ok: false, description: e.message };
    }
}

const sendMsg = (chat_id, text, reply_markup, html = true) =>
    tg('sendMessage', { chat_id, text, reply_markup, ...(html ? { parse_mode: 'HTML' } : {}) });

async function sendWelcome(chatId, reply_markup) {
    if (WELCOME_IMG) {
        const isGif = /\.(gif|mp4)(\?.*)?$/i.test(WELCOME_IMG);
        const r = await tg(isGif ? 'sendAnimation' : 'sendPhoto', {
            chat_id: chatId,
            [isGif ? 'animation' : 'photo']: WELCOME_IMG,
            caption: WELCOME_TEXT,
            parse_mode: 'HTML',
            reply_markup
        });
        if (r.ok) return r;
        console.log('Welcome image failed, sending text only:', r.description || '');
    }
    return sendMsg(chatId, WELCOME_TEXT, reply_markup);
}

// true = member, false = not member, null = Telegram error
// FIX: Telegram rate limit (429) par ek baar wait karke dobara try. Pehle yahi "Could not verify right now" deta tha.
async function isMember(channel, userId) {
    let r = await tg('getChatMember', { chat_id: channel, user_id: Number(userId) });
    if (!r.ok && r.error_code === 429) {
        const wait = Math.min(Number(r.parameters && r.parameters.retry_after) || 1, 5);
        await sleep(wait * 1000 + 100);
        r = await tg('getChatMember', { chat_id: channel, user_id: Number(userId) });
    }
    if (!r.ok) {
        console.log('getChatMember failed for', channel, '|', r.error_code || '', r.description || '', '(Bot ko is channel me ADMIN banao / username check karo)');
        return null;
    }
    const s = r.result.status;
    return ['member', 'administrator', 'creator'].includes(s) || (s === 'restricted' && r.result.is_member === true);
}

async function checkVerifyChannels(userId) {
    const results = await Promise.all(VERIFY_CHANNELS.map(ch => isMember(ch.id, userId)));
    if (results.some(m => m === null)) return { error: 'Channel check failed' };
    const missing = VERIFY_CHANNELS.filter((ch, i) => !results[i]).map(ch => ch.name);
    return { ok: missing.length === 0, missing };
}

// user verified ho + abhi bhi required channels mein ho. Fail par error string, pass par null.
// FIX: ab yahan DB me isVerified=false NAHI hota (verified count ghat'ta nahi tha). Bas us waqt action rukta hai; wapas join karte hi chal padta hai.
async function telegramGuard(user) {
    if (!user.isVerified) return 'Please verify channels first.';
    const c = await checkVerifyChannels(user.id);
    if (c.error) return 'Could not verify right now, please try again shortly';
    if (!c.ok) {
        guardAt.delete(user.id);
        return 'Must join all channels and tap Check again.';
    }
    return null;
}

async function guardCached(user) {
    if (Date.now() - (guardAt.get(user.id) || 0) < 5 * 60 * 1000) return null;
    const g = await telegramGuard(user);
    if (!g) guardAt.set(user.id, Date.now());
    return g;
}

function validateInitData(initData) {
    if (!initData || initData.length > 4096) return null;
    const p = new URLSearchParams(initData);
    const hash = p.get('hash');
    if (!hash) return null;
    p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
    const a = Buffer.from(calc), b = Buffer.from(hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null;
    try { return JSON.parse(p.get('user')); } catch (e) { return null; }
}

function displayName(u) { return u.username ? `@${u.username}` : (u.first_name || 'User'); }

async function auth(req, res, next) {
    try {
        if (!dbReady()) return res.status(503).json({ ok: false, error: 'Server is starting, please try again in a minute' });

        if (!rl('ip:' + req.ip, 600, 60000)) return res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });

        const u = validateInitData(req.headers['x-init-data']);
        if (!u || !u.id) return res.status(401).json({ ok: false, error: 'Please open via bot.' });
        const id = String(u.id);

        const ts = Number(req.headers['x-ts']);
        const nonce = String(req.headers['x-nonce'] || '');
        if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 15 * 60 * 1000) {
            return res.status(400).json({ ok: false, error: 'Please set your phone date & time to automatic and reopen the app.' });
        }
        if (nonce.length < 8 || nonce.length > 64 || nonces.has(id + ':' + nonce) || nonces.size > 300000) {
            return res.status(400).json({ ok: false, error: 'Invalid request. Please reopen the app.' });
        }
        nonces.set(id + ':' + nonce, Date.now() + NONCE_TTL);

        if (!rl('u:' + id, 150, 60000)) return res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });

        let user;
        try {
            user = await User.findOneAndUpdate(
                { id },
                { $set: { username: displayName(u) } },
                { upsert: true, new: true, setDefaultsOnInsert: true }
            );
        } catch (e) {
            if (e && e.code === 11000) {
                user = await User.findOneAndUpdate({ id }, { $set: { username: displayName(u) } }, { new: true });
            } else throw e;
        }
        if (!user) return res.status(500).json({ ok: false, error: 'Server error' });
        if (user.isBanned) return res.status(403).json({ ok: false, banned: true, error: 'Your account is banned.' });

        if (DEVICE_LOCK) {
            const dev = await deviceConflict(
                id,
                String(req.headers['x-device-id'] || '').trim(),
                String(req.headers['x-device-fp'] || '').trim().slice(0, 64),
                String(req.headers['x-device-fp2'] || '').trim().slice(0, 64),
                normIp(req.ip),
                !!user.deviceOk
            );
            if (dev === 'conflict') {
                return res.status(403).json({ ok: false, code: 'MULTI_ACCOUNT', error: 'Multiple account detected. Only one account per device is allowed.' });
            }
            if (dev === 'missing') {
                return res.status(400).json({ ok: false, error: 'Please reopen the app from the bot.' });
            }
        }

        // Bot / script User-Agent check (SECURITY_ON = false ho to uaSignal hamesha null deta hai)
        const uaSig = AF.uaSignal(req.headers['user-agent']);
        if (uaSig) {
            await secRecord(id, uaSig.type, uaSig.weight, { ip: normIp(req.ip), reason: uaSig.reason });
            return res.status(403).json({ ok: false, code: 'SECURITY_BLOCKED', error: 'Request blocked (automation detected).' });
        }
        req.user = user;
        next();
    } catch (e) {
        console.log('Auth error:', e);
        res.status(500).json({ ok: false, error: 'Server error' });
    }
}

function tapState(u) {
    const same = u.tapDay === utcDay();
    return { done: same ? u.tapDone : 0, line: same ? u.tapLine : 0, next: same ? u.tapNext : 0 };
}

function cleanReferrals(list) {
    return (Array.isArray(list) ? list : []).map(r => {
        r = r || {};
        const id = r.id || r.userId || r.uid || r.user;
        if (!id) return null;
        const bonus = Number(r.bonus || r.amount);
        return {
            id: String(id),
            date: r.date || r.createdAt || r.time || null,
            bonus: Number.isFinite(bonus) && bonus > 0 ? bonus : fromMicro(REF_BONUS),
            status: 'COMPLETED'
        };
    }).filter(Boolean);
}

function publicUser(u, pending) {
    const t = tapState(u);
    return {
        id: u.id,
        username: u.username,
        balance: fromMicro(u.balance),
        serverTime: Date.now(),
        isVerified: u.isVerified,
        rules: { minWithdraw: fromMicro(MIN_WITHDRAW), minRefs: MIN_REFS, minAds: MIN_ADS },
        rewards: {
            task: TASK_REWARD / U,
            ref: REF_BONUS / U,
            daily: DAILY_BONUS / U,
            join: JOIN_BONUS / U,
            ad: AD_REWARD / U,
            line: ROUND_REWARD / U,
            dayMax: ROUND_REWARD * ROUNDS_PER_DAY / U
        },
        tasks: {
            tg2: !!(u.tasks && u.tasks.tg2),
            tg3: !!(u.tasks && u.tasks.tg3),
            yt1: !!(u.tasks && u.tasks.yt1),
            yt2: !!(u.tasks && u.tasks.yt2)
        },
        taskLinks: {
            tg2: TG_TASKS.tg2.url,
            tg3: TG_TASKS.tg3.url
        },
        tap: {
            done: t.done,
            max: ROUNDS_PER_DAY,
            target: TAP_TARGET,
            perTap: ROUND_REWARD / TAP_TARGET / U,
            lineTaps: t.line,
            cooldown: COOLDOWN,
            nextTime: t.next
        },
        daily: { claimed: u.dailyDay === utcDay(), reward: fromMicro(DAILY_BONUS) },
        ads: {
            reward: AD_REWARD / U,
            cooldown: AD_COOLDOWN_MS,
            minWatch: AD_MIN_WATCH_MS,
            lastClaim: Number(u.adLastClaim) || 0,
            watched: Number(u.adsWatched) || 0
        },
        security: {
            status: SECURITY_ON ? (u.secStatus || 'OK') : 'OK',
            until: (SECURITY_ON && u.secStatus === 'RESTRICTED' && Number(u.secUntil) > Date.now()) ? Number(u.secUntil) : 0
        },
        proof: pending ? { task: pending.task, status: 'ready' } : null,
        referrals: cleanReferrals(u.referrals),
        withdrawals: (Array.isArray(u.withdrawals) ? u.withdrawals : []).slice(0, 50)
    };
}

async function userView(u) {
    const p = await PendingClaim.findOne({ userId: u.id });
    const view = publicUser(u, p);
    view.bounty = (await Bounty.find({ userId: u.id }).sort({ _id: -1 }).limit(6).lean())
        .map(b => ({ post: b.post, status: b.status, reward: b.reward / U }));
    const oa = await AdSession.findOne({ userId: u.id, status: 'OPEN', startedAt: { $gt: Date.now() - AD_TOKEN_TTL_MS } }, { token: 1, startedAt: 1 }).lean();
    view.openAd = oa ? { token: oa.token, startedAt: oa.startedAt, minWatch: AD_MIN_WATCH_MS, ready: Date.now() - oa.startedAt >= AD_MIN_WATCH_MS } : null;
    const paid = new Map(cleanReferrals(u.referrals).map(r => [r.id, r]));
    const team = await User.find({ referredBy: u.id, isVerified: true }, { id: 1, createdAt: 1 })
        .sort({ createdAt: -1 }).limit(500).lean();
    const seen = new Set();
    const list = [];
    team.forEach(t => {
        seen.add(t.id);
        const r = paid.get(t.id);
        list.push({ id: t.id, date: r ? r.date : t.createdAt, bonus: r ? r.bonus : 0, status: 'COMPLETED' });
    });
    paid.forEach((r, id) => { if (!seen.has(id)) list.push(r); });
    view.referrals = list;
    return view;
}

// ---------- USER STATS ----------
async function userStats(userId) {
    const id = String(userId);
    const [refs, u] = await Promise.all([
        User.countDocuments({ referredBy: id, isVerified: true }),
        User.findOne({ id }, { totalWithdrawn: 1, withdrawals: 1, adsWatched: 1 }).lean()
    ]);
    const w = Array.isArray(u && u.withdrawals) ? u.withdrawals : [];
    return {
        refs,
        ads: (u && Number(u.adsWatched)) || 0,
        totalWithdrawn: (u && Number(u.totalWithdrawn)) || 0,
        paidCount: w.filter(x => x && String(x.status).toUpperCase() === 'PAID').length
    };
}
const statsLine = s =>
    `👥 Verified Referrals: <b>${s.refs}</b>\n` +
    `🎬 Ads Watched: <b>${s.ads || 0}</b>\n` +
    `📤 Total Withdrawn: <b>${fmtD(s.totalWithdrawn)} ${COIN}</b> (${s.paidCount} paid)`;

// ---------- REFERRAL CREDIT ----------
async function creditReferral(userId) {
    const u = await User.findOne({ id: String(userId) });
    if (!u || !u.isVerified || !u.referredBy || u.referredBy === u.id) return false;
    const refId = u.referredBy;

    await User.collection.updateOne(
        { id: refId, referrals: { $not: { $type: 'array' } } },
        { $set: { referrals: [] } }
    );

    const refDoc = await User.findOne({ id: refId }, { referrals: 1 }).lean();
    if (!refDoc) return false;
    const inList = (Array.isArray(refDoc.referrals) ? refDoc.referrals : [])
        .some(r => r && String(r.id) === u.id);
    if (inList) {
        if (!u.refCredited) await User.updateOne({ id: u.id }, { $set: { refCredited: true } });
        return false;
    }

    const claim = await User.findOneAndUpdate(
        { id: u.id, refCredited: { $ne: true } },
        { $set: { refCredited: true } }
    );
    if (!claim) return false;

    try {
        const ref = await User.findOneAndUpdate({ id: refId }, {
            $inc: { balance: REF_BONUS },
            $push: { referrals: { id: u.id, date: new Date().toISOString(), bonus: fromMicro(REF_BONUS), status: 'COMPLETED' } }
        }, { new: true });
        if (!ref) throw new Error('referrer not found');

        console.log(`✅ Referral credited: ${u.id} -> ${ref.id}`);

        sendMsg(ref.id,
            `🎉 <b>New Referral Joined!</b>\n\n` +
            `👥 A new user has successfully joined through your referral link.\n\n` +
            `💰 <b>${fmtD(REF_BONUS)} ${COIN.toUpperCase()}</b> has been added to your balance!\n\n` +
            `🚀 Keep inviting friends and earn more Baby Doge!`
        ).then(r => { if (!r.ok) console.log('Referral notify failed:', r.description || ''); });

        return true;
    } catch (e) {
        await User.updateOne({ id: u.id }, { $set: { refCredited: false } });
        throw e;
    }
}

async function creditPendingForReferrer(refId) {
    const kids = await User.find({ referredBy: String(refId), isVerified: true }, { id: 1 }).limit(500).lean();
    if (!kids.length) return;
    const me = await User.findOne({ id: String(refId) }, { referrals: 1 }).lean();
    const have = new Set(cleanReferrals(me && me.referrals).map(r => r.id));
    for (const k of kids) if (!have.has(k.id)) await creditReferral(k.id);
}

// CORS
app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-init-data, x-device-id, x-device-fp, x-device-fp2, x-ts, x-nonce');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: false, limit: '10kb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.send(dbReady() ? 'OK' : 'OK (database connecting)'));
app.get('/api/ping', (req, res) => res.json({ ok: true, db: dbReady(), version: 'babydoge-tapfi-v15-fixed' }));

// =====================================================
// BOT /start VERIFY HELPERS (FIX: ye functions file me missing the -> "verifyUserNow is not defined")
// =====================================================
const JOIN_TEXT = '👋 <b>Welcome to BabyDoge TapFi!</b>\n\nTo start earning, please join both channels below, then tap <b>Check / Verify</b>.';

// Welcome ke neeche wale buttons: App kholo + channels
function welcomeKb() {
    const rows = [];
    if (PUBLIC_URL.startsWith('https://')) rows.push([{ text: '🚀 Open App', web_app: { url: PUBLIC_URL } }]);
    rows.push([{ text: '📢 Official Updates Channel', url: CHANNEL_UPDATES.url }]);
    rows.push([{ text: '💸 Official Payouts Channel', url: CHANNEL_PAYOUTS.url }]);
    return { inline_keyboard: rows };
}

// Join karne ka message + Check button
async function sendJoinPrompt(chatId, note) {
    const kb = {
        inline_keyboard: [
            [{ text: '📢 Official Updates Channel', url: CHANNEL_UPDATES.url }],
            [{ text: '💸 Official Payouts Channel', url: CHANNEL_PAYOUTS.url }],
            [{ text: '✅ Check / Verify', callback_data: 'check_verify' }]
        ]
    };
    return sendMsg(chatId, JOIN_TEXT + (note ? '\n\n⚠️ ' + esc(note) : ''), kb);
}

// 'OK' = dono channels join + verified | 'NOT' = join nahi kiya | 'ERROR' = Telegram check fail
async function verifyUserNow(userId) {
    const id = String(userId);
    const r = await checkVerifyChannels(id);
    if (r.error) return 'ERROR';
    if (!r.ok) return 'NOT';

    const u = await User.findOneAndUpdate({ id }, { isVerified: true }, { new: true });
    if (!u) return 'ERROR';
    meCheckAt.set(id, Date.now());
    guardAt.delete(id);

    try {
        if (!secGate(u, 'reward')) {
            await User.findOneAndUpdate(
                { id, joinBonus: { $ne: true } },
                { $set: { joinBonus: true }, $inc: { balance: JOIN_BONUS } }
            );
        }
    } catch (e) { console.log('joinBonus error (ignored):', e.message); }

    try {
        await creditReferral(id);
        await creditPendingForReferrer(id);
    } catch (e) { console.log('Referral step error (ignored):', e.message); }

    return 'OK';
}

// ---------- USER API ----------

// FIX: background check ab kisi ko unverify NAHI karta (sirf referral credit). Verified count ghatna band.
async function backgroundVerifyCheck(userId, hasReferrer) {
    try {
        const r = await checkVerifyChannels(userId);
        if (r.ok === true) {
            try {
                if (hasReferrer) await creditReferral(userId);
                await creditPendingForReferrer(userId);
            } catch (e) { console.log('Referral step error (ignored):', e.message); }
        }
    } catch (e) { console.log('Background channel check error (ignored):', e.message); }
}

// pehle verify ho chuka user (join bonus ya referral credit mil chuka)
const wasVerified = u => !!(u.joinBonus || u.refCredited);

app.post('/api/me', auth, wrap(async (req, res) => {
    let u = req.user;
    const since = Date.now() - (meCheckAt.get(u.id) || 0);
    if (u.isVerified && since > 5 * 60 * 1000) {
        meCheckAt.set(u.id, Date.now());
        backgroundVerifyCheck(u.id, !!u.referredBy);
    } else if (!u.isVerified && wasVerified(u) && since > 5 * 1000) {
        // AUTO RE-VERIFY: pehle verify tha aur dobara channels join kar liye
        meCheckAt.set(u.id, Date.now());
        const r = await checkVerifyChannels(u.id);
        if (r.ok) {
            u = (await User.findOneAndUpdate({ id: u.id }, { isVerified: true }, { new: true })) || u;
            guardAt.delete(u.id);
        }
    }
    let data;
    try {
        data = await userView(u);
    } catch (e) {
        console.log('userView error, using basic view:', e.message);
        data = publicUser(u, null);
    }
    res.json({ ok: true, data });
}));

app.post('/api/verify', auth, wrap(async (req, res) => {
    const u = req.user;
    const r = await checkVerifyChannels(u.id);
    if (r.error) return res.json({ ok: false, error: 'Could not verify right now, please try again shortly' });
    if (!r.ok) return res.json({ ok: false, missing: r.missing, error: 'Must join all channels and tap Check again.' });

    await User.updateOne({ id: u.id }, { isVerified: true });
    meCheckAt.set(u.id, Date.now());

    let gotJoin = false;
    if (!secGate(u, 'reward')) {
        const jb = await User.findOneAndUpdate(
            { id: u.id, joinBonus: { $ne: true } },
            { $set: { joinBonus: true }, $inc: { balance: JOIN_BONUS } }
        );
        gotJoin = !!jb;
    }

    try { await creditReferral(u.id); }
    catch (e) { console.log('creditReferral error (ignored):', e.message); }

    const fresh = await User.findOne({ id: u.id });
    let data;
    try { data = await userView(fresh); }
    catch (e) { console.log('userView error in verify:', e.message); data = publicUser(fresh, null); }
    res.json({ ok: true, joinBonus: gotJoin, data });
}));

// ---------- TAP ----------
app.post('/api/tap', auth, wrap(async (req, res) => {
    const id = req.user.id;
    const taps = Math.floor(Number(req.body.taps));
    if (!Number.isFinite(taps) || taps < 1 || taps > 60) return res.json({ ok: false, error: 'Invalid request' });

    const r = await withLock(id, async () => {
        const u = await User.findOne({ id });
        if (!u || !u.isVerified) return { error: 'Please verify channels first.' };
        const sg = secGate(u, 'reward');
        if (sg) return { error: sg.error };

        const g = await guardCached(u);
        if (g) return { error: g };

        const now = Date.now();
        const today = utcDay(now);
        const t = tapState(u);

        if (t.done >= ROUNDS_PER_DAY) return { error: 'Daily limit reached. Come back tomorrow!', u };
        if (now < t.next) return { error: 'Wait for the next line.', u };

        const elapsed = Math.min(now - (u.lastTapAt || 0), 10000);
        const allowed = Math.floor(elapsed / 1000 * MAX_TPS) + 5;
        const n = Math.min(taps, allowed, TAP_TARGET - t.line);
        if (n <= 0) return { u };

        const newLine = t.line + n;
        const credit = Math.floor(newLine * ROUND_REWARD / TAP_TARGET) - Math.floor(t.line * ROUND_REWARD / TAP_TARGET);
        const completed = newLine >= TAP_TARGET;

        const upd = await User.findOneAndUpdate(
            { id },
            {
                $set: {
                    tapDay: today,
                    tapDone: completed ? t.done + 1 : t.done,
                    tapLine: completed ? 0 : newLine,
                    tapNext: completed ? now + COOLDOWN : t.next,
                    lastTapAt: now
                },
                $inc: { balance: credit }
            },
            { new: true }
        );
        return { u: upd };
    });

    if (r.error) {
        return res.json({ ok: false, error: r.error, ...(r.u ? { data: await userView(r.u) } : {}) });
    }
    res.json({ ok: true, data: await userView(r.u) });
}));

// Telegram Channel tasks (tg2 + tg3)
app.post('/api/bounty/submit', auth, wrap(async (req, res) => {
    const u = req.user;
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'reward');
    if (sg) return res.status(403).json({ ok: false, ...sg });
    if (!rl('bounty:' + u.id, 5, 60000)) return res.json({ ok: false, error: 'Please wait a moment.' });
    const url = String(req.body.url || '').trim(), isYt = req.body.type === 'yt';
    const m = isYt
        ? url.match(/^(?:https?:\/\/)?(?:www\.|m\.)?(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^#]*&)?v=|live\/))([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/)
        : url.match(/^(?:https?:\/\/)?t\.me\/([A-Za-z][A-Za-z0-9_]{3,31})\/(\d{1,10})(?:\?.*)?$/);
    if (!m) return res.json({ ok: false, error: isYt ? 'Send a valid YouTube video link.' : 'Send a public channel post link, like https://t.me/yourchannel/12' });
    const post = isYt ? 'yt:' + m[1] : m[1].toLowerCase() + '/' + m[2];
    const channel = isYt ? await ytChannel(m[1]) : 'tg:' + m[1].toLowerCase();
    if (!channel) return res.json({ ok: false, error: 'Could not read this video. Make sure it is public and try again.' });
    const claimed = 'This channel has already been claimed. Please submit from a new channel.';
    if (await Bounty.exists({ channel })) return res.json({ ok: false, error: claimed });
    try { await Bounty.create({ userId: u.id, post, channel }); }
    catch (e) {
        if (e.code !== 11000) throw e;
        return res.json({ ok: false, error: claimed });
    }
    sendMsg(ADMIN_ID, `🎁 New bounty request\nUser ID: ${u.id}\n${bountyUrl(post)}\nAdmin panel me check karein.`, undefined, false);
    res.json({ ok: true, data: await userView(u) });
}));

app.post('/api/task', auth, wrap(async (req, res) => {
    const u = req.user;
    const taskId = String(req.body.taskId || '');
    const task = TG_TASKS[taskId];
    if (!task) return res.json({ ok: false, error: 'Invalid task' });
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'reward');
    if (sg) return res.status(403).json({ ok: false, ...sg });

    const tgGuard = await telegramGuard(u);
    if (tgGuard) return res.json({ ok: false, error: tgGuard });
    const m = await isMember(task.id, u.id);
    if (m === null) return res.json({ ok: false, error: 'Could not verify right now, please try again shortly' });
    if (!m) return res.json({ ok: false, error: 'Please join the channel first!' });

    const key = `tasks.${taskId}`;
    const done = await User.findOneAndUpdate(
        { id: u.id, [key]: { $ne: true } },
        { $set: { [key]: true }, $inc: { balance: TASK_REWARD } },
        { new: true }
    );
    if (!done) return res.json({ ok: false, error: 'Task already claimed.' });
    res.json({ ok: true, data: await userView(done) });
}));

// ---------- WATCH ADS: start / claim ----------
app.post('/api/ad/start', auth, wrap(async (req, res) => {
    const u = req.user;
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'ads');
    if (sg) return res.status(403).json({ ok: false, ...sg });

    if (!rl('adstart:' + u.id, 8, 60000)) {
        return res.json({ ok: false, error: 'Too many attempts. Please wait a minute.' });
    }
    const ua = await secUaCheck(u, req);
    if (ua === 'BLOCKED' || ua === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(ua) });

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const now = Date.now();
    if (AD_COOLDOWN_MS > 0) {
        const wait = (Number(u.adLastClaim) || 0) + AD_COOLDOWN_MS - now;
        if (wait > 0) return res.json({ ok: false, error: 'Please wait ' + Math.ceil(wait / 1000) + 's for the next ad.' });
    }

    const out = await withLock('adst:' + u.id, async () => {
        const open = await AdSession.findOne({ userId: u.id, status: 'OPEN' }).lean();
        if (open) {
            const age = now - open.startedAt;
            if (age < AD_MIN_WATCH_MS) {
                await AdSession.updateMany({ userId: u.id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
            } else if (age < AD_TOKEN_TTL_MS) {
                return { error: 'Please tap Claim on your current ad first.' };
            }
            await AdSession.updateMany({ userId: u.id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
        }
        if (u.adLastClaim && now - Number(u.adLastClaim) < AD_NEXT_MIN_MS) {
            const fa = await secRecord(u.id, 'FAST_AD_CYCLE', AF.W.FAST_AD_CYCLE, { ip: normIp(req.ip), reason: 'next ad opened ' + (now - Number(u.adLastClaim)) + 'ms after claim' });
            if (fa === 'BLOCKED' || fa === 'RESTRICTED') return { sec: fa };
        }
        const token = crypto.randomBytes(16).toString('hex');
        const txId = 'tx_' + crypto.randomBytes(8).toString('hex');
        await AdSession.create({ token, txId, userId: u.id, status: 'OPEN', startedAt: Date.now(), reward: AD_REWARD, ip: normIp(req.ip), ua: String(req.headers['user-agent'] || '').slice(0, 200) });
        return { token, txId };
    });
    if (out.sec) return res.status(403).json({ ok: false, ...secReply(out.sec) });
    if (out.error) return res.json({ ok: false, error: out.error });
    res.json({ ok: true, token: out.token, txId: out.txId, reward: AD_REWARD / U, minWatch: AD_MIN_WATCH_MS });
}));

async function adClaimDiagnose(u, tok, now, req) {
    const ip = normIp(req.ip);
    const f = await AdSession.findOne({ token: tok }).lean();
    const sid = tok.slice(0, 8);
    const expired = 'Ad session expired. Please tap Open again.';
    if (!f) {
        const act = await secRecord(u.id, 'INVALID_SESSION', AF.W.INVALID_TOKEN, { sessionId: sid, ip, reason: 'unknown ad session id' });
        return { msg: expired, act };
    }
    if (f.userId !== u.id) {
        const act = await secRecord(u.id, 'SESSION_MANIPULATION', AF.W.FOREIGN_TOKEN, { sessionId: sid, txId: f.txId, ip, reason: 'session belongs to another user' });
        return { msg: expired, act };
    }
    if (f.status === 'CLAIMED') return { msg: 'Ad session expired. This ad was already claimed.', act: 'LOG' };
    if (f.status === 'EXPIRED') return { msg: expired, act: 'LOG' };
    const watched = now - (Number(f.startedAt) || 0);
    if (watched < AD_MIN_WATCH_MS) {
        const act = await secRecord(u.id, 'EARLY_CLAIM', AF.W.EARLY_CLAIM, { sessionId: sid, txId: f.txId, ip, reason: `claimed after ${Math.round(watched)}ms (<${AD_MIN_WATCH_MS}ms)` });
        await AdSession.updateOne({ _id: f._id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
        return { msg: 'Ad closed too early. No reward. Please watch the full ad again.', act };
    }
    await AdSession.updateOne({ _id: f._id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
    return { msg: expired, act: 'LOG' };
}

app.post('/api/ad/claim', auth, wrap(async (req, res) => {
    const u = req.user;
    const sg = secGate(u, 'ads');
    if (sg) return res.status(403).json({ ok: false, ...sg });

    if (!rl('adclaim:' + u.id, 20, 60000)) {
        return res.json({ ok: false, error: 'Too many attempts. Please wait a minute.' });
    }
    const ua = await secUaCheck(u, req);
    if (ua === 'BLOCKED' || ua === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(ua) });

    const bad = AF.badRewardFields(req.body, AD_REWARD / U);
    if (bad.length) {
        const act = await secRecord(u.id, 'FAKE_REWARD_FIELD', AF.W.FAKE_REWARD, { ip: normIp(req.ip), reason: 'client sent: ' + bad.join(',') });
        if (act === 'BLOCKED' || act === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(act) });
        return res.json({ ok: false, error: 'Invalid request.' });
    }

    const tok = String(req.body.token || '');
    if (!tok || tok.length > 64 || !/^[a-f0-9]+$/i.test(tok)) {
        const act = await secRecord(u.id, 'INVALID_SESSION', AF.W.INVALID_TOKEN, { ip: normIp(req.ip), reason: 'malformed session id' });
        if (act === 'BLOCKED' || act === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(act) });
        return res.json({ ok: false, error: 'Invalid ad session.' });
    }
    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    if (MONETAG_REQUIRE_POSTBACK) {
        const conf = await AdSession.findOne({ token: tok, userId: u.id, monetagOk: true }, { _id: 1 }).lean();
        if (!conf) return res.json({ ok: false, error: 'Ad not confirmed yet. Please wait a few seconds and tap Claim again.' });
    }
    const r = await withLock('adcl:' + u.id, async () => {
        const now = Date.now();
        const s = await AdSession.findOneAndUpdate(
            { token: tok, userId: u.id, status: 'OPEN', startedAt: { $lte: now - AD_MIN_WATCH_MS, $gte: now - AD_TOKEN_TTL_MS } },
            { $set: { status: 'CLAIMED', claimedAt: now } },
            { new: true }
        );
        if (!s) return { fail: await adClaimDiagnose(u, tok, now, req) };

        let done;
        try {
            done = await User.findOneAndUpdate(
                { id: u.id },
                { $set: { adTok: '', adLastClaim: now }, $inc: { balance: AD_REWARD, adsWatched: 1 } },
                { new: true }
            );
            if (!done) throw new Error('user missing');
        } catch (e) {
            await AdSession.updateOne({ _id: s._id, status: 'CLAIMED' }, { $set: { status: 'OPEN', claimedAt: 0 } }).catch(() => {});
            throw e;
        }
        return { s, done, now };
    });

    if (r.fail) {
        if (r.fail.act === 'BLOCKED' || r.fail.act === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(r.fail.act) });
        return res.json({ ok: false, error: r.fail.msg });
    }
    const { s, done } = r;

    try {
        const lat = r.now - s.startedAt - AD_MIN_WATCH_MS;
        const e = claimLat.get(u.id) || { t: 0, arr: [] };
        e.t = Date.now(); e.arr.push(lat); if (e.arr.length > 12) e.arr.shift();
        claimLat.set(u.id, e);
        if (AF.timingLooksMachine(e.arr)) {
            e.arr = [];
            secRecord(u.id, 'MACHINE_TIMING', AF.W.MACHINE_TIMING, { sessionId: s.token.slice(0, 8), txId: s.txId, ip: normIp(req.ip), reason: 'claim latency is constant across many ads (auto-clicker)' });
        }
    } catch (e2) { console.log('timing check error (ignored):', e2.message); }

    try {
        const cst = await ctEnsure();
        if (cst.status === 'LIVE') await ctRecordPoint(cst, done);
    } catch (e) { console.log('Contest point error (ignored):', e.message); }

    res.json({ ok: true, data: await userView(done), reward: AD_REWARD / U, txId: s.txId });
}));

// ---------- DAILY BONUS ----------
app.post('/api/daily', auth, wrap(async (req, res) => {
    const u = req.user;
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'reward');
    if (sg) return res.status(403).json({ ok: false, ...sg });
    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const today = utcDay();
    const done = await User.findOneAndUpdate(
        { id: u.id, dailyDay: { $ne: today } },
        { $set: { dailyDay: today }, $inc: { balance: DAILY_BONUS } },
        { new: true }
    );
    if (!done) return res.json({ ok: false, error: 'Daily bonus already claimed. Come back tomorrow!' });
    res.json({ ok: true, data: await userView(done) });
}));

// ---------- YOUTUBE TASKS ----------
async function ytSubmit(req, res) {
    const u = req.user;
    const taskId = String(req.body.taskId || '');
    if (!YT_TASKS.includes(taskId)) return res.json({ ok: false, error: 'Invalid task' });

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    if (u.tasks && u.tasks[taskId]) return res.json({ ok: false, error: 'Task already claimed.' });

    const existing = await PendingClaim.findOne({ userId: u.id });
    if (existing) {
        if (existing.task === taskId) {
            return res.json({ ok: true, alreadySubmitted: true, data: await userView(u) });
        }
        return res.json({ ok: false, error: 'Please claim your pending reward first.', data: await userView(u) });
    }

    try {
        await PendingClaim.create({ userId: u.id, task: taskId, createdAt: Date.now() });
    } catch (e) {
        return res.json({ ok: false, error: 'Please claim your pending reward first.' });
    }
    res.json({ ok: true, data: await userView(u) });
}

async function ytClaim(req, res) {
    const u = req.user;
    const sg = secGate(u, 'reward');
    if (sg) return res.status(403).json({ ok: false, ...sg });

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const pending = await PendingClaim.findOne({ userId: u.id });
    if (!pending) return res.json({ ok: false, error: 'Nothing to claim. Tap Submit first.' });

    const wait = pending.createdAt + YT_CLAIM_DELAY - Date.now();
    if (wait > 0) {
        return res.json({ ok: false, error: `Please wait ${Math.ceil(wait / 1000)}s and try again.` });
    }

    const pr = await PendingClaim.findOneAndDelete({ userId: u.id, task: pending.task });
    if (!pr) return res.json({ ok: false, error: 'Nothing to claim. Tap Submit first.' });

    const key = `tasks.${pr.task}`;
    const done = await User.findOneAndUpdate(
        { id: u.id, [key]: { $ne: true } },
        { $set: { [key]: true }, $inc: { balance: TASK_REWARD } },
        { new: true }
    );
    if (!done) return res.json({ ok: false, error: 'Task already claimed.' });
    res.json({ ok: true, data: await userView(done) });
}

app.post('/api/yt/submit', auth, wrap(ytSubmit));
app.post('/api/yt/claim', auth, wrap(ytClaim));
app.post('/api/proof/start', auth, wrap(ytSubmit));
app.post('/api/proof/claim', auth, wrap(ytClaim));

// ---------- WITHDRAW ----------
const adminButtons = reqId => ({ inline_keyboard: [[{ text: '✅ Approve', callback_data: `approve_${reqId}` }, { text: '❌ Reject', callback_data: `reject_${reqId}` }]] });

async function notifyAdminRequest(reqId, user, amt, address) {
    let st = '';
    try { st = '\n' + statsLine(await userStats(user.id)); } catch (e) { console.log('userStats error:', e.message); }
    await sendMsg(ADMIN_ID,
        `📤 <b>New Withdraw Request</b>\n\n` +
        `👤 User: <b>${esc(user.username || 'User')}</b>\n` +
        `🆔 User ID: <code>${esc(user.id)}</code>\n` +
        `💰 Amount: <b>${fmtD(amt)} ${COIN}</b> (BEP-20)\n` +
        `🏦 Address: <code>${esc(address)}</code>` + st,
        adminButtons(reqId)
    );
}

app.post('/api/withdraw', auth, wrap(async (req, res) => {
    const u = req.user;
    if (!rl('wd:' + u.id, 5, 60000)) return res.json({ ok: false, error: 'Too many attempts. Please wait a minute.' });

    const amt = toMicro(req.body.amount);
    const address = String(req.body.address || '').trim();

    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    if (SECURITY_ON && u.secStatus === 'SECURITY_BLOCKED') {
        return res.status(403).json({ ok: false, code: 'SECURITY_BLOCKED', error: 'Your account is blocked for security reasons (bot / script activity detected). Withdrawals are paused until admin review. Please contact support.' });
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return res.json({ ok: false, error: 'Invalid BEP-20 wallet address!' });
    if (!Number.isFinite(amt) || amt < MIN_WITHDRAW) return res.json({ ok: false, error: `Minimum withdrawal is ${fmtD(MIN_WITHDRAW)} ${COIN}!` });

    // NOTE: Referral ki shart (4 verified refs + har withdraw par 1 new ref) khatam kar di gayi hai.

    const adsDone = Number(u.adsWatched) || 0;
    if (adsDone < MIN_ADS) {
        return res.json({ ok: false, error: `Watch at least ${MIN_ADS} ads before withdraw. You watched ${adsDone}.` });
    }

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    try { await User.updateOne({ id: u.id }, { $set: { wallet: address.toLowerCase() } }); } catch (e) { /* ignore */ }

    const reqId = 'wd_' + crypto.randomBytes(6).toString('hex');

    try {
        await PendingRequest.create({ reqId, userId: u.id, amount: amt, address });
    } catch (e) {
        return res.json({ ok: false, error: 'You already have a pending withdrawal request.' });
    }

    let upd;
    try {
        upd = await User.findOneAndUpdate(
            { id: u.id, balance: { $gte: amt } },
            {
                $inc: { balance: -amt },
                $push: { withdrawals: { $each: [{ id: reqId, amount: fromMicro(amt), address, status: 'PENDING', date: new Date().toISOString() }], $position: 0 } }
            },
            { new: true }
        );
    } catch (e) {
        await PendingRequest.deleteOne({ reqId });
        throw e;
    }
    if (!upd) {
        await PendingRequest.deleteOne({ reqId });
        return res.json({ ok: false, error: 'Insufficient balance!' });
    }

    const view = await userView(upd);

    res.json({ ok: true, data: view });
    notifyAdminRequest(reqId, u, amt, address).catch(e => console.log('notifyAdminRequest error:', e.message));
}));

// ---------- BSC VERIFY (manual payment, koi private key nahi) ----------
const RPC_URL = process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org';
const MIN_CONF = Number(process.env.MIN_CONFIRMATIONS) || 12;
const PAY_FROM = String(process.env.PAY_FROM_WALLET || '').trim().toLowerCase();
const txUrl = h => 'https://bscscan.com/tx/' + h;
async function rpc(method, params = []) {
    const r = await fetch(RPC_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10000) });
    const d = await r.json();
    if (d.error) throw new Error(d.error.message);
    return d.result;
}
const TOKEN = '0xc748673057861a797275cd8a068abb95a902e8de'; // BabyDoge (BSC), 9 decimals
const FEE_PCT = Number(process.env.TOKEN_FEE_PCT ?? 10); // token transfer fee ki riayat
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const Payout = mongoose.model('Payout', new mongoose.Schema({
    reqId: { type: String, unique: true }, tx: { type: String, unique: true },
    userId: String, username: String, amount: Number, address: String,
    notified: { type: Boolean, default: false }, verifiedAt: Number, approvedBy: String
}));
async function verifyTx(reqId, hash) {
    const checks = [];
    const check = (ok, name) => { checks.push((ok ? '✅ ' : '❌ ') + name); return ok; };
    const done = () => ({ ok: checks.every(c => c.startsWith('✅')), checks });
    const w = await PendingRequest.findOne({ reqId: String(reqId) });
    if (!check(!!w, 'Pending request') || !check(/^0x[0-9a-f]{64}$/.test(hash), 'TXID format')) return done();
    if (!check(!(await Payout.exists({ tx: hash })), 'TXID pehle use nahi hui')) return done();
    try {
        if (!check(Number(await rpc('eth_chainId')) === 56, 'BNB Smart Chain (56)')) return done();
        const rc = await rpc('eth_getTransactionReceipt', [hash]);
        if (!check(!!rc, 'Transaction mil gayi')) return done();
        check(rc.status === '0x1', 'Transaction successful');
        const addr = t => '0x' + String(t).slice(-40).toLowerCase();
        const logs = rc.logs.filter(l => l.address.toLowerCase() === TOKEN && l.topics[0] === TRANSFER &&
            addr(l.topics[2]) === w.address.toLowerCase() && (!PAY_FROM || addr(l.topics[1]) === PAY_FROM));
        check(logs.length > 0, 'BabyDoge transfer, receiver' + (PAY_FROM ? ' aur sender' : '') + ' sahi');
        const got = logs.reduce((t, l) => t + BigInt(l.data), 0n);
        const need = BigInt(w.amount) * 1000n; // micro -> 9 decimals
        check(got >= need * BigInt(Math.round((100 - FEE_PCT) * 100)) / 10000n, `Amount ${fmtD(w.amount)} (mila ${fmtD(Number(got / 1000n))})`);
        const [latest, block] = await Promise.all([rpc('eth_blockNumber'), rpc('eth_getBlockByNumber', [rc.blockNumber, false])]);
        const conf = Number(latest) - Number(rc.blockNumber) + 1;
        check(conf >= MIN_CONF, `Confirmations ${conf}/${MIN_CONF}`);
        check(Number(block.timestamp) * 1000 >= w._id.getTimestamp().getTime() - 60000, 'Payment request ke baad ki hai');
    } catch (e) { check(false, 'RPC error, dobara try karo: ' + e.message); }
    return done();
}

// ---------- PAYMENT CARD ----------
const CARD_LOGO_URL = process.env.CARD_LOGO_URL || WELCOME_IMG;
let logoData = '';
async function loadLogo() {
    if (logoData) return logoData;
    try {
        const r = await fetch(CARD_LOGO_URL, { signal: AbortSignal.timeout(8000) });
        if (r.ok) logoData = `data:${r.headers.get('content-type') || 'image/jpeg'};base64,` + Buffer.from(await r.arrayBuffer()).toString('base64');
    } catch (e) { console.log('logo error:', e.message); }
    return logoData;
}
function cardSvg(d, logo) {
    const T = (x, y, s, size, fill = '#111', extra = '') => `<text x="${x}" y="${y}" font-family="DejaVu Sans" font-weight="bold" font-size="${size}" fill="${fill}" ${extra}>${esc(s)}</text>`;
    const tick = (x, y, r, c) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${c}"/><path d="M${x - r / 2} ${y}l${r / 3} ${r / 3}l${r * .65} ${-r * .65}" fill="none" stroke="#fff" stroke-width="${r / 4.5}" stroke-linecap="round" stroke-linejoin="round"/>`;
    const img = (x, y, s) => logo ? `<image x="${x}" y="${y}" width="${s}" height="${s}" preserveAspectRatio="xMidYMid slice" href="${logo}" xlink:href="${logo}"/>` : '';
    const two = s => [s.slice(0, Math.ceil(s.length / 2)), s.slice(Math.ceil(s.length / 2))];
    const rows = [['Username', d.uname], ['User ID', d.userId], ['Amount', d.amount + ' BabyDoge'], ['Coin', 'BabyDoge (BEP20)'], ['Wallet Address', d.address], ['Transaction Hash', d.tx], ['Status', '']];
    const table = rows.map(([k, v], i) => {
        const y = 320 + i * 100;
        let s = (i ? `<path d="M65 ${y}H959" stroke="#ddd" stroke-width="2"/>` : '') + T(80, y + 60, k + ':', 27);
        if (i === 4 || i === 5) s += two(String(v)).map((p, n) => T(400, y + 45 + n * 34, p, 22)).join('');
        else if (i === 6) s += `<rect x="400" y="${y + 20}" width="200" height="62" rx="31" fill="#d5f7d9"/>` + tick(438, y + 51, 20, '#16a34a') + T(472, y + 63, 'PAID', 34, '#137a32') + tick(650, y + 51, 18, '#1d9bf0') + T(678, y + 60, 'Blockchain Verified', 22, '#1d6fb8');
        else s += T(400, y + 62, v, 32);
        return s;
    }).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1024" height="1536" viewBox="0 0 1024 1536">
<rect width="1024" height="1536" fill="#f5f5f5"/>
<rect x="30" y="30" width="964" height="250" rx="36" fill="#111"/><path d="M880 280L994 140V244Q994 280 958 280Z" fill="#f3ba2f"/>
${img(75, 55, 130)}${T(140, 220, 'BabyDoge', 34, '#f3ba2f', 'text-anchor="middle"')}${T(140, 252, 'SMART CHAIN', 20, '#f3ba2f', 'text-anchor="middle"')}
<path d="M265 70V240" stroke="#f3ba2f" stroke-width="3"/>${tick(355, 155, 52, '#22b33a')}
${T(430, 135, 'Withdrawal Payment', 40, '#fff')}${T(430, 215, 'Successful', 72, '#4ade50')}
<rect x="45" y="310" width="934" height="720" rx="30" fill="#fff" stroke="#e0b341" stroke-width="3"/>
<path d="M375 330V1010" stroke="#ddd" stroke-width="2"/>${table}
<rect x="45" y="1055" width="934" height="240" rx="30" fill="#fff6df" stroke="#e0b341" stroke-width="3"/>
${T(90, 1125, 'Blockchain Explorer', 36)}${T(934, 1125, 'BscScan', 36, '#111', 'text-anchor="end"')}
<rect x="75" y="1165" width="874" height="100" rx="22" fill="#16902c"/>${T(512, 1227, 'View Transaction on BscScan ↗', 34, '#fff', 'text-anchor="middle"')}
<rect x="30" y="1325" width="964" height="181" rx="36" fill="#111"/><path d="M30 1360Q250 1300 520 1325H66Z" fill="#f3ba2f"/>
${T(80, 1420, 'BabyDoge', 38, '#f3ba2f')}${T(80, 1458, 'SMART CHAIN', 24, '#fff')}<path d="M305 1370V1470" stroke="#f3ba2f" stroke-width="3"/>
${T(340, 1428, 'Fast • Secure • Verifiable', 28, '#fff')}${img(830, 1350, 130)}
</svg>`;
}
async function renderCard(d) {
    const { Resvg } = require('@resvg/resvg-js');
    const fonts = [require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf')];
    return new Resvg(cardSvg(d, await loadLogo()), { font: { fontFiles: fonts, loadSystemFonts: false, defaultFontFamily: 'DejaVu Sans' } }).render().asPng();
}

// ---------- PAYMENT GROUP POST (fail ho to har minute retry) ----------
const posting = new Set();
async function postProof(reqId) {
    if (posting.has(reqId)) return;
    posting.add(reqId);
    try {
        const w = await Payout.findOne({ reqId, notified: false });
        if (!w) return;
        const png = await renderCard({ uname: w.username, userId: w.userId, amount: fmtD(w.amount), address: w.address, tx: w.tx });
        const f = new FormData();
        f.append('chat_id', PAYMENT_CHANNEL);
        const caption = '<blockquote>' + [
            '🟢 <b>Withdrawal Successful</b>',
            '',
            `👤 <b>Username:</b> ${esc(w.username)}`,
            `🆔 <b>User ID:</b> <code>${esc(w.userId)}</code>`,
            `💰 <b>Amount:</b> ${fmtD(w.amount)} BabyDoge (BEP20)`,
            '',
            `💼 <b>Wallet Address:</b> <code>${esc(w.address)}</code>`,
            '',
            `✅ <b>PAID</b> | 🔍 <a href="${txUrl(w.tx)}">BscScan ↗</a>`,
            '',
            `🤖 <b>Join Bot:</b> @${BOT_USERNAME}`
        ].join('\n') + '</blockquote>';
        f.append('caption', caption);
        f.append('parse_mode', 'HTML');
        f.append('reply_markup', JSON.stringify({ inline_keyboard: [[{ text: '🔍 View Blockchain Transaction', url: txUrl(w.tx) }]] }));
        f.append('photo', new Blob([png], { type: 'image/png' }), 'payment.png');
        const r = await (await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, { method: 'POST', body: f, signal: AbortSignal.timeout(30000) })).json();
        if (r.ok) await Payout.updateOne({ reqId }, { notified: true });
        else console.log('❌ Payment post failed:', r.description);
    } catch (e) { console.log('postProof error:', e.message); }
    finally { posting.delete(reqId); }
}
setInterval(async () => {
    if (!dbReady()) return;
    try { for (const x of await Payout.find({ notified: false }).limit(5)) await postProof(x.reqId); }
    catch (e) { console.log('retry error:', e.message); }
}, 60000).unref();

// ---------- CHANNEL SWEEP (sirf MANUAL: admin button se) ----------
// FIX: pehle har 12 ghante auto chalta tha aur verified users ko mass unverify karta tha + Telegram rate limit se naye users ka verify fail hota tha.
// Ab auto band hai. Admin dashboard ke button se jab chaho chala sakte ho.
const sweepState = { running: false, total: 0, done: 0, left: 0, back: 0, leftBy: {}, errors: 0, startedAt: 0, finishedAt: 0 };
async function sweepChannels() {
    if (sweepState.running) return false;
    Object.assign(sweepState, { running: true, total: 0, done: 0, left: 0, back: 0, leftBy: {}, errors: 0, startedAt: Date.now(), finishedAt: 0 });
    try {
        const users = await User.find(
            { isBanned: { $ne: true }, $or: [{ isVerified: true }, { joinBonus: true }, { refCredited: true }] },
            { id: 1, isVerified: 1 }
        ).lean();
        sweepState.total = users.length;
        for (const { id, isVerified } of users) {
            const res = await Promise.all(VERIFY_CHANNELS.map(ch => isMember(ch.id, id)));
            if (res.some(x => x === null)) sweepState.errors++;
            else if (res.every(x => x === true)) {
                if (!isVerified) {
                    await User.updateOne({ id }, { isVerified: true });
                    guardAt.delete(id);
                    sweepState.back++;
                }
            } else if (isVerified) {
                await User.updateOne({ id }, { isVerified: false });
                guardAt.delete(id);
                sweepState.left++;
                VERIFY_CHANNELS.forEach((ch, i) => { if (res[i] === false) sweepState.leftBy[ch.name] = (sweepState.leftBy[ch.name] || 0) + 1; });
            }
            sweepState.done++;
            await sleep(120);
        }
    } catch (e) { console.log('sweep error:', e.message); }
    sweepState.running = false; sweepState.finishedAt = Date.now();
    console.log(`🧹 Channel sweep done: ${sweepState.left} left, ${sweepState.back} back, out of ${sweepState.total} (errors ${sweepState.errors})`);
    return true;
}
const sweepText = () => sweepState.startedAt
    ? (sweepState.running ? `⏳ Running: ${sweepState.done}/${sweepState.total}` : `✅ Last run ${new Date(sweepState.finishedAt).toLocaleString()}`) +
      ` | Channel chhodne wale: <b>${sweepState.left}</b> ${Object.keys(sweepState.leftBy).map(k => '(' + esc(k) + ': ' + sweepState.leftBy[k] + ')').join(' ')} | Wapas aaye: <b>${sweepState.back}</b> | Telegram errors: ${sweepState.errors}`
    : 'Auto sweep band hai. Sirf is button se manual chalta hai.';
// AUTO SWEEP BAND (pehle: setTimeout(... sweepChannels ..., 10 min) + har 12 ghante)

let approveAllRunning = false;

// ---------- WITHDRAW RISK ----------
async function withdrawRisk(uid, address) {
    const now = Date.now();
    const u = await User.findOne({ id: String(uid) }, { createdAt: 1, adsWatched: 1 }).lean();
    const kids = await User.find({ referredBy: String(uid), isVerified: true }, { id: 1, createdAt: 1, adsWatched: 1 }).limit(2000).lean();
    const ids = kids.map(k => k.id);
    const devs = await Device.find({ userId: { $in: ids.concat([String(uid)]) } }, { userId: 1, ip: 1 }).lean();
    const ipOf = new Map();
    for (const d of devs) { if (!d.ip) continue; if (!ipOf.has(d.userId)) ipOf.set(d.userId, new Set()); ipOf.get(d.userId).add(d.ip); }
    const myIps = ipOf.get(String(uid)) || new Set();
    let sameIpOwner = 0; const ipCount = new Map();
    for (const k of kids) {
        const ips = ipOf.get(k.id) || new Set();
        if ([...ips].some(ip => myIps.has(ip))) sameIpOwner++;
        for (const ip of ips) ipCount.set(ip, (ipCount.get(ip) || 0) + 1);
    }
    const sharedIpMax = ipCount.size ? Math.max(...ipCount.values()) : 0;
    const inactive = kids.filter(k => !(Number(k.adsWatched) > 0)).length;
    const ts = kids.map(k => Number(k.createdAt) || 0).filter(Boolean).sort((a, b) => a - b);
    const burst = ts.length >= 4 && (ts[ts.length - 1] - ts[0]) < 60 * 60 * 1000;
    const ads24h = await AdSession.countDocuments({ userId: String(uid), status: 'CLAIMED', claimedAt: { $gt: now - 24 * 3600 * 1000 } });
    const walletUsers = address ? await User.countDocuments({ wallet: String(address).toLowerCase(), id: { $ne: String(uid) } }) : 0;
    const ageH = u && u.createdAt ? Math.round((now - u.createdAt) / 3600000) : null;
    const flags = []; let score = 0;
    if (sameIpOwner >= 2) { flags.push(`${sameIpOwner} refs same IP as user`); score += 3; }
    if (sharedIpMax >= 3) { flags.push(`${sharedIpMax} refs on one IP`); score += 3; }
    if (kids.length >= 4 && inactive / kids.length >= 0.6) { flags.push(`${inactive}/${kids.length} refs never watched an ad`); score += 2; }
    if (burst) { flags.push('all refs joined within 1h'); score += 3; }
    if (walletUsers >= 1) { flags.push(`wallet also used by ${walletUsers} other account(s)`); score += 3; }
    if (ads24h >= 1000) { flags.push(`${ads24h} ads in 24h`); score += 2; }
    if (ageH !== null && ageH < 24) { flags.push(`account only ${ageH}h old`); score += 2; }
    return { level: score >= 3 ? 'HIGH' : (score >= 1 ? 'MED' : 'LOW'), score, flags, kids: kids.length, ads24h, ageH };
}
const riskCell = r => `${r.level === 'HIGH' ? '🔴' : r.level === 'MED' ? '🟡' : '🟢'} <small>${esc((r.flags || []).join(', ') || 'clean')}${r.ads24h ? ' | ads24h: ' + r.ads24h : ''}</small>`;

// approve = sirf blockchain verify hone par; reject = refund
async function resolveWithdraw(reqId, approve, txHash) {
    reqId = String(reqId);
    const hash = String(txHash || '').trim().toLowerCase();
    if (approve) {
        const v = await verifyTx(reqId, hash);
        if (!v.ok) return { ok: false, message: 'Verify fail:\n' + v.checks.join('\n') };
        const p = await PendingRequest.findOne({ reqId });
        const u = await User.findOne({ id: p.userId });
        try { await Payout.create({ reqId, tx: hash, userId: p.userId, username: (u && u.username) || 'User', amount: p.amount, address: p.address, verifiedAt: Date.now(), approvedBy: String(ADMIN_USERNAME) }); }
        catch (e) { if (e.code === 11000) return { ok: false, message: 'Ye TXID ya request pehle use ho chuki hai' }; throw e; }
    }
    const pr = await PendingRequest.findOneAndDelete({ reqId });
    if (!pr) { if (approve) await Payout.deleteOne({ reqId }); return { ok: false, message: 'Request already handled / not found' }; }
    await User.updateOne(
        { id: pr.userId },
        approve
            ? { $set: { 'withdrawals.$[w].status': 'PAID', 'withdrawals.$[w].tx': hash }, $inc: { totalWithdrawn: pr.amount } }
            : { $set: { 'withdrawals.$[w].status': 'DECLINED' }, $inc: { balance: pr.amount } },
        { arrayFilters: [{ 'w.id': reqId }] }
    );
    sendMsg(pr.userId, approve
        ? `✅ Your withdrawal of <b>${fmtD(pr.amount)} ${COIN}</b> has been paid!\n🔗 <a href="${txUrl(hash)}">View transaction</a>`
        : `❌ Your withdrawal of <b>${fmtD(pr.amount)} ${COIN}</b> was declined and the amount was refunded.`);
    if (approve) postProof(reqId);
    return { ok: true, pr };
}

app.post('/admin/verify-tx', checkAdmin, wrap(async (req, res) => {
    const v = await verifyTx(req.body.reqId, String(req.body.txHash || '').trim().toLowerCase());
    res.json({ ok: v.ok, message: v.checks.join('\n') });
}));

// ---------- TELEGRAM WEBHOOK ----------
app.post('/api/webhook', async (req, res) => {
    if (req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) return res.sendStatus(403);
    res.sendStatus(200);

    try {
        const update = req.body;

        if (update.message && update.message.text !== undefined) {
            const msg = update.message;
            const chatId = String(msg.chat.id);
            const text = msg.text || '';
            if (msg.chat.type !== 'private') return;

            const known = await User.findOne({ id: chatId });
            if (known && known.isBanned) return sendMsg(chatId, '⚠️ <b>Access Denied:</b> Your account has been banned.');

            if (text.startsWith('/start')) {
                console.log('📩 /start received from', chatId, 'text:', JSON.stringify(text));
                const m = text.match(/^\/start(?:@\w+)?\s+(?:ref_?)?(\d{1,20})\s*$/i);
                let referrer = m ? m[1] : null;
                if (referrer === chatId) referrer = null;
                if (referrer && !(await User.exists({ id: referrer }))) {
                    console.log('Referral: referrer not found in DB', referrer);
                    referrer = null;
                }

                const name = displayName(msg.from);
                let user;
                try {
                    user = await User.findOneAndUpdate(
                        { id: chatId },
                        { $set: { username: name } },
                        { upsert: true, new: true, setDefaultsOnInsert: true }
                    );
                } catch (e) {
                    if (e && e.code === 11000) user = await User.findOneAndUpdate({ id: chatId }, { $set: { username: name } }, { new: true });
                    else throw e;
                }
                if (referrer && user && !user.referredBy && !user.isVerified) {
                    await User.updateOne({ id: chatId, referredBy: null }, { $set: { referredBy: referrer } });
                    console.log(`Referral linked: ${chatId} <- ${referrer}`);
                }

                const vs = await verifyUserNow(chatId);
                if (vs === 'OK') await sendWelcome(chatId, welcomeKb());
                else await sendJoinPrompt(chatId, vs === 'ERROR' ? 'Channel check abhi nahi ho saka. Thori der baad "Check / Verify" dabao.' : null);
            } else if (text === '/admin' && chatId === ADMIN_ID) {
                await sendMsg(chatId, '👑 <b>BabyDoge TapFi Admin</b>',
                    PUBLIC_URL ? { inline_keyboard: [[{ text: '🔐 Admin Login Panel', url: `${PUBLIC_URL}/admin/login` }]] } : undefined);
            }

        } else if (update.callback_query) {
            const q = update.callback_query;
            const chatId = String(q.message.chat.id);
            const data = q.data || '';

            if (data === 'check_verify') {
                const uid = String(q.from.id);
                const vs = await verifyUserNow(uid);
                if (vs === 'OK') {
                    await tg('answerCallbackQuery', { callback_query_id: q.id, text: '✅ Verified! Bot khul gaya.' });
                    return sendWelcome(uid, welcomeKb());
                }
                const txt = vs === 'ERROR' ? 'Abhi check nahi ho saka, dobara try karo.' : 'Dono channels abhi join nahi hain. Pehle join karo.';
                return tg('answerCallbackQuery', { callback_query_id: q.id, text: txt, show_alert: true });
            }

            const m = data.match(/^(approve|reject)_(wd_[a-f0-9]+)$/);
            if (!m) return;

            if (chatId !== ADMIN_ID) return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Unauthorized!' });

            const approve = m[1] === 'approve';
            if (approve) return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Admin panel me TXID daal kar verify aur approve karo.', show_alert: true });
            const r = await resolveWithdraw(m[2], approve);
            if (!r.ok) return tg('answerCallbackQuery', { callback_query_id: q.id, text: String(r.message || 'Already handled!').slice(0, 190), show_alert: true });

            tg('editMessageText', {
                chat_id: chatId,
                message_id: q.message.message_id,
                parse_mode: 'HTML',
                text: `${approve ? '✅ <b>Approved</b>' : '❌ <b>Rejected</b>'}\nUser ID: ${esc(r.pr.userId)}\nAmount: ${fmtD(r.pr.amount)} ${COIN}`
            });
            tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Done!' });
        }
    } catch (e) {
        console.log('Webhook error:', e);
    }
});

// ---------- ADMIN PANEL ----------
const sessions = new Map();
const attempts = new Map();
const parseCookies = h => Object.fromEntries(
    (h || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(p => [p[0], decodeURIComponent(p.slice(1).join('='))])
);
const safeEq = (a, b) => {
    const x = crypto.createHash('sha256').update(String(a)).digest();
    const y = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(x, y);
};

// ---------- ADMIN 2FA (TOTP) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(str) {
    let bits = '';
    for (const c of str) { const i = B32.indexOf(c); if (i < 0) return null; bits += i.toString(2).padStart(5, '0'); }
    const bytes = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
    return Buffer.from(bytes);
}
function b32encode(buf) {
    let bits = '', out = '';
    for (const b of buf) bits += b.toString(2).padStart(8, '0');
    for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
    return out;
}
function totpAt(key, step) {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', key).update(buf).digest();
    const o = h[h.length - 1] & 15;
    const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
    return String(n % 1000000).padStart(6, '0');
}
const ADMIN_TOTP_SECRET = (process.env.ADMIN_TOTP_SECRET || '').replace(/[\s=-]/g, '').toUpperCase();
if (ADMIN_TOTP_SECRET && !(b32decode(ADMIN_TOTP_SECRET) || []).length) {
    console.error('❌ ADMIN_TOTP_SECRET invalid (base32 A-Z, 2-7 hona chahiye).');
    process.exit(1);
}
const TOTP_ON = !!ADMIN_TOTP_SECRET;
const setupSecret = b32encode(crypto.randomBytes(20));
let lastTotpStep = 0;
function verifyTotp(secret, code) {
    const key = b32decode(secret);
    code = String(code || '').replace(/\s/g, '');
    if (!key || !key.length || !/^\d{6}$/.test(code)) return false;
    const cur = Math.floor(Date.now() / 30000);
    for (let d = -1; d <= 1; d++) {
        const st = cur + d;
        if (st > lastTotpStep && safeEq(totpAt(key, st), code)) { lastTotpStep = st; return true; }
    }
    return false;
}

function checkAdmin(req, res, next) {
    const t = parseCookies(req.headers.cookie).admin_session;
    if (t && sessions.has(t) && sessions.get(t) > Date.now()) return next();
    if (req.method === 'GET') return res.redirect('/admin/login');
    return res.status(401).json({ ok: false, message: 'Not logged in' });
}

app.get('/admin/login', (req, res) => {
    res.send(`<!DOCTYPE html><html><head><title>Admin Login</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#fff;display:flex;justify-content:center;align-items:center;height:100vh;margin:0}.c{background:#0c121d;border:1px solid #1d2a40;padding:30px;border-radius:16px;width:90%;max-width:360px;text-align:center}h2{color:#19f5a5}input{width:100%;padding:12px;margin-bottom:12px;background:#05080f;border:1px solid #2a3a55;color:#fff;border-radius:8px}button{width:100%;padding:12px;background:#19f5a5;color:#031410;font-weight:bold;border:none;border-radius:8px;cursor:pointer}</style></head>
<body><div class="c"><h2>🔐 BabyDoge TapFi Admin</h2><form action="/admin/login" method="POST"><input name="username" placeholder="Username" required><input type="password" name="password" placeholder="Password" required>${TOTP_ON ? '<input name="code" placeholder="2FA Code (6 digits)" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required>' : ''}<button>Login</button></form></div></body></html>`);
});

app.post('/admin/login', (req, res) => {
    const ip = req.ip;
    const a = attempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60 * 1000) { a.n = 0; a.t = Date.now(); }
    if (a.n >= 5) return res.status(429).send('Too many attempts. Try again in 15 minutes.');

    const { username = '', password = '', code = '' } = req.body;
    const passOk = safeEq(username, ADMIN_USERNAME) & safeEq(password, ADMIN_PASSWORD);
    const codeOk = !TOTP_ON || verifyTotp(ADMIN_TOTP_SECRET, code);
    if (passOk && codeOk) {
        attempts.delete(ip);
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, Date.now() + 24 * 3600 * 1000);
        res.setHeader('Set-Cookie',
            `admin_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${PUBLIC_URL.startsWith('https') ? '; Secure' : ''}`);
        return res.redirect('/admin/dashboard');
    }
    a.n++;
    attempts.set(ip, a);
    res.send(`<script>alert('Invalid Credentials!');location.href='/admin/login'</script>`);
});

app.get('/admin/2fa-setup', checkAdmin, (req, res) => {
    const label = encodeURIComponent('BabyDoge TapFi Admin');
    const uri = `otpauth://totp/${label}?secret=${setupSecret}&issuer=${label}&digits=6&period=30`;
    const body = TOTP_ON
        ? `<h2>✅ 2FA is ON</h2><p>Login par ab password ke saath authenticator ka 6-digit code lagta hai.</p>`
        : `<h2>🔐 2FA Setup</h2>
<p><b>Step 1:</b> Google Authenticator / Authy me "Enter setup key" chuno aur ye key daalo (Time based):</p>
<p><code style="font-size:16px;word-break:break-all">${setupSecret}</code></p>
<p>Ya phone par ye link tap karo: <a href="${uri}">Open in Authenticator</a></p>
<p><b>Step 2:</b> Render → Environment me variable banao:<br><code>ADMIN_TOTP_SECRET</code> = <code>${setupSecret}</code></p>
<p><b>Step 3:</b> Redeploy karo. Uske baad login par 2FA code maanga jayega.</p>
<p style="color:#f59e0b">Dhyan: Step 2 karne se pehle ye page band na karo, nahi to key badal jayegi (server restart par nayi key banti hai). Env set hone ke baad ye key dobara nahi dikhegi.</p>`;
    res.send(`<!DOCTYPE html><html><head><title>2FA Setup</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>body{background:#05080f;color:#f3f4f6;font-family:'Segoe UI',sans-serif;padding:20px;line-height:1.6}h2{color:#19f5a5}code{background:#0c121d;padding:3px 6px;border-radius:6px;color:#19f5a5}a{color:#19f5a5}</style></head>
<body>${body}<p><a href="/admin/dashboard">← Back to dashboard</a></p></body></html>`);
});

app.get('/admin/logout', (req, res) => {
    const t = parseCookies(req.headers.cookie).admin_session;
    if (t) sessions.delete(t);
    res.setHeader('Set-Cookie', 'admin_session=; Path=/; HttpOnly; Max-Age=0');
    res.redirect('/admin/login');
});

app.get('/admin/dashboard', checkAdmin, wrap(async (req, res) => {
    const [totalUsers, verified, pending, agg, secBlocked, secReviewN] = await Promise.all([
        User.countDocuments(),
        User.countDocuments({ isVerified: true }),
        PendingRequest.find({}).sort({ _id: -1 }),
        User.aggregate([{ $group: {
            _id: null,
            bal: { $sum: '$balance' },
            paid: { $sum: '$totalWithdrawn' },
            ads: { $sum: '$adsWatched' },
            tg2: { $sum: { $cond: ['$tasks.tg2', 1, 0] } },
            tg3: { $sum: { $cond: ['$tasks.tg3', 1, 0] } },
            yt1: { $sum: { $cond: ['$tasks.yt1', 1, 0] } },
            yt2: { $sum: { $cond: ['$tasks.yt2', 1, 0] } },
            join: { $sum: { $cond: ['$joinBonus', 1, 0] } },
            refs: { $sum: { $cond: [{ $isArray: '$referrals' }, { $size: '$referrals' }, 0] } }
        } }]),
        User.countDocuments({ secStatus: 'SECURITY_BLOCKED' }),
        User.countDocuments({ secReview: true })
    ]);
    const s = agg[0] || { bal: 0, paid: 0, ads: 0, tg2: 0, tg3: 0, yt1: 0, yt2: 0, join: 0, refs: 0 };
    const totalAds = Number(s.ads) || 0;

    const taskCount = (s.tg2 || 0) + (s.tg3 || 0) + (s.yt1 || 0) + (s.yt2 || 0);
    const rwTasks = taskCount * TASK_REWARD;
    const rwRefs = (s.refs || 0) * REF_BONUS;
    const rwJoin = (s.join || 0) * JOIN_BONUS;
    const rwAds = totalAds * AD_REWARD;
    const pendingAmt = pending.reduce((t, r) => t + (Number(r.amount) || 0), 0);
    const rwTap = Math.max(0, (Number(s.bal) || 0) + (Number(s.paid) || 0) + pendingAmt - rwTasks - rwRefs - rwJoin - rwAds);
    const rwAll = rwTasks + rwRefs + rwJoin + rwAds + rwTap;
    const whi = await tg('getWebhookInfo', {});
    const wh = whi.ok ? whi.result : {};
    const q = String(req.query.search || '').trim().slice(0, 64);
    const found = q ? await User.findOne({ $or: [{ id: q }, { username: q.startsWith('@') ? q : '@' + q }] }) : null;

    const pRisk = await Promise.all(pending.map(r => withdrawRisk(r.userId, r.address).catch(e => ({ level: 'LOW', flags: ['risk check error'], kids: 0 }))));
    const riskHigh = pRisk.filter(x => x.level === 'HIGH').length, riskMed = pRisk.filter(x => x.level === 'MED').length;

    const pStats = await Promise.all(pending.map(r =>
        userStats(r.userId).catch(() => ({ refs: 0, ads: 0, totalWithdrawn: 0, paidCount: 0 }))
    ));

    const pNames = await User.find({ id: { $in: pending.map(r => r.userId) } }, { id: 1, username: 1 }).lean();
    const nameOf = new Map(pNames.map(x => [x.id, x.username]));
    const reqRows = pending.map((r, i) => `<div class="rq">
<div class="rq-top"><div><b>${esc(nameOf.get(r.userId) || 'User')}</b><br><code>${esc(r.userId)}</code></div><div class="rq-amt">${fmtD(r.amount)} ${COIN}<br><button class="cp" data-copy="${fromMicro(r.amount)}">📋 Copy Amount</button></div></div>
<div class="rq-grid"><div><small>Verified refs</small><b>${pStats[i].refs}</b></div><div><small>Ads watched</small><b>${pStats[i].ads}</b></div><div><small>Withdrawn (paid #)</small><b>${fmtD(pStats[i].totalWithdrawn)} (${pStats[i].paidCount})</b></div><div><small>Requested</small><b>${r._id.getTimestamp().toISOString().slice(0, 16).replace('T', ' ')} UTC</b></div></div>
<div class="rq-wallet"><small>Wallet (BEP-20)</small><code>${esc(r.address)}</code><br><button class="cp" data-copy="${esc(r.address)}">📋 Copy Address</button></div>
<div class="rq-risk">${riskCell(pRisk[i])}</div>
<input id="tx_${esc(r.reqId)}" placeholder="Transaction Hash (TXID) 0x...">
<div class="rq-btns"><button class="b" data-act="verify" data-id="${esc(r.reqId)}">🔍 Verify</button><button class="b g" data-act="req" data-do="approve" data-id="${esc(r.reqId)}">✅ Approve</button><button class="b r" data-act="req" data-do="reject" data-id="${esc(r.reqId)}">❌ Reject</button><button class="b r" data-act="blk" data-uid="${esc(r.userId)}">🚫 Block</button></div></div>`).join('');

    let userBox = '';
    if (found) {
        const ts = tapState(found);
        const fs = await userStats(found.id).catch(() => ({ refs: 0 }));
        userBox = `<div class="box">
<p>👤 <b>${esc(found.username)}</b> | ID: <code>${esc(found.id)}</code></p>
<p>💰 Balance: <b>${fmtD(found.balance)} ${COIN}</b> | 📤 Total Withdrawn: <b>${fmtD(found.totalWithdrawn)} ${COIN}</b></p>
<p>✅ Verified: ${found.isVerified ? 'Yes' : 'No'} | 🚫 Banned: ${found.isBanned ? 'Yes' : 'No'} | 👥 Referrals (verified): ${fs.refs} | Referred by: ${esc(found.referredBy || 'Direct')} | Ref credited: ${found.refCredited ? 'Yes' : 'No'} | Device allowed: ${found.deviceOk ? 'Yes' : 'No'}</p>
<p>👆 Today's lines: ${ts.done} / ${ROUNDS_PER_DAY} | 🎬 Ads watched: ${Number(found.adsWatched) || 0} | 🏦 Last wallet: <code>${esc(found.wallet || 'not linked')}</code></p>
<p>🛡 Security: <b>${esc(found.secStatus || 'OK')}</b>${found.secReason ? ' (' + esc(found.secReason) + ')' : ''} | Review flag: ${found.secReview ? 'Yes' : 'No'} | Restricts: ${found.secRestrictCount || 0}</p>
<div class="row"><input type="number" step="any" id="amt" placeholder="Amount (${COIN})">
<button class="b g" data-act="bal" data-do="add" data-uid="${esc(found.id)}">+ Add</button>
<button class="b r" data-act="bal" data-do="cut" data-uid="${esc(found.id)}">- Cut</button>
<button class="b r" data-act="ban" data-do="ban" data-uid="${esc(found.id)}">Ban</button>
<button class="b g" data-act="ban" data-do="unban" data-uid="${esc(found.id)}">Unban</button>
<button class="b g" data-act="sec" data-do="unblock" data-uid="${esc(found.id)}">Unblock (Security)</button>
<button class="b" data-act="dev" data-uid="${esc(found.id)}">Reset Device</button>
<button class="b" data-act="wal" data-uid="${esc(found.id)}">Reset Wallet</button>
<button class="b g" data-act="allowdev" data-uid="${esc(found.id)}">Allow Device</button>
<button class="b g" data-act="cref" data-uid="${esc(found.id)}">Credit Referral</button></div>
<div class="row"><input id="smsg" placeholder="Message to this user"><button class="b" data-act="msg" data-uid="${esc(found.id)}">Send</button></div></div>`;
    } else if (q) {
        userBox = '<p style="color:#ef4444">User not found!</p>';
    }

    const payInfo = 'Withdrawals: <b>Manual</b> (pehle payment bhejo, phir Approve dabao)';

    const bounties = await Bounty.find({ status: 'PENDING' }).sort({ _id: 1 }).limit(50).lean();
    const bStats = {};
    for (const x of await Bounty.aggregate([{ $match: { userId: { $in: bounties.map(b => b.userId) } } },
        { $group: { _id: { u: '$userId', s: '$status' }, n: { $sum: 1 } } }])) {
        const t = bStats[x._id.u] || (bStats[x._id.u] = { total: 0, APPROVED: 0, REJECTED: 0, PENDING: 0 });
        t[x._id.s] = x.n; t.total += x.n;
    }
    const bountyCards = bounties.map(b => `<div style="border:1px solid #243049;border-radius:12px;padding:14px;margin-bottom:12px">
<code>${esc(b.userId)}</code><br>
<div style="font-size:13px;margin:6px 0 10px;line-height:1.7">📊 Total submit: <b>${bStats[b.userId].total}</b> | ✅ Approved: <b>${bStats[b.userId].APPROVED}</b> | ❌ Rejected: <b>${bStats[b.userId].REJECTED}</b> | ⏳ Pending: <b>${bStats[b.userId].PENDING}</b><br>📌 Channel: <code>${esc(b.channel || '-')}</code></div><a style="color:#19f5a5;word-break:break-all" target="_blank" rel="noopener" href="${esc(bountyUrl(b.post))}">${esc(bountyUrl(b.post))}</a><br>
<button class="cp" data-copy="${esc(bountyUrl(b.post))}">📋 Copy Link</button>
<p style="font-size:12px;color:#7e8ba3;margin:8px 0">Check: ${b.post.startsWith('yt:') ? 'video 4+ minute, 1000+ subscribers, 300+ views' : '1000+ subscribers'}, channel isi user ka ho</p>
<input id="bn_${b._id}" type="number" placeholder="Reward ${BOUNTY_MIN} - ${BOUNTY_MAX}" style="margin-bottom:8px">
<button class="b g" data-act="bn" data-do="approve" data-id="${b._id}">✅ Approve</button> <button class="b r" data-act="bn" data-do="reject" data-id="${b._id}">❌ Reject</button></div>`).join('');

    res.send(`<!DOCTYPE html><html><head><title>BabyDoge TapFi Admin</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#f3f4f6;margin:0;padding:16px}h1{color:#19f5a5;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.lo{background:#ef4444;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:16px}
.st{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:14px}.st small{color:#7e8ba3;font-size:11px;text-transform:uppercase}.st div{font-size:19px;font-weight:bold;color:#19f5a5;margin-top:6px}
.card{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:16px;margin-bottom:16px}.card h3{color:#19f5a5;margin:0 0 10px;font-size:15px}
input,textarea{background:#05080f;border:1px solid #2a3a55;color:#fff;padding:10px;border-radius:8px;width:100%;font-size:14px}.row{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}.row input{flex:1;min-width:120px}
.b{background:#19f5a5;color:#031410;border:none;font-weight:bold;padding:9px 14px;border-radius:8px;cursor:pointer}.b.g{background:#22c55e;color:#fff}.b.r{background:#ef4444;color:#fff}
table{width:100%;border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;word-break:break-all}th{color:#7e8ba3}.box{background:#05080f;padding:12px;border-radius:8px;border:1px solid #1d2a40;margin-top:10px;font-size:13px;line-height:1.8}.rq{background:#05080f;border:1px solid #1d2a40;border-radius:10px;padding:12px;margin-bottom:10px}.rq-top{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}.rq code{color:#19f5a5;word-break:break-all;font-size:13px}.rq-amt{color:#19f5a5;font-weight:bold;font-size:16px}.rq-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:12px 0}.rq small{color:#7e8ba3}.rq-grid small,.rq-wallet small{display:block;font-size:11px}.rq-grid b{font-size:13px}.rq-risk{font-size:12px;margin:8px 0}.rq-btns{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}.rq-btns .b{flex:1;min-width:110px;padding:13px}.cp{background:#1d2a40;color:#fff;border:1px solid #2a3a55;border-radius:6px;padding:7px 10px;font-size:12px;margin-top:6px;cursor:pointer}</style></head><body>
<div class="top"><h1>👑 BabyDoge TapFi Admin</h1><span><a class="lo" style="background:#60a5fa;color:#031410;margin-right:6px" href="/admin/ads-list">🎬 Ads List</a><a class="lo" style="background:#f59e0b;color:#031410;margin-right:6px" href="/admin/security">🛡 Security${secBlocked || secReviewN ? ' (' + secBlocked + '/' + secReviewN + ')' : ''}</a><a class="lo" style="background:#19f5a5;color:#031410;margin-right:6px" href="/admin/contest">🏆 Weekly Contest</a><a class="lo" href="/admin/logout">Logout</a></span></div>
<p style="font-size:12px;margin-bottom:6px">${TOTP_ON ? '🔒 2FA: <b>ON</b>' : '⚠️ 2FA: <b style="color:#f59e0b">OFF</b> - <a href="/admin/2fa-setup" style="color:#19f5a5">Enable now</a>'} | 🛡 Anti-fraud: <b>${SECURITY_ON ? 'ON' : 'OFF'}</b> | 🔗 Device lock: <b>${DEVICE_LOCK ? 'ON' : 'OFF'}</b></p>
<p style="font-size:12px;color:#7e8ba3;margin-bottom:6px;word-break:break-all">${payInfo}</p>
<p style="font-size:12px;color:#7e8ba3;margin-bottom:12px;word-break:break-all">Webhook: <code>${esc(wh.url || 'NOT SET')}</code> | Pending: ${esc(wh.pending_update_count || 0)}${wh.last_error_message ? ' | <span style="color:#ef4444">Last error: ' + esc(wh.last_error_message) + '</span>' : ''} | Server: ${esc(PUBLIC_URL || 'PUBLIC_URL not set')}</p>
<div class="grid">
<div class="st"><small>Total Users</small><div>${totalUsers}</div></div>
<div class="st"><small>Verified Users</small><div>${verified}</div></div>
<div class="st"><small>Users' Balance</small><div>${fmtD(s.bal)} ${COIN}</div></div>
<div class="st"><small>Paid Out</small><div>${fmtD(s.paid)} ${COIN}</div></div>
<div class="st"><small>Pending Requests</small><div>${pending.length}</div></div>
<div class="st"><small>🎬 Total Ads Watched</small><div>${totalAds.toLocaleString('en-US')}</div></div>
<div class="st"><small>Ads Reward Given</small><div>${fmtD(totalAds * AD_REWARD)} ${COIN}</div></div></div>
<div class="card"><h3>📊 Rewards Given (by source)</h3>
<table>
<tr><th>Source</th><th>Count</th><th>Total</th></tr>
<tr><td>✅ Tasks (TG + YT)</td><td>${taskCount}</td><td><b>${fmtD(rwTasks)} ${COIN}</b></td></tr>
<tr><td>👥 Referral bonus</td><td>${s.refs || 0}</td><td><b>${fmtD(rwRefs)} ${COIN}</b></td></tr>
<tr><td>🎁 Joining bonus</td><td>${s.join || 0}</td><td><b>${fmtD(rwJoin)} ${COIN}</b></td></tr>
<tr><td>🎬 Watch Ads</td><td>${totalAds}</td><td><b>${fmtD(rwAds)} ${COIN}</b></td></tr>
<tr><td>👆 Tap + Daily + AdsGram + Admin (est.)</td><td>-</td><td><b>${fmtD(rwTap)} ${COIN}</b></td></tr>
<tr><td><b>TOTAL</b></td><td></td><td><b>${fmtD(rwAll)} ${COIN}</b></td></tr>
</table>
<p style="font-size:11px;color:#7e8ba3;margin-top:8px">Tap line ka alag counter nahi hai, isliye wo hisaab se nikala gaya (balance + paid + pending - baaki rewards). Isme daily bonus, AdsGram ads aur admin ke add/cut bhi shamil hain. Purane users ko purane reward rates par mila tha, isliye ye numbers sirf andaza hain.</p></div>
<div class="card"><h3>🧹 Channel Sweep (manual)</h3><p style="font-size:12px;color:#7e8ba3;margin-bottom:8px">Auto sweep band hai (isse verified count achanak nahi girta). Is button se jab chaho sab verified users ko channel ke liye live check kar sakte ho; jo channel chhod chuke honge wo unverify honge.</p><p style="font-size:12px;margin-bottom:10px">${sweepText()}</p><button class="b g" style="width:100%" data-act="sweep">Re-check all verified users now</button></div>
<div class="card"><h3>⏳ Pending Withdrawal Requests</h3>${pending.length ? `<p style="font-size:12px;margin-bottom:8px">🔴 High risk: <b>${riskHigh}</b> &nbsp; 🟡 Medium: <b>${riskMed}</b> &nbsp; 🟢 Low: <b>${pending.length - riskHigh - riskMed}</b></p>${riskHigh ? `<button class="b r" style="width:100%;margin-bottom:10px" data-act="rejhigh">Reject all 🔴 High-risk requests (balance refund)</button>` : ''}${reqRows}` : '<p style="color:#7e8ba3;font-size:12px">No pending requests.</p>'}</div>
<div class="card"><h3>🎯 Bounty Requests (${bounties.length})</h3>${bountyCards || '<p style="color:#7e8ba3;font-size:12px">No pending requests.</p>'}</div>
<div class="card"><h3>🔍 Search & Manage User</h3><form method="GET" class="row"><input name="search" placeholder="Telegram ID or @username" value="${esc(q)}"><button class="b">Search</button></form>${userBox}</div>
<div class="card"><h3>🛠 Referral Repair</h3><p style="font-size:12px;color:#7e8ba3;margin-bottom:10px">Missed referrals (user verified but referrer got no bonus) ko ek click me theek karo.</p><button class="b g" style="width:100%" data-act="rep">Repair All Referrals</button></div>
<div class="card"><h3>📢 Broadcast</h3><input id="bcimg" placeholder="🖼 Image link (optional) - direct link jaise https://i.ibb.co/xxxx/pic.jpg" style="width:100%;margin-bottom:10px"><textarea id="bc" rows="3" placeholder="Message / description to all users..."></textarea><button class="b" style="margin-top:10px;width:100%" data-act="bc">Send Broadcast</button></div>
<script>
document.addEventListener('click',async e=>{const c=e.target.closest('[data-copy]');if(!c)return;const v=c.dataset.copy,old=c.textContent;
try{await navigator.clipboard.writeText(v)}catch(x){const t=document.createElement('textarea');t.value=v;document.body.append(t);t.select();document.execCommand('copy');t.remove()}
c.textContent='✅ Copied';setTimeout(()=>c.textContent=old,1500)});
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});const d=await r.json();alert(d.message||'Done');return d}
document.addEventListener('click',async e=>{const b=e.target.closest('[data-act]');if(!b)return;const a=b.dataset.act;let d;
if(a==='bn'){d=await post('/admin/bounty',{id:b.dataset.id,action:b.dataset.do,reward:document.getElementById('bn_'+b.dataset.id).value});if(d.ok)location.reload();return}
const h=document.getElementById('tx_'+b.dataset.id);
if(a==='verify'){await post('/admin/verify-tx',{reqId:b.dataset.id,txHash:h.value});return}
if(a==='req'){d=await post('/admin/action',{reqId:b.dataset.id,action:b.dataset.do,txHash:h?h.value:''});if(!d.ok)return}
else if(a==='bal'){const amount=document.getElementById('amt').value;if(!amount)return alert('Enter amount');d=await post('/admin/balance',{userId:b.dataset.uid,amount,action:b.dataset.do})}
else if(a==='ban')d=await post('/admin/ban',{userId:b.dataset.uid,action:b.dataset.do});
else if(a==='sec'){d=await post('/admin/security/action',{userId:b.dataset.uid,action:b.dataset.do})}
else if(a==='blk'){if(!confirm('Is user ko bot se bilkul block karna hai? (app + bot start band)'))return;d=await post('/admin/ads-list/block',{userId:b.dataset.uid,action:'block'})}
else if(a==='dev'){if(!confirm('Reset device lock for this user?'))return;d=await post('/admin/resetdevice',{userId:b.dataset.uid})}
else if(a==='wal'){if(!confirm('Unlink wallet for this user?'))return;d=await post('/admin/resetwallet',{userId:b.dataset.uid})}
else if(a==='rep'){if(!confirm('Repair all missed referrals?'))return;d=await post('/admin/repairrefs',{})}
else if(a==='sweep'){if(!confirm('Sab verified users ko channel ke liye live check karna hai? (kuch minute lagte hain)'))return;d=await post('/admin/sweep',{})}
else if(a==='rejhigh'){if(!confirm('Reject ALL high-risk requests? (balance wapas user ko mil jayega)'))return;d=await post('/admin/rejecthigh',{})}
else if(a==='cref'){d=await post('/admin/creditref',{userId:b.dataset.uid})}
else if(a==='allowdev'){if(!confirm('Allow this user (skip fingerprint/IP matching)?'))return;d=await post('/admin/allowdevice',{userId:b.dataset.uid})}
else if(a==='msg'){const message=document.getElementById('smsg').value;if(!message)return;d=await post('/admin/msg',{userId:b.dataset.uid,message})}
else if(a==='bc'){const message=document.getElementById('bc').value;const image=document.getElementById('bcimg').value.trim();if(!message&&!image)return;if(!confirm(image?'Send image + text to all users?':'Send to all users?'))return;d=await post('/admin/broadcast',{message,image})}
if(a!=='msg'&&a!=='bc')location.reload()});
</script></body></html>`);
}));

app.post('/admin/bounty', checkAdmin, wrap(async (req, res) => {
    const { id, action } = req.body;
    if (!mongoose.isValidObjectId(id) || !['approve', 'reject'].includes(action)) return res.json({ ok: false, message: 'Invalid request' });
    const approve = action === 'approve', n = Number(req.body.reward);
    if (approve && !(n >= BOUNTY_MIN && n <= BOUNTY_MAX)) return res.json({ ok: false, message: `Reward ${BOUNTY_MIN} se ${BOUNTY_MAX} ke darmiyan likho` });
    // sirf PENDING badalta hai, is liye double approve namumkin
    const b = await Bounty.findOneAndUpdate({ _id: id, status: 'PENDING' },
        { status: approve ? 'APPROVED' : 'REJECTED', reward: approve ? toMicro(n) : 0 }, { new: true });
    if (!b) return res.json({ ok: false, message: 'Request pehle hi process ho chuki hai' });
    if (approve) await User.updateOne({ id: b.userId }, { $inc: { balance: b.reward } });
    sendMsg(b.userId, approve ? `🎉 Your bounty is approved! +${fmtD(b.reward)} ${COIN} added to your balance.` : '❌ Your bounty request was rejected.');
    res.json({ ok: true, message: approve ? 'Approved!' : 'Rejected!' });
}));

app.post('/admin/action', checkAdmin, wrap(async (req, res) => {
    const { reqId, action, txHash } = req.body;
    if (!['approve', 'reject'].includes(action)) return res.json({ ok: false, message: 'Invalid action' });
    const r = await resolveWithdraw(reqId, action === 'approve', txHash);
    if (!r.ok) return res.json({ ok: false, message: r.message });
    res.json({ ok: true, message: `Request ${action}d!` });
}));

// FIX: ye 3 admin routes dashboard buttons ke liye missing the
app.post('/admin/sweep', checkAdmin, wrap(async (req, res) => {
    if (sweepState.running) return res.json({ ok: false, message: `Sweep already running: ${sweepState.done}/${sweepState.total}` });
    sweepChannels();
    res.json({ ok: true, message: 'Sweep shuru ho gaya. Kuch minute baad dashboard refresh karo.' });
}));

app.post('/admin/rejecthigh', checkAdmin, wrap(async (req, res) => {
    const list = await PendingRequest.find({}).sort({ _id: 1 }).lean();
    if (!list.length) return res.json({ ok: false, message: 'No pending requests.' });
    let n = 0;
    for (const p of list) {
        const rk = await withdrawRisk(p.userId, p.address).catch(() => ({ level: 'LOW' }));
        if (rk.level !== 'HIGH') continue;
        try { const r = await resolveWithdraw(p.reqId, false); if (r.ok) n++; }
        catch (e) { console.log('rejecthigh error', p.reqId, e.message); }
        await sleep(100);
    }
    res.json({ ok: true, message: `${n} high-risk request(s) rejected, balance wapas user ko mil gaya.` });
}));

app.post('/admin/balance', checkAdmin, wrap(async (req, res) => {
    const { userId, action } = req.body;
    const amt = toMicro(req.body.amount);
    if (!Number.isFinite(amt) || amt <= 0 || amt > 1e9 * U) return res.json({ ok: false, message: 'Invalid amount' });

    let u;
    if (action === 'add') {
        u = await User.findOneAndUpdate({ id: String(userId) }, { $inc: { balance: amt } }, { new: true });
    } else {
        u = await User.findOneAndUpdate(
            { id: String(userId), balance: { $gte: amt } },
            { $inc: { balance: -amt } },
            { new: true }
        );
    }
    if (!u) return res.json({ ok: false, message: 'User not found or balance too low' });

    sendMsg(u.id, action === 'add'
        ? `🎁 Admin added +${fmtD(amt)} ${COIN} to your balance!`
        : `⚠️ Admin deducted ${fmtD(amt)} ${COIN} from your balance.`);
    res.json({ ok: true, message: `Done. New balance: ${fmtD(u.balance)} ${COIN}` });
}));

app.post('/admin/ban', checkAdmin, wrap(async (req, res) => {
    const ban = req.body.action === 'ban';
    const u = await User.findOneAndUpdate({ id: String(req.body.userId) }, { isBanned: ban }, { new: true });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    sendMsg(u.id, ban ? '🚫 <b>Account Banned</b> by admin.' : '✅ <b>Account Unbanned</b> by admin.');
    res.json({ ok: true, message: ban ? 'User banned' : 'User unbanned' });
}));

app.post('/admin/resetdevice', checkAdmin, wrap(async (req, res) => {
    const r = await Device.deleteMany({ userId: String(req.body.userId) });
    res.json({ ok: true, message: `Device lock reset (${r.deletedCount} device removed).` });
}));

app.post('/admin/resetwallet', checkAdmin, wrap(async (req, res) => {
    const u = await User.findOneAndUpdate({ id: String(req.body.userId) }, { $set: { wallet: null } }, { new: true });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    res.json({ ok: true, message: 'Wallet info cleared.' });
}));

app.post('/admin/allowdevice', checkAdmin, wrap(async (req, res) => {
    const u = await User.findOneAndUpdate({ id: String(req.body.userId) }, { $set: { deviceOk: true } }, { new: true });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    res.json({ ok: true, message: 'Device allowed. User can open the app again.' });
}));

app.post('/admin/creditref', checkAdmin, wrap(async (req, res) => {
    const u = await User.findOne({ id: String(req.body.userId) });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    if (!u.referredBy) return res.json({ ok: false, message: 'This user has no referrer (Referred by = Direct). The /start link did not reach the bot.' });
    if (!u.isVerified) return res.json({ ok: false, message: 'User is not verified yet.' });
    const done = await creditReferral(u.id);
    res.json({ ok: done, message: done ? 'Referral credited and referrer notified.' : 'Nothing to credit: already in referrer list, or referrer not found in DB.' });
}));

app.post('/admin/repairrefs', checkAdmin, wrap(async (req, res) => {
    const users = await User.find({ isVerified: true, referredBy: { $ne: null } }, { id: 1 });
    let n = 0, failed = 0;
    for (const x of users) {
        try { if (await creditReferral(x.id)) n++; }
        catch (e) { failed++; console.log('Repair error for', x.id, e.message); }
    }
    res.json({ ok: true, message: `Repaired ${n} missed referral(s) out of ${users.length} referred users.` + (failed ? ` Failed: ${failed}` : '') });
}));

app.post('/admin/msg', checkAdmin, wrap(async (req, res) => {
    const u = await User.findOne({ id: String(req.body.userId) });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    await sendMsg(u.id, `📩 Message from Admin:\n\n${String(req.body.message).slice(0, 3000)}`, undefined, false);
    res.json({ ok: true, message: 'Message sent!' });
}));

app.post('/admin/broadcast', checkAdmin, wrap(async (req, res) => {
    const message = String(req.body.message || '').slice(0, 3500);
    const image = String(req.body.image || '').trim();
    if (!message.trim() && !image) return res.json({ ok: false, message: 'Empty message' });

    if (image) {
        let u;
        try { u = new URL(image); } catch (e) { return res.json({ ok: false, message: 'Image link galat hai.' }); }
        if (!/^https?:$/.test(u.protocol)) return res.json({ ok: false, message: 'Image link http/https hona chahiye.' });
    }

    let imageUrl = image;
    if (image) {
        const host = new URL(image).hostname;
        if (host === 'ibb.co' || host === 'www.ibb.co') {
            try {
                const pr = await fetch(image, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0' } });
                const html = await pr.text();
                const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
                if (!m) return res.json({ ok: false, message: 'ibb.co page se image nahi mili. Image ka "Direct link" (i.ibb.co/...) copy karke lagao.' });
                imageUrl = m[1].replace(/&amp;/g, '&');
            } catch (e) {
                return res.json({ ok: false, message: 'ibb.co link khul nahi saka. Direct link (i.ibb.co/...) lagao.' });
            }
        }
    }

    const sendOne = async (id) => {
        if (!image) return sendMsg(id, message, undefined, false);
        const capOk = message.length <= 1000;
        const r = await tg('sendPhoto', { chat_id: id, photo: imageUrl, ...(capOk && message ? { caption: message } : {}) });
        if (r.ok && !capOk && message) await sendMsg(id, message, undefined, false);
        return r;
    };

    const ids = (await User.find({ isBanned: false }, { id: 1 })).map(u => u.id);
    if (!ids.length) return res.json({ ok: false, message: 'No users.' });

    let first = null;
    if (image) {
        first = await sendOne(ids[0]);
        if (!first.ok) return res.json({ ok: false, message: 'Image send nahi ho saki: ' + (first.description || 'unknown error') + '. Direct image link (.jpg/.png) lagao.' });
    }
    res.json({ ok: true, message: `Broadcast started for ${ids.length} users${image ? ' (image + text)' : ''}.` });
    for (let i = first ? 1 : 0; i < ids.length; i++) {
        await sendOne(ids[i]);
        await sleep(60);
    }
}));

// ---------- ADMIN: SECURITY ----------
app.post('/admin/security/action', checkAdmin, wrap(async (req, res) => {
    const userId = String(req.body.userId || '');
    const action = String(req.body.action || '');
    if (!userId || !['unblock', 'ban', 'clear', 'restrict'].includes(action)) return res.json({ ok: false, message: 'Invalid request' });
    const now = Date.now();
    let set;
    if (action === 'unblock') set = { secStatus: 'OK', secReason: '', secUntil: 0, secScore: 0, secScoreAt: now, secRestrictCount: 0, secReview: false };
    else if (action === 'clear') set = { secReview: false };
    else if (action === 'ban') set = { isBanned: true, secReview: false };
    else set = { secStatus: 'RESTRICTED', secReason: 'ADMIN: manual restriction', secAt: now, secUntil: now + AF.CFG.RESTRICT_MS, secReview: true };
    const u = await User.findOneAndUpdate({ id: userId }, { $set: set }, { new: true });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    await secLog(userId, 'ADMIN_' + action.toUpperCase(), { action: 'ADMIN_' + action.toUpperCase(), reason: 'by ' + String(ADMIN_USERNAME) });
    if (action === 'unblock') sendMsg(u.id, '✅ Your account security review is complete. You can use the app normally again.');
    if (action === 'ban') sendMsg(u.id, '🚫 <b>Account Banned</b> by admin.');
    res.json({ ok: true, message: `Done: ${action}` });
}));

app.get('/admin/security', checkAdmin, wrap(async (req, res) => {
    const now = Date.now(), d1 = now - 24 * 3600 * 1000;
    const [flagged, logs, byType, nBlocked, nRestricted] = await Promise.all([
        User.find({ $or: [{ secStatus: { $in: ['SECURITY_BLOCKED'] } }, { secStatus: 'RESTRICTED', secUntil: { $gt: now } }, { secReview: true }] },
            { id: 1, username: 1, secStatus: 1, secReason: 1, secAt: 1, secUntil: 1, secScore: 1, secReview: 1, secRestrictCount: 1, balance: 1, adsWatched: 1, isBanned: 1 })
            .sort({ secAt: -1 }).limit(100).lean(),
        SecurityLog.find({}).sort({ at: -1 }).limit(60).lean(),
        SecurityLog.aggregate([{ $match: { at: { $gt: d1 } } }, { $group: { _id: '$type', n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
        User.countDocuments({ secStatus: 'SECURITY_BLOCKED' }),
        User.countDocuments({ secStatus: 'RESTRICTED', secUntil: { $gt: now } })
    ]);
    // FIX: cnt() yahan define nahi tha -> Security page crash karta tha
    const cnt = t => (byType.find(x => x._id === t) || {}).n || 0;
    const dt = ms => ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '-';
    const flaggedHtml = flagged.length ? `<table><tr><th>User</th><th>Status</th><th>Reason</th><th>When</th><th>Score</th><th>Ads</th><th>Action</th></tr>${flagged.map(x => {
        const st = x.secStatus === 'RESTRICTED' && Number(x.secUntil) <= now ? 'OK' : (x.secStatus || 'OK');
        return `<tr><td><code>${esc(x.id)}</code><br>${esc(x.username)}${x.isBanned ? ' 🚫' : ''}</td><td><b>${esc(st)}</b>${x.secReview ? '<br>📌 review' : ''}${st === 'RESTRICTED' ? '<br>until ' + dt(x.secUntil) : ''}</td><td>${esc(x.secReason || '-')}</td><td>${dt(x.secAt)}</td><td>${(Number(x.secScore) || 0).toFixed(1)}</td><td>${Number(x.adsWatched) || 0}</td>
<td><button class="b g" data-uid="${esc(x.id)}" data-do="unblock">Unblock</button> <button class="b" data-uid="${esc(x.id)}" data-do="clear">Clear flag</button> <button class="b r" data-uid="${esc(x.id)}" data-do="ban">Ban</button></td></tr>`;
    }).join('')}</table>` : '<p style="color:#7e8ba3;font-size:12px">No flagged accounts.</p>';
    const logHtml = logs.length ? `<table><tr><th>Time</th><th>User</th><th>Type</th><th>Action</th><th>W</th><th>Session / Tx</th><th>Reason</th></tr>${logs.map(l =>
        `<tr><td>${dt(l.at)}</td><td><code>${esc(l.userId)}</code></td><td>${esc(l.type)}</td><td>${esc(l.action)}</td><td>${l.weight}</td><td>${esc(l.sessionId || '')} ${esc(l.txId || '')}</td><td>${esc(l.reason || '')}</td></tr>`).join('')}</table>` : '<p style="color:#7e8ba3;font-size:12px">No security events yet.</p>';
    const typeHtml = byType.length ? byType.map(x => `<span style="margin-right:12px">${esc(x._id)}: <b>${x.n}</b></span>`).join('') : '<span style="color:#7e8ba3">none</span>';
    res.send(`<!DOCTYPE html><html><head><title>Security Admin</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#f3f4f6;margin:0;padding:16px}h1{color:#f59e0b;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.lo{background:#1d2a40;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:16px}
.st{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:14px}.st small{color:#7e8ba3;font-size:11px;text-transform:uppercase}.st div{font-size:20px;font-weight:bold;color:#f59e0b;margin-top:6px}
.card{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:16px;margin-bottom:16px;overflow-x:auto}.card h3{color:#f59e0b;margin:0 0 10px;font-size:15px}
.b{background:#19f5a5;color:#031410;border:none;font-weight:bold;padding:7px 10px;border-radius:8px;cursor:pointer;margin:2px 0}.b.g{background:#22c55e;color:#fff}.b.r{background:#ef4444;color:#fff}.b.y{background:#f59e0b;color:#111}
table{width:100%;border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;word-break:break-all}th{color:#7e8ba3}code{color:#19f5a5}</style></head><body>
<div class="top"><h1>🛡 Security (anti-fraud: ${SECURITY_ON ? 'ON' : 'OFF'})</h1><a class="lo" href="/admin/dashboard">← Dashboard</a></div>
<div class="grid">
<div class="st"><small>Blocked accounts</small><div>${nBlocked}</div></div>
<div class="st"><small>Restricted now</small><div>${nRestricted}</div></div>
<div class="st"><small>Invalid sessions 24h</small><div>${cnt('INVALID_SESSION') + cnt('SESSION_MANIPULATION')}</div></div>
<div class="st"><small>Early claims 24h</small><div>${cnt('EARLY_CLAIM')}</div></div>
<div class="st"><small>Automation 24h</small><div>${cnt('AUTOMATION_UA') + cnt('MACHINE_TIMING') + cnt('NO_USER_AGENT')}</div></div>
<div class="st"><small>Fake reward 24h</small><div>${cnt('FAKE_REWARD_FIELD')}</div></div></div>
<div class="card"><h3>Last 24h by type</h3><p style="font-size:12px">${typeHtml}</p></div>
<div class="card"><h3>🚩 Blocked / Restricted / Needs review</h3>${flaggedHtml}</div>
<div class="card"><h3>📜 Recent security events</h3>${logHtml}</div>
<script>
document.addEventListener('click',async e=>{const b=e.target.closest('[data-uid]');if(!b)return;
if(b.dataset.do==='ban'&&!confirm('Permanently ban this user?'))return;
const r=await fetch('/admin/security/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:b.dataset.uid,action:b.dataset.do})});
const d=await r.json();alert(d.message||'Done');location.reload()});
</script></body></html>`);
}));

// =====================================================
// WEEKLY CONTEST (BabyDoge ONLY)
// =====================================================
const CT_MIN_ADS_PER_DAY = 100;
const CT_QUALIFY_DAYS = 7;
const CT_AD_MIN_WATCH_MS = 15 * 1000;
const CT_AD_TOKEN_TTL_MS = 10 * 60 * 1000;
const CT_PRIZES_BD = [1e9, 5e8, 2e8, 1e8, 7e7, 5e7, 3e7, 2e7, 1.5e7, 1.5e7];
const CT_PRIZES = CT_PRIZES_BD.map(x => x * U);
const CT_POOL_BD = CT_PRIZES_BD.reduce((a, b) => a + b, 0);

const ContestState = mongoose.model('ContestState', new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    contestId: { type: String, default: '' },
    seq: { type: Number, default: 1 },
    status: { type: String, default: 'LIVE' },
    startedAt: { type: Number, default: Date.now },
    payBy: { type: String, default: '' },
    payAt: { type: Number, default: 0 },
    lastError: { type: String, default: '' }
}));

const ContestEntrySchema = new mongoose.Schema({
    contestId: { type: String, required: true },
    userId: { type: String, required: true },
    username: { type: String, default: 'User' },
    points: { type: Number, default: 0 },
    qualDays: { type: Number, default: 0 },
    days: { type: mongoose.Schema.Types.Mixed, default: {} },
    lastPointAt: { type: Number, default: 0 }
});
ContestEntrySchema.index({ contestId: 1, userId: 1 }, { unique: true });
ContestEntrySchema.index({ contestId: 1, points: -1, lastPointAt: 1 });
ContestEntrySchema.index({ contestId: 1, qualDays: -1, points: -1 });
const ContestEntry = mongoose.model('ContestEntry', ContestEntrySchema);

const ContestAdSessionSchema = new mongoose.Schema({
    token: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    contestId: { type: String, required: true },
    status: { type: String, default: 'OPEN' },
    startedAt: { type: Number, default: Date.now },
    claimedAt: { type: Number, default: 0 },
    ip: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, expires: 30 * 24 * 3600 }
});
const ContestAdSession = mongoose.model('ContestAdSession', ContestAdSessionSchema);

const ContestWinnerSchema = new mongoose.Schema({
    contestId: { type: String, required: true },
    rank: { type: Number, required: true },
    userId: { type: String, required: true },
    username: { type: String, default: 'User' },
    points: { type: Number, default: 0 },
    reward: { type: Number, required: true },
    status: { type: String, default: 'PENDING' },
    txId: { type: String, default: '' },
    paidAt: { type: Number, default: 0 },
    paidBy: { type: String, default: '' },
    error: { type: String, default: '' }
});
ContestWinnerSchema.index({ contestId: 1, rank: 1 }, { unique: true });
ContestWinnerSchema.index({ contestId: 1, userId: 1 }, { unique: true });
const ContestWinner = mongoose.model('ContestWinner', ContestWinnerSchema);

const ContestArchive = mongoose.model('ContestArchive', new mongoose.Schema({
    contestId: { type: String, required: true, unique: true },
    seq: { type: Number, default: 0 },
    startedAt: { type: Number, default: 0 },
    endedAt: { type: Number, default: 0 },
    participants: { type: Number, default: 0 },
    totalPaid: { type: Number, default: 0 },
    closedBy: { type: String, default: '' },
    leaderboard: { type: Array, default: [] },
    winners: { type: Array, default: [] }
}));

const ContestLog = mongoose.model('ContestLog', new mongoose.Schema({
    at: { type: Number, default: Date.now },
    admin: { type: String, default: '' },
    action: { type: String, default: '' },
    contestId: { type: String, default: '' },
    info: { type: String, default: '' }
}));
const ctLog = (action, contestId, info) =>
    ContestLog.create({ at: Date.now(), admin: String(ADMIN_USERNAME || 'admin'), action, contestId, info: String(info || '').slice(0, 500) })
        .catch(e => console.log('ctLog error:', e.message));

const newContestId = seq => 'wc' + seq + '_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
const ctMask = id => { id = String(id); return id.length > 6 ? id.slice(0, 3) + '***' + id.slice(-3) : id; };
const ctQualCount = days => Object.values(days || {}).filter(n => Number(n) >= CT_MIN_ADS_PER_DAY).length;

async function ctEnsure() {
    let st = await ContestState.findOne({ key: 'main' });
    if (st) return st;
    try {
        st = await ContestState.create({ key: 'main', contestId: newContestId(1), seq: 1, status: 'LIVE', startedAt: Date.now() });
    } catch (e) {
        if (e && e.code === 11000) st = await ContestState.findOne({ key: 'main' });
        else throw e;
    }
    return st;
}
mongoose.connection.on('open', () => { ctEnsure().catch(e => console.log('ctEnsure error:', e.message)); });

async function ctRecordPoint(st, user) {
    const cid = st.contestId, today = utcDay(), key = 'days.' + today;
    try {
        await ContestEntry.updateOne(
            { contestId: cid, userId: user.id },
            { $setOnInsert: { username: user.username, points: 0, qualDays: 0, lastPointAt: 0, days: {} } },
            { upsert: true }
        );
    } catch (e) { if (!(e && e.code === 11000)) throw e; }
    const e = await ContestEntry.findOneAndUpdate(
        { contestId: cid, userId: user.id },
        { $inc: { points: 1, [key]: 1 }, $set: { lastPointAt: Date.now(), username: user.username } },
        { new: true }
    ).lean();
    const n = e && e.days ? Number(e.days[today]) : 0;
    if (n === CT_MIN_ADS_PER_DAY) await ContestEntry.updateOne({ contestId: cid, userId: user.id }, { $inc: { qualDays: 1 } });
    return e;
}

async function ctRank(cid, e) {
    const a = await ContestEntry.countDocuments({ contestId: cid, points: { $gt: e.points } });
    const b = await ContestEntry.countDocuments({ contestId: cid, points: e.points, lastPointAt: { $lt: e.lastPointAt } });
    return a + b + 1;
}

let ctTopCache = { at: 0, cid: '', top: [], prize: new Map() };
async function ctTop(cid) {
    if (ctTopCache.cid === cid && Date.now() - ctTopCache.at < 8000) return ctTopCache;
    const [top, qual] = await Promise.all([
        ContestEntry.find({ contestId: cid, points: { $gt: 0 } }).sort({ points: -1, lastPointAt: 1 }).limit(10).lean(),
        ContestEntry.find({ contestId: cid, qualDays: { $gte: CT_QUALIFY_DAYS } }).sort({ points: -1, lastPointAt: 1 }).limit(10).lean()
    ]);
    const prize = new Map();
    qual.forEach((e, i) => prize.set(e.userId, i + 1));
    ctTopCache = { at: Date.now(), cid, top, prize };
    return ctTopCache;
}

async function ctView(user) {
    const st = await ctEnsure();
    const cid = st.contestId;
    const [entry, tc] = await Promise.all([
        ContestEntry.findOne({ contestId: cid, userId: user.id }).lean(),
        ctTop(cid)
    ]);
    const today = utcDay();
    const startMs = Date.parse(utcDay(st.startedAt));
    const dayIdx = Math.floor((Date.parse(today) - startMs) / 86400000) + 1;
    const n = Math.min(60, Math.max(7, dayIdx));
    const days = [];
    for (let i = 0; i < n; i++) {
        const d = utcDay(startMs + i * 86400000);
        const c = Number(entry && entry.days && entry.days[d]) || 0;
        days.push({ day: i + 1, date: d, count: c, ok: c >= CT_MIN_ADS_PER_DAY, today: d === today });
    }
    const qd = entry ? ctQualCount(entry.days) : 0;
    const points = entry ? entry.points : 0;
    return {
        status: st.status,
        contestId: st.contestId,
        seq: st.seq,
        startedAt: st.startedAt,
        serverTime: Date.now(),
        day: dayIdx,
        minAds: CT_MIN_ADS_PER_DAY,
        needDays: CT_QUALIFY_DAYS,
        poolBD: CT_POOL_BD,
        prizes: CT_PRIZES_BD,
        me: {
            points,
            rank: entry && points > 0 ? await ctRank(cid, entry) : null,
            qualDays: qd,
            eligible: qd >= CT_QUALIFY_DAYS,
            days
        },
        top: tc.top.map((e, i) => {
            const pr = tc.prize.get(e.userId);
            return {
                rank: i + 1,
                id: e.userId === user.id ? e.userId : ctMask(e.userId),
                mine: e.userId === user.id,
                points: e.points,
                qualDays: ctQualCount(e.days),
                reward: pr ? CT_PRIZES_BD[pr - 1] : 0
            };
        })
    };
}

app.post('/api/contest/me', auth, wrap(async (req, res) => {
    res.json({ ok: true, data: await ctView(req.user) });
}));

// Purane contest ad endpoints: ab Ads tab use hota hai (backward compatible, seedha message).
app.post('/api/contest/ad/start', auth, wrap(async (req, res) => {
    return res.json({ ok: false, error: 'Please use the Ads tab to earn contest points.' });
}));

app.post('/api/contest/ad/claim', auth, wrap(async (req, res) => {
    return res.json({ ok: false, error: 'Please use the Ads tab to earn contest points.' });
}));

// ---------- ADMIN: PAY WINNERS + RESET ----------
async function ctPickWinners(cid) {
    const rows = await ContestEntry.find({ contestId: cid, points: { $gte: CT_MIN_ADS_PER_DAY * CT_QUALIFY_DAYS } })
        .sort({ points: -1, lastPointAt: 1 }).limit(2000).lean();
    const q = rows.filter(r => ctQualCount(r.days) >= CT_QUALIFY_DAYS).slice(0, 60);
    if (!q.length) return [];
    const banned = new Set((await User.find({ id: { $in: q.map(r => r.userId) }, $or: [{ isBanned: true }, { secStatus: 'SECURITY_BLOCKED' }] }, { id: 1 }).lean()).map(x => x.id));
    const out = [];
    for (const r of q) {
        if (out.length >= CT_PRIZES.length) break;
        if (banned.has(r.userId)) continue;
        out.push({ rank: out.length + 1, userId: r.userId, username: r.username, points: r.points, qual: ctQualCount(r.days), reward: CT_PRIZES[out.length] });
    }
    return out;
}

async function ctPayWinner(w, adminName) {
    const key = w.contestId + ':' + w.rank;
    const u = await User.findOneAndUpdate(
        { id: w.userId, contestPaid: { $ne: key } },
        { $inc: { balance: w.reward }, $push: { contestPaid: key } },
        { new: true }
    );
    let credited = !!u;
    if (!u) {
        const chk = await User.findOne({ id: w.userId, contestPaid: key }, { id: 1 }).lean();
        if (!chk) throw new Error('user not found');
    }
    const txId = 'cw_' + w.contestId + '_' + w.rank;
    await ContestWinner.updateOne({ _id: w._id, status: { $ne: 'PAID' } },
        { $set: { status: 'PAID', txId, paidAt: Date.now(), paidBy: adminName, error: '' } });
    if (credited) {
        sendMsg(w.userId,
            `🏆 <b>Weekly Contest Reward!</b>\n\n` +
            `🥇 Your position: <b>#${w.rank}</b>\n` +
            `💰 <b>${fmtD(w.reward)} ${COIN}</b> has been added to your balance!`
        ).then(r => { if (!r.ok) console.log('Contest notify failed:', r.description || ''); });
    }
}

async function ctArchiveAndRestart(st, adminName) {
    const cid = st.contestId;
    const winners = await ContestWinner.find({ contestId: cid }).sort({ rank: 1 }).lean();
    const top = await ContestEntry.find({ contestId: cid }).sort({ points: -1, lastPointAt: 1 }).limit(10).lean();
    const participants = await ContestEntry.countDocuments({ contestId: cid });
    try {
        await ContestArchive.create({
            contestId: cid, seq: st.seq, startedAt: st.startedAt, endedAt: Date.now(), participants,
            totalPaid: winners.filter(w => w.status === 'PAID').reduce((t, w) => t + w.reward, 0),
            closedBy: adminName,
            leaderboard: top.map((e, i) => ({ rank: i + 1, userId: e.userId, username: e.username, points: e.points, days: ctQualCount(e.days) })),
            winners: winners.map(w => ({ rank: w.rank, userId: w.userId, username: w.username, points: w.points, reward: w.reward, status: w.status, txId: w.txId }))
        });
    } catch (e) { if (!(e && e.code === 11000)) throw e; }
    const nextSeq = (st.seq || 1) + 1;
    await ContestState.updateOne(
        { key: 'main', contestId: cid, status: 'PAYING' },
        { $set: { contestId: newContestId(nextSeq), seq: nextSeq, status: 'LIVE', startedAt: Date.now(), payBy: '', payAt: 0, lastError: '' } }
    );
}

async function ctPayAndReset(adminName) {
    const st = await ContestState.findOneAndUpdate(
        { key: 'main', status: { $in: ['LIVE', 'DISTRIBUTION_FAILED'] } },
        { $set: { status: 'PAYING', payBy: adminName, payAt: Date.now() } },
        { new: true }
    );
    if (!st) return { ok: false, message: 'Payout already running (or no contest). Please wait.' };
    const cid = st.contestId;
    await ctLog('PAY_AND_RESET_START', cid, 'by ' + adminName);

    try {
        await sleep(2500);

        const have = await ContestWinner.countDocuments({ contestId: cid });
        if (!have) {
            const picks = await ctPickWinners(cid);
            for (const p of picks) {
                try { await ContestWinner.create({ contestId: cid, rank: p.rank, userId: p.userId, username: p.username, points: p.points, reward: p.reward }); }
                catch (e) { if (!(e && e.code === 11000)) throw e; }
            }
        }

        const todo = await ContestWinner.find({ contestId: cid, status: { $ne: 'PAID' } }).sort({ rank: 1 });
        let failed = 0;
        for (const w of todo) {
            try { await ctPayWinner(w, adminName); }
            catch (e) {
                failed++;
                console.log('Contest pay error:', w.userId, e.message);
                await ContestWinner.updateOne({ _id: w._id }, { $set: { error: String(e.message).slice(0, 200) } });
            }
        }
        if (failed) {
            await ContestState.updateOne({ key: 'main', contestId: cid }, { $set: { status: 'DISTRIBUTION_FAILED', lastError: failed + ' payment(s) failed' } });
            await ctLog('PAY_FAILED', cid, failed + ' failed');
            return { ok: false, message: `${failed} payment(s) failed. Nothing was paid twice. Press the button again to retry. New contest will start after all payments succeed.` };
        }

        await ctArchiveAndRestart(st, adminName);
        const paid = await ContestWinner.countDocuments({ contestId: cid, status: 'PAID' });
        await ctLog('PAY_AND_RESET_DONE', cid, paid + ' winners paid');
        return { ok: true, message: paid ? `Done! ${paid} winner(s) paid automatically. New contest started.` : 'No eligible winners found. Contest archived and a new contest started.' };
    } catch (e) {
        console.log('ctPayAndReset error:', e);
        await ContestState.updateOne({ key: 'main', contestId: cid }, { $set: { status: 'DISTRIBUTION_FAILED', lastError: String(e.message).slice(0, 200) } }).catch(() => {});
        await ctLog('PAY_ERROR', cid, e.message);
        return { ok: false, message: 'Error: ' + e.message + '. You can retry safely (no double payment).' };
    }
}

app.post('/admin/contest/reset', checkAdmin, wrap(async (req, res) => {
    res.json(await ctPayAndReset(String(ADMIN_USERNAME || 'admin')));
}));

app.get('/admin/contest', checkAdmin, wrap(async (req, res) => {
    const st = await ctEnsure();
    const cid = st.contestId;
    const [participants, qualified, rows, winners, hist, logs] = await Promise.all([
        ContestEntry.countDocuments({ contestId: cid }),
        ContestEntry.countDocuments({ contestId: cid, qualDays: { $gte: CT_QUALIFY_DAYS } }),
        ContestEntry.find({ contestId: cid }).sort({ points: -1, lastPointAt: 1 }).limit(20).lean(),
        ContestWinner.find({ contestId: cid }).sort({ rank: 1 }).lean(),
        ContestArchive.find({}).sort({ seq: -1 }).limit(8).lean(),
        ContestLog.find({}).sort({ at: -1 }).limit(10).lean()
    ]);
    const picks = winners.length ? [] : await ctPickWinners(cid);
    const prevRows = winners.length
        ? winners.map(w => ({ rank: w.rank, userId: w.userId, username: w.username, points: w.points, reward: w.reward, status: w.status, err: w.error }))
        : picks.map(p => ({ rank: p.rank, userId: p.userId, username: p.username, points: p.points, reward: p.reward, status: 'WILL PAY', err: '' }));
    const totalPay = prevRows.reduce((t, r) => t + r.reward, 0);
    const canPay = st.status === 'LIVE' || st.status === 'DISTRIBUTION_FAILED';
    const btnLabel = st.status === 'DISTRIBUTION_FAILED' ? '🔁 Retry Payout &amp; Reset' : '🏆 Reset Leaderboard &amp; Pay Winners';
    const dt = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

    const prevHtml = prevRows.length
        ? `<table><tr><th>Rank</th><th>User ID</th><th>Username</th><th>Points</th><th>Reward</th><th>Status</th></tr>${prevRows.map(r =>
            `<tr><td>${r.rank}</td><td><code>${esc(r.userId)}</code></td><td>${esc(r.username)}</td><td>${r.points}</td><td><b>${fmtD(r.reward)}</b></td><td>${esc(r.status)}${r.err ? ' <span style="color:#ef4444">(' + esc(r.err) + ')</span>' : ''}</td></tr>`).join('')}</table>`
        : '<p style="color:#7e8ba3;font-size:12px">No qualified users yet (need ' + CT_QUALIFY_DAYS + ' days with ' + CT_MIN_ADS_PER_DAY + '+ ads each).</p>';

    const lbHtml = rows.length
        ? `<table><tr><th>#</th><th>User ID</th><th>Username</th><th>Points</th><th>Days ${CT_MIN_ADS_PER_DAY}+</th><th>Qualified</th></tr>${rows.map((e, i) => {
            const q = ctQualCount(e.days);
            return `<tr><td>${i + 1}</td><td><code>${esc(e.userId)}</code></td><td>${esc(e.username)}</td><td>${e.points}</td><td>${q} / ${CT_QUALIFY_DAYS}</td><td>${q >= CT_QUALIFY_DAYS ? '✅' : '⏳'}</td></tr>`;
        }).join('')}</table>`
        : '<p style="color:#7e8ba3;font-size:12px">No participants yet.</p>';

    const histHtml = hist.length
        ? `<table><tr><th>#</th><th>Period</th><th>Users</th><th>Winners</th><th>Paid</th></tr>${hist.map(h =>
            `<tr><td>${h.seq}</td><td>${dt(h.startedAt)}<br>→ ${dt(h.endedAt)}</td><td>${h.participants}</td><td>${(h.winners || []).filter(w => w.status === 'PAID').length}</td><td>${fmtD(h.totalPaid)} ${COIN}</td></tr>`).join('')}</table>`
        : '<p style="color:#7e8ba3;font-size:12px">No archived contests yet.</p>';

    const logHtml = logs.length
        ? `<table><tr><th>Time</th><th>Action</th><th>Info</th></tr>${logs.map(l =>
            `<tr><td>${dt(l.at)}</td><td>${esc(l.action)}</td><td>${esc(l.info)}</td></tr>`).join('')}</table>`
        : '<p style="color:#7e8ba3;font-size:12px">No activity yet.</p>';

    res.send(`<!DOCTYPE html><html><head><title>Weekly Contest Admin</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#f3f4f6;margin:0;padding:16px}h1{color:#19f5a5;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.lo{background:#1d2a40;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:16px}
.st{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:14px}.st small{color:#7e8ba3;font-size:11px;text-transform:uppercase}.st div{font-size:18px;font-weight:bold;color:#19f5a5;margin-top:6px;word-break:break-all}
.card{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:16px;margin-bottom:16px;overflow-x:auto}.card h3{color:#19f5a5;margin:0 0 10px;font-size:15px}
.b{background:#19f5a5;color:#031410;border:none;font-weight:bold;padding:14px;border-radius:10px;cursor:pointer;width:100%;font-size:15px}.b:disabled{opacity:.4;cursor:not-allowed}
table{width:100%;border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;word-break:break-all}th{color:#7e8ba3}code{color:#19f5a5}</style></head><body>
<div class="top"><h1>🏆 Weekly Contest</h1><a class="lo" href="/admin/dashboard">← Dashboard</a></div>
<div class="grid">
<div class="st"><small>Status</small><div>${esc(st.status)}</div></div>
<div class="st"><small>Contest</small><div>#${st.seq}</div></div>
<div class="st"><small>Started</small><div style="font-size:13px">${dt(st.startedAt)}</div></div>
<div class="st"><small>Participants</small><div>${participants}</div></div>
<div class="st"><small>Qualified</small><div>${qualified}</div></div>
<div class="st"><small>Prize Pool</small><div>${CT_POOL_BD.toLocaleString('en-US')}</div></div></div>
${st.lastError ? `<p style="color:#ef4444;font-size:12px;margin-bottom:10px">Last error: ${esc(st.lastError)}</p>` : ''}
<div class="card"><h3>💰 Reset Leaderboard &amp; Pay Winners</h3>
<p style="font-size:12px;color:#7e8ba3;margin-bottom:10px">Top 10 qualified users (${CT_QUALIFY_DAYS} days x ${CT_MIN_ADS_PER_DAY}+ ads) ko fixed BabyDoge reward AUTOMATIC milega (banned / blocked users skip). Phir contest archive hoga aur naya leaderboard shuru. Total payout abhi: <b>${fmtD(totalPay)} ${COIN}</b>. Users ka purana balance kabhi kam nahi hota.</p>
<button class="b" id="payBtn" ${canPay ? '' : 'disabled'}>${canPay ? btnLabel : '⏳ Payout running...'}</button></div>
<div class="card"><h3>${winners.length ? '🏅 Locked Winners (payment status)' : '🏅 Winner Preview (abhi ki position)'}</h3>${prevHtml}</div>
<div class="card"><h3>📊 Live Leaderboard (Top 20, sab participants)</h3>${lbHtml}</div>
<div class="card"><h3>🗂 Previous Contests</h3>${histHtml}</div>
<div class="card"><h3>📝 Admin Activity</h3>${logHtml}</div>
<script>
document.getElementById('payBtn').addEventListener('click',async function(){
if(!confirm('Pay all qualified winners ${fmtD(totalPay)} ${COIN} and start a NEW leaderboard? This cannot be undone.'))return;
this.disabled=true;this.innerText='Processing...';
try{const r=await fetch('/admin/contest/reset',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const d=await r.json();alert(d.message||'Done')}catch(e){alert('Network error. Check the page again before retrying.')}
location.reload()});
</script></body></html>`);
}));

// ---------- ADMIN: ADS LIST ----------
app.get('/admin/ads-list', checkAdmin, wrap(async (req, res) => {
    const now = Date.now();
    const dayStart = Date.parse(utcDay());
    const tenAgo = now - 10 * 60 * 1000;
    const [users, todayRows, activeRows, totalRow] = await Promise.all([
        User.find({ adsWatched: { $gt: 0 } }, { id: 1, username: 1, adsWatched: 1, isBanned: 1, secStatus: 1 })
            .sort({ adsWatched: -1 }).limit(300).lean(),
        AdSession.aggregate([{ $match: { status: 'CLAIMED', claimedAt: { $gte: dayStart } } }, { $group: { _id: '$userId', n: { $sum: 1 } } }]),
        AdSession.aggregate([
            { $match: { status: 'CLAIMED', claimedAt: { $gt: tenAgo } } },
            { $group: { _id: '$userId', n: { $sum: 1 }, last: { $max: '$claimedAt' } } },
            { $sort: { n: -1 } }, { $limit: 200 }
        ]),
        User.aggregate([{ $group: { _id: null, t: { $sum: '$adsWatched' } } }])
    ]);
    const todayMap = new Map(todayRows.map(r => [r._id, r.n]));
    const actUsers = activeRows.length ? await User.find({ id: { $in: activeRows.map(r => r._id) } }, { id: 1, username: 1, isBanned: 1 }).lean() : [];
    const nameOf = new Map(actUsers.map(x => [x.id, x.username]));
    const bannedOf = new Map(actUsers.map(x => [x.id, !!x.isBanned]));
    const btn = (id, banned) => banned
        ? '<input type="checkbox" class="sel" value="' + esc(id) + '"> <button class="b g" data-uid="' + esc(id) + '" data-do="unblock">Unblock</button>'
        : '<input type="checkbox" class="sel" value="' + esc(id) + '"> <button class="b r" data-uid="' + esc(id) + '" data-do="block">Block</button>';
    const rows = users.map((u, i) => {
        const st = u.isBanned ? '🚫 Banned' : (u.secStatus === 'SECURITY_BLOCKED' ? '🛡 Blocked' : (u.secStatus === 'RESTRICTED' ? '⚠️ Restricted' : '✅ OK'));
        return '<tr><td>' + (i + 1) + '</td><td><b>' + esc(u.username || 'User') + '</b></td><td><code>' + esc(u.id) + '</code></td>' +
            '<td><b>' + (Number(u.adsWatched) || 0) + '</b></td><td>' + (todayMap.get(u.id) || 0) + '</td>' +
            '<td>' + fmtD((Number(u.adsWatched) || 0) * AD_REWARD) + ' ' + COIN + '</td><td>' + st + '</td><td>' + btn(u.id, u.isBanned) + '</td></tr>';
    }).join('');
    const activeHtml = activeRows.length
        ? '<table><tr><th>#</th><th>Username</th><th>Telegram ID</th><th>Last 10 min ads</th><th>Last claim</th><th>Action</th></tr>' +
          activeRows.map((r, i) => '<tr><td>' + (i + 1) + '</td><td><b>' + esc(nameOf.get(r._id) || 'User') + '</b></td><td><code>' + esc(r._id) + '</code></td><td><b>' + r.n + '</b></td><td>' + new Date(r.last).toISOString().slice(11, 19) + ' UTC</td><td>' + btn(r._id, bannedOf.get(r._id)) + '</td></tr>').join('') + '</table>'
        : '<p style="color:#7e8ba3;font-size:12px">Pichle 10 minute me koi active user nahi.</p>';
    const total = totalRow[0] ? totalRow[0].t : 0;
    res.send(`<!DOCTYPE html><html><head><title>Ads List</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#f3f4f6;margin:0;padding:16px}h1{color:#60a5fa;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.lo{background:#1d2a40;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:16px}
.st{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:14px}.st small{color:#7e8ba3;font-size:11px;text-transform:uppercase}.st div{font-size:19px;font-weight:bold;color:#60a5fa;margin-top:6px}
.card{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:16px;margin-bottom:16px;overflow-x:auto}.card h3{color:#60a5fa;margin:0 0 10px;font-size:15px}
.b{background:#19f5a5;color:#031410;border:none;font-weight:bold;padding:7px 10px;border-radius:8px;cursor:pointer;margin:2px 0}.b.g{background:#22c55e;color:#fff}.b.r{background:#ef4444;color:#fff}
table{width:100%;border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;word-break:break-all}th{color:#7e8ba3}code{color:#19f5a5}</style></head><body>
<div class="top"><h1>🎬 Ads List</h1><a class="lo" href="/admin/dashboard">← Dashboard</a></div>
<div class="grid">
<div class="st"><small>Total ads (sab users)</small><div>${Number(total).toLocaleString('en-US')}</div></div>
<div class="st"><small>Abhi ads dekh rahe</small><div>${await AdSession.countDocuments({ status: 'OPEN', startedAt: { $gt: now - AD_TOKEN_TTL_MS } })}</div></div>
<div class="st"><small>Aaj ke ads</small><div>${todayRows.reduce((t, r) => t + r.n, 0)}</div></div></div>
<div class="card"><h3>☑️ Multiple select (Block / Unblock)</h3><p style="font-size:12px;color:#7e8ba3;margin-bottom:10px">Neeche table me checkbox tick karo, ya sab select karo. Selected: <b id="selCnt">0</b></p><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="b" data-sel="all">Sab select</button><button class="b" data-sel="none">Clear</button><button class="b r" data-bulk="block">Selected ko Block</button><button class="b g" data-bulk="unblock">Selected ko Unblock</button></div></div>
<div class="card"><h3>🟢 Active users (pichle 10 minute)</h3>${activeHtml}</div>
<div class="card"><h3>Top 300 users (total ads ke hisaab se)</h3>
<table><tr><th>#</th><th>Username</th><th>Telegram ID</th><th>Total Ads</th><th>Aaj</th><th>Reward</th><th>Status</th><th>Action</th></tr>${rows || '<tr><td colspan="8">Abhi tak koi ad nahi dekha.</td></tr>'}</table></div>
<script>
document.addEventListener('click', async e => {
    const b = e.target.closest('[data-uid]'); if (!b) return;
    const act = b.dataset.do;
    if (act === 'block' && !confirm('Is user ko bot se bilkul block karna hai?')) return;
    const r = await fetch('/admin/ads-list/block', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({userId: b.dataset.uid, action: act})});
    const d = await r.json(); alert(d.message || 'Done'); location.reload();
});
document.addEventListener('change', () => {
    document.getElementById('selCnt').innerText = new Set([...document.querySelectorAll('.sel:checked')].map(x => x.value)).size;
});
document.addEventListener('click', async e => {
    const sb = e.target.closest('[data-sel]');
    if (sb) {
        const on = sb.dataset.sel === 'all';
        document.querySelectorAll('.sel').forEach(x => { x.checked = on; });
        document.getElementById('selCnt').innerText = on ? new Set([...document.querySelectorAll('.sel')].map(x => x.value)).size : 0;
        return;
    }
    const bb = e.target.closest('[data-bulk]');
    if (!bb) return;
    const ids = [...new Set([...document.querySelectorAll('.sel:checked')].map(x => x.value))];
    if (!ids.length) return alert('Pehle users select karo');
    const act = bb.dataset.bulk;
    if (!confirm(ids.length + ' user(s) ko ' + act + ' karna hai?')) return;
    const r = await fetch('/admin/ads-list/bulk', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({userIds: ids, action: act})});
    const d = await r.json(); alert(d.message || 'Done'); location.reload();
});
</script></body></html>`);
}));

app.post('/admin/ads-list/block', checkAdmin, wrap(async (req, res) => {
    const userId = String(req.body.userId || '').replace(/[^0-9]/g, '').slice(0, 20);
    const block = req.body.action === 'block';
    if (!userId) return res.json({ ok: false, message: 'User ID galat hai' });
    const u = await User.findOneAndUpdate({ id: userId }, { $set: { isBanned: block } }, { new: true });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    await secLog(userId, block ? 'ADMIN_BLOCK' : 'ADMIN_UNBLOCK', { action: block ? 'ADMIN_BLOCK' : 'ADMIN_UNBLOCK', reason: 'by ' + String(ADMIN_USERNAME) });
    sendMsg(userId, block ? '🚫 <b>Your account has been blocked by admin.</b>' : '✅ <b>Your account has been unblocked by admin.</b>');
    res.json({ ok: true, message: block ? 'User blocked (app + bot start band)' : 'User unblocked' });
}));

app.post('/admin/ads-list/bulk', checkAdmin, wrap(async (req, res) => {
    const block = req.body.action === 'block';
    const ids = (Array.isArray(req.body.userIds) ? req.body.userIds : [])
        .map(x => String(x).replace(/[^0-9]/g, '').slice(0, 20)).filter(Boolean);
    const uniq = [...new Set(ids)].slice(0, 500);
    if (!uniq.length) return res.json({ ok: false, message: 'Koi user select nahi' });
    const r = await User.updateMany({ id: { $in: uniq } }, { $set: { isBanned: block } });
    res.json({ ok: true, message: (block ? 'Blocked ' : 'Unblocked ') + r.modifiedCount + ' user(s). Message background me jayega.' });
    for (const id of uniq) {
        await secLog(id, block ? 'ADMIN_BLOCK' : 'ADMIN_UNBLOCK', { action: block ? 'ADMIN_BLOCK' : 'ADMIN_UNBLOCK', reason: 'bulk by ' + String(ADMIN_USERNAME) });
        await sendMsg(id, block ? '🚫 <b>Your account has been blocked by admin.</b>' : '✅ <b>Your account has been unblocked by admin.</b>');
        await sleep(60);
    }
}));

// =====================================================
// ADSGRAM HIGH-EARNING ADS (Monetag "Watch Ads" se alag)
// 300,000 BabyDoge per ad | 20 ads / rolling 24 ghante | poora 15s watch
// Early claim = session EXPIRE -> user dobara "Watch AdsGram Ad" dabaye
// =====================================================
const XAD_REWARD = 300000 * U;
const XAD_LIMIT = 20;
const XAD_WINDOW_MS = 24 * 3600 * 1000;
const XAD_MIN_MS = 15 * 1000;
const XAD_TTL_MS = 10 * 60 * 1000;

const XadSession = mongoose.models.XadSession || mongoose.model('XadSession', new mongoose.Schema({
    token: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    startedAt: { type: Number, default: 0 },
    status: { type: String, default: 'OPEN' },          // OPEN | CLAIMED | EXPIRED
    claimedAt: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now, expires: 7 * 24 * 3600 }
}));

const xadCount = uid => XadSession.countDocuments({
    userId: String(uid), status: 'CLAIMED', claimedAt: { $gt: Date.now() - XAD_WINDOW_MS }
});

// Frontend ke liye: aaj kitne ads ho chuke
app.post('/api/xad/status', auth, wrap(async (req, res) => {
    const today = await xadCount(req.user.id);
    res.json({ ok: true, today, limit: XAD_LIMIT });
}));

// Ad shuru: server par timer start, token milta hai
app.post('/api/xad/start', auth, wrap(async (req, res) => {
    const u = req.user;
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    if (SECURITY_ON && u.secStatus === 'SECURITY_BLOCKED') return res.status(403).json({ ok: false, error: 'Account blocked for security reasons.' });
    if (!rl('xadstart:' + u.id, 10, 60000)) return res.json({ ok: false, error: 'Too many attempts. Please wait a minute.' });
    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });
    if ((await xadCount(u.id)) >= XAD_LIMIT) {
        return res.json({ ok: false, error: 'Daily limit reached (20 ads). Come back after 24 hours.' });
    }
    // Purane OPEN sessions band (ek waqt me ek hi ad)
    await XadSession.updateMany({ userId: u.id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
    const token = crypto.randomBytes(16).toString('hex');
    await XadSession.create({ token, userId: u.id, startedAt: Date.now(), status: 'OPEN' });
    res.json({ ok: true, token, minWatch: XAD_MIN_MS });
}));

// Claim: sirf 15s guzarne ke baad, aur sirf ek bar
app.post('/api/xad/claim', auth, wrap(async (req, res) => {
    const u = req.user;
    const tok = String(req.body.token || '');
    if (!/^[a-f0-9]{32}$/.test(tok)) return res.json({ ok: false, error: 'Invalid ad session.' });
    if ((await xadCount(u.id)) >= XAD_LIMIT) return res.json({ ok: false, error: 'Daily limit reached (20 ads).' });

    const now = Date.now();
    // ATOMIC: OPEN -> CLAIMED sirf tab jab 15s guzar chuke hon aur session 10 min se purana na ho
    const s = await XadSession.findOneAndUpdate(
        { token: tok, userId: u.id, status: 'OPEN', startedAt: { $gte: now - XAD_TTL_MS, $lte: now - XAD_MIN_MS } },
        { $set: { status: 'CLAIMED', claimedAt: now } },
        { new: true }
    );
    if (!s) {
        const f = await XadSession.findOne({ token: tok, userId: u.id, status: 'OPEN' }).lean();
        if (f && now - f.startedAt < XAD_MIN_MS) {
            // Jaldi claim = session khatam, user ko dobara ad dekhna hoga
            await XadSession.updateOne({ _id: f._id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
            return res.json({ ok: false, error: 'Ad 15 seconds se pehle band ho gaya. Reward nahi mila. Dobara "Watch AdsGram Ad" dabao aur poora ad dekho.' });
        }
        return res.json({ ok: false, error: 'Ad session expired. Please watch the ad again.' });
    }

    await User.updateOne({ id: u.id }, { $inc: { balance: XAD_REWARD } });
    res.json({ ok: true, reward: XAD_REWARD / U, today: await xadCount(u.id), limit: XAD_LIMIT });
}));

app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Not found' }));

// ---------- START ----------
const PORT = process.env.PORT || 3000;
const httpServer = app.listen(PORT, async () => {
    console.log(`Server running on port ${PORT}`);
    if (PUBLIC_URL.startsWith('https://')) {
        const r = await tg('setWebhook', {
            url: `${PUBLIC_URL}/api/webhook`,
            secret_token: WEBHOOK_SECRET,
            allowed_updates: ['message', 'callback_query']
        });
        console.log(r.ok ? '✅ Telegram webhook set' : '❌ Webhook failed', r.description || '');

        // KEEP-ALIVE: Render free server 15 min idle par so jata hai.
        setInterval(() => {
            fetch(PUBLIC_URL + '/health', { signal: AbortSignal.timeout(10000) }).catch(() => {});
        }, 10 * 60 * 1000).unref();
    } else {
        console.log('⚠️ PUBLIC_URL (https) not set - webhook not configured.');
    }
});
httpServer.keepAliveTimeout = 65 * 1000;
httpServer.headersTimeout = 66 * 1000;
