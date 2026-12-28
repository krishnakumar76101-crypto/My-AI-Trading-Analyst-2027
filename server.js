
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Health check
app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    backend: "connected",
    gemini: process.env.GEMINI_API_KEY ? "configured" : "missing",
    version: "3.0"
  });
});

// Market status
app.get("/api/market", (req, res) => {
  res.json({
    success: true,
    exchanges: ["NSE", "BSE"],
    live_data_connected: false,
    message: "Live market data API is not connected yet."
  });
});

// Gemini AI function
async function askGemini(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    throw new Error("Gemini API key is missing on server.");
  }

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/interactions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        store: false,
        input: prompt
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    console.error("Gemini API error:", data);
    throw new Error(
      data.error?.message || "Gemini API request failed"
    );
  }

  let answer = data.output_text || "";

  if (!answer && Array.isArray(data.steps)) {
    answer = data.steps
      .flatMap(step => step.content || [])
      .filter(item => item.type === "text" && item.text)
      .map(item => item.text)
      .join("\n");
  }

  if (!answer) {
    throw new Error("Gemini returned an empty response.");
  }

  return answer;
}

// AI Chat
app.post("/api/chat", async (req, res) => {
  try {
    const { message } = req.body;

    if (!message || typeof message !== "string") {
      return res.status(400).json({
        success: false,
        message: "Please enter a message."
      });
    }

    const prompt = `
You are AI Stock Trading Analyst 2027.

Help users understand Indian stock markets,
NSE, BSE, NIFTY 50 and BANKNIFTY.

Explain technical analysis, candlesticks,
support, resistance, risk management,
stop loss and position sizing.

Never pretend to have live market data.
If live prices are not supplied, clearly say so.

Provide educational analysis, not guaranteed
profits or guaranteed trading signals.

Never place real trades.

User question:
${message.slice(0, 6000)}
`;

    const answer = await askGemini(prompt);

    res.json({
      success: true,
      ai: "Gemini",
      answer,
      trading_mode: "Paper Trading",
      real_orders_enabled: false
    });

  } catch (error) {
    console.error("Chat error:", error.message);

    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// Stock Analysis
app.post("/api/analyze", async (req, res) => {
  try {
    const { symbol, price } = req.body;

    if (!symbol || typeof symbol !== "string") {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid stock symbol."
      });
    }

    const stock = symbol.trim().toUpperCase();

    const prompt = `
You are an Indian Stock Market AI Analyst.

Analyze this stock: ${stock}

User supplied market price:
${price ?? "Not provided"}

Provide:
1. Company and stock overview.
2. Bullish or bearish outlook.
3. Important support and resistance.
4. Possible entry conditions.
5. Possible target levels, if enough data exists.
6. Stop loss considerations.
7. Risk and reward explanation.
8. Final educational view: BUY, SELL or HOLD.

IMPORTANT:
- Do not invent live prices or market data.
- Clearly identify missing information.
- Do not guarantee profits.
- Explain that this is educational analysis.
- Do not place real orders.
`;

    const answer = await askGemini(prompt);

    res.json({
      success: true,
      symbol: stock,
      ai: "Gemini",
      analysis: answer,
      trading_mode: "Paper Trading",
      real_orders_enabled: false
    });

  } catch (error) {
    console.error("Analysis error:", error.message);

    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("AI Stock Analyst v3.0 running on port " + PORT);
});
