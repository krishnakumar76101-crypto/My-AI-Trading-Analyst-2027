import express from "express";
import { GoogleGenAI } from "@google/genai";
import admin from "firebase-admin";
import { Resend } from "resend";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import brokersRouter from "./brokers.js";

const app = express();
const PORT = process.env.PORT || 10000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// =====================================
// EXPRESS CONFIGURATION
// =====================================

app.use(express.json({ limit: "100kb" }));
app.use("/api/brokers", brokersRouter);

// =====================================
// API CONFIGURATION
// =====================================

const apiKey = process.env.GEMINI_API_KEY;
const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const ai = apiKey
  ? new GoogleGenAI({ apiKey })
  : null;

const bharatStockKey = process.env.BHARATSTOCK_API_KEY;
const bharatStockBase = "https://bharatstockapi.com";

const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

const EMAIL_FROM =
  process.env.RESEND_FROM_EMAIL || "onboarding@resend.dev";

// =====================================
// FIREBASE CONFIGURATION
// =====================================

let firebaseAuth = null;
let firestore = null;
let firebaseStatus = "not_configured";

try {
  const serviceAccountText =
    process.env.FIREBASE_SERVICE_ACCOUNT;

  if (serviceAccountText) {
    const serviceAccount = JSON.parse(serviceAccountText);

    if (admin.apps.length === 0) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
      });
    }

    firebaseAuth = admin.auth();
    firestore = admin.firestore();

    firebaseStatus = "connected";
  }
} catch (error) {
  firebaseStatus = "error";
  console.error(
    "Firebase initialization error:",
    error.message
  );
}

// =====================================
// COMMON HELPERS
// =====================================

function cleanString(value, max = 100) {
  return String(value || "").trim().slice(0, max);
}

function emailHash(email) {
  return crypto
    .createHash("sha256")
    .update(email.toLowerCase())
    .digest("hex");
}

function generateReferralCode() {
  return crypto.randomBytes(5)
    .toString("hex")
    .toUpperCase();
}

function requireFirebase(res) {
  if (!firebaseAuth || !firestore) {
    res.status(503).json({
      success: false,
      error: "Firebase is not configured."
    });

    return false;
  }

  return true;
}

async function verifyUserToken(req) {
  const token = req.headers.authorization?.replace(
    /^Bearer\s+/i,
    ""
  );

  if (!token || token.length > 10000) {
    throw new Error("Valid login token is required.");
  }

  return firebaseAuth.verifyIdToken(token);
}

// =====================================
// OTP RATE LIMIT
// =====================================

const otpRequestTimes = new Map();

function canSendOTP(email) {
  const now = Date.now();
  const last = otpRequestTimes.get(email) || 0;

  if (now - last < 60000) {
    return false;
  }

  otpRequestTimes.set(email, now);
  return true;
}

// =====================================
// DATA VALIDATION
// =====================================

function getCloses(candles) {
  if (!Array.isArray(candles)) {
    throw new Error("Candles must be an array.");
  }

  if (candles.length > 2000) {
    throw new Error("Maximum 2000 candles allowed.");
  }

  const closes = candles.map(item =>
    typeof item === "number"
      ? item
      : Number(item?.close)
  );

  if (
    closes.length < 2 ||
    closes.some(value =>
      !Number.isFinite(value) || value <= 0
    )
  ) {
    throw new Error("Invalid closing prices.");
  }

  return closes;
}

// =====================================
// EMA
// =====================================

function emaSeries(values, period) {
  if (
    !Array.isArray(values) ||
    values.length < period
  ) {
    return [];
  }

  const multiplier = 2 / (period + 1);

  let ema = values
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  const result = Array(period - 1).fill(null);

  result.push(ema);

  for (let i = period; i < values.length; i++) {
    ema =
      values[i] * multiplier +
      ema * (1 - multiplier);

    result.push(ema);
  }

  return result;
}

