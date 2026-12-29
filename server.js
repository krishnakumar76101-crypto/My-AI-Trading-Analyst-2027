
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

// BROKER API ROUTES
app.use("/api/brokers", brokersRouter);

// GEMINI AI
const apiKey = process.env.GEMINI_API_KEY;
const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

// EMA
function calculateEMA(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let ema = values.slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * multiplier + ema;
  }

  return Number(ema.toFixed(2));
}

// RSI
function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses += Math.abs(change);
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

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;

  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

// MACD
function calculateMACD(values) {
  if (values.length < 35) return null;

  const fastEMA = calculateEMA(values, 12);
  const slowEMA = calculateEMA(values, 26);

  if (fastEMA === null || slowEMA === null) return null;

  return {
    macd: Number((fastEMA - slowEMA).toFixed(2)),
    note: "MACD line estimate"
  };
}

// TECHNICAL INDICATORS
function calculateIndicators(candles) {
  if (!Array.isArray(candles)) {
    throw new Error("Candles must be an array.");
  }

  if (candles.length > 2000) {
    throw new Error("Maximum 2000 candles allowed.");
  }

  const closes = candles.map(item =>
    typeof item === "number" ? item : Number(item.close)
  );

  if (
    closes.length < 2 ||
    closes.some(value => !Number.isFinite(value) || value <= 0)
  ) {
    throw new Error("Valid closing prices are required.");
  }

  return {
    candlesReceived: closes.length,
    RSI14: calculateRSI(closes, 14),
    EMA9: calculateEMA(closes, 9),
    EMA20: calculateEMA(closes, 20),
    EMA50: calculateEMA(closes, 50),
    EMA200: calculateEMA(closes, 200),
    MACD: calculateMACD(closes)
  };
}

// HOME PAGE
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// HEALTH CHECK
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    aiConfigured: Boolean(ai),
    indicatorsEngine: true,
    brokerRoutes: true,
    service: "AI Stock Analyst 2027"
  });
});

// BROKER STATUS IS AVAILABLE AT:
// GET /api/brokers/status

// INDICATORS API
app.post("/api/indicators", (req, res) => {
  try {
    const result = calculateIndicators(req.body?.candles);
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// STOCK ANALYSIS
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
      price: price || "Not provided",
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

Analyze this Indian stock data:
${JSON.stringify(stockData)}

Rules:
1. Respond in simple Hindi/Hinglish.
2. Never invent live prices or news.
3. Explain missing information.
4. Explain bullish and bearish factors.
5. Explain RSI, EMA and MACD.
6. Never guarantee profits.
7. Never place real trades.
8. If information is insufficient, use REVIEW.
9. Do not invent numerical price levels.
10. Explain risks clearly.

Return only valid JSON:
{
  "signal": "BUY / SELL / HOLD / REVIEW",
  "entry": null,
  "target": null,
  "stopLoss": null,
  "analysis": "Detailed Hindi analysis",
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
    const allowedSignals = ["BUY", "SELL", "HOLD", "REVIEW"];

    res.json({
      signal: allowedSignals.includes(result.signal)
        ? result.signal : "REVIEW",
      entry: result.entry ?? "--",
      target: result.target ?? "--",
      stopLoss: result.stopLoss ?? "--",
      indicators,
      analysis:
        String(result.analysis || "Analysis unavailable") +
        "\n\nRisk: " +
        String(result.risk || "Verify all information independently.")
    });

  } catch (error) {
    console.error("Analysis error:", error.message);

    res.status(500).json({
      error: "Stock analysis failed. Check server logs."
    });
  }
});

// AI CHAT
app.post("/api/chat", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        error: "Gemini API key is missing."
      });
    }

    const message = req.body?.message;

    if (
      typeof message !== "string" ||
      !message.trim() ||
      message.length > 3000
    ) {
      return res.status(400).json({
        error: "Enter a message up to 3000 characters."
      });
    }

    const response = await ai.models.generateContent({
      model,
      contents: `
You are AI Stock Analyst 2027.
Explain Indian stock markets, NSE, BSE, RSI, EMA,
MACD, trading psychology and risk management.
Use simple Hindi/Hinglish.
Never guarantee profits.
Never pretend to have live data.
Never claim to execute trades.
,
User question: ${message.trim()}
`,
      config: { temperature: 0.5 }
    });

    res.json({
      reply: response.text || "Please try again."
    });

  } catch (error) {
    console.error("Chat error:", error.message);

    res.status(500).json({
      error: "AI chat failed. Please try again."
    });
  }
});

// START SERVER
app.listen(PORT, () => {
  console.log("AI Stock Analyst running on port " + PORT);
});
