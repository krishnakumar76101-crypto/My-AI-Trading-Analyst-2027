import express from "express";
import { GoogleGenAI } from "@google/genai";
import path from "path";
import { fileURLToPath } from "url";
import brokersRouter from "./brokers.js";

const app = express();
const PORT = process.env.PORT || 10000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(express.json({ limit: "100kb" }));
app.use("/api/brokers", brokersRouter);

const apiKey = process.env.GEMINI_API_KEY;
const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

const bharatStockKey = process.env.BHARATSTOCK_API_KEY;
const bharatStockBase = "https://bharatstockapi.com";

// ===============================
// DATA VALIDATION
// ===============================

function getCloses(candles) {
  if (!Array.isArray(candles)) {
    throw new Error("Candles must be an array.");
  }

  if (candles.length > 2000) {
    throw new Error("Maximum 2000 candles allowed.");
  }

  const closes = candles.map(item =>
    typeof item === "number" ? item : Number(item?.close)
  );

  if (
    closes.length < 2 ||
    closes.some(v => !Number.isFinite(v) || v <= 0)
  ) {
    throw new Error("Invalid closing prices.");
  }

  return closes;
}

// ===============================
// EMA SERIES
// ===============================

function emaSeries(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    return [];
  }

  const multiplier = 2 / (period + 1);

  let ema = values
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  const result = Array(period - 1).fill(null);
  result.push(ema);

  for (let i = period; i < values.length; i++) {
    ema = values[i] * multiplier +
      ema * (1 - multiplier);

    result.push(ema);
  }

  return result;
}

function calculateEMA(values, period) {
  const series = emaSeries(values, period);

  if (!series.length) return null;

  return Number(series[series.length - 1].toFixed(2));
}

// ===============================
// RSI WILDER
// ===============================

function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    avgGain =
      (avgGain * (period - 1) + Math.max(change, 0)) / period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) {
    return avgGain === 0 ? 50 : 100;
  }

  const rs = avgGain / avgLoss;

  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

// ===============================
// MACD 12,26,9
// ===============================

function calculateMACD(values) {
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);

  if (!fast.length || !slow.length) return null;

  const macdLine = [];

  for (let i = 0; i < values.length; i++) {
    if (fast[i] === null || slow[i] === null) {
      macdLine.push(null);
    } else {
      macdLine.push(fast[i] - slow[i]);
    }
  }

  const validMacd = macdLine.filter(v => v !== null);
  const signalSeries = emaSeries(validMacd, 9);

  if (!signalSeries.length) return null;

  const macd = validMacd[validMacd.length - 1];
  const signal = signalSeries[signalSeries.length - 1];

  return {
    macd: Number(macd.toFixed(4)),
    signal: Number(signal.toFixed(4)),
    histogram: Number((macd - signal).toFixed(4))
  };
}

// ===============================
// TECHNICAL INDICATORS
// ===============================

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

// ===============================
// SIGNAL ENGINE
// ===============================

