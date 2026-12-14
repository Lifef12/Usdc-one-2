const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const path = require('path');
// ---------- ANTI-FRAUD HELPERS (pehle alag file antifraud.js thi, ab isi file me) ----------
// RULE: sirf AUTO-CLICK BOT / SCRIPT use karne wale user flag + block hote hain.
// Normal user (multiple ads kholna, double tap, tez click, wagera) kabhi flag ya block nahi hota.
const AF = (() => {
const CFG = {
    RESTRICT_AT: Infinity,       // temporary restriction BAND (kisi normal user ko restrict nahi karte)
    BLOCK_AT: 15,                // decayed score at which the account is SECURITY_BLOCKED (sirf bot/script ke pakke signals)
    HARD_WEIGHT: 10,             // a single signal this strong blocks immediately (confirmed bot / script)
    RESTRICT_MS: 30 * 60 * 1000, // (admin manual restriction ke liye)
    MAX_RESTRICTS: 3,
    HALF_LIFE_MS: 60 * 60 * 1000,// score halves every hour
    MIN_TIMING_SAMPLES: 8, MACHINE_MEAN_MS: 2000, MACHINE_SD_MS: 50
};
// Signal weights (sirf bot / script wale signals)
const W = {
    EARLY_CLAIM: 5,        // claim before the server-side 15s passed (asli frontend kabhi aisa nahi karta, sirf script)
    INVALID_TOKEN: 5,      // token does not exist at all (script / fake request)
    FOREIGN_TOKEN: 10,     // token belongs to another user (session manipulation = script)
    FAKE_REWARD: 10,       // frontend tried to send reward / balance values (tampering = script)
    MACHINE_TIMING: 10,    // claim latency is suspiciously constant (auto-clicker bot)
    NO_UA: 10,             // no User-Agent header (scripts) - hard block
    AUTOMATION_UA: 10,     // headless browser / scripting library User-Agent
    FAST_AD_CYCLE: 5       // claim ke baad 2s se pehle agla ad open (human ke liye mushkil)
};
const AUTO_RE = /headless|phantomjs|puppeteer|playwright|selenium|webdriver|python-requests|python-urllib|aiohttp|httpx|curl\/|wget|axios|node-fetch|undici|okhttp\/|go-http-client|java\/|libwww|scrapy|postman|insomnia/i;
const isAutomationUA = ua => AUTO_RE.test(String(ua || ''));
function uaSignal(ua) {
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
// -> 'NONE' | 'RESTRICT' | 'BLOCK'
function escalate({ score, restrictCount, weight }) {
    if (weight >= CFG.HARD_WEIGHT || score >= CFG.BLOCK_AT) return 'BLOCK';
    if (score >= CFG.RESTRICT_AT) return (restrictCount || 0) + 1 >= CFG.MAX_RESTRICTS ? 'BLOCK' : 'RESTRICT';
    return 'NONE';
}
// samples = recent (claimTime - startTime - minWatch) in ms. Humans vary by seconds; scripts do not.
function timingLooksMachine(samples) {
    if (!Array.isArray(samples) || samples.length < CFG.MIN_TIMING_SAMPLES) return false;
    const n = samples.length, m = samples.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(samples.reduce((a, b) => a + (b - m) * (b - m), 0) / n);
    return m < CFG.MACHINE_MEAN_MS && sd < CFG.MACHINE_SD_MS;
}
// The frontend never sends amounts. Anything reward-like that differs from the server value is rejected.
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
// Real user IP: Render, Cloudflare ke peeche hai. Cloudflare asal IP 'cf-connecting-ip' me deta hai.
// (Pehle sab users ek hi proxy IP par dikhte the => IP rate-limit / multi-account IP match galat ho sakta tha)
app.use((req, res, next) => {
    const c = String(req.headers['cf-connecting-ip'] || '').trim();
    if (c && c.length < 64) { try { Object.defineProperty(req, 'ip', { value: c, configurable: true }); } catch (e) { /* ignore */ } }
    next();
});

// Crash se bachao: koi bhi background error poore server ko gira deta hai => Render restart => sab users ko "Network error".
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
// Balance database me INTEGER micro-units me rakha jata hai (1 BabyDoge = 1,000,000) taake float ki galti na ho.
const COIN = 'BabyDoge';
const U = 1e6;
const toMicro = x => Math.round(Number(x) * U);
const fromMicro = m => Math.round(Number(m) || 0) / U;
const fmtU = m => String(Number((Number(m) / U).toFixed(6)));          // plain number (on-chain ke liye)
const fmtD = m => (Number(m) / U).toLocaleString('en-US', { maximumFractionDigits: 2 });   // display (commas)

const TASK_REWARD = 5e6 * U;         // 5M BabyDoge per task
const REF_BONUS = 7e6 * U;           // 7M BabyDoge per referral
const JOIN_BONUS = 0.5e6 * U;        // 500K BabyDoge joining bonus (pehli baar verify par)
const DAILY_BONUS = 1e6 * U;         // 1M BabyDoge daily bonus (din me ek baar, UTC)
const MIN_WITHDRAW = 60e6 * U;      // 60M BabyDoge minimum withdraw
// ---------- WATCH ADS (Monetag rewarded) ----------
// Flow: Open (start token) -> ad POORA dekho (15s) -> Claim (one-time token). Reward sirf SERVER credit karta hai.
const AD_REWARD = 100000 * U;          // 100,000 BabyDoge per ad (change here)
const AD_COOLDOWN_MS = 0;             // claim ke baad koi wait nahi: next ad foran open hota hai
const AD_MIN_WATCH_MS = 15 * 1000;    // Open ke baad itna time guzarna lazmi (ad ka poora time = 15s)
const AD_TOKEN_TTL_MS = 10 * 60 * 1000;
// Monetag S2S postback (official: GET request, secret URL query me). Env: MONETAG_POSTBACK_SECRET (zaroori), MONETAG_ZONE_ID, MONETAG_REQUIRE_POSTBACK
const MONETAG_ZONE_ID = String(process.env.MONETAG_ZONE_ID || '12452666');
const MONETAG_POSTBACK_SECRET = String(process.env.MONETAG_POSTBACK_SECRET || '');
const MONETAG_REQUIRE_POSTBACK = String(process.env.MONETAG_REQUIRE_POSTBACK || 'false') === 'true';
const AD_MAX_PER_HOUR = 30;          // ek ghante me max verified ad claims
const AD_MAX_PER_DAY = 300;         // ek din me max verified ad claims
const AD_NEXT_MIN_MS = 2000;        // claim ke baad agla ad 2s se pehle open = script signal
const WD_NEW_REF_REQUIRED = 1;      // pehle withdraw ke baad har naye withdraw par itne naye verified referrals zaroori
const MIN_REFS = 4;                  // withdraw ke liye kam az kam itne VERIFIED referrals zaroori
const MIN_ADS = 4;                   // withdraw ke liye kam az kam itne Watch-Ads (claimed) zaroori

// ---------- TAP SYSTEM ----------
// Ek line = TAP_TARGET taps. Line poori hone par seedha nayi line (koi wait nahi). Din me ROUNDS_PER_DAY lines.
// 10 lines x 0.1M = 1M BabyDoge / din.  (Frontend ke constants se match hona zaroori hai)
const TAP_TARGET = 30;
const ROUNDS_PER_DAY = 10;
const ROUND_REWARD = 0.1e6 * U;      // 100K BabyDoge per line (10 lines = 1M / din)
const COOLDOWN = 0;                  // line ke baad koi wait nahi (timer band)
const MAX_TPS = 14;                  // insani limit: taps / second (server isse zyada credit nahi karta)
const BOT_USERNAME = 'BabydogeTapfiTg_Bot';

// YouTube: Submit ke kitni der baad Claim allowed hoga. 0 = delay nahi.
const YT_CLAIM_DELAY = 10 * 1000;

// ---------- CHANNELS ----------
const CHANNEL_UPDATES = { id: '@updatechanneluta', name: 'Official Updates Channel', url: 'https://t.me/updatechanneluta' };
const CHANNEL_PAYOUTS = { id: '@cryptotech16', name: 'Official Payouts Channel', url: 'https://t.me/cryptotech16' };

// Verification ke liye channels (app khulne par dono join hone zaroori)
const VERIFY_CHANNELS = [CHANNEL_UPDATES, CHANNEL_PAYOUTS];

// Telegram tasks (auto verify) - membership server check karta hai.
// IMPORTANT: Bot ko in channels me ADMIN banana zaroori hai (@paymentssb aur @VIP_EARNING_TG),
// warna membership check fail hoga aur task claim nahi hoga.
const TG_TASKS = {
    tg2: { id: '@paymentchanneluta', name: 'Payment Channel', url: 'https://t.me/paymentchanneluta' },
    tg3: { id: '@freeappsairdrops', name: 'Telegram Task Channel', url: 'https://t.me/freeappsairdrops' }
};
const TG_TASK_IDS = Object.keys(TG_TASKS);

// Payment proof channel: har paid withdraw yahan auto post hota hai.
const PAYMENT_CHANNEL = '@cryptotech16';

// YouTube tasks (Open -> Submit -> Claim)
const YT_TASKS = ['yt1', 'yt2'];

// Welcome message ke saath dikhne wali image/GIF (DIRECT link hona zaroori hai: i.ibb.co/...)
// Env me WELCOME_IMG set karke badal sakte ho (NOTE: env set ho to wo is link ko override karta hai). Khali ('') likho to sirf text jayega.
const WELCOME_IMG = process.env.WELCOME_IMG !== undefined
    ? process.env.WELCOME_IMG
    : 'https://i.ibb.co/m51Xb8Bt/maxresdefault.jpg';

const WELCOME_TEXT = 'Hello, welcome to <b>BabyDoge TapFi</b>! 🐶 Get ready for an exciting earning experience!\n\n' +
    'Join us, tap the coin, complete daily challenges, and invite your friends to earn BabyDoge rewards! ' +
    'Build your team and boost your daily earnings!\n\n' +
    '🔥 <b>Let\'s earn with BabyDoge TapFi!</b>';

// ---------- DATABASE (server band nahi hota, DB connect na ho to retry karta hai) ----------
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
    balance: { type: Number, default: 0 },            // micro-units (integer)
    isVerified: { type: Boolean, default: false },
    isBanned: { type: Boolean, default: false },
    deviceOk: { type: Boolean, default: false },      // admin ne allow kiya: fingerprint/IP matching se block nahi hoga
    tasks: {
        tg2: { type: Boolean, default: false },
        tg3: { type: Boolean, default: false },       // Telegram channel task 2 (freeappsairdrops)
        yt1: { type: Boolean, default: false },
        yt2: { type: Boolean, default: false }
    },
    // tap system (UTC din ke hisaab se reset)
    tapDay: { type: String, default: '' },
    tapDone: { type: Number, default: 0 },
    tapLine: { type: Number, default: 0 },
    tapNext: { type: Number, default: 0 },
    lastTapAt: { type: Number, default: 0 },
    // daily bonus (UTC din)
    dailyDay: { type: String, default: '' },
    // wallet: ab lock nahi hota (user har withdraw par koi bhi BEP-20 wallet use kar sakta hai)
    wallet: { type: String, default: null },
    referredBy: { type: String, default: null },
    refCredited: { type: Boolean, default: false },
    joinBonus: { type: Boolean, default: false },
    refMilestone: { type: Boolean, default: false },
    referrals: { type: Array, default: [] },
    totalWithdrawn: { type: Number, default: 0 },     // micro-units
    adTok: { type: String, default: '' },
    adTokAt: { type: Number, default: 0 },
    adLastClaim: { type: Number, default: 0 },
    adsWatched: { type: Number, default: 0 },
    withdrawals: { type: Array, default: [] },
    contestPaid: { type: [String], default: [] },       // weekly contest rewards jo mil chuke (double payment se bachao)
    // ---- SECURITY (anti-fraud). Purane users ko default values milti hain, balance/history ko kuch nahi hota ----
    secStatus: { type: String, default: 'OK' },        // OK | RESTRICTED (admin manual) | SECURITY_BLOCKED (bot/script)
    secReason: { type: String, default: '' },
    secAt: { type: Number, default: 0 },
    secUntil: { type: Number, default: 0 },            // RESTRICTED kab tak (ms)
    secScore: { type: Number, default: 0 },            // suspicion score (time ke saath kam hota hai)
    secScoreAt: { type: Number, default: 0 },
    secRestrictCount: { type: Number, default: 0 },
    secReview: { type: Boolean, default: false },      // admin review ke liye flag (sirf bot/script par)
    wdRefBase: { type: Number, default: null },        // last withdraw par verified referrals ki ginti (naya withdraw = naya referral)
    createdAt: { type: Number, default: Date.now }
});
// NOTE: wallet unique index hata diya (multiple wallets allowed).
// Team list / purane referrals dhoondne ke liye
UserSchema.index({ referredBy: 1 });
UserSchema.index({ secStatus: 1 });
UserSchema.index({ secReview: 1 });
const User = mongoose.model('User', UserSchema);

// ONE-TIME FIX: purane users jinki referrals / withdrawals field array nahi hai ("Cannot apply $pull to a non-array value" error)
// + AD FIX: purane users ke documents me ad fields (adLastClaim, adTokAt, adsWatched, adTok) hi nahi the.
// Ye har start par chalta hai, safe hai (sirf kharab / missing fields theek karta hai).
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
        // NEW: purane users ke liye tasks.tg3 field (false) bana do
        const c5 = await User.collection.updateMany({ 'tasks.tg3': { $exists: false } }, { $set: { 'tasks.tg3': false } });
        console.log('🛠 tg3 task field fixed ->', c5.modifiedCount);
        // NEW: security fields (sirf missing wale users par; koi balance/history change nahi)
        const s1 = await User.collection.updateMany({ secStatus: { $exists: false } }, { $set: { secStatus: 'OK', secReason: '', secAt: 0, secUntil: 0, secScore: 0, secScoreAt: 0, secRestrictCount: 0, secReview: false } });
        console.log('🛡 Security fields added ->', s1.modifiedCount);
    } catch (e) { console.log('Array/ad fix error:', e.message); }
    // Purana unique wallet index (agar maujood ho) hata do taake multiple wallets / same wallet chal sake
    try {
        await User.collection.dropIndex('wallet_1');
        console.log('🛠 Old wallet unique index dropped');
    } catch (e) { /* index pehle se nahi hai: theek hai */ }
});

