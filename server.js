import express from "express";
import { GoogleGenAI } from "@google/genai";
import admin from "firebase-admin";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import brokersRouter from "./brokers.js";

const app = express();
const PORT = process.env.PORT || 3000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================
// BASIC SECURITY HEADERS
// ============================================

app.disable("x-powered-by");

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  next();
});

app.use(express.json({ limit: "100kb" }));

// ============================================
// BASIC REQUEST RATE LIMITER
// ============================================

const requestBuckets = new Map();

function rateLimit({
  windowMs = 60_000,
  max = 60,
  message = "Too many requests. Please try again later."
} = {}) {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${req.ip}:${req.path}`;

    let bucket = requestBuckets.get(key);

    if (!bucket || now - bucket.start > windowMs) {
      bucket = { start: now, count: 0 };
    }

    bucket.count += 1;
    requestBuckets.set(key, bucket);

    if (bucket.count > max) {
      return res.status(429).json({
        success: false,
        message
      });
    }

    next();
  };
}

// Clean old rate-limit entries periodically on incoming requests.
function cleanRateLimitBuckets() {
  const now = Date.now();

  for (const [key, bucket] of requestBuckets.entries()) {
    if (now - bucket.start > 10 * 60_000) {
      requestBuckets.delete(key);
    }
  }
}

// ============================================
// JSON RESPONSE HELPERS
// ============================================

function sendError(res, status, message) {
  return res.status(status).json({
    success: false,
    message
  });
}

function cleanString(value, maxLength = 200) {
  if (typeof value !== "string") return "";

  return value
    .trim()
    .replace(/[<>]/g, "")
    .slice(0, maxLength);
}

function emailHash(email) {
  return crypto
    .createHash("sha256")
    .update(String(email || "").toLowerCase())
    .digest("hex");
}

function generateReferralCode() {
  return "AI" + crypto
    .randomBytes(5)
    .toString("hex")
    .toUpperCase();
}

// ============================================
// GEMINI AI CONFIGURATION
// ============================================

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

let genAI = null;

if (GEMINI_API_KEY) {
  genAI = new GoogleGenAI({
    apiKey: GEMINI_API_KEY
  });
}

// ============================================
// BHARATSTOCK API CONFIGURATION
// ============================================

const BHARATSTOCK_API_KEY =
  process.env.BHARATSTOCK_API_KEY || "";

const BHARATSTOCK_BASE_URL =
  "https://bharatstockapi.com";

// ============================================
// FIREBASE ADMIN CONFIGURATION
// ============================================

let firebaseApp = null;
let firebaseAuth = null;
let firestore = null;

try {
  const serviceAccountText =
    process.env.FIREBASE_SERVICE_ACCOUNT || "";

  if (serviceAccountText) {
    const serviceAccount = JSON.parse(serviceAccountText);

    firebaseApp = admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });

    firebaseAuth = admin.auth(firebaseApp);
    firestore = admin.firestore(firebaseApp);

    console.log("Firebase Admin connected.");
  } else {
    console.warn("FIREBASE_SERVICE_ACCOUNT is not configured.");
  }
} catch (error) {
  console.error(
    "Firebase Admin initialization failed:",
    error.message
  );
}

// ============================================
// FIREBASE TOKEN VERIFICATION
// ============================================

async function verifyUserToken(req) {
  if (!firebaseAuth) {
    throw new Error("FIREBASE_NOT_CONFIGURED");
  }

  const authorization = req.headers.authorization || "";

  if (!authorization.startsWith("Bearer ")) {
    throw new Error("MISSING_TOKEN");
  }

  const token = authorization.slice(7).trim();

  if (!token) {
    throw new Error("MISSING_TOKEN");
  }

  return await firebaseAuth.verifyIdToken(token, true);
}

async function requireAuth(req, res, next) {
  try {
    const decoded = await verifyUserToken(req);

    if (
      decoded.email_verified !== true ||
      !decoded.email
    ) {
      return sendError(
        res,
        403,
        "Please sign in with a verified Google account."
      );
    }

    req.user = decoded;
    next();
  } catch (error) {
    if (error.message === "FIREBASE_NOT_CONFIGURED") {
      return sendError(
        res,
        503,
        "Authentication service is temporarily unavailable."
      );
    }

    return sendError(
      res,
      401,
      "Authentication required. Please sign in again."
    );
  }
}

// ============================================
// TECHNICAL INDICATOR HELPERS
// ============================================

function getCloses(rows) {
  return rows
    .map(row => Number(row.close))
    .filter(value => Number.isFinite(value) && value > 0);
}

function emaSeries(values, period) {
  if (!Array.isArray(values) || values.length === 0) {
    return [];
  }

  const multiplier = 2 / (period + 1);
  const result = [];

  let previous = values[0];
  result.push(previous);

  for (let i = 1; i < values.length; i++) {
    const current = values[i];

    previous =
      current * multiplier +
      previous * (1 - multiplier);

    result.push(previous);
  }

  return result;
}

function calculateEMA(values, period) {
  if (!values || values.length < period) {
    return null;
  }

  const result = emaSeries(values, period);
  return result.length ? result[result.length - 1] : null;
}

function calculateRSI(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) {
    return null;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    averageGain =
      ((averageGain * (period - 1)) + gain) / period;

    averageLoss =
      ((averageLoss * (period - 1)) + loss) / period;
  }

  if (averageLoss === 0) return 100;

  const relativeStrength = averageGain / averageLoss;

  return 100 - (100 / (1 + relativeStrength));
}

function calculateMACD(values) {
  if (!Array.isArray(values) || values.length < 35) {
    return null;
  }

  const ema12 = emaSeries(values, 12);
  const ema26 = emaSeries(values, 26);

  const macdLine = values.map((_, index) => {
    return ema12[index] - ema26[index];
  });

  const signalLine = emaSeries(macdLine, 9);

  const lastIndex = macdLine.length - 1;

  const macd = macdLine[lastIndex];
  const signal = signalLine[lastIndex];

  return {
    macd,
    signal,
    histogram: macd - signal
  };
}

function calculateIndicators(rows) {
  const closes = getCloses(rows);

  if (closes.length < 20) {
    throw new Error(
      "Not enough valid candle data to calculate indicators."
    );
  }

  const macd = calculateMACD(closes);

  const rsi14 = calculateRSI(closes, 14);
  const ema9 = calculateEMA(closes, 9);
  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const ema200 = calculateEMA(closes, 200);

  return {
    rsi14,
    RSI14: rsi14,

    ema9,
    EMA9: ema9,

    ema20,
    EMA20: ema20,

    ema50,
    EMA50: ema50,

    ema200,
    EMA200: ema200,

    macd: macd ? macd.macd : null,
    macdSignalLine: macd ? macd.signal : null,
    macdHistogram: macd ? macd.histogram : null,

    MACD: macd,

    latestPrice: closes[closes.length - 1],
    candleCount: closes.length
  };
}

// ============================================
// PART 2 CONTINUES BELOW
// ============================================
// ============================================
// SIGNAL CALCULATION
// ============================================

function calculateSignal(indicators) {
  const {
    rsi14,
    ema9,
    ema20,
    ema50,
    ema200,
    MACD
  } = indicators;

  let bullish = 0;
  let bearish = 0;
  const reasons = [];

  if (rsi14 !== null) {
    if (rsi14 >= 55 && rsi14 <= 70) {
      bullish++;
      reasons.push("RSI bullish momentum");
    } else if (rsi14 < 40) {
      bearish++;
      reasons.push("RSI weakness");
    } else if (rsi14 > 75) {
      bearish++;
      reasons.push("RSI overbought warning");
    }
  }

  if (ema9 !== null && ema20 !== null) {
    if (ema9 > ema20) {
      bullish++;
      reasons.push("EMA 9 above EMA 20");
    } else {
      bearish++;
      reasons.push("EMA 9 below EMA 20");
    }
  }

  if (ema20 !== null && ema50 !== null) {
    if (ema20 > ema50) {
      bullish++;
      reasons.push("EMA 20 above EMA 50");
    } else {
      bearish++;
      reasons.push("EMA 20 below EMA 50");
    }
  }

  if (ema50 !== null && ema200 !== null) {
    if (ema50 > ema200) {
      bullish++;
      reasons.push("EMA 50 above EMA 200");
    } else {
      bearish++;
      reasons.push("EMA 50 below EMA 200");
    }
  }

  if (MACD) {
    if (MACD.macd > MACD.signal) {
      bullish++;
      reasons.push("MACD bullish crossover");
    } else {
      bearish++;
      reasons.push("MACD bearish crossover");
    }
  }

  let signal = "REVIEW";

  if (bullish >= 4 && bullish > bearish) {
    signal = "BUY";
  } else if (bearish >= 4 && bearish > bullish) {
    signal = "SELL";
  }

  const total = bullish + bearish;

  const confidenceScore = total
    ? Math.round((Math.max(bullish, bearish) / total) * 100)
    : 0;

  return {
    signal,
    bullish,
    bearish,
    confidenceScore,
    reasons
  };
}

// ============================================
// ADVANCED TRADING PLAN
// ============================================

function calculateAdvancedPlan(rows, indicators, signalData) {
  const validRows = rows.filter(row => {
    return (
      Number.isFinite(Number(row.close)) &&
      Number(row.close) > 0
    );
  });

  if (validRows.length < 20) {
    return {
      entryPrice: null,
      entry: null,
      stopLoss: null,
      target1: null,
      target2: null,
      support: null,
      resistance: null,
      confidenceScore: 0,
      planStatus: "INSUFFICIENT DATA",
      status: "INSUFFICIENT DATA",
      disclaimer: "Insufficient market data."
    };
  }

  const latest = validRows[validRows.length - 1];

  const price = Number(latest.close);

  const recentRows = validRows.slice(-20);

  const lows = recentRows
    .map(row => Number(row.low))
    .filter(value => Number.isFinite(value) && value > 0);

  const highs = recentRows
    .map(row => Number(row.high))
    .filter(value => Number.isFinite(value) && value > 0);

  const support = lows.length
    ? Math.min(...lows)
    : price * 0.98;

  const resistance = highs.length
    ? Math.max(...highs)
    : price * 1.02;

  const range = Math.max(
    resistance - support,
    price * 0.01
  );

  const direction = signalData.signal;

  let entryPrice = price;
  let stopLoss;
  let target1;
  let target2;

  if (direction === "BUY") {
    stopLoss = Math.max(
      support,
      price - range * 0.5
    );

    target1 = price + range * 0.75;
    target2 = price + range * 1.5;
  } else if (direction === "SELL") {
    stopLoss = Math.min(
      resistance,
      price + range * 0.5
    );

    target1 = price - range * 0.75;
    target2 = price - range * 1.5;
  } else {
    stopLoss = null;
    target1 = null;
    target2 = null;
  }

  const round = value => {
    if (!Number.isFinite(value)) return null;
    return Number(value.toFixed(2));
  };

  return {
    entryPrice: round(entryPrice),
    entry: round(entryPrice),

    stopLoss: round(stopLoss),
    target1: round(target1),
    target2: round(target2),

    support: round(support),
    resistance: round(resistance),

    confidenceScore: signalData.confidenceScore,

    planStatus: direction,
    status: direction,

    riskRewardRatio:
      direction === "BUY" || direction === "SELL"
        ? 1.5
        : null,

    disclaimer:
      "AI-generated educational analysis only. " +
      "Not investment advice. Verify market conditions " +
      "before making any financial decision."
  };
}

// ============================================
// MARKET DATA HELPERS
// ============================================

function normalizeSymbol(symbol) {
  return cleanString(symbol, 30)
    .toUpperCase()
    .replace(/[^A-Z0-9&_-]/g, "");
}

function normalizeMarketRow(row) {
  const date =
    row.trade_date ||
    row.date ||
    row.timestamp ||
    row.datetime;

  const close = Number(
    row.close ??
    row.closing_price ??
    row.close_price ??
    row.price
  );

  const open = Number(
    row.open ??
    row.open_price ??
    close
  );

  const high = Number(
    row.high ??
    row.high_price ??
    close
  );

  const low = Number(
    row.low ??
    row.low_price ??
    close
  );

  if (!date || !Number.isFinite(close) || close <= 0) {
    return null;
  }

  const dateString = String(date).slice(0, 10);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    return null;
  }

  return {
    trade_date: dateString,
    open: Number.isFinite(open) && open > 0 ? open : close,
    high: Number.isFinite(high) && high > 0 ? high : close,
    low: Number.isFinite(low) && low > 0 ? low : close,
    close
  };
}

async function fetchMarketHistory(symbol) {
  if (!BHARATSTOCK_API_KEY) {
    throw new Error("MARKET_API_NOT_CONFIGURED");
  }

  const url =
    `${BHARATSTOCK_BASE_URL}/v1/stocks/` +
    `${encodeURIComponent(symbol)}/prices` +
    "?page=1&page_size=250&exchange=NSE";

  const response = await fetch(url, {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "x-api-key": BHARATSTOCK_API_KEY
    },
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    throw new Error(
      `MARKET_PROVIDER_ERROR_${response.status}`
    );
  }

  const providerData = await response.json();

  const rawRows = Array.isArray(providerData)
    ? providerData
    : Array.isArray(providerData.data)
      ? providerData.data
      : Array.isArray(providerData.data?.data)
        ? providerData.data.data
        : [];

  const uniqueRows = new Map();

  for (const item of rawRows) {
    const row = normalizeMarketRow(item);

    if (row) {
      uniqueRows.set(row.trade_date, row);
    }
  }

  return [...uniqueRows.values()].sort((a, b) => {
    return a.trade_date.localeCompare(b.trade_date);
  });
}

// ============================================
// GEMINI AI ANALYSIS
// ============================================

async function generateAIAnalysis({
  symbol,
  price,
  indicators,
  signalData,
  advancedPlan
}) {
  if (!genAI) {
    return {
      status: "unavailable",
      report: {
        summary: "Gemini AI is not configured.",
        analysis: "Please configure GEMINI_API_KEY in Render.",
        risk: "AI analysis unavailable."
      }
    };
  }

  const prompt = `
You are an educational Indian stock market analyst.

Analyze the following market data.

Stock: ${symbol}
Latest price: ${price}

Technical indicators:
RSI 14: ${indicators.rsi14}
EMA 9: ${indicators.ema9}
EMA 20: ${indicators.ema20}
EMA 50: ${indicators.ema50}
EMA 200: ${indicators.ema200}

MACD: ${indicators.macd}
MACD Signal: ${indicators.macdSignalLine}
MACD Histogram: ${indicators.macdHistogram}

Technical signal: ${signalData.signal}
Bullish indicators: ${signalData.bullish}
Bearish indicators: ${signalData.bearish}

Support: ${advancedPlan.support}
Resistance: ${advancedPlan.resistance}

Return a clear report in simple Hinglish.

Include:
1. Market trend
2. Technical indicator explanation
3. Bullish and bearish factors
4. Important risk factors
5. Support and resistance explanation
6. Educational conclusion

Do not guarantee profits.
Do not claim certainty about future prices.
Do not present this as personalized financial advice.
`;

  try {
    const result = await genAI.models.generateContent({
      model: GEMINI_MODEL,
      contents: prompt
    });

    const reportText =
      result.text ||
      "AI analysis could not be generated.";

    return {
      status: "success",
      report: {
        summary: reportText,
        analysis: reportText,
        risk: "Stock market investments involve risk."
      }
    };
  } catch (error) {
    console.error("Gemini analysis error:", error.message);

    return {
      status: "error",
      report: {
        summary: "AI analysis is temporarily unavailable.",
        analysis: "Please try again later.",
        risk: "Always verify market data independently."
      }
    };
  }
}

// ============================================
// PART 3 CONTINUES BELOW
// ============================================
// ============================================
// HOME PAGE
// ============================================

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// ============================================
// WEBSITE LOGO
// ============================================

app.get("/Screenshot_20261227_102324.jpg", (req, res) => {
  res.sendFile(
    path.join(__dirname, "Screenshot_20261227_102324.jpg"),
    error => {
      if (error && !res.headersSent) {
        res.status(404).send("Logo not found.");
      }
    }
  );
});

// ============================================
// HEALTH CHECK
// ============================================

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    status: "online",
    service: "AI Stock Analyst 2027",
    version: "10.0",

    firebaseConfigured: Boolean(firebaseAuth),
    aiConfigured: Boolean(genAI),
    marketApiConfigured: Boolean(BHARATSTOCK_API_KEY),

    indicatorsEngine: true,
    signalEngine: true,
    advancedPlanEngine: true,
    referralSystem: Boolean(firestore),

    timestamp: new Date().toISOString()
  });
});

// ============================================
// GOOGLE AUTH SESSION
// ============================================

app.post(
  "/api/auth/session",
  rateLimit({
    windowMs: 60_000,
    max: 15,
    message: "Too many login attempts. Try again later."
  }),
  async (req, res) => {
    try {
      const decoded = await verifyUserToken(req);

      if (
        decoded.email_verified !== true ||
        !decoded.email
      ) {
        return sendError(
          res,
          403,
          "Verified Google email is required."
        );
      }

      if (!firestore) {
        return sendError(
          res,
          503,
          "User database is temporarily unavailable."
        );
      }

      const uid = decoded.uid;
      const email = decoded.email.toLowerCase();

      const displayName = cleanString(
        decoded.name || email.split("@")[0],
        100
      );

      const requestedReferralCode = cleanString(
        req.body?.referralCode || "",
        30
      ).toUpperCase();

      const userRef = firestore
        .collection("users")
        .doc(uid);

      const result = await firestore.runTransaction(
        async transaction => {
          const userSnapshot =
            await transaction.get(userRef);

          if (userSnapshot.exists) {
            const existingUser = userSnapshot.data();

            transaction.set(
              userRef,
              {
                lastLogin: admin.firestore.FieldValue.serverTimestamp(),
                email,
                displayName
              },
              { merge: true }
            );

            return {
              isNewUser: false,
              referralCode: existingUser.referralCode || "",
              referralCount: existingUser.referralCount || 0,
              subscription: existingUser.subscription || {
                plan: "FREE",
                active: true
              }
            };
          }

          let referralOwnerRef = null;
          let referralOwnerSnapshot = null;

          if (requestedReferralCode) {
            const referralQuery = firestore
              .collection("users")
              .where(
                "referralCode",
                "==",
                requestedReferralCode
              )
              .limit(1);

            const referralResult =
              await transaction.get(referralQuery);

            if (!referralResult.empty) {
              const ownerDocument =
                referralResult.docs[0];

              if (ownerDocument.id !== uid) {
                referralOwnerRef = ownerDocument.ref;
                referralOwnerSnapshot = ownerDocument;
              }
            }
          }

          const newReferralCode = generateReferralCode();

          const newUser = {
            uid,
            email,
            emailHash: emailHash(email),
            displayName,

            referralCode: newReferralCode,
            referredBy: referralOwnerRef
              ? referralOwnerRef.id
              : null,

            referralCount: 0,
            referralReward: "NONE",

            subscription: {
              plan: "FREE",
              active: true,
              expiresAt: null
            },

            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            lastLogin: admin.firestore.FieldValue.serverTimestamp()
          };

          transaction.set(userRef, newUser);

          if (referralOwnerRef && referralOwnerSnapshot) {
            const ownerData = referralOwnerSnapshot.data();

            const newCount =
              Number(ownerData.referralCount || 0) + 1;

            const ownerUpdate = {
              referralCount: newCount
            };

            if (newCount >= 10) {
              ownerUpdate.referralReward = "PRO_30_DAYS";

              ownerUpdate.subscription = {
                plan: "PRO",
                active: true,
                expiresAt: admin.firestore.Timestamp.fromDate(
                  new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
                )
              };
            }

            transaction.set(
              referralOwnerRef,
              ownerUpdate,
              { merge: true }
            );
          }

          return {
            isNewUser: true,
            referralCode: newReferralCode,
            referralCount: 0,
            subscription: {
              plan: "FREE",
              active: true
            }
          };
        }
      );

      return res.json({
        success: true,
        message: "Google account session verified.",
        user: {
          uid,
          email,
          displayName
        },
        isNewUser: result.isNewUser,
        referralCode: result.referralCode,
        referralCount: result.referralCount,
        subscription: result.subscription
      });

    } catch (error) {
      console.error(
        "Google session error:",
        error.message
      );

      if (error.message === "FIREBASE_NOT_CONFIGURED") {
        return sendError(
          res,
          503,
          "Firebase authentication is not configured."
        );
      }

      return sendError(
        res,
        401,
        "Google login verification failed."
      );
    }
  }
);

// ============================================
// REFERRAL ACCOUNT INFORMATION
// ============================================

app.get(
  "/api/referral/me",
  requireAuth,
  async (req, res) => {
    try {
      if (!firestore) {
        return sendError(
          res,
          503,
          "Database unavailable."
        );
      }

      const userRef = firestore
        .collection("users")
        .doc(req.user.uid);

      const snapshot = await userRef.get();

      if (!snapshot.exists) {
        return sendError(
          res,
          404,
          "User account not found."
        );
      }

      const user = snapshot.data();

      return res.json({
        success: true,
        referralCode: user.referralCode || "",
        referralCount: Number(user.referralCount || 0),
        referralReward: user.referralReward || "NONE",
        referredBy: user.referredBy || null
      });

    } catch (error) {
      console.error("Referral error:", error.message);

      return sendError(
        res,
        500,
        "Could not load referral information."
      );
    }
  }
);

// ============================================
// SUBSCRIPTION STATUS
// ============================================

app.get(
  "/api/subscription/status",
  requireAuth,
  async (req, res) => {
    try {
      if (!firestore) {
        return sendError(
          res,
          503,
          "Database unavailable."
        );
      }

      const userRef = firestore
        .collection("users")
        .doc(req.user.uid);

      const snapshot = await userRef.get();

      if (!snapshot.exists) {
        return sendError(
          res,
          404,
          "User account not found."
        );
      }

      const user = snapshot.data();

      const subscription = user.subscription || {
        plan: "FREE",
        active: true,
        expiresAt: null
      };

      let plan = subscription.plan || "FREE";
      let active = subscription.active !== false;

      let expiresAt = null;

      if (subscription.expiresAt) {
        expiresAt = subscription.expiresAt.toDate
          ? subscription.expiresAt.toDate().toISOString()
          : new Date(subscription.expiresAt).toISOString();

        if (new Date(expiresAt).getTime() <= Date.now()) {
          plan = "FREE";
          active = true;
        }
      }

      return res.json({
        success: true,
        plan,
        active,
        expiresAt,
        referralReward: user.referralReward || "NONE",
        paymentGatewayConfigured: false
      });

    } catch (error) {
      console.error(
        "Subscription status error:",
        error.message
      );

      return sendError(
        res,
        500,
        "Could not load subscription status."
      );
    }
  }
);

// ============================================
// PROTECT BROKER ROUTES
// ============================================

app.use(
  "/api/brokers",
  requireAuth,
  brokersRouter
);

// ============================================
// PART 4 CONTINUES BELOW
// ============================================
// ============================================
// INDICATORS API
// ============================================

app.post(
  "/api/indicators",
  requireAuth,
  rateLimit({
    windowMs: 60_000,
    max: 30
  }),
  (req, res) => {
    try {
      const rows = req.body?.candles;

      if (!Array.isArray(rows) || rows.length < 20) {
        return sendError(
          res,
          400,
          "At least 20 valid candles are required."
        );
      }

      const indicators = calculateIndicators(rows);

      return res.json({
        success: true,
        indicators
      });

    } catch (error) {
      console.error("Indicators error:", error.message);

      return sendError(
        res,
        400,
        "Could not calculate technical indicators."
      );
    }
  }
);

// ============================================
// SIGNAL API
// ============================================

app.post(
  "/api/signal",
  requireAuth,
  rateLimit({
    windowMs: 60_000,
    max: 30
  }),
  (req, res) => {
    try {
      const rows = req.body?.candles;

      if (!Array.isArray(rows) || rows.length < 20) {
        return sendError(
          res,
          400,
          "At least 20 valid candles are required."
        );
      }

      const indicators = calculateIndicators(rows);
      const signalData = calculateSignal(indicators);

      const advancedPlan = calculateAdvancedPlan(
        rows,
        indicators,
        signalData
      );

      return res.json({
        success: true,
        signal: signalData.signal,
        bullish: signalData.bullish,
        bearish: signalData.bearish,
        confidenceScore: signalData.confidenceScore,
        alignmentScore: signalData.confidenceScore,
        reasons: signalData.reasons,
        indicators,
        advancedPlan
      });

    } catch (error) {
      console.error("Signal error:", error.message);

      return sendError(
        res,
        400,
        "Could not calculate trading signal."
      );
    }
  }
);

// ============================================
// STOCK MARKET ANALYSIS API
// ============================================

app.get(
  "/api/market/:symbol",
  requireAuth,
  rateLimit({
    windowMs: 60_000,
    max: 20,
    message: "Too many stock searches. Please wait."
  }),
  async (req, res) => {
    try {
      const symbol = normalizeSymbol(req.params.symbol);

      if (!symbol || symbol.length < 2) {
        return sendError(
          res,
          400,
          "Please enter a valid stock symbol."
        );
      }

      const rows = await fetchMarketHistory(symbol);

      if (rows.length < 20) {
        return sendError(
          res,
          404,
          "Not enough historical stock data available."
        );
      }

      const indicators = calculateIndicators(rows);

      const signalData = calculateSignal(indicators);

      const advancedPlan = calculateAdvancedPlan(
        rows,
        indicators,
        signalData
      );

      const latestRow = rows[rows.length - 1];

      const aiResult = await generateAIAnalysis({
        symbol,
        price: latestRow.close,
        indicators,
        signalData,
        advancedPlan
      });

      const chartCandles = rows.map(row => ({
        time: row.trade_date,
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close
      }));

      return res.json({
        success: true,

        symbol,
        price: latestRow.close,

        tradeDate: latestRow.trade_date,
        date: latestRow.trade_date,

        marketMode: "Historical EOD",
        liveData: false,

        signal: signalData.signal,
        marketSignal: signalData.signal,

        bullish: signalData.bullish,
        bearish: signalData.bearish,

        confidenceScore: signalData.confidenceScore,
        alignmentScore: signalData.confidenceScore,

        reasons: signalData.reasons,

        indicators,

        advancedPlan,

        chartCandles,

        aiReport: aiResult.report,
        aiAnalysis: aiResult.report,

        aiStatus: aiResult.status,

        disclaimer:
          "Educational market analysis only. " +
          "Not investment advice. Market prices can change."
      });

    } catch (error) {
      console.error(
        "Market analysis error:",
        error.message
      );

      if (error.message === "MARKET_API_NOT_CONFIGURED") {
        return sendError(
          res,
          503,
          "Market data API is not configured."
        );
      }

      if (error.message.startsWith("MARKET_PROVIDER_ERROR_")) {
        return sendError(
          res,
          502,
          "Market data provider is temporarily unavailable."
        );
      }

      return sendError(
        res,
        500,
        "Stock analysis failed. Please try again."
      );
    }
  }
);

// ============================================
// GEMINI CHAT API
// ============================================

app.post(
  "/api/chat",
  requireAuth,
  rateLimit({
    windowMs: 60_000,
    max: 10,
    message: "Too many AI requests. Please wait."
  }),
  async (req, res) => {
    try {
      if (!genAI) {
        return sendError(
          res,
          503,
          "Gemini AI is not configured."
        );
      }

      const message = cleanString(
        req.body?.message || "",
        4000
      );

      if (!message) {
        return sendError(
          res,
          400,
          "Please enter a message."
        );
      }

      const result = await genAI.models.generateContent({
        model: GEMINI_MODEL,
        contents: `
You are AI Stock Analyst 2027.

Explain Indian stock market concepts in simple Hinglish.

Be educational and clear.
Never guarantee profits.
Never claim to know future prices.
Never request passwords, OTPs, API keys or broker credentials.

User question:
${message}
`
      });

      return res.json({
        success: true,
        reply: result.text || "No AI response received."
      });

    } catch (error) {
      console.error("Gemini chat error:", error.message);

      return sendError(
        res,
        500,
        "AI assistant is temporarily unavailable."
      );
    }
  }
);

// ============================================
// UNKNOWN API ROUTE HANDLER
// ============================================

app.use("/api", (req, res) => {
  return sendError(
    res,
    404,
    "API endpoint not found."
  );
});

// ============================================
// GENERAL ERROR HANDLER
// ============================================

app.use((error, req, res, next) => {
  console.error("Server error:", error.message);

  if (res.headersSent) {
    return next(error);
  }

  return sendError(
    res,
    error.status || 500,
    "Something went wrong. Please try again."
  );
});

// ============================================
// SERVER START
// ============================================

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    "AI Stock Analyst 2027 running on port " + PORT
  );

  console.log(
    "Firebase:",
    firebaseAuth ? "Configured" : "Not configured"
  );

  console.log(
    "Gemini:",
    genAI ? "Configured" : "Not configured"
  );

  console.log(
    "Market API:",
    BHARATSTOCK_API_KEY ? "Configured" : "Not configured"
  );
});