function calculateSignal(indicators, price) {
  const { RSI14, EMA20, EMA50, MACD } = indicators;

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

// ===============================
// ADVANCED ANALYSIS ENGINE
// ===============================

function calculateAdvancedPlan(rows, indicators, price, signal) {
  const recent = rows.slice(-20);

  const highs = recent
    .map(r => Number(r.high))
    .filter(v => Number.isFinite(v) && v > 0);

  const lows = recent
    .map(r => Number(r.low))
    .filter(v => Number.isFinite(v) && v > 0);

  const support = lows.length ? Math.min(...lows) : null;
  const resistance = highs.length ? Math.max(...highs) : null;

  // ATR calculation
  const trueRanges = [];

  for (let i = Math.max(1, rows.length - 15); i < rows.length; i++) {
    const row = rows[i];
    const previousClose = Number(rows[i - 1].close);

    const high = Number(row.high);
    const low = Number(row.low);

    if (
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(previousClose) ||
      high <= 0 ||
      low <= 0
    ) continue;

    trueRanges.push(
      Math.max(
        high - low,
        Math.abs(high - previousClose),
        Math.abs(low - previousClose)
      )
    );
  }

  const atr = trueRanges.length
    ? trueRanges.reduce((a, b) => a + b, 0) / trueRanges.length
    : null;

  // Technical alignment score
  let score = 0;

  if (indicators.EMA20 !== null) {
    score += price > indicators.EMA20 ? 1 : -1;
  }

  if (indicators.EMA50 !== null && indicators.EMA20 !== null) {
    score += indicators.EMA20 > indicators.EMA50 ? 1 : -1;
  }

  if (indicators.macdHistogram !== null) {
    score += indicators.macdHistogram > 0 ? 1 : -1;
  }

  if (indicators.RSI14 !== null) {
    if (indicators.RSI14 > 50 && indicators.RSI14 < 70) {
      score++;
    } else if (indicators.RSI14 < 50 && indicators.RSI14 > 30) {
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
      stopLoss = Number((price - 1.5 * atr).toFixed(2));
      target1 = Number((price + 1.5 * atr).toFixed(2));
      target2 = Number((price + 3 * atr).toFixed(2));
    } else {
      stopLoss = Number((price + 1.5 * atr).toFixed(2));
      target1 = Number((price - 1.5 * atr).toFixed(2));
      target2 = Number((price - 3 * atr).toFixed(2));
    }

    riskRewardRatio = "1:1 / 1:2";
  }

  return {
    confidenceScore,
    confidenceType: "Technical alignment score, not probability",
    support: support !== null ? Number(support.toFixed(2)) : null,
    resistance: resistance !== null ? Number(resistance.toFixed(2)) : null,
    entryPrice,
    stopLoss,
    target1,
    target2,
    riskRewardRatio,
    atr: atr !== null ? Number(atr.toFixed(2)) : null,
    planStatus:
      entryPrice !== null
        ? `EDUCATIONAL ${signal} SETUP`
        : "NO TRADE SETUP",
    disclaimer:
      "Estimated levels using historical data. Not a guaranteed trading signal."
  };
}

// ===============================
// GEMINI AI REPORT
// ===============================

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

// ===============================
// HOME PAGE
// ===============================

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// ===============================
// LOGO IMAGE
// ===============================

app.get("/Screenshot_20261227_102324.jpg", (req, res) => {
  res.sendFile(
    path.join(__dirname, "Screenshot_20261227_102324.jpg")
  );
});

// ===============================
// HEALTH CHECK
// ===============================

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    aiConfigured: Boolean(ai),
    bharatStockConfigured: Boolean(bharatStockKey),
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
    service: "AI Stock Analyst 2027",
    version: "6.0"
  });
});

// ===============================
// INDICATORS API
// ===============================