// userId unique: ek user ki ek waqt mein sirf ek pending withdrawal
const PendingRequest = mongoose.model('PendingRequest', new mongoose.Schema({
    reqId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, unique: true },
    amount: { type: Number, required: true },         // micro-units
    address: { type: String, required: true }
}));

// YouTube pending claim: userId unique => ek user ka ek waqt mein sirf ek pending claim.
const PendingClaim = mongoose.model('PendingClaim', new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    task: { type: String, required: true },
    createdAt: { type: Number, default: Date.now }
}));

// ---------- SECURITY MODELS ----------
// Har ad session DB me: token + txId unique => ek session sirf ek baar claim ho sakta hai. 30 din baad auto delete.
const AdSession = mongoose.model('AdSession', new mongoose.Schema({
    token: { type: String, required: true, unique: true },
    txId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    status: { type: String, default: 'OPEN' },          // OPEN | CLAIMED | EXPIRED
    startedAt: { type: Number, default: Date.now },     // SERVER time
    claimedAt: { type: Number, default: 0 },
    reward: { type: Number, default: 0 },                // micro-units (server config)
    monetagOk: { type: Boolean, default: false },        // Monetag postback ne valued impression confirm kiya
    monetagAt: { type: Number, default: 0 },
    monetagPrice: { type: Number, default: 0 },          // estimated_price (sirf record, reward isse nahi)
    ip: { type: String, default: '' },
    ua: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, expires: 30 * 24 * 3600 }
}));