function calculateEMA(values, period) {
  const series = emaSeries(values, period);

  if (!series.length) {
    return null;
  }

  return Number(
    series[series.length - 1].toFixed(2)
  );
}

// =====================================
// RSI
// =====================================

function calculateRSI(values, period = 14) {
  if (values.length <= period) {
    return null;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (
    let i = period + 1;
    i < values.length;
    i++
  ) {
    const change = values[i] - values[i - 1];

    avgGain =
      (avgGain * (period - 1) +
        Math.max(change, 0)) / period;

    avgLoss =
      (avgLoss * (period - 1) +
        Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) {
    return avgGain === 0 ? 50 : 100;
  }

  const rs = avgGain / avgLoss;

  return Number(
    (100 - 100 / (1 + rs)).toFixed(2)
  );
}

// =====================================
// MACD
// =====================================

function calculateMACD(values) {
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);

  if (!fast.length || !slow.length) {
    return null;
  }

  const macdLine = [];

  for (let i = 0; i < values.length; i++) {
    if (fast[i] === null || slow[i] === null) {
      macdLine.push(null);
    } else {
      macdLine.push(fast[i] - slow[i]);
    }
  }

  const validMacd = macdLine.filter(
    value => value !== null
  );

  const signalSeries = emaSeries(validMacd, 9);

  if (!signalSeries.length) {
    return null;
  }

  const macd = validMacd[validMacd.length - 1];
  const signal =
    signalSeries[signalSeries.length - 1];

  return {
    macd: Number(macd.toFixed(4)),
    signal: Number(signal.toFixed(4)),
    histogram: Number(
      (macd - signal).toFixed(4)
    )
  };
}

// =====================================
// TECHNICAL INDICATORS
// =====================================

function calculateIndicators(candles) {
  const closes = getCloses(candles);

  const rsi = calculateRSI(closes, 14);
  const ema9 = calculateEMA(closes, 9);
  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const ema200 = calculateEMA(closes, 200);

  const macdData = calculateMACD(closes);

  return {
    candlesReceived: closes.length,

    RSI14: rsi,
    EMA9: ema9,
    EMA20: ema20,
    EMA50: ema50,
    EMA200: ema200,

    MACD: macdData,

    rsi14: rsi,
    ema9,
    ema20,
    ema50,
    ema200,

    macd: macdData?.macd ?? null,
    macdSignal: macdData?.signal ?? null,
    macdHistogram: macdData?.histogram ?? null,
    macdDetails: macdData
  };
}

// =====================================
// SIGNAL ENGINE
// =====================================

function calculateSignal(indicators, price) {
  const {
    RSI14,
    EMA20,
    EMA50,
    MACD
  } = indicators;

  if (
    RSI14 === null ||
    EMA20 === null ||
    EMA50 === null ||
    MACD === null ||
    !Number.isFinite(price)
  ) {
    return {
      signal: "REVIEW",
      reason: "Insufficient candle history."
    };
  }

  if (RSI14 >= 70 || RSI14 <= 30) {
    return {
      signal: "REVIEW",
      reason: "RSI extreme zone. Confirmation required."
    };
  }

  let score = 0;

  if (price > EMA20) score++;
  else score--;

  if (EMA20 > EMA50) score++;
  else score--;

  if (MACD.histogram > 0) score++;
  else if (MACD.histogram < 0) score--;

  if (RSI14 > 50 && RSI14 < 70) score++;
  else if (RSI14 < 50 && RSI14 > 30) score--;

  if (score >= 3) {
    return {
      signal: "BUY",
      reason: "Multiple bullish technical conditions."
    };
  }

  if (score <= -3) {
    return {
      signal: "SELL",
      reason: "Multiple bearish technical conditions."
    };
  }

  return {
    signal: "HOLD",
    reason: "Mixed technical conditions."
  };
}

// =====================================
// ADVANCED ANALYSIS
// =====================================

function calculateAdvancedPlan(
  rows,
  indicators,
  price,
  signal
) {
  const recent = rows.slice(-20);

  const highs = recent
    .map(row => Number(row.high))
    .filter(value =>
      Number.isFinite(value) && value > 0
    );

  const lows = recent
    .map(row => Number(row.low))
    .filter(value =>
      Number.isFinite(value) && value > 0
    );

  const support = lows.length
    ? Math.min(...lows)
    : null;

  const resistance = highs.length
    ? Math.max(...highs)
    : null;

  const trueRanges = [];

  for (
    let i = Math.max(1, rows.length - 15);
    i < rows.length;
    i++
  ) {
    const row = rows[i];

    const previousClose =
      Number(rows[i - 1].close);

    const high = Number(row.high);
    const low = Number(row.low);

    if (
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(previousClose) ||
      high <= 0 ||
      low <= 0
    ) {
      continue;
    }

    trueRanges.push(
      Math.max(
        high - low,
        Math.abs(high - previousClose),
        Math.abs(low - previousClose)
      )
    );
  }

  const atr = trueRanges.length
    ? trueRanges.reduce((a, b) => a + b, 0) /
      trueRanges.length
    : null;

  let score = 0;

  if (indicators.EMA20 !== null) {
    score += price > indicators.EMA20 ? 1 : -1;
  }

  if (
    indicators.EMA50 !== null &&
    indicators.EMA20 !== null
  ) {
    score +=
      indicators.EMA20 > indicators.EMA50
        ? 1
        : -1;
  }

  if (indicators.macdHistogram !== null) {
    score +=
      indicators.macdHistogram > 0 ? 1 : -1;
  }

  if (indicators.RSI14 !== null) {
    if (
      indicators.RSI14 > 50 &&
      indicators.RSI14 < 70
    ) {
      score++;
    } else if (
      indicators.RSI14 < 50 &&
      indicators.RSI14 > 30
    ) {
      score--;
    }
  }

  const confidenceScore = Math.min(
    90,
    50 + Math.abs(score) * 10
  );

  let entryPrice = null;
  let stopLoss = null;
  let target1 = null;
  let target2 = null;
  let riskRewardRatio = null;

  if (
    atr !== null &&
    atr > 0 &&
    (signal === "BUY" || signal === "SELL")
  ) {
    entryPrice = Number(price.toFixed(2));

    if (signal === "BUY") {
      stopLoss = Number(
        (price - 1.5 * atr).toFixed(2)
      );

      target1 = Number(
        (price + 1.5 * atr).toFixed(2)
      );

      target2 = Number(
        (price + 3 * atr).toFixed(2)
      );
    } else {
      stopLoss = Number(
        (price + 1.5 * atr).toFixed(2)
      );

      target1 = Number(
        (price - 1.5 * atr).toFixed(2)
      );

      target2 = Number(
        (price - 3 * atr).toFixed(2)
      );
    }

    riskRewardRatio = "1:1 / 1:2";
  }

  return {
    confidenceScore,
    confidenceType:
      "Technical alignment score, not probability",

    support:
      support !== null
        ? Number(support.toFixed(2))
        : null,

    resistance:
      resistance !== null
        ? Number(resistance.toFixed(2))
        : null,

    entryPrice,
    stopLoss,
    target1,
    target2,
    riskRewardRatio,

    atr:
      atr !== null
        ? Number(atr.toFixed(2))
        : null,

    planStatus:
      entryPrice !== null
        ? `EDUCATIONAL ${signal} SETUP`
        : "NO TRADE SETUP",

    disclaimer:
      "Estimated levels using historical data. Not a guaranteed trading signal."
  };
}

// =====================================
// GEMINI AI REPORT
// =====================================

async function generateAIAnalysis(stockData) {
  if (!ai) {
    return {
      status: "unavailable",
      report: "Gemini API key is not configured."
    };
  }

  const prompt = `
You are AI Stock Analyst 2027.

Analyze this Indian NSE stock using the supplied data:

${JSON.stringify(stockData)}

Instructions:
1. Reply in simple Hindi/Hinglish.
2. Explain RSI, EMA and MACD.
3. Explain bullish and bearish factors.
4. Explain possible risks.
5. Mention historical EOD data, not live.
6. Never invent prices or news.
7. Never guarantee profits.
8. Never claim to execute trades.
9. Use only the supplied advanced plan levels.
10. Explain disagreements between indicators.
11. Explain that confidence score is technical alignment, not probability.
12. Treat signals as educational only.

Return a detailed report.
`;

  try {
    const response = await ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        temperature: 0.3
      }
    });

    return {
      status: "success",
      report: response.text || "AI report unavailable."
    };
  } catch (error) {
    console.error("Gemini error:", error.message);

    return {
      status: "error",
      report: "Gemini analysis temporarily unavailable."
    };
  }
}
// =====================================
// HOME PAGE AND LOGO
// =====================================

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/Screenshot_20261227_102324.jpg", (req, res) => {
  res.sendFile(
    path.join(__dirname, "Screenshot_20261227_102324.jpg")
  );
});