app.post("/api/indicators", (req, res) => {
  try {
    const indicators = calculateIndicators(req.body?.candles);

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

// ===============================
// SIGNAL API
// ===============================

app.post("/api/signal", (req, res) => {
  try {
    const candles = req.body?.candles;
    const closes = getCloses(candles);
    const indicators = calculateIndicators(candles);
    const price = closes[closes.length - 1];

    const result = calculateSignal(indicators, price);

    res.json({
      success: true,
      symbol: String(req.body?.symbol || "UNKNOWN").slice(0, 30),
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

// ===============================
// BHARATSTOCK MARKET API
// ===============================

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

    const providerData = await providerResponse.json().catch(() => ({}));

    if (!providerResponse.ok) {
      console.error("BharatStock error:", providerResponse.status);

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

    if (!Array.isArray(providerData.data) || !providerData.data.length) {
      return res.status(404).json({
        success: false,
        error: "No price history found."
      });
    }

    const dateMap = new Map();

    for (const row of providerData.data) {
      if (!row || !row.trade_date) continue;

      const close = Number(row.close);

      if (!Number.isFinite(close) || close <= 0) continue;

      const date = String(row.trade_date).slice(0, 10);

      if (!date || Number.isNaN(Date.parse(date))) continue;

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
    const price = candles[candles.length - 1].close;
    const result = calculateSignal(indicators, price);

    const advancedPlan = calculateAdvancedPlan(
      rows,
      indicators,
      price,
      result.signal
    );

    const tradeDate = rows[rows.length - 1].trade_date;

    const chartCandles = rows
      .map(row => {
        const open = Number(row.open);
        const high = Number(row.high);
        const low = Number(row.low);
        const close = Number(row.close);

        const valid =
          [open, high, low, close].every(
            value => Number.isFinite(value) && value > 0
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
      firstFiveCloses: candles.slice(0, 5).map(c => c.close),
      lastTenCloses: candles.slice(-10).map(c => c.close),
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

    const aiResult = await generateAIAnalysis(stockData);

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
    console.error("Market data error:", error.message);

    res.status(500).json({
      success: false,
      error:
        error.name === "TimeoutError"
          ? "Market data request timed out."
          : "Could not retrieve market data."
    });
  }
});

// ===============================
// GEMINI ANALYZE API
// ===============================

app.post("/api/analyze", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        error: "Gemini API key is missing."
      });
    }

    const {
      market, symbol, price, mode,
      rsi, ema9, ema20, ema50, ema200,
      macd, extra, candles
    } = req.body || {};

    if (
      typeof symbol !== "string" ||
      !symbol.trim() ||
      symbol.length > 30
    ) {
      return res.status(400).json({
        error: "Enter a valid stock symbol."
      });
    }

    let indicators = null;

    if (candles !== undefined) {
      indicators = calculateIndicators(candles);
    }

    const stockData = {
      market: String(market || "NSE").slice(0, 10),
      symbol: symbol.trim().toUpperCase(),
      price: price ?? "Not provided",
      mode: String(mode || "Analysis Only"),
      RSI: indicators?.RSI14 ?? rsi ?? "Not provided",
      EMA9: indicators?.EMA9 ?? ema9 ?? "Not provided",
      EMA20: indicators?.EMA20 ?? ema20 ?? "Not provided",
      EMA50: indicators?.EMA50 ?? ema50 ?? "Not provided",
      EMA200: indicators?.EMA200 ?? ema200 ?? "Not provided",
      MACD: indicators?.MACD ?? macd ?? "Not provided",
      additionalInformation: String(extra || "").slice(0, 3000)
    };

    const prompt = `
You are AI Stock Analyst 2027.
Analyze this supplied stock data:
${JSON.stringify(stockData)}

Rules:
- Reply in simple Hindi/Hinglish.
- Explain RSI, EMA and MACD.
- Never invent prices or news.
- Never guarantee profit.
- Never execute trades.
- Explain risks clearly.
- Do not invent entry, target or stop-loss.
- If data is insufficient, use REVIEW.

Return valid JSON:
{
  "signal": "BUY / SELL / HOLD / REVIEW",
  "entry": null,
  "target": null,
  "stopLoss": null,
  "analysis": "Hindi analysis",
  "risk": "Risk explanation"
}
`;

    const response = await ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        temperature: 0.3
      }
    });

    const result = JSON.parse(response.text || "{}");
    const allowed = ["BUY", "SELL", "HOLD", "REVIEW"];

    res.json({
      signal: allowed.includes(result.signal)
        ? result.signal
        : "REVIEW",
      entry: result.entry ?? "--",
      target: result.target ?? "--",
      stopLoss: result.stopLoss ?? "--",
      indicators,
      liveData: false,
      analysis: String(result.analysis || "Analysis unavailable") +
        "\n\nRisk: " +
        String(result.risk || "Verify information independently.")
    });

  } catch (error) {
    console.error("Analysis error:", error.message);

    res.status(500).js
        res.status(500).json({
      success: false,
      error: "Analysis failed",
      details: error.message
    });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        success: false,
        error: "Gemini AI is not configured"
      });
    }

    const message = String(req.body.message || "").trim();

    if (!message) {
      return res.status(400).json({
        success: false,
        error: "Message is required"
      });
    }

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: message
    });

    res.json({
      success: true,
      reply: response.text || "No response from AI"
    });
  } catch (error) {
    console.error("Chat error:", error.message);

    res.status(500).json({
      success: false,
      error: "Chat failed",
      details: error.message
    });
  }
});

app.listen(PORT, () => {
  console.log("AI Stock Analyst running on port " + PORT);
});