const SecurityLogSchema = new mongoose.Schema({
    at: { type: Number, default: Date.now },
    userId: { type: String, default: '' },
    type: { type: String, default: '' },
    action: { type: String, default: 'LOG' },            // LOG | RESTRICTED | BLOCKED | ADMIN_*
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

// ONE-TIME CLEANUP (har start par safe): purane galat flags hata do.
// Ab sirf bot/script wale users flag/block hote hain, isliye normal users ke purane flags (review / restricted) saaf kiye jate hain.
// SECURITY_BLOCKED users ko ye TOUCH NAHI karta. Purane "noise" logs (jo bot/script nahi the) bhi delete hote hain.
mongoose.connection.on('open', async () => {
    try {
        const cf = await User.collection.updateMany(
            { secStatus: { $in: ['OK', 'RESTRICTED'] }, $or: [{ secReview: true }, { secStatus: 'RESTRICTED' }] },
            { $set: { secStatus: 'OK', secReason: '', secUntil: 0, secScore: 0, secRestrictCount: 0, secReview: false } }
        );
        const cl = await SecurityLog.collection.deleteMany({ type: { $in: ['OPEN_WHILE_ACTIVE', 'DUPLICATE_CLAIM', 'RATE_SPAM', 'MULTI_ACCOUNT_SUSPECT', 'REFERRAL_SAME_DEVICE'] } });
        console.log('🛡 Old flags cleared ->', cf.modifiedCount, '| noise logs removed ->', cl.deletedCount);
    } catch (e) { console.log('Security cleanup error (ignored):', e.message); }
});

// ---------- MULTIPLE ACCOUNT DETECTION (1 device = 1 account) ----------
const DEVICE_LOCK = true;   // false = detection band
const FP_LOCK = true;       // phone fingerprint se bhi block. Galat block par admin "Allow Device" use kare.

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

// Security log (kabhi throw nahi karta)
const secLog = (userId, type, o = {}) => SecurityLog.create({
    at: Date.now(), userId: String(userId || ''), type, action: o.action || 'LOG', weight: o.weight || 0, score: o.score || 0,
    sessionId: o.sessionId || '', txId: o.txId || '', ip: o.ip || '', reason: String(o.reason || '').slice(0, 300)
}).catch(e => console.log('secLog error:', e.message));

// returns null (ok) | 'conflict' | 'missing'   ("pehla account jeetta hai")
async function deviceConflict(userId, deviceId, fp, fp2, ip, skipFp) {
    if (!deviceId || deviceId.length < 8 || deviceId.length > 100) return 'missing';

    const or = [{ deviceId }];
    // Fingerprint tabhi match maana jayega jab fp + fp2 + ip TEENO same hon.
    if (FP_LOCK && !skipFp && fp && fp2 && ip) or.push({ fp, fp2, ip });

    const others = await Device.find({ userId: { $ne: userId }, $or: or }, { userId: 1, deviceId: 1, createdAt: 1 });
    const mine = await Device.findOne({ deviceId, userId });

    if (others.length) {
        const oldestOther = Math.min(...others.map(o => o.createdAt));
        if (!mine || mine.createdAt >= oldestOther) {
            // Sirf console log (flag / review NAHI: multi-account wala user bot/script nahi hota)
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

const nonces = new Map();      // nonce -> expiry
const guardAt = new Map();     // userId -> last channel-check time (tap ke liye cache)
const meCheckAt = new Map();   // userId -> last background channel-check time (/api/me ke liye)
const claimLat = new Map();    // userId -> { t, arr } claim latency samples (machine-timing detection)
const NONCE_TTL = 20 * 60 * 1000;

setInterval(() => {
    const now = Date.now();
    for (const [k, e] of rlMap) if (now - e.t > 120000) rlMap.delete(k);
    for (const [k, t] of nonces) if (t < now) nonces.delete(k);
    for (const [k, t] of guardAt) if (now - t > 3600000) guardAt.delete(k);
    for (const [k, t] of meCheckAt) if (now - t > 3600000) meCheckAt.delete(k);
    for (const [k, e] of claimLat) if (now - e.t > 3600000) claimLat.delete(k);
}, 60000).unref();

// Ek user ke tap requests ek ke baad ek chalte hain (double-credit / race se bachao)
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
// SIRF bot / script ke signals yahan record hote hain (AUTOMATION_UA, MACHINE_TIMING, FAKE_REWARD, EARLY_CLAIM, INVALID/FOREIGN session, NO_UA).
// Pakka saboot (weight >= 10) ya score >= 15 par account SECURITY_BLOCKED + admin review flag.
// Normal user ki koi harkat (multiple ads, double tap, tez click) yahan record hi nahi hoti.
// returns 'LOG' | 'RESTRICTED' | 'BLOCKED'
async function secRecord(userId, type, weight, ctx = {}) {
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

// Block / restriction check. kind 'ads' = ad actions, 'reward' = koi bhi reward credit. SECURITY_BLOCKED sab reward band karta hai.
function secGate(u, kind = 'ads') {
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

// User-Agent check (headless/scripting library). returns null | 'BLOCKED' | 'RESTRICTED' | 'LOG'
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

// Welcome: pehle image/GIF + caption (text + buttons). Image fail ho to sirf text bhej do.
async function sendWelcome(chatId, reply_markup) {
    if (WELCOME_IMG) {
        const isGif = /\.(gif|mp4)(\?.*)?$/i.test(WELCOME_IMG);
        const r = await tg(isGif ? 'sendAnimation' : 'sendPhoto', {
            chat_id: chatId,
            [isGif ? 'animation' : 'photo']: WELCOME_IMG,
            caption: WELCOME_TEXT,        // caption limit 1024 chars (abhi ~400)
            parse_mode: 'HTML',
            reply_markup
        });
        if (r.ok) return r;
        console.log('Welcome image failed, sending text only:', r.description || '');
    }
    return sendMsg(chatId, WELCOME_TEXT, reply_markup);
}

// true = member, false = not member, null = Telegram error
async function isMember(channel, userId) {
    const r = await tg('getChatMember', { chat_id: channel, user_id: Number(userId) });
    if (!r.ok) {
        console.log('getChatMember failed for', channel, r.description || '');
        return null;
    }
    const s = r.result.status;
    return ['member', 'administrator', 'creator'].includes(s) || (s === 'restricted' && r.result.is_member === true);
}

// SPEED: dono channels ek saath (parallel) check hote hain
async function checkVerifyChannels(userId) {
    const results = await Promise.all(VERIFY_CHANNELS.map(ch => isMember(ch.id, userId)));
    if (results.some(m => m === null)) return { error: 'Channel check failed' };
    const missing = VERIFY_CHANNELS.filter((ch, i) => !results[i]).map(ch => ch.name);
    return { ok: missing.length === 0, missing };
}

// user verified ho + abhi bhi required channels mein ho. Fail par error string, pass par null.
async function telegramGuard(user) {
    if (!user.isVerified) return 'Please verify channels first.';
    const c = await checkVerifyChannels(user.id);
    if (c.error) return 'Could not verify right now, please try again shortly';
    if (!c.ok) {
        await User.updateOne({ id: user.id }, { isVerified: false });
        guardAt.delete(user.id);
        return 'Must join all channels and tap Check again.';
    }
    return null;
}

// Tap ke liye: har batch par Telegram call nahi, 5 minute me ek baar channel check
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
        // Database abhi connect nahi hua to saaf message do (crash ya 404 nahi)
        if (!dbReady()) return res.status(503).json({ ok: false, error: 'Server is starting, please try again in a minute' });

        // IP level rate limit
        if (!rl('ip:' + req.ip, 600, 60000)) return res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });

        const u = validateInitData(req.headers['x-init-data']);
        if (!u || !u.id) return res.status(401).json({ ok: false, error: 'Please open via bot.' });
        const id = String(u.id);

        // Replay protection: fresh timestamp + ek nonce sirf ek baar
        const ts = Number(req.headers['x-ts']);
        const nonce = String(req.headers['x-nonce'] || '');
        if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 15 * 60 * 1000) {
            return res.status(400).json({ ok: false, error: 'Please set your phone date & time to automatic and reopen the app.' });
        }
        if (nonce.length < 8 || nonce.length > 64 || nonces.has(id + ':' + nonce) || nonces.size > 300000) {
            return res.status(400).json({ ok: false, error: 'Invalid request. Please reopen the app.' });
        }
        nonces.set(id + ':' + nonce, Date.now() + NONCE_TTL);

        // User level rate limit
        if (!rl('u:' + id, 150, 60000)) return res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });

        // FIX: upsert race (E11000) par dobara try, 500 error nahi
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

        // Bot / script User-Agent: pehli request par hi auto block (Telegram WebView ki UA ko nahi chhedta)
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

// Aaj ka tap state (naya UTC din = reset)
function tapState(u) {
    const same = u.tapDay === utcDay();
    return { done: same ? u.tapDone : 0, line: same ? u.tapLine : 0, next: same ? u.tapNext : 0 };
}

// Referral list saaf karke bhejo (purani/kharab entries ko theek ya hata do)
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

// proof: { task, status: 'ready' } => frontend Submit ki jagah Claim button dikhaye
function publicUser(u, pending) {
    const t = tapState(u);
    return {
        id: u.id,
        username: u.username,
        balance: fromMicro(u.balance),
        serverTime: Date.now(),
        isVerified: u.isVerified,
        rules: { minWithdraw: fromMicro(MIN_WITHDRAW), minRefs: MIN_REFS, minAds: MIN_ADS },
        // Sab reward amounts server se jate hain: app me wahi dikhta hai jo asal me milta hai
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
        // NEW: Telegram task channel links (frontend inhe Join button ke liye use kar sakta hai)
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
        // Watch Ads info: reward, cooldown (0 = koi wait nahi), min watch time, total watched
        ads: {
            reward: AD_REWARD / U,
            cooldown: AD_COOLDOWN_MS,
            minWatch: AD_MIN_WATCH_MS,
            lastClaim: Number(u.adLastClaim) || 0,
            watched: Number(u.adsWatched) || 0
        },
        // NEW: security status (frontend chahe to blocked message dikha sakta hai)
        security: {
            status: u.secStatus || 'OK',
            until: (u.secStatus === 'RESTRICTED' && Number(u.secUntil) > Date.now()) ? Number(u.secUntil) : 0
        },
        proof: pending ? { task: pending.task, status: 'ready' } : null,
        referrals: cleanReferrals(u.referrals),
        withdrawals: (Array.isArray(u.withdrawals) ? u.withdrawals : []).slice(0, 50)
    };
}

// User ka view. Team DB se banti hai: sirf VERIFIED friends (purane bhi) dikhte hain.
async function userView(u) {
    const p = await PendingClaim.findOne({ userId: u.id });
    const view = publicUser(u, p);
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

// ---------- USER STATS (admin ko withdraw request me dikhane ke liye) ----------
// refs = VERIFIED referrals ki ginti, totalWithdrawn = ab tak paid total, paidCount = kitni baar paid hua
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

// ---------- REFERRAL CREDIT (FIXED) ----------
// Naya user verify hote hi referrer ko bonus + notification milta hai.
// Sirf ek baar credit hota hai (refCredited flag se atomic claim). Fail par flag wapas false.
async function creditReferral(userId) {
    const u = await User.findOne({ id: String(userId) });
    if (!u || !u.isVerified || !u.referredBy || u.referredBy === u.id) return false;
    const refId = u.referredBy;

    // Referrer ki referrals field array na ho to [] bana do (purana data)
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

    // atomic claim: sirf ek request credit kar sakti hai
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
        // rollback: agli baar dobara try ho sake
        await User.updateOne({ id: u.id }, { $set: { refCredited: false } });
        throw e;
    }
}

// Referrer ke purane verified friends jinka bonus reh gaya ho, unhe ek baar credit karo (idempotent)
async function creditPendingForReferrer(refId) {
    const kids = await User.find({ referredBy: String(refId), isVerified: true }, { id: 1 }).limit(500).lean();
    if (!kids.length) return;
    const me = await User.findOne({ id: String(refId) }, { referrals: 1 }).lean();
    const have = new Set(cleanReferrals(me && me.referrals).map(r => r.id));
    for (const k of kids) if (!have.has(k.id)) await creditReferral(k.id);
}

// CORS: mini app kisi bhi host se khule, API calls kaam karein
app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-init-data, x-device-id, x-device-fp, x-device-fp2, x-ts, x-nonce');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '86400');   // preflight 1 din cache: har request se pehle OPTIONS nahi
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: false, limit: '10kb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.send(dbReady() ? 'OK' : 'OK (database connecting)'));
app.get('/api/ping', (req, res) => res.json({ ok: true, db: dbReady(), version: 'babydoge-tapfi-v13-antifraud-bots-only' }));

// ---------- USER API ----------

// SPEED: channel check + referral steps ab BACKGROUND me chalte hain (response ka intezar nahi).
// App 2 second me khulti hai. Check har user ke liye 5 minute me ek baar hota hai.
async function backgroundVerifyCheck(userId, hasReferrer) {
    try {
        const r = await checkVerifyChannels(userId);
        if (r.ok === false) {
            await User.updateOne({ id: userId }, { isVerified: false });
            guardAt.delete(userId);
        } else if (r.ok === true) {
            try {
                if (hasReferrer) await creditReferral(userId);
                await creditPendingForReferrer(userId);
            } catch (e) { console.log('Referral step error (ignored):', e.message); }
        }
        // r.error (Telegram issue) par verified status chhedna nahi
    } catch (e) { console.log('Background channel check error (ignored):', e.message); }
}

app.post('/api/me', auth, wrap(async (req, res) => {
    let u = req.user;
    const since = Date.now() - (meCheckAt.get(u.id) || 0);
    if (u.isVerified && since > 5 * 60 * 1000) {
        meCheckAt.set(u.id, Date.now());
        backgroundVerifyCheck(u.id, !!u.referredBy);   // await nahi: fire and forget
    } else if (!u.isVerified && wasVerified(u) && since > 30 * 1000) {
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
        // team list fail ho to bhi basic data bhejo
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

    // Joining bonus: sirf ek baar (SECURITY_BLOCKED user ko nahi)
    let gotJoin = false;
    if (!secGate(u, 'reward')) {
        const jb = await User.findOneAndUpdate(
            { id: u.id, joinBonus: { $ne: true } },
            { $set: { joinBonus: true }, $inc: { balance: JOIN_BONUS } }
        );
        gotJoin = !!jb;
    }

    // FIX: referral fail ho to bhi verify success hona chahiye
    try { await creditReferral(u.id); }
    catch (e) { console.log('creditReferral error (ignored):', e.message); }

    const fresh = await User.findOne({ id: u.id });
    let data;
    try { data = await userView(fresh); }
    catch (e) { console.log('userView error in verify:', e.message); data = publicUser(fresh, null); }
    res.json({ ok: true, joinBonus: gotJoin, data });
}));

// ---------- TAP (har tap par BabyDoge) ----------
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

        // insani raftaar: pichle batch ke baad itne seconds me itne hi taps possible
        const elapsed = Math.min(now - (u.lastTapAt || 0), 10000);
        const allowed = Math.floor(elapsed / 1000 * MAX_TPS) + 5;
        const n = Math.min(taps, allowed, TAP_TARGET - t.line);
        if (n <= 0) return { u };

        const newLine = t.line + n;
        // cumulative integer formula: 30 taps ka total hamesha exact ROUND_REWARD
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

// Telegram Channel tasks (tg2 + tg3): membership server check karta hai
app.post('/api/task', auth, wrap(async (req, res) => {
    const u = req.user;
    const taskId = String(req.body.taskId || '');
    const task = TG_TASKS[taskId];
    if (!task) return res.json({ ok: false, error: 'Invalid task' });
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'reward');
    if (sg) return res.status(403).json({ ok: false, ...sg });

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

// ---------- WATCH ADS: start / claim (ANTI-FRAUD: sirf bot/script block) ----------
// start: user "Open" dabata hai -> SERVER ek unique session (token + txId) banata hai, start time server clock se.
// claim: ad poora dekhne ke baad "Claim" -> session tabhi consume hota hai jab SERVER ke hisaab se 15s guzar chuke hon.
//   * ek session = ek reward (token/txId unique + atomic status OPEN -> CLAIMED)
//   * reward hamesha server config (AD_REWARD) se, frontend ki koi value kabhi nahi
//   * normal user (multiple ads, double tap) ko kabhi flag/block nahi kiya jata; sirf bot/script ke signals score me judte hain
// Claim ke baad koi cooldown nahi: next ad foran open ho sakta hai.
// NEW: har successful claim Weekly Contest me bhi +1 point deta hai (neeche ctRecordPoint).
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
        // Ek waqt me sirf ek ad: pichla ad claim ya expire hone tak naya ad nahi khulega
        const open = await AdSession.findOne({ userId: u.id, status: 'OPEN' }).lean();
        if (open) {
            const age = now - open.startedAt;
            if (age < AD_MIN_WATCH_MS) {
                // 15s se pehle wapas aaya: purana ad khatam, ab dobara Open karna hoga (koi error nahi)
                await AdSession.updateMany({ userId: u.id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
            } else if (age < AD_TOKEN_TTL_MS) {
                // 15s poore ho chuke: pehle Claim karna zaroori, agla ad nahi khulega
                return { error: 'Please tap Claim on your current ad first.' };
            }
            await AdSession.updateMany({ userId: u.id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
        }
        // Limits: ghanta / din
        // Ads unlimited: ghante / din ki koi limit nahi
        // Claim ke turant baad agla ad = script pattern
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

// Claim fail hone ki wajah (+ sirf bot/script wale signals record hote hain)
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
    // Duplicate / double tap = normal user ki galti, flag nahi
    if (f.status === 'CLAIMED') return { msg: 'Ad session expired. This ad was already claimed.', act: 'LOG' };
    if (f.status === 'EXPIRED') return { msg: expired, act: 'LOG' };
    // OPEN
    const watched = now - (Number(f.startedAt) || 0);
    if (watched < AD_MIN_WATCH_MS) {
        const left = Math.ceil((AD_MIN_WATCH_MS - watched) / 1000);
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

    // Frontend se aayi reward/balance value kabhi accept nahi hoti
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
        // ATOMIC: session sirf ek baar OPEN -> CLAIMED ho sakta hai, aur sirf jab SERVER ke hisaab se 15s guzar chuke hon.
        const s = await AdSession.findOneAndUpdate(
            { token: tok, userId: u.id, status: 'OPEN', startedAt: { $lte: now - AD_MIN_WATCH_MS, $gte: now - AD_TOKEN_TTL_MS } },
            { $set: { status: 'CLAIMED', claimedAt: now } },
            { new: true }
        );
        if (!s) return { fail: await adClaimDiagnose(u, tok, now, req) };

        // Reward credit (server config se). Fail ho to session wapas OPEN taake reward zaya na ho.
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

    // Machine-like timing (auto-clicker bot): claim hamesha lagbhag ek hi latency par aaye to block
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

    // NEW: Ads page ka har verified ad = +1 Weekly Contest point.
    // Reward pehle hi credit ho chuka hai, isliye contest point fail ho to bhi reward par asar nahi.
    try {
        const cst = await ctEnsure();
        if (cst.status === 'LIVE') await ctRecordPoint(cst, done);
    } catch (e) { console.log('Contest point error (ignored):', e.message); }

    res.json({ ok: true, data: await userView(done), reward: AD_REWARD / U, txId: s.txId });
}));

// ---------- DAILY BONUS (1M, din me ek baar) ----------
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

// ---------- YOUTUBE TASKS (Open -> Submit -> Claim) ----------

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

// ---------- WITHDRAW (BabyDoge BEP-20: manual wallet address) ----------
const adminButtons = reqId => ({ inline_keyboard: [[{ text: '✅ Approve', callback_data: `approve_${reqId}` }, { text: '❌ Reject', callback_data: `reject_${reqId}` }]] });

// Admin ko naya withdraw request: user ke total referrals + total withdrawn ke saath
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
    // SECURITY_BLOCKED account (bot/script): admin review hone tak withdraw band (balance safe rehta hai)
    if (u.secStatus === 'SECURITY_BLOCKED') {
        return res.status(403).json({ ok: false, code: 'SECURITY_BLOCKED', error: 'Your account is blocked for security reasons (bot / script activity detected). Withdrawals are paused until admin review. Please contact support.' });
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return res.json({ ok: false, error: 'Invalid BEP-20 wallet address!' });
    if (!Number.isFinite(amt) || amt < MIN_WITHDRAW) return res.json({ ok: false, error: `Minimum withdrawal is ${fmtD(MIN_WITHDRAW)} ${COIN}!` });

    // Kam az kam MIN_REFS VERIFIED referrals zaroori (0 referral par withdraw nahi)
    const refCount = await User.countDocuments({ referredBy: u.id, isVerified: true });
    if (refCount < MIN_REFS) {
        return res.json({ ok: false, error: `You need at least ${MIN_REFS} verified referrals to withdraw. You have ${refCount}.` });
    }

    // LIVE CHECK: referrals abhi bhi channels me hon (join -> verify -> leave farming rokne ke liye).
    // Naye se purane referrals check hote hain jab tak MIN_REFS pure na ho jayein (max 40 check). Telegram error par block nahi.
    {
        const kids = await User.find({ referredBy: u.id, isVerified: true }, { id: 1 }).sort({ createdAt: -1 }).limit(40).lean();
        let live = 0;
        for (const k of kids) {
            const c = await checkVerifyChannels(k.id);
            if (c.error || c.ok) live++;
            else { await User.updateOne({ id: k.id }, { isVerified: false }); guardAt.delete(k.id); }
            if (live >= MIN_REFS) break;
        }
        if (live < MIN_REFS) return res.json({ ok: false, error: `You need at least ${MIN_REFS} referrals who are still in our channels. You have ${live}.` });
    }

    // Kam az kam MIN_ADS Watch-Ads (claimed) zaroori
    const adsDone = Number(u.adsWatched) || 0;
    if (adsDone < MIN_ADS) {
        return res.json({ ok: false, error: `Watch at least ${MIN_ADS} ads before withdraw. You watched ${adsDone}.` });
    }

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    // Naya withdraw = naye referral zaroori (pichle withdraw ke baad)
    const prevWd = (Array.isArray(u.withdrawals) ? u.withdrawals : []).some(w => w && String(w.status).toUpperCase() !== 'DECLINED');
    if (prevWd) {
        const base = Number.isFinite(u.wdRefBase) ? u.wdRefBase : refCount;
        if (refCount < base + WD_NEW_REF_REQUIRED) {
            return res.json({ ok: false, error: `Naya withdraw karne ke liye pichle withdraw ke baad ${WD_NEW_REF_REQUIRED} naya verified referral zaroori hai. Abhi naya referral: ${Math.max(0, refCount - base)}.` });
        }
    }
    // WALLET LOCK HATA DIYA: user har withdraw par koi bhi BEP-20 wallet use kar sakta hai.
    // Last used wallet sirf admin ki info ke liye save hota hai (koi restriction nahi).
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

    await User.updateOne({ id: u.id }, { $set: { wdRefBase: refCount } }).catch(() => {});
    const view = await userView(upd);

    // Request hamesha admin ke paas jati hai. Payment tab hoti hai jab admin Approve dabaye.
    res.json({ ok: true, data: view });
    notifyAdminRequest(reqId, u, amt, address).catch(e => console.log('notifyAdminRequest error:', e.message));
}));

// ---------- WITHDRAW RESOLVE ----------

async function markPaid(pr, txHash) {
    const set = { 'withdrawals.$[w].status': 'PAID' };
    if (txHash) set['withdrawals.$[w].tx'] = txHash;
    const paidUser = await User.findOneAndUpdate(
        { id: pr.userId },
        { $set: set, $inc: { totalWithdrawn: pr.amount } },
        { arrayFilters: [{ 'w.id': pr.reqId }], new: true }
    );
    sendMsg(pr.userId, `✅ Your withdrawal of <b>${fmtD(pr.amount)} ${COIN}</b> has been paid!` +
        (txHash ? `\n🔗 <a href="https://bscscan.com/tx/${esc(txHash)}">View transaction</a>` : ''));

    // Auto payment proof: channel me username + ID + amount + address post hota hai
    const uname = paidUser && paidUser.username ? paidUser.username : 'User';
    sendMsg(PAYMENT_CHANNEL,
        `✅ <b>New Payment Sent!</b>\n\n` +
        `👤 User: <b>${esc(uname)}</b>\n` +
        `🆔 ID: <code>${esc(pr.userId)}</code>\n` +
        `💰 Amount: <b>${fmtD(pr.amount)} ${COIN}</b> (BEP-20)\n` +
        `🏦 Address: <code>${esc(pr.address)}</code>\n` +
        (txHash ? `🧾 BSC Hash: <code>${esc(txHash)}</code>\n🔗 <a href="https://bscscan.com/tx/${esc(txHash)}">View on BscScan</a>\n` : '') +
        `\n🚀 Earn free ${COIN} with @${BOT_USERNAME}`,
        { inline_keyboard: [
            [{ text: '🐶 Join $Baby Doge', url: `https://t.me/${BOT_USERNAME}` }],
            [{ text: '🎁 Earn More', url: 'https://t.me/GoldCoinsAirdropTg_Bot' }]
        ] }
    ).then(r => { if (!r.ok) console.log('Payment channel post failed:', r.description || ''); });
}

// ---------- CHANNEL SWEEP: verified users jo channel chhod chuke hain unhe unverify karo ----------
// Farming pattern: fake account join -> verify -> referral bonus -> channel leave. DB me isVerified=true reh jata hai
// (kyunke user dobara app nahi kholta). Ye sweep sab verified users ko live check karta hai.
const sweepState = { running: false, total: 0, done: 0, left: 0, back: 0, leftBy: {}, errors: 0, startedAt: 0, finishedAt: 0 };
// pehle verify ho chuka user (join bonus ya referral credit mil chuka)
const wasVerified = u => !!(u.joinBonus || u.refCredited);
async function sweepChannels() {
    if (sweepState.running) return false;
    Object.assign(sweepState, { running: true, total: 0, done: 0, left: 0, back: 0, leftBy: {}, errors: 0, startedAt: Date.now(), finishedAt: 0 });
    try {
        // verified users + wo jo pehle verify the (dobara join kiya ho to wapas verified)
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
            await sleep(80);   // ~12 check/sec: Telegram limit ke andar
        }
    } catch (e) { console.log('sweep error:', e.message); }
    sweepState.running = false; sweepState.finishedAt = Date.now();
    console.log(`🧹 Channel sweep done: ${sweepState.left} left, ${sweepState.back} back, out of ${sweepState.total} (errors ${sweepState.errors})`);
    return true;
}
const sweepText = () => sweepState.startedAt
    ? (sweepState.running ? `⏳ Running: ${sweepState.done}/${sweepState.total}` : `✅ Last run ${new Date(sweepState.finishedAt).toLocaleString()}`) +
      ` | Channel chhodne wale: <b>${sweepState.left}</b> ${Object.keys(sweepState.leftBy).map(k => '(' + esc(k) + ': ' + sweepState.leftBy[k] + ')').join(' ')} | Wapas aaye: <b>${sweepState.back}</b> | Telegram errors: ${sweepState.errors}`
    : 'Abhi tak chalaya nahi.';
setTimeout(() => { sweepChannels(); setInterval(sweepChannels, 12 * 3600 * 1000); }, 10 * 60 * 1000);   // start ke 10 min baad, phir har 12 ghante

let approveAllRunning = false;

// ---------- WITHDRAW RISK (admin ke liye: fake referral / ad farming ke nishan) ----------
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
    const burst = ts.length >= 4 && (ts[ts.length - 1] - ts[0]) < 60 * 60 * 1000;      // sab referrals 1 ghante ke andar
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

async function resolveWithdraw(reqId, approve) {
    const pr = await PendingRequest.findOneAndDelete({ reqId: String(reqId) });
    if (!pr) return { ok: false, message: 'Request already handled / not found' };

    if (approve) {
        // Manual system: admin pehle khud payment bhejta hai, phir Approve dabata hai (status PAID ho jata hai)
        await markPaid({ reqId: String(reqId), userId: pr.userId, amount: pr.amount, address: pr.address }, null);
    } else {
        await User.updateOne(
            { id: pr.userId },
            { $set: { 'withdrawals.$[w].status': 'DECLINED' }, $inc: { balance: pr.amount } },
            { arrayFilters: [{ 'w.id': String(reqId) }] }
        );
        sendMsg(pr.userId, `❌ Your withdrawal of <b>${fmtD(pr.amount)} ${COIN}</b> was declined and the amount was refunded.`);
    }
    return { ok: true, pr };
}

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
                // /start 123456  |  /start ref123456  |  /start ref_123456  |  /start@Bot 123456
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
                // Referrer sirf link hota hai (bonus nahi). Bonus verification success par milta hai.
                if (referrer && user && !user.referredBy && !user.isVerified) {
                    await User.updateOne({ id: chatId, referredBy: null }, { $set: { referredBy: referrer } });
                    console.log(`Referral linked: ${chatId} <- ${referrer}`);
                }

                // Har channel ka button alag row me (poori width)
                const kb = [
                    [{ text: '📢 Official Updates Channel', url: CHANNEL_UPDATES.url }],
                    [{ text: '💸 Official Payouts Channel', url: CHANNEL_PAYOUTS.url }]
                ];
                // Image/GIF + welcome text + buttons
                await sendWelcome(chatId, { inline_keyboard: kb });
            } else if (text === '/admin' && chatId === ADMIN_ID) {
                await sendMsg(chatId, '👑 <b>BabyDoge TapFi Admin</b>',
                    PUBLIC_URL ? { inline_keyboard: [[{ text: '🔐 Admin Login Panel', url: `${PUBLIC_URL}/admin/login` }]] } : undefined);
            }

        } else if (update.callback_query) {
            const q = update.callback_query;
            const chatId = String(q.message.chat.id);
            const data = q.data || '';

            const m = data.match(/^(approve|reject)_(wd_[a-f0-9]+)$/);
            if (!m) return;

            if (chatId !== ADMIN_ID) return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Unauthorized!' });

            const approve = m[1] === 'approve';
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

// ---------- ADMIN 2FA (TOTP: Google Authenticator / Authy / Microsoft Authenticator) ----------
// Render env: ADMIN_TOTP_SECRET = base32 secret. Set na ho to 2FA band (admin panel ke 2FA Setup page se secret milega).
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
const setupSecret = b32encode(crypto.randomBytes(20));   // sirf setup page ke liye (2FA on nahi ho to)
let lastTotpStep = 0;                                     // ek code dobara use nahi ho sakta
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
    const passOk = safeEq(username, ADMIN_USERNAME) & safeEq(password, ADMIN_PASSWORD);   // dono hamesha check hote hain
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

    // ---- Rewards by source (har source ka total) ----
    const taskCount = (s.tg2 || 0) + (s.tg3 || 0) + (s.yt1 || 0) + (s.yt2 || 0);
    const rwTasks = taskCount * TASK_REWARD;
    const rwRefs = (s.refs || 0) * REF_BONUS;
    const rwJoin = (s.join || 0) * JOIN_BONUS;
    const rwAds = totalAds * AD_REWARD;
    const pendingAmt = pending.reduce((t, r) => t + (Number(r.amount) || 0), 0);
    // Tap + Daily + Admin adds: seedha track nahi hota, isliye hisaab se nikala:
    // (users ka balance + paid out + pending withdraw) - baaki sab rewards
    const rwTap = Math.max(0, (Number(s.bal) || 0) + (Number(s.paid) || 0) + pendingAmt - rwTasks - rwRefs - rwJoin - rwAds);
    const rwAll = rwTasks + rwRefs + rwJoin + rwAds + rwTap;
    const whi = await tg('getWebhookInfo', {});
    const wh = whi.ok ? whi.result : {};
    const q = String(req.query.search || '').trim().slice(0, 64);
    const found = q ? await User.findOne({ $or: [{ id: q }, { username: q.startsWith('@') ? q : '@' + q }] }) : null;

    // Har pending request ka RISK analysis (fake referral / farming pakadne ke liye)
    const pRisk = await Promise.all(pending.map(r => withdrawRisk(r.userId, r.address).catch(e => ({ level: 'LOW', flags: ['risk check error'], kids: 0 }))));
    const riskHigh = pRisk.filter(x => x.level === 'HIGH').length, riskMed = pRisk.filter(x => x.level === 'MED').length;

    // Har pending request ke user ke referrals + total withdrawn
    const pStats = await Promise.all(pending.map(r =>
        userStats(r.userId).catch(() => ({ refs: 0, ads: 0, totalWithdrawn: 0, paidCount: 0 }))
    ));

    const pNames = await User.find({ id: { $in: pending.map(r => r.userId) } }, { id: 1, username: 1 }).lean();
    const nameOf = new Map(pNames.map(x => [x.id, x.username]));
    const reqRows = pending.map((r, i) => `<tr><td><b>${esc(nameOf.get(r.userId) || 'User')}</b><br><code>${esc(r.userId)}</code></td><td><b>${fmtD(r.amount)} ${COIN}</b></td><td>${pStats[i].refs}</td><td>${pStats[i].ads}</td><td>${fmtD(pStats[i].totalWithdrawn)} (${pStats[i].paidCount})</td><td><code>${esc(r.address)}</code></td>
<td>${riskCell(pRisk[i])}</td>
<td><button class="b g" data-act="req" data-do="approve" data-id="${esc(r.reqId)}">Approve</button> <button class="b r" data-act="req" data-do="reject" data-id="${esc(r.reqId)}">Reject</button> <button class="b r" data-act="blk" data-uid="${esc(r.userId)}">Block</button></td></tr>`).join('');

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

    res.send(`<!DOCTYPE html><html><head><title>BabyDoge TapFi Admin</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#f3f4f6;margin:0;padding:16px}h1{color:#19f5a5;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.lo{background:#ef4444;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:16px}
.st{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:14px}.st small{color:#7e8ba3;font-size:11px;text-transform:uppercase}.st div{font-size:19px;font-weight:bold;color:#19f5a5;margin-top:6px}
.card{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:16px;margin-bottom:16px}.card h3{color:#19f5a5;margin:0 0 10px;font-size:15px}
input,textarea{background:#05080f;border:1px solid #2a3a55;color:#fff;padding:10px;border-radius:8px;width:100%;font-size:14px}.row{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}.row input{flex:1;min-width:120px}
.b{background:#19f5a5;color:#031410;border:none;font-weight:bold;padding:9px 14px;border-radius:8px;cursor:pointer}.b.g{background:#22c55e;color:#fff}.b.r{background:#ef4444;color:#fff}
table{width:100%;border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;word-break:break-all}th{color:#7e8ba3}.box{background:#05080f;padding:12px;border-radius:8px;border:1px solid #1d2a40;margin-top:10px;font-size:13px;line-height:1.8}</style></head><body>
<div class="top"><h1>👑 BabyDoge TapFi Admin</h1><span><a class="lo" style="background:#60a5fa;color:#031410;margin-right:6px" href="/admin/ads-list">🎬 Ads List</a><a class="lo" style="background:#f59e0b;color:#031410;margin-right:6px" href="/admin/security">🛡 Security${secBlocked || secReviewN ? ' (' + secBlocked + '/' + secReviewN + ')' : ''}</a><a class="lo" style="background:#19f5a5;color:#031410;margin-right:6px" href="/admin/contest">🏆 Weekly Contest</a><a class="lo" href="/admin/logout">Logout</a></span></div>
<p style="font-size:12px;margin-bottom:6px">${TOTP_ON ? '🔒 2FA: <b>ON</b>' : '⚠️ 2FA: <b style="color:#f59e0b">OFF</b> - <a href="/admin/2fa-setup" style="color:#19f5a5">Enable now</a>'}</p>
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
<tr><td>👆 Tap + Daily + Admin (est.)</td><td>-</td><td><b>${fmtD(rwTap)} ${COIN}</b></td></tr>
<tr><td><b>TOTAL</b></td><td></td><td><b>${fmtD(rwAll)} ${COIN}</b></td></tr>
</table>
<p style="font-size:11px;color:#7e8ba3;margin-top:8px">Tap line ka alag counter nahi hai, isliye wo hisaab se nikala gaya (balance + paid + pending - baaki rewards). Isme daily bonus aur admin ke add/cut bhi shamil hain. Purane users ko purane reward rates par mila tha, isliye ye numbers sirf andaza hain.</p></div>
<div class="card"><h3>🧹 Channel Sweep</h3><p style="font-size:12px;color:#7e8ba3;margin-bottom:8px">Jo verified users ne channel chhod diya (join -> verify -> leave) unhe unverify karta hai. Phir unke referrals withdraw me count nahi hote. Auto har 12 ghante chalta hai.</p><p style="font-size:12px;margin-bottom:10px">${sweepText()}</p><button class="b g" style="width:100%" data-act="sweep">Re-check all verified users now</button></div>
<div class="card"><h3>⏳ Pending Withdrawal Requests</h3>${pending.length ? `<p style="font-size:12px;margin-bottom:8px">🔴 High risk: <b>${riskHigh}</b> &nbsp; 🟡 Medium: <b>${riskMed}</b> &nbsp; 🟢 Low: <b>${pending.length - riskHigh - riskMed}</b></p><button class="b g" style="width:100%;margin-bottom:8px" data-act="apprall">✅ Approve ALL pending (${pending.length})</button><button class="b g" style="width:100%;margin-bottom:8px;background:#0e9f6e" data-act="apprsafe">✅ Approve all EXCEPT 🔴 High-risk</button>${riskHigh ? `<button class="b r" style="width:100%;margin-bottom:10px" data-act="rejhigh">Reject all 🔴 High-risk requests (balance refund)</button>` : ''}<table><tr><th>User ID</th><th>Amount</th><th>Verified Refs</th><th>Ads</th><th>Total Withdrawn (paid #)</th><th>Wallet (BEP-20)</th><th>Risk</th><th>Action</th></tr>${reqRows}</table>` : '<p style="color:#7e8ba3;font-size:12px">No pending requests.</p>'}</div>
<div class="card"><h3>🔍 Search & Manage User</h3><form method="GET" class="row"><input name="search" placeholder="Telegram ID or @username" value="${esc(q)}"><button class="b">Search</button></form>${userBox}</div>
<div class="card"><h3>🛠 Referral Repair</h3><p style="font-size:12px;color:#7e8ba3;margin-bottom:10px">Missed referrals (user verified but referrer got no bonus) ko ek click me theek karo.</p><button class="b g" style="width:100%" data-act="rep">Repair All Referrals</button></div>
<div class="card"><h3>📢 Broadcast</h3><input id="bcimg" placeholder="🖼 Image link (optional) - direct link jaise https://i.ibb.co/xxxx/pic.jpg" style="width:100%;margin-bottom:10px"><textarea id="bc" rows="3" placeholder="Message / description to all users..."></textarea><button class="b" style="margin-top:10px;width:100%" data-act="bc">Send Broadcast</button></div>
<script>
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});const d=await r.json();alert(d.message||'Done');return d}
document.addEventListener('click',async e=>{const b=e.target.closest('[data-act]');if(!b)return;const a=b.dataset.act;let d;
if(a==='req')d=await post('/admin/action',{reqId:b.dataset.id,action:b.dataset.do});
else if(a==='bal'){const amount=document.getElementById('amt').value;if(!amount)return alert('Enter amount');d=await post('/admin/balance',{userId:b.dataset.uid,amount,action:b.dataset.do})}
else if(a==='ban')d=await post('/admin/ban',{userId:b.dataset.uid,action:b.dataset.do});
else if(a==='sec'){d=await post('/admin/security/action',{userId:b.dataset.uid,action:b.dataset.do})}
else if(a==='blk'){if(!confirm('Is user ko bot se bilkul block karna hai? (app + bot start band)'))return;d=await post('/admin/ads-list/block',{userId:b.dataset.uid,action:'block'})}
else if(a==='dev'){if(!confirm('Reset device lock for this user?'))return;d=await post('/admin/resetdevice',{userId:b.dataset.uid})}
else if(a==='wal'){if(!confirm('Unlink wallet for this user?'))return;d=await post('/admin/resetwallet',{userId:b.dataset.uid})}
else if(a==='rep'){if(!confirm('Repair all missed referrals?'))return;d=await post('/admin/repairrefs',{})}
else if(a==='sweep'){if(!confirm('Sab verified users ko channel ke liye live check karna hai? (kuch minute lagte hain)'))return;d=await post('/admin/sweep',{})}
else if(a==='apprall'){if(!confirm('PENDING SAB requests Approve (PAID) ho jayengi. Pehle payment bhej chuke ho? Continue?'))return;d=await post('/admin/approveall',{skipHigh:false})}
else if(a==='apprsafe'){if(!confirm('High-risk ko chhor kar baqi sab Approve (PAID). Pehle payment bhej chuke ho? Continue?'))return;d=await post('/admin/approveall',{skipHigh:true})}
else if(a==='rejhigh'){if(!confirm('Reject ALL high-risk requests? (balance wapas user ko mil jayega)'))return;d=await post('/admin/rejecthigh',{})}
else if(a==='cref'){d=await post('/admin/creditref',{userId:b.dataset.uid})}
else if(a==='allowdev'){if(!confirm('Allow this user (skip fingerprint/IP matching)?'))return;d=await post('/admin/allowdevice',{userId:b.dataset.uid})}
else if(a==='msg'){const message=document.getElementById('smsg').value;if(!message)return;d=await post('/admin/msg',{userId:b.dataset.uid,message})}
else if(a==='bc'){const message=document.getElementById('bc').value;const image=document.getElementById('bcimg').value.trim();if(!message&&!image)return;if(!confirm(image?'Send image + text to all users?':'Send to all users?'))return;d=await post('/admin/broadcast',{message,image})}
if(a!=='msg'&&a!=='bc')location.reload()});
</script></body></html>`);
}));

app.post('/admin/action', checkAdmin, wrap(async (req, res) => {
    const { reqId, action } = req.body;
    if (!['approve', 'reject'].includes(action)) return res.json({ ok: false, message: 'Invalid action' });
    const r = await resolveWithdraw(reqId, action === 'approve');
    if (!r.ok) return res.json({ ok: false, message: r.message });
    res.json({ ok: true, message: `Request ${action}d!` });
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

// Galat 'Multiple account' block hata do: is user par fingerprint/IP matching nahi lagegi (same deviceId wali check phir bhi chalti hai)
app.post('/admin/allowdevice', checkAdmin, wrap(async (req, res) => {
    const u = await User.findOneAndUpdate({ id: String(req.body.userId) }, { $set: { deviceOk: true } }, { new: true });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    res.json({ ok: true, message: 'Device allowed. User can open the app again.' });
}));

// Manual: verified user ka pending referral bonus referrer ko abhi de do
app.post('/admin/creditref', checkAdmin, wrap(async (req, res) => {
    const u = await User.findOne({ id: String(req.body.userId) });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    if (!u.referredBy) return res.json({ ok: false, message: 'This user has no referrer (Referred by = Direct). The /start link did not reach the bot.' });
    if (!u.isVerified) return res.json({ ok: false, message: 'User is not verified yet.' });
    const done = await creditReferral(u.id);
    res.json({ ok: done, message: done ? 'Referral credited and referrer notified.' : 'Nothing to credit: already in referrer list, or referrer not found in DB.' });
}));

// Sab verified referred users ke missed referrals ek saath theek karo (jo pehle se credited hain unhe dobara nahi milega)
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

app.post('/admin/sweep', checkAdmin, wrap(async (req, res) => {
    if (sweepState.running) return res.json({ ok: false, message: `Sweep already running: ${sweepState.done}/${sweepState.total}` });
    sweepChannels();
    res.json({ ok: true, message: 'Sweep shuru ho gaya. Kuch minute baad dashboard refresh karke result dekho.' });
}));

app.post('/admin/approveall', checkAdmin, wrap(async (req, res) => {
    if (approveAllRunning) return res.json({ ok: false, message: 'Approve-all pehle se chal raha hai.' });
    const skipHigh = !!req.body.skipHigh;
    const pend = await PendingRequest.find({}).sort({ _id: 1 }).lean();
    if (!pend.length) return res.json({ ok: true, message: 'No pending requests.' });
    approveAllRunning = true;
    res.json({ ok: true, message: `${pend.length} request(s) approve ho rahi hain (background me, channel posts ke liye har 3.5s ka gap). ~${Math.ceil(pend.length * 3.5 / 60)} minute lagenge.` });
    let ok = 0, skipped = 0;
    try {
        for (const r of pend) {
            if (skipHigh) {
                const k = await withdrawRisk(r.userId, r.address).catch(() => null);
                if (k && k.level === 'HIGH') { skipped++; continue; }
            }
            const x = await resolveWithdraw(r.reqId, true).catch(e => ({ ok: false, message: e.message }));
            if (x.ok) ok++;
            await sleep(3500);
        }
    } catch (e) { console.log('approveall error:', e.message); }
    approveAllRunning = false;
    console.log(`✅ Approve-all done: ${ok} approved, ${skipped} skipped (high risk)`);
}));

app.post('/admin/rejecthigh', checkAdmin, wrap(async (req, res) => {
    const pend = await PendingRequest.find({}).lean();
    let n = 0;
    for (const r of pend) {
        const k = await withdrawRisk(r.userId, r.address).catch(() => null);
        if (k && k.level === 'HIGH') { const x = await resolveWithdraw(r.reqId, false); if (x.ok) n++; }
    }
    res.json({ ok: true, message: `Rejected ${n} high-risk request(s). Balance refunded.` });
}));

app.post('/admin/broadcast', checkAdmin, wrap(async (req, res) => {
    const message = String(req.body.message || '').slice(0, 3500);
    const image = String(req.body.image || '').trim();
    if (!message.trim() && !image) return res.json({ ok: false, message: 'Empty message' });

    // Image link check: sirf http(s) direct image link (ibb.co ka page link direct image nahi hota)
    if (image) {
        let u;
        try { u = new URL(image); } catch (e) { return res.json({ ok: false, message: 'Image link galat hai.' }); }
        if (!/^https?:$/.test(u.protocol)) return res.json({ ok: false, message: 'Image link http/https hona chahiye.' });
    }

    // ibb.co page link ho to usse direct image link (og:image) khud nikal lo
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

    // Ek user ko bhejne ka tareeqa: image ho to photo + caption (1024 limit), lamba text alag message me
    const sendOne = async (id) => {
        if (!image) return sendMsg(id, message, undefined, false);
        const capOk = message.length <= 1000;
        const r = await tg('sendPhoto', { chat_id: id, photo: imageUrl, ...(capOk && message ? { caption: message } : {}) });
        if (r.ok && !capOk && message) await sendMsg(id, message, undefined, false);
        return r;
    };

    const ids = (await User.find({ isBanned: false }, { id: 1 })).map(u => u.id);
    if (!ids.length) return res.json({ ok: false, message: 'No users.' });

    // Image broadcast: pehle ek user par test; image Telegram ko pasand na aaye to sab ko bhejne se pehle ruk jao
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

// ---------- ADMIN: SECURITY (anti-fraud) ----------
// Review / unblock / permanent ban. Auto-block sirf bot/script ke pakke saboot par hota hai; yahan se admin galti theek kar sakta hai.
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
    const dt = ms => ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '-';
    const cnt = t => (byType.find(x => x._id === t) || {}).n || 0;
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
.b{background:#19f5a5;color:#031410;border:none;font-weight:bold;padding:7px 10px;border-radius:8px;cursor:pointer;margin:2px 0}.b.g{background:#22c55e;color:#fff}.b.r{background:#ef4444;color:#fff}
table{width:100%;border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;word-break:break-all}th{color:#7e8ba3}code{color:#19f5a5}</style></head><body>
<div class="top"><h1>🛡 Security (bots / scripts only)</h1><a class="lo" href="/admin/dashboard">← Dashboard</a></div>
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
// Points: har verified ad = +1 point (Ads page ya Contest ad, dono). Qualify: kam az kam CT_QUALIFY_DAYS din me har din CT_MIN_ADS_PER_DAY ads.
// Admin "Reset Leaderboard & Pay Winners" dabaye to: top 10 qualified users ko fixed BabyDoge reward AUTOMATIC milta hai,
// contest archive hota hai aur naya leaderboard (naya contest ID) shuru ho jata hai.
// Din ka hisaab UTC (baqi app jaisa).
// =====================================================
const CT_MIN_ADS_PER_DAY = 100;
const CT_QUALIFY_DAYS = 7;
const CT_AD_MIN_WATCH_MS = 15 * 1000;
const CT_AD_TOKEN_TTL_MS = 10 * 60 * 1000;
const CT_PRIZES_BD = [1e9, 5e8, 2e8, 1e8, 7e7, 5e7, 3e7, 2e7, 1.5e7, 1.5e7];   // BabyDoge (fixed)
const CT_PRIZES = CT_PRIZES_BD.map(x => x * U);                                // micro-units
const CT_POOL_BD = CT_PRIZES_BD.reduce((a, b) => a + b, 0);                    // 2,000,000,000

// Singleton: abhi ka contest (status: LIVE | PAYING | DISTRIBUTION_FAILED)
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
    qualDays: { type: Number, default: 0 },                      // kitne din 100+ ads (display ke liye)
    days: { type: mongoose.Schema.Types.Mixed, default: {} },    // { '2026-12-03': 120, ... } (asal hisaab yahi hai)
    lastPointAt: { type: Number, default: 0 }
});
ContestEntrySchema.index({ contestId: 1, userId: 1 }, { unique: true });
ContestEntrySchema.index({ contestId: 1, points: -1, lastPointAt: 1 });
ContestEntrySchema.index({ contestId: 1, qualDays: -1, points: -1 });
const ContestEntry = mongoose.model('ContestEntry', ContestEntrySchema);

// Har ad session DB me (token ek hi baar chalta hai). 30 din baad apne aap delete.
const ContestAdSessionSchema = new mongoose.Schema({
    token: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    contestId: { type: String, required: true },
    status: { type: String, default: 'OPEN' },                   // OPEN | CLAIMED | EXPIRED
    startedAt: { type: Number, default: Date.now },
    claimedAt: { type: Number, default: 0 },
    ip: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, expires: 30 * 24 * 3600 }
});
const ContestAdSession = mongoose.model('ContestAdSession', ContestAdSessionSchema);

// Winners + payment status. (contestId, rank) aur (contestId, userId) unique => duplicate payment nahi.
const ContestWinnerSchema = new mongoose.Schema({
    contestId: { type: String, required: true },
    rank: { type: Number, required: true },
    userId: { type: String, required: true },
    username: { type: String, default: 'User' },
    points: { type: Number, default: 0 },
    reward: { type: Number, required: true },                    // micro-units
    status: { type: String, default: 'PENDING' },                // PENDING | PAID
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
    totalPaid: { type: Number, default: 0 },                     // micro-units
    closedBy: { type: String, default: '' },
    leaderboard: { type: Array, default: [] },                   // top 10 (points ke hisaab se)
    winners: { type: Array, default: [] }                        // paid winners (rank, user, reward, txId)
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

// Contest na ho to pehla contest (LIVE) bana do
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

// +1 point (server-side). Din ka count 100 par pahunchte hi qualDays +1.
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

// Top 10 (points) + top 10 qualified (reward rank). 8 second cache.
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

// ---------- USER API ----------
app.post('/api/contest/me', auth, wrap(async (req, res) => {
    res.json({ ok: true, data: await ctView(req.user) });
}));

// NOTE: Contest page ka "WATCH ADS" button ab frontend me Ads tab par redirect karta hai.
// Ye purane contest ad endpoints safe hain aur kaam karte rehte hain (backward compatible).
app.post('/api/contest/ad/start', auth, wrap(async (req, res) => {
    return res.json({ ok: false, error: 'Please use the Ads tab to earn contest points.' });
    const u = req.user;
    if (!rl('ctstart:' + u.id, 10, 60000)) return res.json({ ok: false, error: 'Too many attempts. Please wait a minute.' });
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    const sg = secGate(u, 'ads');
    if (sg) return res.status(403).json({ ok: false, ...sg });
    const ua = await secUaCheck(u, req);
    if (ua === 'BLOCKED' || ua === 'RESTRICTED') return res.status(403).json({ ok: false, ...secReply(ua) });
    const st = await ctEnsure();
    if (st.status !== 'LIVE') return res.json({ ok: false, error: 'Contest is not live right now.' });
    const guard = await guardCached(u);
    if (guard) return res.json({ ok: false, error: guard });

    // ek waqt me ek hi open session
    await ContestAdSession.updateMany({ userId: u.id, status: 'OPEN' }, { $set: { status: 'EXPIRED' } });
    const token = crypto.randomBytes(16).toString('hex');
    await ContestAdSession.create({ token, userId: u.id, contestId: st.contestId, startedAt: Date.now(), ip: normIp(req.ip) });
    res.json({ ok: true, token, minWatch: CT_AD_MIN_WATCH_MS });
}));

app.post('/api/contest/ad/claim', auth, wrap(async (req, res) => {
    return res.json({ ok: false, error: 'Please use the Ads tab to earn contest points.' });
    const u = req.user;
    const sg = secGate(u, 'ads');
    if (sg) return res.status(403).json({ ok: false, ...sg });
    const tok = String(req.body.token || '');
    if (!tok || tok.length > 64) return res.json({ ok: false, error: 'Invalid ad session.' });
    const st = await ctEnsure();
    if (st.status !== 'LIVE') return res.json({ ok: false, error: 'Contest is not live right now.' });

    const now = Date.now();
    // Token sirf ek baar consume hota hai, aur Open ke baad kam az kam 15s guzarne par
    const s = await ContestAdSession.findOneAndUpdate(
        { token: tok, userId: u.id, contestId: st.contestId, status: 'OPEN', startedAt: { $lte: now - CT_AD_MIN_WATCH_MS, $gte: now - CT_AD_TOKEN_TTL_MS } },
        { $set: { status: 'CLAIMED', claimedAt: now } },
        { new: true }
    );
    if (!s) {
        const f = await ContestAdSession.findOne({ token: tok, userId: u.id }).lean();
        let msg = 'Ad session expired. Please tap Watch Ads again.';
        if (f && f.status === 'OPEN' && now - f.startedAt < CT_AD_MIN_WATCH_MS) {
            msg = `Please watch the full ad. ${Math.ceil((CT_AD_MIN_WATCH_MS - (now - f.startedAt)) / 1000)}s remaining.`;
            secRecord(u.id, 'EARLY_CLAIM', AF.W.EARLY_CLAIM, { sessionId: tok.slice(0, 8), ip: normIp(req.ip), reason: 'contest ad claimed early' });
        }
        return res.json({ ok: false, error: msg });
    }
    await ctRecordPoint(st, u);
    res.json({ ok: true, data: await ctView(u) });
}));

// ---------- ADMIN: PAY WINNERS + RESET ----------
// Qualified = kam az kam CT_QUALIFY_DAYS din me 100+ ads. Top 10 (points) ko fixed reward. Banned users skip.
async function ctPickWinners(cid) {
    const rows = await ContestEntry.find({ contestId: cid, points: { $gte: CT_MIN_ADS_PER_DAY * CT_QUALIFY_DAYS } })
        .sort({ points: -1, lastPointAt: 1 }).limit(2000).lean();
    const q = rows.filter(r => ctQualCount(r.days) >= CT_QUALIFY_DAYS).slice(0, 60);
    if (!q.length) return [];
    // Banned ya SECURITY_BLOCKED users contest reward nahi pate
    const banned = new Set((await User.find({ id: { $in: q.map(r => r.userId) }, $or: [{ isBanned: true }, { secStatus: 'SECURITY_BLOCKED' }] }, { id: 1 }).lean()).map(x => x.id));
    const out = [];
    for (const r of q) {
        if (out.length >= CT_PRIZES.length) break;
        if (banned.has(r.userId)) continue;
        out.push({ rank: out.length + 1, userId: r.userId, username: r.username, points: r.points, qual: ctQualCount(r.days), reward: CT_PRIZES[out.length] });
    }
    return out;
}

// Ek winner ko pay: user doc par ATOMIC (contestPaid me key nahi hai tabhi balance +). Dobara chalane par double payment nahi.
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
    // lock: sirf ek payout ek waqt (LIVE ya pichli failed attempt se)
    const st = await ContestState.findOneAndUpdate(
        { key: 'main', status: { $in: ['LIVE', 'DISTRIBUTION_FAILED'] } },
        { $set: { status: 'PAYING', payBy: adminName, payAt: Date.now() } },
        { new: true }
    );
    if (!st) return { ok: false, message: 'Payout already running (or no contest). Please wait.' };
    const cid = st.contestId;
    await ctLog('PAY_AND_RESET_START', cid, 'by ' + adminName);

    try {
        await sleep(2500);   // in-flight claims settle hone do, phir leaderboard freeze

        // Winners sirf ek baar bante hain (retry par wahi list use hoti hai)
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

// ---------- ADMIN PAGE (alag section) ----------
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

// ---------- ADMIN: ADS LIST (kis user ne kitne ads dekhe: username + ID) ----------
app.get('/admin/ads-list', checkAdmin, wrap(async (req, res) => {
    const now = Date.now();
    const dayStart = Date.parse(utcDay());
    const [users, todayRows, openRows, totalRow] = await Promise.all([
        User.find({ adsWatched: { $gt: 0 } }, { id: 1, username: 1, adsWatched: 1, isBanned: 1, secStatus: 1 })
            .sort({ adsWatched: -1 }).limit(300).lean(),
        AdSession.aggregate([{ $match: { status: 'CLAIMED', claimedAt: { $gte: dayStart } } }, { $group: { _id: '$userId', n: { $sum: 1 } } }]),
        AdSession.aggregate([{ $match: { status: 'OPEN', startedAt: { $gt: now - AD_TOKEN_TTL_MS } } }, { $group: { _id: '$userId', n: { $sum: 1 } } }]),
        User.aggregate([{ $group: { _id: null, t: { $sum: '$adsWatched' }, n: { $sum: 1 } } }])
    ]);
    // Block / Unblock button (block = isBanned: app + bot /start dono band)
    const btn = (id, banned) => banned
        ? '<input type="checkbox" class="sel" value="' + esc(id) + '"> <button class="b g" data-uid="' + esc(id) + '" data-do="unblock">Unblock</button>'
        : '<input type="checkbox" class="sel" value="' + esc(id) + '"> <button class="b r" data-uid="' + esc(id) + '" data-do="block">Block</button>';
    const todayMap = new Map(todayRows.map(r => [r._id, r.n]));
    const openSet = new Set(openRows.map(r => r._id));
    const total = totalRow[0] ? totalRow[0].t : 0;
    const users2 = totalRow[0] ? totalRow[0].n : 0;
    // Pichle 10 minute me jo users ad claim kar rahe hain
    const tenAgo = now - 10 * 60 * 1000;
    const activeRows = await AdSession.aggregate([
        { $match: { status: 'CLAIMED', claimedAt: { $gt: tenAgo } } },
        { $group: { _id: '$userId', n: { $sum: 1 }, last: { $max: '$claimedAt' } } },
        { $sort: { n: -1 } }, { $limit: 200 }
    ]);
    const actUsers = activeRows.length ? await User.find({ id: { $in: activeRows.map(r => r._id) } }, { id: 1, username: 1, isBanned: 1 }).lean() : [];
    const nameOf = new Map(actUsers.map(x => [x.id, x.username]));
    const bannedOf = new Map(actUsers.map(x => [x.id, !!x.isBanned]));
    const actHtml = activeRows.length
        ? '<table><tr><th>#</th><th>Username</th><th>Telegram ID</th><th>Last 10 min ads</th><th>Last claim</th><th>Action</th></tr>' +
          activeRows.map((r, i) => '<tr><td>' + (i + 1) + '</td><td><b>' + esc(nameOf.get(r._id) || 'User') + '</b></td><td><code>' + esc(r._id) + '</code></td><td><b>' + r.n + '</b></td><td>' + new Date(r.last).toISOString().slice(11, 19) + ' UTC</td><td>' + btn(r._id, bannedOf.get(r._id)) + '</td></tr>').join('') +
          '</table>'
        : '<p style="color:#7e8ba3;font-size:12px">Pichle 10 minute me koi active user nahi.</p>';
    const rows = users.map((u, i) => {
        const st = u.isBanned ? '🚫 Banned' : (u.secStatus === 'SECURITY_BLOCKED' ? '🛡 Blocked' : (u.secStatus === 'RESTRICTED' ? '⚠️ Restricted' : '✅ OK'));
        return '<tr><td>' + (i + 1) + '</td><td><b>' + esc(u.username || 'User') + '</b></td><td><code>' + esc(u.id) + '</code></td>' +
            '<td><b>' + (Number(u.adsWatched) || 0) + '</b></td><td>' + (todayMap.get(u.id) || 0) + '</td><td>' + (openSet.has(u.id) ? '▶️ Yes' : '-') + '</td>' +
            '<td>' + fmtD((Number(u.adsWatched) || 0) * AD_REWARD) + ' ' + COIN + '</td><td>' + st + '</td><td>' + btn(u.id, u.isBanned) + '</td></tr>';
    }).join('');
    res.send(`<!DOCTYPE html><html><head><title>Ads List</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#05080f;color:#f3f4f6;margin:0;padding:16px}h1{color:#60a5fa;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.lo{background:#1d2a40;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:16px}
.st{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:14px}.st small{color:#7e8ba3;font-size:11px;text-transform:uppercase}.st div{font-size:19px;font-weight:bold;color:#60a5fa;margin-top:6px}
.card{background:#0c121d;border:1px solid #1d2a40;border-radius:12px;padding:16px;margin-bottom:16px;overflow-x:auto}.card h3{color:#60a5fa;margin:0 0 10px;font-size:15px}
table{width:100%;border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #1d2a40;font-size:12px;word-break:break-all}th{color:#7e8ba3}code{color:#19f5a5}</style></head><body>
<div class="top"><h1>🎬 Ads List</h1><a class="lo" href="/admin/dashboard">← Dashboard</a></div>
<div class="grid">
<div class="st"><small>Total ads (sab users)</small><div>${Number(total).toLocaleString('en-US')}</div></div>
<div class="st"><small>Ads dekhne wale users</small><div>${users2}</div></div>
<div class="st"><small>Abhi ads dekh rahe</small><div>${openRows.length}</div></div>
<div class="st"><small>Aaj ke ads</small><div>${todayRows.reduce((t, r) => t + r.n, 0)}</div></div>
</div>
<div class="card"><h3>☑️ Multiple select (Block / Unblock)</h3><p style="font-size:12px;color:#7e8ba3;margin-bottom:10px">Neeche table me checkbox tick karo, ya sab select karo. Selected: <b id="selCnt">0</b></p><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="b" data-sel="all">Sab select</button><button class="b" data-sel="none">Clear</button><button class="b r" data-bulk="block">Selected ko Block</button><button class="b g" data-bulk="unblock">Selected ko Unblock</button></div></div>
<div class="card"><h3>🟢 Active users (pichle 10 minute)</h3>${actHtml}</div>
<div class="card"><h3>Top 300 users (total ads ke hisaab se)</h3>
<table><tr><th>#</th><th>Username</th><th>Telegram ID</th><th>Total Ads</th><th>Aaj</th><th>Abhi</th><th>Reward</th><th>Status</th><th>Action</th></tr>${rows || '<tr><td colspan="8">Abhi tak koi ad nahi dekha.</td></tr>'}</table></div>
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

// Block / Unblock (bot start se bhi band). Block = isBanned=true: app 403 + /start par 'Access Denied'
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

// Bulk Block / Unblock: ek saath kai users (max 500)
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

// ---------- MONETAG S2S POSTBACK (fraud tracking + verification) ----------
// Har postback DB me save hota hai (MonetagPostback). Dedupe: ymid|event_type|reward_event_type unique.
const MonetagPostback = mongoose.models.MonetagPostback || mongoose.model('MonetagPostback', new mongoose.Schema({
    dedupeKey: { type: String, required: true, unique: true },
    ymid: { type: String, default: '', index: true },
    eventType: { type: String, default: '' },
    rewardEventType: { type: String, default: '' },
    zoneId: { type: String, default: '' },
    subZoneId: { type: String, default: '' },
    requestVar: { type: String, default: '' },
    telegramId: { type: String, default: '' },
    estimatedPrice: { type: String, default: '' },
    verdict: { type: String, default: '' },              // ACCEPTED | IGNORED | REJECTED
    reason: { type: String, default: '' },
    ip: { type: String, default: '' },
    ua: { type: String, default: '' },
    at: { type: Number, default: Date.now }
}));

function mtSafeEq(a, b) {
    const x = crypto.createHash('sha256').update(String(a)).digest();
    const y = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(x, y);
}

// Monetag GET request. Secret galat ho to 403 (Monetag ke docs ke mutabiq). Baaki sab par 200 (retry storm na ho).
app.get('/api/monetag/postback', async (req, res) => {
    try {
        if (!MONETAG_POSTBACK_SECRET) return res.sendStatus(503);
        const q = req.query || {};
        const given = String(q.secret || '');
        if (!given || !mtSafeEq(given, MONETAG_POSTBACK_SECRET)) {
            console.log('Monetag postback rejected: bad secret from', normIp(req.ip));
            return res.sendStatus(403);
        }
        const ymid = String(q.ymid || '').slice(0, 64);
        const eventType = String(q.event_type || '').slice(0, 20);
        const rewardType = String(q.reward_event_type || '').slice(0, 20);
        const zoneId = String(q.zone_id || '').slice(0, 20);
        const subZoneId = String(q.sub_zone_id || '').slice(0, 20);
        const requestVar = String(q.request_var || '').slice(0, 120);
        const telegramId = String(q.telegram_id || '').replace(/[^0-9]/g, '').slice(0, 20);
        const price = String(q.estimated_price || '').slice(0, 20);
        const dedupeKey = [ymid, eventType, rewardType].join('|');

        let verdict = 'IGNORED', reason = '', sessionOk = false;
        if (!ymid) reason = 'empty ymid (ad ka session id nahi aaya)';
        else if (requestVar === 'auto') reason = 'In-App Interstitial (kabhi reward nahi)';
        else if (eventType !== 'impression') reason = 'event_type=' + eventType + ' (sirf impression par reward)';
        else if (rewardType !== 'valued') reason = 'reward_event_type=' + rewardType + ' (sirf valued par reward)';
        else if (zoneId !== MONETAG_ZONE_ID) { verdict = 'REJECTED'; reason = 'zone_id mismatch: ' + zoneId; }
        else if (!telegramId) reason = 'telegram_id empty (Telegram user verify nahi ho saka)';
        else {
            const sess = await AdSession.findOne({ txId: ymid }, { userId: 1, status: 1 }).lean();
            if (!sess) reason = 'koi matching ad session nahi (ymid)';
            else if (String(sess.userId) !== telegramId) { verdict = 'REJECTED'; reason = 'telegram_id session owner se match nahi karta'; }
            else { verdict = 'ACCEPTED'; sessionOk = true; reason = 'valued impression confirmed'; }
        }
        if (sessionOk) verdict = 'ACCEPTED';

        try {
            await MonetagPostback.create({ dedupeKey, ymid, eventType, rewardEventType: rewardType, zoneId, subZoneId, requestVar, telegramId, estimatedPrice: price, verdict: verdict === 'IGNORED' && reason === '' ? 'IGNORED' : verdict, reason, ip: normIp(req.ip), ua: String(req.headers['user-agent'] || '').slice(0, 200), at: Date.now() });
        } catch (e) {
            if (e && e.code === 11000) return res.sendStatus(200);   // duplicate / retry: dobara process nahi
            throw e;
        }
        if (verdict === 'ACCEPTED') {
            await AdSession.updateOne({ txId: ymid, userId: telegramId }, { $set: { monetagOk: true, monetagAt: Date.now(), monetagPrice: Number(price) || 0 } });
        }
        if (verdict === 'REJECTED') console.log('Monetag postback REJECTED:', reason, 'ymid', ymid, 'tg', telegramId);
        res.sendStatus(200);
    } catch (e) {
        console.log('Monetag postback error:', e.message);
        res.sendStatus(500);
    }
});

// Unknown /api path: HTML ki jagah JSON 404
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

        // KEEP-ALIVE: Render free server 15 min idle par so jata hai (cold start = 30-50s loading).
        // Har 10 minute me apne aap ko ping karte hain taake server jaagta rahe.
        setInterval(() => {
            fetch(PUBLIC_URL + '/health', { signal: AbortSignal.timeout(10000) }).catch(() => {});
        }, 10 * 60 * 1000).unref();
    } else {
        console.log('⚠️ PUBLIC_URL (https) not set - webhook not configured.');
    }
});
// Render ka load balancer connection ~60s tak kholta hai; Node ka default 5s hai => beech me connection toot jata hai
// aur kuch users ko random "Network error / 502" aata hai. Isliye Node ko LB se zyada rakho.
httpServer.keepAliveTimeout = 65 * 1000;
httpServer.headersTimeout = 66 * 1000;