// =====================================
// HEALTH CHECK
// =====================================

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    aiConfigured: Boolean(ai),
    bharatStockConfigured: Boolean(bharatStockKey),
    firebaseConfigured: Boolean(firebaseAuth),
    firebaseStatus,
    emailServiceConfigured: Boolean(resend),
    indicatorsEngine: true,
    macdSignalLine: true,
    macdHistogram: true,
    signalEngine: true,
    advancedAnalysisEngine: true,
    supportResistance: true,
    atrRiskEngine: true,
    automaticAIAnalysis: true,
    chartCandles: true,
    brokerRoutes: true,
    emailOTP: Boolean(resend && firestore),
    referralSystem: Boolean(firestore),
    service: "AI Stock Analyst 2027",
    version: "9.0"
  });
});

// =====================================
// SEND EMAIL OTP
// =====================================

app.post("/api/auth/email/send-otp", async (req, res) => {
  try {
    if (!requireFirebase(res)) return;

    if (!resend) {
      return res.status(503).json({
        success: false,
        error: "Email service is not configured."
      });
    }

    const email = cleanString(
      req.body?.email,
      254
    ).toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        success: false,
        error: "Valid email address is required."
      });
    }

    if (!canSendOTP(email)) {
      return res.status(429).json({
        success: false,
        error: "Please wait 60 seconds before requesting another OTP."
      });
    }

    const otp = String(
      crypto.randomInt(100000, 1000000)
    );

    const otpHash = crypto
      .createHash("sha256")
      .update(otp)
      .digest("hex");

    const otpRef = firestore
      .collection("emailOtps")
      .doc(emailHash(email));

    await otpRef.set({
      email,
      otpHash,
      attempts: 0,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAt: admin.firestore.Timestamp.fromDate(
        new Date(Date.now() + 10 * 60 * 1000)
      )
    });

    const result = await resend.emails.send({
      from: EMAIL_FROM,
      to: [email],
      subject: "Your AI Stock Analyst login OTP",
      html: `
        <div style="font-family:Arial;padding:20px">
          <h2>AI Stock Analyst 2027</h2>
          <p>Your login verification code is:</p>
          <h1 style="letter-spacing:8px">${otp}</h1>
          <p>This code expires in 10 minutes.</p>
          <p>Do not share this code with anyone.</p>
        </div>
      `
    });

    if (result.error) {
      await otpRef.delete();

      return res.status(502).json({
        success: false,
        error: "Could not send email. Check your Resend sender domain."
      });
    }

    res.json({
      success: true,
      message: "OTP sent. Check your email inbox."
    });

  } catch (error) {
    console.error("Send OTP error:", error.message);

    res.status(500).json({
      success: false,
      error: "Could not send OTP."
    });
  }
});

