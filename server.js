import express from "express";
import { GoogleGenAI } from "@google/genai";
import path from "path";
import { fileURLToPath } from "url";

const app = express();
const PORT = process.env.PORT || 10000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(express.json({ limit: "30kb" }));

const apiKey = process.env.GEMINI_API_KEY;
const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

// HOME PAGE
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// HEALTH CHECK
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    aiConfigured: Boolean(ai),
    service: "AI Stock Analyst 2027"
  });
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
      market,
      symbol,
      price,
      mode,
      rsi,
      ema9,
      ema20,
      ema50,
      ema200,
      macd,
      extra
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

    const stockData = {
      market: String(market || "NSE").slice(0, 10),
      symbol: symbol.trim().toUpperCase(),
      price: price || "Not provided",
      mode: String(mode || "Analysis Only"),
      RSI: rsi || "Not provided",
      EMA9: ema9 || "Not provided",
      EMA20: ema20 || "Not provided",
      EMA50: ema50 || "Not provided",
      EMA200: ema200 || "Not provided",
      MACD: String(macd || "Not provided").slice(0, 100),
      additionalInformation: String(extra || "").slice(0, 3000)
    };

    const prompt = `
You are AI Stock Analyst 2027.

Analyze the following user-provided Indian stock market data:

${JSON.stringify(stockData)}

RULES:
1. Respond in simple Hindi/Hinglish.
2. Never invent live prices or news.
3. Explain missing information.
4. Explain bullish and bearish factors.
5. Explain RSI, EMA and MACD when available.
6. Never guarantee profits.
7. Never place real trades.
8. If information is insufficient, use REVIEW.
9. Entry, target and stop loss are educational estimates only.
10. Do not invent numerical price levels.

Return ONLY valid JSON:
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
        ? result.signal
        : "REVIEW",
      entry: result.entry ?? "--",
      target: result.target ?? "--",
      stopLoss: result.stopLoss ?? "--",
      analysis:
        String(result.analysis || "Analysis unavailable") +
        "\n\nRisk: " +
        String(result.risk || "Verify all information independently.")
    });

  } catch (error) {
    console.error("Analysis error:", error.message);

    res.status(500).json({
      error: "Stock analysis failed. Check server logs and Gemini settings."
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

Help users understand:
- Indian Stock Market
- NSE and BSE
- Stock analysis
- RSI, EMA and MACD
- Trading psychology
- Stop loss
- Risk management

Speak in simple Hindi/Hinglish.
Never guarantee profits.
Never pretend to have live market data.
Never claim to execute trades.

User question:
${message.trim()}
`,
      config: {
        temperature: 0.5
      }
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