// =====================================
// VERIFY EMAIL OTP
// =====================================

app.post("/api/auth/email/verify-otp", async (req, res) => {
  try {
    if (!requireFirebase(res)) return;

    const email = cleanString(
      req.body?.email,
      254
    ).toLowerCase();

    const otp = cleanString(
      req.body?.otp,
      6
    );

    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !/^\d{6}$/.test(otp)
    ) {
      return res.status(400).json({
        success: false,
        error: "Valid email and 6-digit OTP are required."
      });
    }

    const otpRef = firestore
      .collection("emailOtps")
      .doc(emailHash(email));

    const otpSnapshot = await otpRef.get();

    if (!otpSnapshot.exists) {
      return res.status(400).json({
        success: false,
        error: "OTP not found. Request a new OTP."
      });
    }

    const otpData = otpSnapshot.data();

    if (
      !otpData.expiresAt ||
      otpData.expiresAt.toDate().getTime() < Date.now()
    ) {
      await otpRef.delete();

      return res.status(400).json({
        success: false,
        error: "OTP expired. Request a new OTP."
      });
    }

    if ((otpData.attempts || 0) >= 5) {
      await otpRef.delete();

      return res.status(429).json({
        success: false,
        error: "Too many incorrect attempts. Request a new OTP."
      });
    }

    const suppliedHash = crypto
      .createHash("sha256")
      .update(otp)
      .digest("hex");

    if (suppliedHash !== otpData.otpHash) {
      await otpRef.update({
        attempts: admin.firestore.FieldValue.increment(1)
      });

      return res.status(400).json({
        success: false,
        error: "Incorrect OTP."
      });
    }

    let user;

    try {
      user = await firebaseAuth.getUserByEmail(email);

      user = await firebaseAuth.updateUser(user.uid, {
        emailVerified: true
      });

    } catch (error) {
      if (error.code !== "auth/user-not-found") {
        throw error;
      }

      user = await firebaseAuth.createUser({
        email,
        emailVerified: true
      });
    }

    const customToken =
      await firebaseAuth.createCustomToken(user.uid);

    await otpRef.delete();

    res.json({
      success: true,
      message: "Email verified successfully.",
      customToken
    });

  } catch (error) {
    console.error("Verify OTP error:", error.message);

    res.status(500).json({
      success: false,
      error: "OTP verification failed."
    });
  }
});

// =====================================
// FIREBASE LOGIN SESSION + REFERRALS
// =====================================

app.post("/api/auth/session", async (req, res) => {
  try {
    if (!requireFirebase(res)) return;

    const decoded = await verifyUserToken(req);

    const verifiedEmail =
      decoded.email &&
      decoded.email_verified === true;

    const verifiedPhone =
      Boolean(decoded.phone_number);

    if (!verifiedEmail && !verifiedPhone) {
      return res.status(403).json({
        success: false,
        error: "Please verify your email or mobile number first."
      });
    }

    const uid = decoded.uid;

    const referralCodeInput = cleanString(
      req.body?.referralCode,
      30
    ).toUpperCase();

    const userRef = firestore
      .collection("users")
      .doc(uid);

    const claimRef = firestore
      .collection("referralClaims")
      .doc(uid);

    const ownReferralCode = generateReferralCode();

    const result = await firestore.runTransaction(
      async transaction => {
        const userSnapshot = await transaction.get(userRef);
        const claimSnapshot = await transaction.get(claimRef);

        if (userSnapshot.exists) {
          return {
            isNewUser: false,
            referralAccepted: false
          };
        }

        let referralCodeRef = null;
        let referralCodeSnapshot = null;
        let referrerRef = null;
        let referrerSnapshot = null;

        if (referralCodeInput) {
          referralCodeRef = firestore
            .collection("referralCodes")
            .doc(referralCodeInput);

          referralCodeSnapshot =
            await transaction.get(referralCodeRef);

          if (referralCodeSnapshot.exists) {
            const referrerUid =
              referralCodeSnapshot.data().uid;

            if (referrerUid && referrerUid !== uid) {
              referrerRef = firestore
                .collection("users")
                .doc(referrerUid);

              referrerSnapshot =
                await transaction.get(referrerRef);
            }
          }
        }

        let referralAccepted = false;
        let referralCount = 0;
        let rewardUnlocked = false;
        let subscription = null;

        transaction.set(userRef, {
          uid,
          email: decoded.email || null,
          phone: decoded.phone_number || null,
          name: decoded.name || null,
          referralCode: ownReferralCode,
          referralCount: 0,
          rewardUnlocked: false,
          subscription: null,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          lastLogin: admin.firestore.FieldValue.serverTimestamp()
        });

        transaction.set(
          firestore.collection("referralCodes").doc(ownReferralCode),
          {
            uid,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          }
        );

        if (
          !claimSnapshot.exists &&
          referralCodeSnapshot?.exists &&
          referrerRef &&
          referrerSnapshot?.exists
        ) {
          const referrerData = referrerSnapshot.data();

          referralCount =
            (referrerData.referralCount || 0) + 1;

          rewardUnlocked =
            Boolean(referrerData.rewardUnlocked);

          referralAccepted = true;

          const update = {
            referralCount,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          };

          if (referralCount >= 10 && !rewardUnlocked) {
            const expiry =
              admin.firestore.Timestamp.fromDate(
                new Date(
                  Date.now() + 30 * 24 * 60 * 60 * 1000
                )
              );

            rewardUnlocked = true;

            subscription = {
              plan: "PRO",
              status: "active",
              source: "referral_reward",
              startedAt: admin.firestore.FieldValue.serverTimestamp(),
              expiresAt: expiry
            };

            update.rewardUnlocked = true;
            update.subscription = subscription;
          }

          transaction.update(referrerRef, update);

          transaction.set(claimRef, {
            referredUid: uid,
            referrerUid: referrerData.uid,
            referralCode: referralCodeInput,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
        }

        return {
          isNewUser: true,
          referralAccepted,
          referralCount: 0,
          rewardUnlocked: false,
          referralCode: ownReferralCode,
          subscription: null
        };
      }
    );

    const latestUser = await userRef.get();
    const userData = latestUser.data() || {};

    res.json({
      success: true,
      message: "Login verified successfully.",
      isNewUser: result.isNewUser,
      referralAccepted: result.referralAccepted || false,
      user: {
        uid,
        email: decoded.email || null,
        phone: decoded.phone_number || null,
        name: decoded.name || null,
        referralCode:
          userData.referralCode || result.referralCode,
        referralCount: userData.referralCount || 0,
        referralsNeeded: Math.max(
          0,
          10 - (userData.referralCount || 0)
        ),
        rewardUnlocked: userData.rewardUnlocked || false,
        subscription: userData.subscription || null
      }
    });

  } catch (error) {
    console.error("Firebase session error:", error.message);

    res.status(401).json({
      success: false,
      error: "Login verification failed."
    });
  }
});

// =====================================
// REFERRAL STATUS
// =====================================

app.get("/api/referral/me", async (req, res) => {
  try {
    if (!requireFirebase(res)) return;

    const decoded = await verifyUserToken(req);

    const snapshot = await firestore
      .collection("users")
      .doc(decoded.uid)
      .get();

    if (!snapshot.exists) {
      return res.status(404).json({
        success: false,
        error: "User profile not found."
      });
    }

    const user = snapshot.data();

    res.json({
      success: true,
      referralCode: user.referralCode || null,
      referralCount: user.referralCount || 0,
      referralsNeeded: Math.max(
        0,
        10 - (user.referralCount || 0)
      ),
      rewardUnlocked: user.rewardUnlocked || false,
      subscription: user.subscription || null
    });

  } catch (error) {
    res.status(401).json({
      success: false,
      error: "Could not load referral status."
    });
  }
});

// =====================================
// SUBSCRIPTION STATUS
// =====================================

app.get("/api/subscription/status", async (req, res) => {
  try {
    if (!requireFirebase(res)) return;

    const decoded = await verifyUserToken(req);

    const snapshot = await firestore
      .collection("users")
      .doc(decoded.uid)
      .get();

    if (!snapshot.exists) {
      return res.status(404).json({
        success: false,
        error: "User profile not found."
      });
    }

    const user = snapshot.data();
    const subscription = user.subscription || null;

    let active = false;

    if (
      subscription?.status === "active" &&
      subscription.expiresAt
    ) {
      active =
        subscription.expiresAt.toDate().getTime() >
        Date.now();
    }

    res.json({
      success: true,
      plan: active ? subscription.plan : "FREE",
      active,
      expiresAt: subscription?.expiresAt || null,
      referralReward: Boolean(
        active &&
        subscription?.source === "referral_reward"
      )
    });

  } catch (error) {
    res.status(401).json({
      success: false,
      error: "Could not check subscription."
    });
  }
});

// =====================================
// INDICATORS API
// =====================================

app.post("/api/indicators", (req, res) => {
  try {
    const indicators =
      calculateIndicators(req.body?.candles);

    res.json({
      success: true,
      indicators
    });

  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// =====================================
// SIGNAL API
// =====================================

app.post("/api/signal", (req, res) => {
  try {
    const candles = req.body?.candles;

    const closes = getCloses(candles);
    const indicators = calculateIndicators(candles);

    const price = closes[closes.length - 1];

    const result =
      calculateSignal(indicators, price);

    res.json({
      success: true,
      symbol: cleanString(
        req.body?.symbol || "UNKNOWN",
        30
      ),
      price,
      signal: result.signal,
      reason: result.reason,
      indicators,
      liveData: false,
      disclaimer: "Educational technical signal only."
    });

  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// =====================================
// BHARATSTOCK MARKET API
// =====================================

app.get("/api/market/:symbol", async (req, res) => {
  try {
    if (!bharatStockKey) {
      return res.status(503).json({
        success: false,
        error: "BharatStock API key is not configured."
      });
    }

    const symbol = String(req.params.symbol || "")
      .trim()
      .toUpperCase();

    if (!/^[A-Z0-9.&-]{1,30}$/.test(symbol)) {
      return res.status(400).json({
        success: false,
        error: "Invalid stock symbol."
      });
    }

    const url =
      `${bharatStockBase}/v1/stocks/${encodeURIComponent(symbol)}/prices` +
      "?page=1&page_size=250&exchange=NSE";

    const providerResponse = await fetch(url, {
      method: "GET",
      headers: {
        "X-API-Key": bharatStockKey,
        "Accept": "application/json"
      },
      signal: AbortSignal.timeout(20000)
    });

    const providerData =
      await providerResponse.json().catch(() => ({}));

    if (!providerResponse.ok) {
      console.error(
        "BharatStock error:",
        providerResponse.status
      );

      return res.status(
        providerResponse.status === 429 ? 429 : 502
      ).json({
        success: false,
        error:
          providerResponse.status === 401
            ? "BharatStock API key is invalid."
            : providerResponse.status === 429
            ? "BharatStock request limit reached."
            : providerResponse.status === 404
            ? "Stock symbol not found."
            : "Market data provider request failed."
      });
    }

    if (
      !Array.isArray(providerData.data) ||
      !providerData.data.length
    ) {
      return res.status(404).json({
        success: false,
        error: "No price history found."
      });
    }

    const dateMap = new Map();

    for (const row of providerData.data) {
      if (!row || !row.trade_date) continue;

      const close = Number(row.close);

      if (!Number.isFinite(close) || close <= 0) {
        continue;
      }

      const date = String(row.trade_date).slice(0, 10);

      if (!date || Number.isNaN(Date.parse(date))) {
        continue;
      }

      dateMap.set(date, {
        ...row,
        close,
        trade_date: date
      });
    }

    const rows = Array.from(dateMap.values())
      .sort((a, b) =>
        a.trade_date.localeCompare(b.trade_date)
      );

    if (rows.length < 200) {
      return res.status(422).json({
        success: false,
        error: "At least 200 valid daily prices are required.",
        candlesReceived: rows.length
      });
    }

    const candles = rows.map(row => ({
      close: Number(row.close)
    }));

    const indicators = calculateIndicators(candles);

    const price =
      candles[candles.length - 1].close;

    const result =
      calculateSignal(indicators, price);

    const advancedPlan = calculateAdvancedPlan(
      rows,
      indicators,
      price,
      result.signal
    );

    const tradeDate =
      rows[rows.length - 1].trade_date;

    const chartCandles = rows
      .map(row => {
        const open = Number(row.open);
        const high = Number(row.high);
        const low = Number(row.low);
        const close = Number(row.close);

        const valid =
          [open, high, low, close].every(
            value =>
              Number.isFinite(value) &&
              value > 0
          ) &&
          high >= Math.max(open, close, low) &&
          low <= Math.min(open, close, high);

        if (!valid) return null;

        return {
          time: row.trade_date,
          open,
          high,
          low,
          close
        };
      })
      .filter(Boolean);

    const emaDebug = {
      firstFiveCloses:
        candles.slice(0, 5).map(c => c.close),

      lastTenCloses:
        candles.slice(-10).map(c => c.close),

      latestClose: price,
      ema9: indicators.EMA9,
      ema20: indicators.EMA20,
      ema50: indicators.EMA50,
      ema200: indicators.EMA200,
      candlesReceived: candles.length,
      uniqueDates: rows.length,
      firstDate: rows[0].trade_date,
      lastDate: tradeDate
    };

    const stockData = {
      symbol,
      exchange: "NSE",
      price,
      tradeDate,
      dataType: "Historical EOD",
      liveData: false,
      candlesReceived: candles.length,
      signal: result.signal,
      reason: result.reason,
      indicators,
      advancedPlan
    };

    const aiResult =
      await generateAIAnalysis(stockData);

    res.json({
      success: true,
      source: "BharatStock",
      ...stockData,
      chartDataAvailable: chartCandles.length > 0,
      chartCandles,
      emaDebug,
      advancedPlan,
      aiAnalysisStatus: aiResult.status,
      aiAnalysis: aiResult.report,
      disclaimer:
        "Historical end-of-day data. Educational analysis only."
    });

  } catch (error) {
    console.error(
      "Market data error:",
      error.message
    );

    res.status(500).json({
      success: false,
      error:
        error.name === "TimeoutError"
 ? "Market data request timed out."
          : "Could not retrieve market data."
    });
  }
});

// =====================================
// GEMINI CHAT API
// =====================================

app.post("/api/chat", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        success: false,
        error: "Gemini AI is not configured."
      });
    }

    const message = String(
      req.body?.message || ""
    ).trim();

    if (!message || message.length > 4000) {
      return res.status(400).json({
        success: false,
        error: "Message is required and must be under 4000 characters."
      });
    }

    const response = await ai.models.generateContent({
      model,
      contents: message
    });

    res.json({
      success: true,
      reply: response.text || "No response from AI."
    });

  } catch (error) {
    console.error("Chat error:", error.message);

    res.status(500).json({
      success: false,
      error: "Chat failed."
    });
  }
});

// =====================================
// SERVER START
// =====================================

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    "AI Stock Analyst 2027 running on port " + PORT
  );
});
